import {
    LABEL_LIMIT,
    mapConcurrent,
    STRUCTURE_LABEL,
    DONE_WINDOW_MS,
    buildSubIssueSearches,
    readTrackerStructure,
    trackerKind,
    normalizeItems,
    normalizeLinkedPr,
    readBuilds,
    rawBuildPrs,
    rawDossiers,
    refKey,
} from '@lar-factory/shared';
// Reads repository issues and linked PRs through the in-process GitHub HTTP client.
import type { Item, LinkedPr, PickedTicket, RawItem, RawLinkedPr, Searched, TicketMatch } from '@lar-factory/shared';
import {
    createGitHubHttpClient,
    graphqlRateLimitDetail,
    type DefaultGitHubHttpClient,
    type GitHubGraphqlOptions,
    type GitHubGraphqlVariables,
    type GitHubHttpClient,
    type GitHubMutationOptions,
    type GitHubPagesOptions,
    type Tagged,
} from '@lar-factory/work-records/github-http';
import {
    clearGithubCommentCache,
    setDefaultGitHubHttpClient,
    structureProvider,
} from '@lar-factory/work-records/tracker-sync';

import { AccessLost, NotFound, type TicketObservation } from '../items/item-source.ts';
import { loopTrace } from '../startup/loop-trace.ts';
import { createCooldown, type Cooldown } from '../tools/cooldown.ts';
import { runTool } from '../tools/run-tool.ts';
import { missingTool, onGhAuthChange, toolCommand } from '../tools/tools.ts';

const PAGE_SIZE = 100;
const MAX_PAGES = 20;
/** Checks read per PR for the start time; the counts always cover all of them. */
const CHECK_SLICE = 20;
/** Blocked-by issues read per issue; the count covers every open one. */
const BLOCKER_LIMIT = 20;
/** A build's slices read per build; more than this is a build to split. */
const SLICE_LIMIT = 50;
/** Issues read per search page; a search pages up to GitHub's 1000 results. */
const SEARCH_PAGE_SIZE = 100;
const MAX_SEARCH_PAGES = 10;

/** A PR's checks: counts over all of them, and the first CHECK_SLICE for the start time. */
const CHECKS = `statusCheckRollup {
    contexts(first: ${CHECK_SLICE}) {
      checkRunCountsByState { state count }
      statusContextCountsByState { state count }
      nodes { ... on CheckRun { status startedAt checkSuite { createdAt } } ... on StatusContext { state createdAt } }
    }
  }`;

/** Revision-bound rollups for delivery PRs, at most 25 aliases per GraphQL request. */
export async function readPrProgressBatch(
    refs: readonly { repo: string; number: number }[],
    run?: (args: string[]) => Promise<string>,
    options?: {
        client?: Pick<GitHubHttpClient, 'graphql'>;
        cooldown?: Cooldown;
    },
): Promise<Map<string, PromiseSettledResult<LinkedPr>>> {
    const results = new Map<string, PromiseSettledResult<LinkedPr>>();

    await mapConcurrent(
        Array.from({ length: Math.ceil(refs.length / 25) }, (_, i) => refs.slice(i * 25, (i + 1) * 25)),
        async (chunk) => {
            const vars: Record<string, string | number> = {};
            const fields = chunk.map(({ repo, number }, i) => {
                const [owner, name] = repo.split('/');

                Object.assign(vars, { [`owner${i}`]: owner, [`name${i}`]: name, [`number${i}`]: number });

                return `pr${i}: repository(owner: $owner${i}, name: $name${i}) { pullRequest(number: $number${i}) {
                number url state isDraft mergeStateStatus headRefOid ${CHECKS}
            } }`;
            });
            const parameters = chunk.flatMap((_, i) => [
                `$owner${i}: String!`,
                `$name${i}: String!`,
                `$number${i}: Int!`,
            ]);

            try {
                const result = await graphql<{
                    data?: Record<string, { pullRequest: RawLinkedPr | null } | null>;
                    errors?: { path?: (string | number)[]; message: string }[];
                }>(`query(${parameters.join(', ')}) { ${fields.join(' ')} }`, vars, run, {
                    ...options,
                    allowPartialData: true,
                });

                chunk.forEach(({ repo, number }, i) => {
                    const key = `${repo}#${number}`.toLowerCase();
                    const pr = result.data?.[`pr${i}`]?.pullRequest;
                    const error = result.errors?.find((e) => !e.path?.length || e.path[0] === `pr${i}`);

                    if (
                        error ||
                        !pr ||
                        pr.number !== number ||
                        typeof pr.headRefOid !== 'string' ||
                        !pr.headRefOid ||
                        !['OPEN', 'CLOSED', 'MERGED'].includes(pr.state) ||
                        typeof pr.isDraft !== 'boolean' ||
                        pr.statusCheckRollup === undefined
                    ) {
                        results.set(key, {
                            status: 'rejected',
                            reason: new Error(error?.message ?? 'GitHub returned incomplete PR progress.'),
                        });

                        return;
                    }

                    try {
                        results.set(key, {
                            status: 'fulfilled',
                            value: {
                                ...normalizeLinkedPr(pr),
                                checkProgress: {
                                    state: 'current',
                                    coverage: 'all',
                                    observedAt: new Date().toISOString(),
                                },
                            },
                        });
                    } catch (reason) {
                        results.set(key, { status: 'rejected', reason });
                    }
                });
            } catch (reason) {
                for (const { repo, number } of chunk)
                    results.set(`${repo}#${number}`.toLowerCase(), { status: 'rejected', reason });
            }
        },
        3,
    );

    return results;
}

/** The fields the board reads of a repository issue. */
const ISSUE_FIELDS = `id number title url body issueType { name } state stateReason closedAt updatedAt
  repository { nameWithOwner }
  labels(first: ${LABEL_LIMIT}) { nodes { name color } }
  assignees(first: 20) { nodes { login } }
  parent { number title url state repository { nameWithOwner } }
  subIssuesSummary { total completed }
  subIssues(first: ${SLICE_LIMIT}) { nodes { number title url state stateReason repository { nameWithOwner } } }
  blockedBy(first: ${BLOCKER_LIMIT}) { nodes { number state repository { nameWithOwner } } }
  closedByPullRequestsReferences(first: 5, includeClosedPrs: true) {
    nodes {
      id number url state isDraft mergeStateStatus headRefOid
      ${CHECKS}
    }
  }`;

/** Issues by their node ids, up to PAGE_SIZE a call, for a read of a repository's active issues alone. */
const ISSUES_BY_ID_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Issue { __typename ${ISSUE_FIELDS} } }
}`;

/** One page of a repository's open issues. */
const OPEN_ISSUES_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(first: ${PAGE_SIZE}, after: $after, states: [OPEN]) {
      pageInfo { hasNextPage endCursor }
      nodes { __typename ${ISSUE_FIELDS} }
    }
  }
}`;

/** What decides whether the board keeps a closed issue: its close, its labels, and its parent's id and labels. */
const LIGHT_ISSUE_FIELDS = `id closedAt stateReason labels(first: ${LABEL_LIMIT}) { nodes { name } } parent { id labels(first: ${LABEL_LIMIT}) { nodes { name } } }`;

/** How many close-date ranges a repository's closed issues are searched in at once, mostly a page each: more calls at once answer slower. */
const CLOSED_RANGES = 10;

/**
 * One page of a search for a repository's issues closed in a close-date range, light. A light page answers in about half
 * the time of an OPEN_ISSUES_QUERY page, and the ranges search at once, where the issues connection pages one by one.
 */
const CLOSED_SEARCH_QUERY = `query($q: String!, $after: String) {
  search(type: ISSUE, first: ${SEARCH_PAGE_SIZE}, after: $after, query: $q) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on Issue { ${LIGHT_ISSUE_FIELDS} } }
  }
}`;

/** A repository's issues closed and updated since `since`, the last updated first, light: one page, for those the search doesn't list yet. */
const RECENT_CLOSED_QUERY = `query($owner: String!, $name: String!, $since: DateTime) {
  repository(owner: $owner, name: $name) {
    issues(first: ${PAGE_SIZE}, states: [CLOSED], filterBy: { since: $since }, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { ${LIGHT_ISSUE_FIELDS} }
    }
  }
}`;

/**
 * One page of an issue search, for the `build` label of the sub-issues off the read, which says whether one is a build
 * or a slice. Labels on every sub-issue in OPEN_ISSUES_QUERY cost 60 points a page, not 10; a search page costs 1.
 */
const ISSUE_SEARCH_QUERY = `query($q: String!, $after: String) {
  search(type: ISSUE, first: ${SEARCH_PAGE_SIZE}, after: $after, query: $q) { pageInfo { hasNextPage endCursor } nodes { ... on Issue { number repository { nameWithOwner } } } }
}`;

/**
 * Dossiers' bodies, by issue node id, up to PAGE_SIZE ids a call. Only the body of a concept
 * or of an item with sub-issues on the board is read, for its map, so the board query skips
 * every other issue's body.
 */
const DOSSIER_BODIES_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Issue { id body } }
}`;

/**
 * Linked PRs' bodies and merge times, by PR node id, up to PAGE_SIZE ids a call. Only a build's merged stats and its
 * stats write-back read them, so the board query skips them on every other item's linked PRs.
 */
const PR_BODIES_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on PullRequest { id body mergedAt } }
}`;

// ---------- raw GraphQL shapes ----------

interface PageInfo {
    hasNextPage: boolean;
    endCursor: string | null;
}

/** An issue as ISSUE_SEARCH_QUERY reads it. */
interface SearchedIssue {
    number?: number;
    repository?: { nameWithOwner: string };
}

/** A closed issue as CLOSED_SEARCH_QUERY and RECENT_CLOSED_QUERY read it. */
interface LightIssue {
    id: string;
    closedAt: string | null;
    stateReason: string | null;
    labels: { nodes: { name: string }[] };
    parent: { id: string; labels: { nodes: { name: string }[] } } | null;
}

// ---------- gh ----------

type RateLimits = Record<string, { limit: number; remaining: number; reset: number }>;

/** GitHub's rate limits by resource, from its rate_limit endpoint, which costs no quota and bypasses cooldown. */
const rateLimits = async (client: Pick<GitHubHttpClient, 'get'> = rawGitHubHttpClient): Promise<RateLimits> =>
    (await client.get<{ resources: RateLimits }>('rate_limit')).resources;

/** When the exhausted rate limit resets, in ms since the epoch; null when none is exhausted, as after a secondary limit. */
async function ghReset(): Promise<number | null> {
    const resets = Object.values(await rateLimits())
        .filter((r) => r.remaining === 0)
        .map((r) => r.reset * 1000);

    return resets.length ? Math.max(...resets) : null;
}

/** Whether less than a fifth of gh's REST or GraphQL quota is left, so the board keeps every source at its idle pace. */
export async function ghQuotaLow(client: Pick<GitHubHttpClient, 'get'> = rawGitHubHttpClient): Promise<boolean> {
    const limits = await rateLimits(client);

    return ['core', 'graphql'].some(
        (name) => limits[name] !== undefined && limits[name].remaining < limits[name].limit / 5,
    );
}

/** gh's cooldown: once GitHub answers with a rate limit, every GitHub call fails at once until the limit resets. */
export const ghCooldown = createCooldown('gh', ghReset);

export async function graphql<T>(
    query: string,
    vars: GitHubGraphqlVariables,
    run?: (args: string[]) => Promise<string>,
    options?: GitHubGraphqlOptions & {
        client?: Pick<GitHubHttpClient, 'graphql'>;
        cooldown?: Cooldown;
    },
): Promise<T> {
    if (run) {
        const args = ['api', '--hostname', 'github.com', 'graphql', '-f', `query=${query}`];

        for (const [key, value] of Object.entries(vars)) {
            if (value === null || value === undefined) continue;

            if (Array.isArray(value)) args.push(...value.flatMap((v) => ['-f', `${key}[]=${v}`]));
            else args.push(typeof value === 'number' ? '-F' : '-f', `${key}=${value}`);
        }

        const out = await run(args);

        return loopTrace.span('gh parse', () => JSON.parse(out)) as T;
    }

    const client =
        options?.client || options?.cooldown
            ? withGraphqlCooldown(options.client ?? rawGitHubHttpClient, options.cooldown ?? ghCooldown)
            : boardGitHubHttpClient;

    return client.graphql<T>(query, vars, options?.allowPartialData ? { allowPartialData: true } : undefined);
}

/** How far before its `since` a change check looks, so a clock behind GitHub's misses no change. */
const CLOCK_SKEW_MS = 30_000;

/** Whether something updated at `at`, as GitHub dates it, changed since `since`, in ms since the epoch. */
export const changedSince = (at: string, since: number) => Date.parse(at) >= since - CLOCK_SKEW_MS;

/** Reads the local `gh` token once for github.com through the server's resolved `gh` binary; never includes stdout in errors. */
async function readServerGhToken(): Promise<string> {
    const command = toolCommand('gh');

    if (!command) throw new Error(`${missingTool('gh')}. Install it with \`brew install gh\` or set GH_PATH.`);

    const result = await runTool(command.file, ['auth', 'token', '--hostname', 'github.com'], {
        env: command.env,
        timeout: 10_000,
    });

    if (result.code !== 0) {
        const reason =
            result.stderr.trim() ||
            (typeof result.code === 'string'
                ? result.code
                : result.code === null
                  ? 'timed out after 10 s'
                  : `exit ${result.code}`);

        throw new Error(`gh auth token failed: ${reason}`);
    }

    return result.stdout;
}

/** Shared in-process HTTP client for conditional GitHub REST and GraphQL reads; reuses one cached token in memory. */
const rawGitHubHttpClient = createGitHubHttpClient({
    readGhToken: readServerGhToken,
    parseJson: (text) => loopTrace.span('gh parse', () => JSON.parse(text)),
});

/** Wraps a GitHub HTTP client's GraphQL read method with rate-limit cooldown checks and updates. */
function withGraphqlCooldown(
    client: Pick<GitHubHttpClient, 'graphql'>,
    cooldown: Cooldown = ghCooldown,
): Pick<GitHubHttpClient, 'graphql'> {
    return {
        async graphql<T>(
            query: string,
            variables?: GitHubGraphqlVariables,
            options?: GitHubGraphqlOptions,
        ): Promise<T> {
            cooldown.check();

            try {
                const answer = await client.graphql<T>(query, variables, options);
                const errors =
                    answer && typeof answer === 'object' && 'errors' in answer
                        ? (answer as { errors?: unknown }).errors
                        : undefined;
                const rateLimit = Array.isArray(errors) ? graphqlRateLimitDetail(errors) : null;

                if (rateLimit) await cooldown.failed(rateLimit);
                else cooldown.succeeded();

                return answer;
            } catch (err) {
                await cooldown.failed(message(err));

                throw err;
            }
        },
    };
}

async function runWithCooldown<T>(cooldown: Cooldown, operation: () => Promise<T>): Promise<T> {
    cooldown.check();

    try {
        const answer = await operation();

        cooldown.succeeded();

        return answer;
    } catch (err) {
        await cooldown.failed(message(err));

        throw err;
    }
}

/** Wraps a GitHub HTTP client's conditional GET method with rate-limit cooldown checks and updates. */
function withGetIfChangedCooldown(
    client: Pick<GitHubHttpClient, 'getIfChanged'>,
    cooldown: Cooldown = ghCooldown,
): Pick<GitHubHttpClient, 'getIfChanged'> {
    return {
        getIfChanged: <T>(path: string, etag?: string): Promise<Tagged<T> | null> =>
            runWithCooldown(cooldown, () => client.getIfChanged<T>(path, etag)),
    };
}

/** Wraps a GitHub HTTP client with rate-limit cooldown checks and updates. */
function withCooldown(client: DefaultGitHubHttpClient, cooldown: Cooldown = ghCooldown): DefaultGitHubHttpClient {
    return {
        get: <T>(path: string) => runWithCooldown(cooldown, () => client.get<T>(path)),
        getWithHeaders: <T>(path: string) => runWithCooldown(cooldown, () => client.getWithHeaders<T>(path)),
        getPages: <T>(path: string, options?: GitHubPagesOptions) =>
            runWithCooldown(cooldown, () => client.getPages<T>(path, options)),
        ...withGetIfChangedCooldown(client, cooldown),
        ...withGraphqlCooldown(client, cooldown),
        post: <T = unknown>(path: string, body?: unknown, options?: GitHubMutationOptions) =>
            runWithCooldown(cooldown, () => client.post<T>(path, body, options)),
        patch: <T = unknown>(path: string, body?: unknown, options?: GitHubMutationOptions) =>
            runWithCooldown(cooldown, () => client.patch<T>(path, body, options)),
        delete: <T = undefined>(path: string, body?: unknown, options?: GitHubMutationOptions) =>
            runWithCooldown(cooldown, () => client.delete<T>(path, body, options)),
    };
}

export const boardGitHubHttpClient = withCooldown(rawGitHubHttpClient, ghCooldown);

let authGeneration = 0;

/** Monotonic generation incremented when local `gh` auth logs out or switches accounts. */
export function githubAuthGeneration(): number {
    return authGeneration;
}

/** Clears cached GitHub HTTP credentials and comment-page ETags after local auth changes. */
export function invalidateGitHubAuthCache(): void {
    authGeneration++;
    rawGitHubHttpClient.clearCache();
    clearGithubCommentCache();
}

onGhAuthChange(invalidateGitHubAuthCache);
setDefaultGitHubHttpClient(boardGitHubHttpClient);

export type { GitHubHttpClient, Tagged };

/**
 * The JSON at a REST path, or null when it's unchanged since the answer `etag` tagged. GitHub answers an unchanged path
 * with a 304, which costs no quota, so a change check can ask every few seconds without starting a `gh` process.
 */
export async function getIfChanged<T>(
    path: string,
    etag: string | undefined,
    client: Pick<GitHubHttpClient, 'getIfChanged'> = rawGitHubHttpClient,
    cooldown: Cooldown = ghCooldown,
): Promise<Tagged<T> | null> {
    return withGetIfChangedCooldown(client, cooldown).getIfChanged<T>(path, etag);
}

/** Check list access without loading issue bodies, history or PR evidence. */
export async function checkIssueListAccess(
    repo: string,
    run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'get'>,
): Promise<void> {
    const path = `repos/${repo}/issues?state=open&per_page=1`;

    if (run && !client) {
        await run(['api', path, '--jq', 'length']);

        return;
    }

    await (client ?? boardGitHubHttpClient).get<unknown[]>(path);
}

/** Repository role and separate evidence of the authenticated token's write scopes. */
export interface RepositoryAccess {
    push: boolean;
    triage: boolean;
    issues: boolean;
    /** Undefined for tokens whose fine-grained permissions this read cannot establish. */
    tokenWrites?: boolean;
}

/** A user's repository role does not establish the scopes granted to their token. */
export async function repositoryAccess(
    repo: string,
    run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'getWithHeaders'>,
): Promise<RepositoryAccess> {
    let push: unknown;
    let triage: unknown;
    let issues: unknown;
    let isPrivate: unknown;
    let scopeHeader: string | undefined;

    if (run && !client) {
        const out = await run([
            'api',
            `repos/${repo}`,
            '--include',
            '--jq',
            '{push: .permissions.push, triage: .permissions.triage, issues: .has_issues, private: .private}',
        ]);
        const split = /\r?\n\r?\n/.exec(out);
        const headers = split ? out.slice(0, split.index) : '';
        const raw = JSON.parse(split ? out.slice(split.index + split[0].length) : out) as Record<string, unknown>;

        push = raw.push;
        triage = raw.triage;
        issues = raw.issues;
        isPrivate = raw.private;
        scopeHeader = /^x-oauth-scopes:[ \t]*([^\r\n]*)/im.exec(headers)?.[1]?.trim();
    } else {
        const { body, headers } = await (client ?? boardGitHubHttpClient).getWithHeaders<{
            permissions?: { push?: unknown; triage?: unknown };
            has_issues?: unknown;
            private?: unknown;
        }>(`repos/${repo}`);

        push = body.permissions?.push;
        triage = body.permissions?.triage;
        issues = body.has_issues;
        isPrivate = body.private;
        scopeHeader = headers.get('x-oauth-scopes')?.trim() || undefined;
    }

    // Classic OAuth scopes are exposed by GitHub. Fine-grained PATs and apps do not expose equivalent proof here.
    // https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps
    const scopes = scopeHeader ? scopeHeader.split(',').map((scope) => scope.trim()) : null;
    const tokenWrites = scopes
        ? scopes.includes('repo') || (isPrivate === false && scopes.includes('public_repo'))
        : undefined;

    return {
        push: push === true,
        triage: triage === true,
        issues: issues === true,
        ...(tokenWrites !== undefined && { tokenWrites }),
    };
}

/** Reads up to `maxPages` pages, each after the cursor the one before ended at; throws `tooMany` when there are more. */
async function readPages(
    maxPages: number,
    tooMany: string,
    readPage: (after: string | null) => Promise<PageInfo>,
): Promise<void> {
    let after: string | null = null;

    for (let page = 0; page < maxPages; page++) {
        const pageInfo = await readPage(after);

        if (!pageInfo.hasNextPage) return;

        after = pageInfo.endCursor;
    }
    throw new Error(tooMany);
}

/** Each issue an issue search finds, across its pages. */
async function searchPages<T>(q: string, query = ISSUE_SEARCH_QUERY): Promise<T[]> {
    const nodes: T[] = [];

    await readPages(
        MAX_SEARCH_PAGES,
        `Issue search "${q}" has more than ${SEARCH_PAGE_SIZE * MAX_SEARCH_PAGES} results; stopped paging`,
        async (after) => {
            const { search } = (
                await graphql<{ data: { search: { pageInfo: PageInfo; nodes: T[] } } }>(query, { q, after })
            ).data;

            nodes.push(...search.nodes);

            return search.pageInfo;
        },
    );

    return nodes;
}

/** The `repo#number` keys of the issues a search finds. */
async function searchIssues(q: string): Promise<Set<string>> {
    const keys = new Set<string>();

    for (const n of await searchPages<SearchedIssue>(q)) {
        if (n.repository && n.number) keys.add(refKey(n.repository.nameWithOwner, n.number));
    }

    return keys;
}

/** The `repo#number` keys the issue searches find together, each search in one repository; none for no search. */
type LabelSearch = (searches: readonly string[]) => Promise<Set<string>>;

/**
 * A LabelSearch for one read that runs each search once, so the read can start the ones it expects early and use
 * them when its items are all read.
 */
function searchOnce(): LabelSearch {
    const runs = new Map<string, Promise<Set<string>>>();

    return async (searches) => {
        const found = await Promise.all(
            searches.map((q) => {
                let run = runs.get(q);

                if (!run) {
                    runs.set(q, (run = searchIssues(q)));
                    // A search started early may fail before anything waits on it; the read that uses it fails then.
                    run.catch(() => {});
                }

                return run;
            }),
        );

        return new Set(found.flatMap((keys) => [...keys]));
    };
}

/**
 * Finds which of the builds' sub-issues are builds, from the read's own labels and a search of the rest. The board reads
 * no slice progress from tickets: a work record holds its slices' progress.
 */
async function searchBuilds(raws: RawItem[], search: LabelSearch): Promise<Searched> {
    return { builds: new Set([...readBuilds(raws), ...(await search(buildSubIssueSearches(raws)))]) };
}

/**
 * Puts each dossier's body on its raw item, for its map. The searches decide which sub-issues are slices, so which items
 * are dossiers: the bodies are read meanwhile for each item that is one when no sub-issue is a slice, and kept for the
 * dossiers alone.
 */
async function readDossierBodies(raws: RawItem[], searched: Promise<Searched>): Promise<void> {
    if (raws.every((raw) => !raw.content || raw.content.body !== undefined)) return;

    const contentOf = (dossiers: RawItem[]) =>
        new Map(dossiers.flatMap((raw) => (raw.content ? [[raw.content.id, raw.content]] : [])));
    const everySubIssue = new Set(
        raws
            .flatMap((raw) => raw.content?.subIssues?.nodes ?? [])
            .map((s) => refKey(s.repository.nameWithOwner, s.number)),
    );
    const [bodies, found] = await Promise.all([
        fetchNodes<{ id?: string; body?: string }>(DOSSIER_BODIES_QUERY, [
            ...contentOf(rawDossiers(raws, { builds: everySubIssue })).keys(),
        ]),
        searched,
    ]);
    const dossiers = contentOf(rawDossiers(raws, found));

    for (const node of bodies) {
        const content = node.id ? dossiers.get(node.id) : undefined;

        if (content) content.body = node.body ?? '';
    }
}

/** Puts each build's linked PRs' body and merge time on them, for the build's merged stats and its stats write-back. */
async function readBuildPrBodies(raws: RawItem[]): Promise<void> {
    // Two builds can link the same PR; it's read once.
    const prs = new Map<string, RawLinkedPr[]>();

    for (const pr of rawBuildPrs(raws)) if (pr.id) prs.set(pr.id, [...(prs.get(pr.id) ?? []), pr]);

    const read = await fetchNodes<Pick<RawLinkedPr, 'body' | 'mergedAt'> & { id: string }>(PR_BODIES_QUERY, [
        ...prs.keys(),
    ]);

    for (const { id, body, mergedAt } of read)
        for (const pr of prs.get(id) ?? []) Object.assign(pr, { body, mergedAt });
}

/**
 * The nodes with these ids, `size` ids a call, all calls at once; an id that no longer resolves fails the call, as gh
 * does on any GraphQL error.
 */
async function fetchNodes<T extends object>(query: string, ids: readonly string[], size = PAGE_SIZE): Promise<T[]> {
    const chunks = Array.from({ length: Math.ceil(ids.length / size) }, (_, i) => ids.slice(i * size, (i + 1) * size));
    const read = await Promise.all(
        chunks.map(
            async (chunk) => (await graphql<{ data: { nodes: (T | null)[] } }>(query, { ids: chunk })).data.nodes,
        ),
    );

    return read.flat().filter((node): node is T => node !== null && Object.keys(node).length > 0);
}

/** The issues with these node ids, read afresh, each placed by its `status-<name>` labels. */
export async function fetchIssues(ids: readonly string[]): Promise<Item[]> {
    const issues = await fetchNodes<NonNullable<RawItem['content']>>(ISSUES_BY_ID_QUERY, ids);

    return boardItems(issues.map((content): RawItem => ({ id: content.id, updatedAt: content.updatedAt, content })));
}

/** The board's items from raw items, once all are read, without slices and with each dossier's map. */
async function boardItems(raws: RawItem[], search = searchOnce()): Promise<Item[]> {
    await mapConcurrent(
        raws.filter((raw) => raw.content?.labels?.nodes.some((label) => label.name === STRUCTURE_LABEL)),
        async (raw) => {
            const content = raw.content!;

            try {
                content.body = (
                    await structureProvider({ httpClient: boardGitHubHttpClient }).read(
                        content.repository.nameWithOwner,
                        content.number,
                    )
                ).body;
            } catch (error) {
                content.trackerError = message(error);
            }
        },
    );

    // A slice and its build can sit on different pages, so slices are dropped once all are read. The searches
    // decide which sub-issues are slices, so the dossiers, items with sub-issues on the board, are known once they land.
    const searching = searchBuilds(raws, search);
    const [searched] = await Promise.all([searching, readDossierBodies(raws, searching), readBuildPrBodies(raws)]);

    return normalizeItems(raws, searched);
}

/** Each page of a repository's issues the query reads, after the cursor the one before ended at. */
async function readRepoPages<T>(
    repo: string,
    what: string,
    query: string,
    vars: Record<string, string> = {},
): Promise<T[]> {
    const [owner, name] = repo.split('/');
    const nodes: T[] = [];

    await readPages(
        MAX_PAGES,
        `${repo} has more than ${PAGE_SIZE * MAX_PAGES} ${what} to show; stopped paging`,
        async (after) => {
            const page = (
                await graphql<{ data: { repository: { issues: { pageInfo: PageInfo; nodes: T[] } } | null } }>(query, {
                    owner: owner!,
                    name: name!,
                    ...vars,
                    after,
                })
            ).data.repository?.issues;

            if (!page) throw new Error(`Repository ${repo} not found`);

            nodes.push(...page.nodes);

            return page.pageInfo;
        },
    );

    return nodes;
}

const hasLabel = (labels: { nodes: { name: string }[] }, name: string) => labels.nodes.some((l) => l.name === name);

const notPlanned = (issue: LightIssue) => issue.stateReason === 'NOT_PLANNED' || issue.stateReason === 'DUPLICATE';

/**
 * Whether the board keeps a closed issue: one closed since `since`, unless it's a slice or closed as not planned. A
 * closed build stays even when not planned, since its card is dropped but its slices still are too. A sub-issue without
 * `build` of a `build` issue is a slice when its build is in the same read, which only the whole read tells: undefined.
 */
function keeps(issue: LightIssue, since: number): boolean | undefined {
    if (!issue.closedAt || Date.parse(issue.closedAt) < since) return false;

    const build = hasLabel(issue.labels, 'build');

    if (!build && issue.parent !== null && hasLabel(issue.parent.labels, 'build')) return undefined;

    return build || !notPlanned(issue);
}

/** The closed issues the board keeps, by id, once the read is whole: a slice whose build wasn't read stays. */
function keptClosed(closed: LightIssue[], openIds: ReadonlySet<string>, since: number): string[] {
    const read = new Set([
        ...openIds,
        ...closed.filter((issue) => keeps(issue, since) !== false).map((issue) => issue.id),
    ]);

    return closed
        .filter((issue) => keeps(issue, since) ?? (!read.has(issue.parent!.id) && !notPlanned(issue)))
        .map((issue) => issue.id);
}

/** Issues read in full by id a call: a full issue is heavy, so 100 take about 4 s and four calls of 25 at once about 1 s. */
const FULL_ISSUES_SIZE = 25;

/** GitHub's search syntax for a time: to the second, in UTC. */
const searchTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * A repository's issues closed since `since`, light. The closed issues updated last fill one page, which holds them all
 * unless it's full; when it might miss some, they're searched in CLOSED_RANGES close-date ranges at once, the last open
 * ended, so a clock behind GitHub's misses none, and the page joins them, as the search index lags a close by seconds.
 * An issue updated since `since` may have closed before it, which keeps checks. `atOnce`, as on the source's first
 * read, searches the ranges alongside the page instead of waiting to see whether it's full. `onRead` gets each
 * search's issues, and the page's, as each lands.
 */
async function readClosed(
    repo: string,
    since: number,
    now: number,
    onRead: (issues: LightIssue[]) => void,
    atOnce: boolean,
): Promise<LightIssue[]> {
    const [owner, name] = repo.split('/');
    const step = (now - since) / CLOSED_RANGES;
    const ranges = Array.from({ length: CLOSED_RANGES }, (_, i) => {
        const from = searchTime(since + i * step);

        return i === CLOSED_RANGES - 1 ? `>=${from}` : `${from}..${searchTime(since + (i + 1) * step)}`;
    });
    const searchRanges = () =>
        Promise.all(
            ranges.map((range) =>
                searchPages<LightIssue>(`repo:${repo} is:issue is:closed closed:${range}`, CLOSED_SEARCH_QUERY).then(
                    (issues) => (onRead(issues), issues),
                ),
            ),
        );
    const searching = atOnce ? searchRanges() : undefined;

    // A search started at once may fail while the page is read; the read fails once it waits on it.
    searching?.catch(() => {});

    const { data } = await graphql<{ data: { repository: { issues: { nodes: LightIssue[] } } | null } }>(
        RECENT_CLOSED_QUERY,
        { owner: owner!, name: name!, since: searchTime(since) },
    );

    if (!data.repository) throw new Error(`Repository ${repo} not found`);

    const recent = data.repository.issues.nodes;

    onRead(recent);

    const searched = searching ?? (recent.length < PAGE_SIZE ? undefined : searchRanges());

    // Ranges share their ends, so an issue closed on one is found twice.
    return [...new Map([...recent, ...((await searched) ?? []).flat()].map((issue) => [issue.id, issue])).values()];
}

/**
 * A repository's open issues, each placed by its `status-<name>` labels, and those closed in the last DONE_WINDOW_MS,
 * without slices. Closed issues are read light, and only the ones the board keeps are read in full. `searchRanges`, for
 * the source's first read, searches the closed issues' ranges at once, as readClosed's `atOnce` says.
 */
export async function fetchRepoIssues(repo: string, now = Date.now(), { searchRanges = false } = {}): Promise<Item[]> {
    type Content = NonNullable<RawItem['content']>;

    const asRaws = (issues: Content[]) =>
        issues.map((content): RawItem => ({ id: content.id, updatedAt: content.updatedAt, content }));
    const since = now - DONE_WINDOW_MS;
    const search = searchOnce();
    // Each closed issue the board keeps whatever else the read holds is read in full as soon as its search lands.
    const asked = new Set<string>();
    const reads: Promise<Content[]>[] = [];
    const readInFull = (ids: string[]) => {
        for (const id of ids) asked.add(id);

        const read = fetchNodes<Content>(ISSUES_BY_ID_QUERY, ids, FULL_ISSUES_SIZE);

        // A read that fails before the closed ones are all read fails the read once it's waited on.
        read.catch(() => {});
        reads.push(read);
    };
    const [open, closed] = await Promise.all([
        // The open issues name most of the searches the read needs, so those start while the closed ones are read.
        readRepoPages<Content>(repo, 'open issues', OPEN_ISSUES_QUERY).then((issues) => {
            void searchBuilds(asRaws(issues), search).catch(() => {});

            return issues;
        }),
        readClosed(
            repo,
            since,
            now,
            (issues) =>
                readInFull(
                    issues.filter((issue) => keeps(issue, since) && !asked.has(issue.id)).map((issue) => issue.id),
                ),
            searchRanges,
        ),
    ]);

    readInFull(keptClosed(closed, new Set(open.map((issue) => issue.id)), since).filter((id) => !asked.has(id)));

    const kept = (await Promise.all(reads)).flat();

    // One normalization over open and closed together, so a closed dossier keeps its map and a closed build drops its slices.
    return boardItems(asRaws([...open, ...kept]), search);
}

/** An error's message, for a write's error text. */
export const message = (err: unknown) => (err instanceof Error ? err.message : 'GitHub request failed.');

/** Replaces an issue's body. */
export async function editIssueBody(
    repo: string,
    number: number,
    body: string,
    client?: Pick<GitHubHttpClient, 'patch'>,
): Promise<void> {
    await (client ?? boardGitHubHttpClient).patch(`repos/${repo}/issues/${number}`, { body });
}

/** Parses a GitHub PR URL into `{ repo, number }`. */
function parsePullUrl(url: string): { repo: string; number: number } {
    const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(url);

    if (!match) throw new Error(`Not a pull request URL: ${url}`);

    return { repo: match[1]!, number: Number(match[2]!) };
}

/** A PR's REST path, `repos/<owner>/<repo>/pulls/<n>`, from its URL. */
function pullPath(url: string): string {
    const { repo, number } = parsePullUrl(url);

    return `repos/${repo}/pulls/${number}`;
}

/** A PR's description as it is now, by the PR's URL; empty when it has none. */
export async function readPrBody(
    url: string,
    run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'get'>,
): Promise<string> {
    const path = pullPath(url);
    const pr =
        run && !client
            ? (JSON.parse(await run(['api', '--hostname', 'github.com', path])) as { body?: string | null })
            : await (client ?? boardGitHubHttpClient).get<{ body?: string | null }>(path);

    return pr.body ?? '';
}

/** Replaces a PR's description, by the PR's URL. */
export async function editPrBody(
    url: string,
    body: string,
    _run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'patch'>,
): Promise<void> {
    await (client ?? boardGitHubHttpClient).patch(pullPath(url), { body });
}

/** The repository's default branch and the commit at its head. */
export async function defaultBranchHead(
    repo: string,
    run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'get'>,
): Promise<{ branch: string; sha: string }> {
    if (run && !client) {
        const branch = (await run(['api', `repos/${repo}`, '--jq', '.default_branch'])).trim();
        const sha = (await run(['api', `repos/${repo}/git/ref/heads/${branch}`, '--jq', '.object.sha'])).trim();

        return { branch, sha };
    }

    const http = client ?? boardGitHubHttpClient;
    const { default_branch: rawBranch } = await http.get<{ default_branch?: string }>(`repos/${repo}`);
    const branch = (rawBranch ?? '').trim();
    const { object } = await http.get<{ object?: { sha?: string } }>(`repos/${repo}/git/ref/heads/${branch}`);
    const sha = (object?.sha ?? '').trim();

    return { branch, sha };
}

/** A commit's tree: its own SHA, and each file's mode and blob SHA by path. */
export interface CommitTree {
    sha: string;
    files: Map<string, { mode: string; sha: string }>;
}

/** Every file in the commit's tree; throws when GitHub lists only part of them. */
export async function commitTree(
    repo: string,
    commit: string,
    run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'get'>,
): Promise<CommitTree> {
    const path = `repos/${repo}/git/trees/${commit}?recursive=1`;
    const { sha, truncated, tree } =
        run && !client
            ? (JSON.parse(await run(['api', path])) as {
                  sha: string;
                  truncated: boolean;
                  tree: { path: string; mode: string; type: string; sha: string }[];
              })
            : await (client ?? boardGitHubHttpClient).get<{
                  sha: string;
                  truncated: boolean;
                  tree: { path: string; mode: string; type: string; sha: string }[];
              }>(path);

    if (truncated) throw new Error('GitHub listed only part of its files, since it has too many.');

    return {
        sha,
        files: new Map(
            tree
                .filter((entry) => entry.type === 'blob')
                .map((entry) => [entry.path, { mode: entry.mode, sha: entry.sha }]),
        ),
    };
}

/** The commit at the head of the repository's branch on GitHub, or null when it has no such branch. */
async function branchHead(
    repo: string,
    branch: string,
    run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'get'>,
): Promise<string | null> {
    const path = `repos/${repo}/git/ref/heads/${branch}`;

    try {
        if (run && !client) return (await run(['api', path, '--jq', '.object.sha'])).trim();

        const { object } = await (client ?? boardGitHubHttpClient).get<{ object?: { sha?: string } }>(path);

        return (object?.sha ?? '').trim();
    } catch (err) {
        if (/HTTP 404/.test(message(err))) return null;

        throw err;
    }
}

/** Whether the repository has the branch on GitHub. */
export async function branchExists(
    repo: string,
    branch: string,
    run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'get'>,
): Promise<boolean> {
    return (await branchHead(repo, branch, run, client)) !== null;
}

const RATE_LIMIT_TEXT = /rate limit|too many requests|abuse detection/i;

const PR_STATE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { state }
  }
}`;

const OBSERVE_ISSUE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      state
      assignees(first: 20) { nodes { login } }
    }
  }
}`;

const OPEN_PR_BY_HEAD_QUERY = `query($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: [OPEN], headRefName: $branch, first: 10) {
      nodes { headRefName url }
    }
  }
}`;

const hasNextLink = (headers: Headers): boolean =>
    /;\s*rel\s*=\s*(?:"[^"]*\bnext\b[^"]*"|next\b)/i.test(headers.get('link') ?? '');

/**
 * A GitHub read's error as GitHub meant it: AccessLost when it refused the signed-in account (excluding HTTP 403 rate
 * limits, which stay failed reads), NotFound for a PR it can't resolve, or as it is. A repository it can't resolve may
 * be deleted or hidden, so that error stays as it is.
 */
function refusalOf(err: unknown): unknown {
    const text = message(err);

    if (/HTTP 401\b/i.test(text)) return new AccessLost(text);

    if (RATE_LIMIT_TEXT.test(text)) return err;

    if (/HTTP 403\b|Resource not accessible|SAML enforcement/i.test(text)) return new AccessLost(text);

    if (/Could not resolve to a PullRequest/i.test(text)) return new NotFound(text);

    return err;
}

/** Whether a PR, by its URL, is open, merged or closed without merging. Throws NotFound or AccessLost when GitHub says so. */
export async function prState(
    url: string,
    run?: (args: string[]) => Promise<string>,
    options?: {
        client?: Pick<GitHubHttpClient, 'graphql'>;
        cooldown?: Cooldown;
    },
): Promise<'OPEN' | 'MERGED' | 'CLOSED'> {
    let state: string | undefined;

    try {
        if (run && !options?.client) {
            state = (await run(['pr', 'view', url, '--json', 'state', '--jq', '.state'])).trim();
        } else {
            const { repo, number } = parsePullUrl(url);
            const [owner, name] = repo.split('/');
            const result = await graphql<{
                data?: { repository?: { pullRequest?: { state?: string } | null } | null };
            }>(PR_STATE_QUERY, { owner: owner!, name: name!, number }, undefined, options);

            state = result.data?.repository?.pullRequest?.state?.trim();
        }
    } catch (err) {
        throw refusalOf(err);
    }

    if (state !== 'OPEN' && state !== 'MERGED' && state !== 'CLOSED')
        throw new Error(`GitHub returned no PR state for ${url}: ${state ?? ''}`);

    return state;
}

/** Closes a PR, by its URL, with a comment that says why. */
export async function closePr(
    url: string,
    comment: string,
    _run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'post' | 'patch'>,
): Promise<void> {
    const { repo, number } = parsePullUrl(url);
    const http = client ?? boardGitHubHttpClient;

    if (comment.trim()) await http.post(`repos/${repo}/issues/${number}/comments`, { body: comment });

    await http.patch(`repos/${repo}/pulls/${number}`, { state: 'closed' });
}

/** Reopens a PR, by its URL, that closed without merging. */
export async function reopenPr(
    url: string,
    _run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'patch'>,
): Promise<void> {
    await (client ?? boardGitHubHttpClient).patch(pullPath(url), { state: 'open' });
}

/** Closes an issue as not planned; returns the error, or null when GitHub accepted it. */
export async function abandonIssue(item: Item, client?: Pick<GitHubHttpClient, 'patch'>): Promise<string | null> {
    try {
        await (client ?? boardGitHubHttpClient).patch(`repos/${item.repo!}/issues/${item.number}`, {
            state: 'closed',
            state_reason: 'not_planned',
        });

        return null;
    } catch (err) {
        return `Could not abandon #${item.number}. ${message(err)}`;
    }
}

/** The open issues of `repo` whose words match `query`, as GitHub's issue search finds them, or the latest open ones for no words. */
export async function findIssues(
    repo: string,
    query: string,
    limit: number,
    run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'get' | 'getWithHeaders'>,
): Promise<TicketMatch[]> {
    const words = query.trim();

    if (run && !client) {
        const issues = JSON.parse(
            await run([
                'issue',
                'list',
                '-R',
                repo,
                '--state',
                'open',
                '--limit',
                String(limit),
                '--json',
                'number,title,url',
                ...(words ? ['--search', words] : []),
            ]),
        ) as TicketMatch[];

        return issues.map(({ number, title, url }) => ({ number, title, url }));
    }

    if (limit <= 0) return [];

    const http = client ?? boardGitHubHttpClient;

    if (words) {
        const searchQuery = `repo:${repo} is:issue is:open ${words}`;
        const result = await http.get<{
            items: {
                number: number;
                title: string;
                html_url?: string;
                url?: string;
                state?: string;
                repository_url?: string;
                pull_request?: unknown;
            }[];
        }>(`search/issues?q=${encodeURIComponent(searchQuery)}&per_page=${SEARCH_PAGE_SIZE}`);
        const expectedRepoUrl = `https://api.github.com/repos/${repo.toLowerCase()}`;
        const expectedHtmlPrefix = `https://github.com/${repo.toLowerCase()}/issues/`;

        return result.items
            .filter((item) => {
                if ('pull_request' in item && item.pull_request !== undefined) return false;

                if (item.state?.toLowerCase() !== 'open') return false;

                return item.repository_url
                    ? item.repository_url.toLowerCase() === expectedRepoUrl
                    : (item.html_url ?? '').toLowerCase().startsWith(expectedHtmlPrefix);
            })
            .slice(0, limit)
            .map(({ number, title, html_url, url }) => ({
                number,
                title,
                url: html_url ?? url ?? '',
            }));
    }

    const matches: TicketMatch[] = [];

    for (let page = 1; page <= MAX_PAGES; page++) {
        const pageParam = page > 1 ? `&page=${page}` : '';
        const { body: items, headers } = await http.getWithHeaders<
            { number: number; title: string; html_url?: string; url?: string; pull_request?: unknown }[]
        >(`repos/${repo}/issues?state=open&per_page=${PAGE_SIZE}${pageParam}`);

        for (const item of items) {
            if ('pull_request' in item && item.pull_request !== undefined) continue;

            matches.push({ number: item.number, title: item.title, url: item.html_url ?? item.url ?? '' });

            if (matches.length >= limit) return matches;
        }

        if (items.length < PAGE_SIZE) return matches;

        if (page === MAX_PAGES) {
            if (hasNextLink(headers))
                throw new Error(
                    `${repo} has more than ${PAGE_SIZE * MAX_PAGES} open issues and PRs to list; narrow your search.`,
                );

            return matches;
        }
    }

    return matches;
}

/** An open issue's title, body and kind; null when `repo` has no issue `number` or it is closed. */
export async function readIssue(
    repo: string,
    number: number,
    run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'get'>,
): Promise<PickedTicket | null> {
    let issue: {
        number: number;
        title: string;
        url: string;
        html_url?: string;
        body: string;
        labels: { name: string }[];
        state: string;
        type?: { name: string } | null;
    };
    const path = `repos/${repo}/issues/${number}`;

    try {
        issue =
            run && !client
                ? JSON.parse(await run(['api', path]))
                : await (client ?? boardGitHubHttpClient).get<typeof issue>(path);
    } catch (err) {
        if (/Could not resolve to an issue/.test(message(err))) return null;

        throw err;
    }

    if (issue.state.toUpperCase() !== 'OPEN') return null;

    if (issue.labels.some((label) => label.name === STRUCTURE_LABEL))
        issue.body = (await structureProvider({ httpClient: boardGitHubHttpClient }).read(repo, number)).body;

    const tracker = readTrackerStructure(issue.body ?? '');

    return {
        number: issue.number,
        title: issue.title,
        url: issue.html_url ?? issue.url,
        text: issue.body ?? '',
        kind:
            tracker?.kind ??
            trackerKind(
                issue.labels.map((l) => l.name),
                issue.type?.name,
            ),
        ...(tracker && { tracker }),
    };
}

/** An issue's state and assignees as a work record observes them; not-found when `repo` has no issue `number`. */
export async function observeIssue(
    repo: string,
    number: number,
    run?: (args: string[]) => Promise<string>,
    options?: {
        client?: Pick<GitHubHttpClient, 'graphql'>;
        cooldown?: Cooldown;
    },
): Promise<TicketObservation> {
    let issue: { state: string; assignees: { login: string }[] };

    try {
        if (run && !options?.client) {
            issue = JSON.parse(await run(['issue', 'view', String(number), '-R', repo, '--json', 'state,assignees']));
        } else {
            const [owner, name] = repo.split('/');
            const result = await graphql<{
                data?: {
                    repository?: {
                        issue?: { state: string; assignees?: { nodes: { login: string }[] } } | null;
                    } | null;
                };
            }>(OBSERVE_ISSUE_QUERY, { owner: owner!, name: name!, number }, undefined, options);
            const raw = result.data?.repository?.issue;

            if (!raw) throw new Error(`GitHub returned no issue for ${repo}#${number}.`);

            issue = { state: raw.state, assignees: raw.assignees?.nodes ?? [] };
        }
    } catch (err) {
        if (/Could not resolve to an issue/i.test(message(err))) return { state: 'not-found' };

        throw refusalOf(err);
    }

    return issueObservation(issue);
}

/** What an issue's state and assignees, as GraphQL or the REST API return them, show a work record. */
export function issueObservation(issue: { state: string; assignees: { login: string }[] }): TicketObservation {
    const assignee = issue.assignees
        .map((a) => a.login)
        .sort()
        .join(', ');

    return { state: issue.state.toUpperCase() === 'OPEN' ? 'open' : 'closed', ...(assignee && { assignee }) };
}

/** Finds an open PR whose head is exactly branch. Provider failures propagate. */
export async function openPrByHead(
    repo: string,
    branch: string,
    run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'get' | 'graphql'>,
): Promise<string | null> {
    if (run && !client) {
        const prs = JSON.parse(
            await run(['pr', 'list', '--repo', repo, '--state', 'open', '--head', branch, '--json', 'headRefName,url']),
        ) as { headRefName: string; url: string }[];

        return prs.find((pr) => pr.headRefName === branch)?.url ?? null;
    }

    const [owner, name] = repo.split('/');
    const http = client ?? boardGitHubHttpClient;
    const path = `repos/${repo}/pulls?state=open&head=${encodeURIComponent(owner!)}:${encodeURIComponent(branch)}`;
    const prs = await http.get<{ head?: { ref?: string }; html_url?: string; url?: string }[]>(path);
    const match = prs.find((pr) => pr.head?.ref === branch);

    if (match) return match.html_url ?? match.url ?? null;

    // Owner-qualified REST head lookups miss open PRs from forks; check exact headRefName once via GraphQL.
    const result = await http.graphql<{
        data?: { repository?: { pullRequests?: { nodes?: { headRefName?: string; url?: string }[] } } | null };
    }>(OPEN_PR_BY_HEAD_QUERY, { owner: owner!, name: name!, branch });
    const forkMatch = result.data?.repository?.pullRequests?.nodes?.find((pr) => pr.headRefName === branch);

    return forkMatch?.url ?? null;
}

/** Caller verifies ownership, default branch, live work, open PRs and write access before deletion. */
export async function deleteRemoteBranch(
    repo: string,
    branch: string,
    expectedHead?: string,
    _run?: (args: string[]) => Promise<string>,
    client?: Pick<GitHubHttpClient, 'get' | 'delete'>,
): Promise<void> {
    const ref = `repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`;
    const http = client ?? boardGitHubHttpClient;
    const verifyHead = async () => {
        if (expectedHead === undefined) return;

        const current = ((await http.get<{ object?: { sha?: string } }>(ref)).object?.sha ?? '').trim();

        if (current !== expectedHead) throw new Error('GitHub branch changed. Inspect and confirm again.');
    };

    // GitHub's delete-ref API has no expected-object-ID precondition. Recheck through
    // the same authenticated provider immediately before deletion (and before any 401 retry); Azure uses a CAS.
    await verifyHead();
    await http.delete(ref, undefined, expectedHead !== undefined ? { beforeRetry: verifyHead } : undefined);
}
