// Spawned board fixtures supply project observations at the discovery seam, record launches at the launch seam,
// and answer conditional GitHub REST and GraphQL reads offline from FAKE_GH_STATE.
import { appendFileSync, existsSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname } from 'node:path';

interface FakeIssue {
    __typename?: string;
    id: string;
    number: number;
    state?: string;
    stateReason?: string | null;
    closedAt?: string | null;
    updatedAt?: string;
    body?: string;
    title?: string;
    labels?: { nodes: { name: string }[] };
    repository?: { nameWithOwner: string };
    parent?: { number: number; repository: { nameWithOwner: string } } | null;
    closedByPullRequestsReferences?: {
        nodes: { id?: string; url?: string; body?: string; mergedAt?: string | null; [key: string]: unknown }[];
    };
    [key: string]: unknown;
}

interface FakeGhState {
    changes?: unknown[];
    items?: { content?: FakeIssue }[];
    repoIssues?: Record<string, FakeIssue[]>;
    repoLabels?: Record<string, string[]>;
    repoAssignees?: Record<string, string[]>;
    repoMilestones?: Record<string, { number: number; title: string }[]>;
    vocabulary?: {
        labels?: string[];
        types?: string[];
        ownerType?: string;
        readFails?: boolean;
        failCreate?: boolean;
    };
    unindexed?: string[];
    builds?: unknown[];
    blocked?: unknown[];
    active?: unknown[];
    details?: Record<string, unknown>;
    readHold?: string;
    fail?: string;
    remaining?: number;
    canPush?: boolean;
    privateRepo?: boolean;
    oauthScopes?: string | null;
    files?: string[];
    branches?: Record<string, string | null>;
    prs?: Record<string, string>;
    ticketObservations?: Record<string, { state: string; assignees: { login: string }[] }>;
    branchRules?: Record<string, unknown[]>;
    liveBodies?: Record<string, string>;
    prReadDelay?: number;
    prEditHold?: string;
}

function loadRepoIssues(options: FakeGhState): Record<string, FakeIssue[]> {
    const repoIssues: Record<string, FakeIssue[]> = {};

    for (const [repo, list] of Object.entries(options.repoIssues ?? {})) repoIssues[repo] = [...list];

    for (const { content } of options.items ?? []) {
        if (!content || content.__typename !== 'Issue' || !content.repository?.nameWithOwner) continue;

        const repo = content.repository.nameWithOwner;

        repoIssues[repo] ??= [];

        if (!repoIssues[repo].some((issue) => issue.id === content.id)) repoIssues[repo].push(content);
    }

    return repoIssues;
}

/** An issue as the board query reads it: no body, and its linked PRs by id without body or merge time. */
function readIssueNode(content: FakeIssue) {
    return {
        ...content,
        body: undefined,
        ...(content.closedByPullRequestsReferences && {
            closedByPullRequestsReferences: {
                nodes: content.closedByPullRequestsReferences.nodes.map(
                    ({ body: _body, mergedAt: _mergedAt, ...pr }) => ({
                        ...pr,
                        id: pr.id ?? pr.url,
                    }),
                ),
            },
        }),
    };
}

/** A closed issue as the light queries read it: its close, its labels, and its parent's id and labels. */
function lightIssue(issue: FakeIssue, repoIssues: Record<string, FakeIssue[]>) {
    const parent =
        issue.parent &&
        (repoIssues[issue.parent.repository.nameWithOwner] ?? []).find((p) => p.number === issue.parent!.number);

    return {
        id: issue.id,
        closedAt: issue.closedAt ?? null,
        stateReason: issue.stateReason ?? null,
        labels: issue.labels,
        parent: issue.parent
            ? { id: parent?.id ?? `I_${issue.parent.number}`, labels: parent?.labels ?? { nodes: [] } }
            : null,
    };
}

function jsonResponse(payload: unknown, status = 200): Response {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

async function handleGraphql(stateFile: string, init: RequestInit | undefined): Promise<Response> {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        query?: string;
        variables?: Record<string, unknown>;
    };
    const query = body.query ?? '';
    const variables = body.variables ?? {};

    appendFileSync(stateFile + '.http', JSON.stringify(['http-graphql', query, JSON.stringify(variables)]) + '\n');

    const options = JSON.parse(readFileSync(stateFile, 'utf8')) as FakeGhState;

    if (options.readHold) {
        appendFileSync(stateFile + '.http', '["read-held"]\n');

        while (!existsSync(options.readHold)) await new Promise((resolve) => setTimeout(resolve, 50));
    }

    if (options.fail === 'read') return new Response('Bad Gateway', { status: 502 });

    const repoIssues = loadRepoIssues(options);
    const q = typeof variables.q === 'string' ? variables.q : '';

    if (query.includes('search(type: ISSUE') && q.includes('is:closed')) {
        const rangeMatch = /closed:(?:>=)?(\S+?)(?:\.\.(\S+))?(?:\s|$)/.exec(q);
        const repoMatch = /repo:(\S+)/.exec(q);
        const [from, to] = rangeMatch ? rangeMatch.slice(1) : ['', undefined];
        const nodes = (repoMatch ? (repoIssues[repoMatch[1]!] ?? []) : [])
            .filter(
                (issue) =>
                    issue.state === 'CLOSED' &&
                    issue.closedAt &&
                    Date.parse(issue.closedAt) >= Date.parse(from!) &&
                    (!to || Date.parse(issue.closedAt) <= Date.parse(to)) &&
                    !options.unindexed?.includes(issue.id),
            )
            .map((issue) => lightIssue(issue, repoIssues));

        return jsonResponse({ data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } });
    }

    if (query.includes('search(type: ISSUE')) {
        const label = (['build', 'blocked', 'active'] as const).find((l) => q.includes(`label:${l} `));
        const nodes = label ? { build: options.builds, blocked: options.blocked, active: options.active }[label] : [];

        return jsonResponse({
            data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: nodes ?? [] } },
        });
    }

    if (query.includes('... on PullRequest { id body mergedAt }')) {
        const ids = Array.isArray(variables.ids) ? variables.ids.map(String) : [];
        const prs = Object.values(repoIssues)
            .flat()
            .flatMap((c) => c?.closedByPullRequestsReferences?.nodes ?? []);
        const nodes = ids
            .map((id) => prs.find((pr) => (pr.id ?? pr.url) === id))
            .map((pr) => (pr ? { id: pr.id ?? pr.url, body: pr.body, mergedAt: pr.mergedAt ?? null } : null));

        return jsonResponse({ data: { nodes } });
    }

    if (query.includes('repository(owner:') && query.includes('issues(')) {
        const light = !query.includes('subIssues(');
        const state = light ? 'CLOSED' : 'OPEN';
        const since = typeof variables.since === 'string' ? variables.since : undefined;
        const owner = typeof variables.owner === 'string' ? variables.owner : '';
        const name = typeof variables.name === 'string' ? variables.name : '';
        const issues = repoIssues[`${owner}/${name}`] ?? [];
        const nodes = issues
            .filter((issue) => issue.state === state && (!since || (issue.updatedAt ?? '') >= since))
            .map((issue) => (light ? lightIssue(issue, repoIssues) : readIssueNode(issue)));

        return jsonResponse({
            data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } },
        });
    }

    if (query.includes('repository(owner:') && query.includes('pullRequests(states: [OPEN], headRefName:')) {
        const branch = typeof variables.branch === 'string' ? variables.branch : '';
        const url = options.branches?.[branch];

        return jsonResponse({
            data: { repository: { pullRequests: { nodes: url ? [{ headRefName: branch, url }] : [] } } },
        });
    }

    if (query.includes('repository(owner:') && query.includes('pullRequest(number:') && query.includes('state')) {
        const owner = typeof variables.owner === 'string' ? variables.owner : '';
        const name = typeof variables.name === 'string' ? variables.name : '';
        const number = typeof variables.number === 'number' ? variables.number : Number(variables.number);
        const prUrl = `https://github.com/${owner}/${name}/pull/${number}`;

        return jsonResponse({ data: { repository: { pullRequest: { state: options.prs?.[prUrl] ?? 'OPEN' } } } });
    }

    if (query.includes('repository(owner:') && query.includes('issue(number:')) {
        if (query.includes('assignees')) {
            const owner = typeof variables.owner === 'string' ? variables.owner : '';
            const name = typeof variables.name === 'string' ? variables.name : '';
            const number = typeof variables.number === 'number' ? variables.number : Number(variables.number);
            const ticket = `${owner}/${name}#${number}`;
            const obs = options.ticketObservations?.[ticket] ?? { state: 'OPEN', assignees: [] };

            return jsonResponse({
                data: {
                    repository: {
                        issue: {
                            state: obs.state,
                            assignees: { nodes: obs.assignees },
                        },
                    },
                },
            });
        }

        return jsonResponse({ data: { repository: { issue: null } } });
    }

    if (query.includes('nodes(ids:') && query.includes('subIssues(')) {
        const ids = Array.isArray(variables.ids) ? variables.ids.map(String) : [];
        const issues = Object.values(repoIssues).flat();

        return jsonResponse({
            data: {
                nodes: ids
                    .map((id) => issues.find((issue) => issue.id === id))
                    .map((issue) => (issue ? readIssueNode(issue) : null)),
            },
        });
    }

    if (query.includes('node(id:')) {
        const id = typeof variables.id === 'string' ? variables.id : '';

        return jsonResponse({ data: { node: options.details?.[id] ?? null } });
    }

    if (query.includes('nodes(ids:')) {
        const ids = Array.isArray(variables.ids) ? variables.ids.map(String) : [];
        const contents = Object.values(repoIssues).flat();
        const nodes = ids
            .map((id) => contents.find((c) => c?.id === id))
            .map((c) => (c ? { id: c.id, body: c.body ?? '' } : null));

        return jsonResponse({ data: { nodes } });
    }

    return new Response(`Unexpected fake GraphQL query: ${query}`, { status: 400 });
}

const realFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

    if (!url.startsWith('https://api.github.com/')) return realFetch(input, init);

    const stateFile = process.env.FAKE_GH_STATE;

    if (!stateFile) throw new Error(`Offline test blocked GitHub API request to ${url}`);

    const method = (init?.method ?? 'GET').toUpperCase();

    if (url === 'https://api.github.com/graphql' && method === 'POST') {
        return handleGraphql(stateFile, init);
    }

    const rawBody = typeof init?.body === 'string' ? init.body : undefined;

    appendFileSync(
        stateFile + '.http',
        JSON.stringify([`http-${method.toLowerCase()}`, url, ...(rawBody !== undefined ? [rawBody] : [])]) + '\n',
    );

    const options = JSON.parse(readFileSync(stateFile, 'utf8')) as FakeGhState;
    const parsedUrl = new URL(url);
    const pathname = parsedUrl.pathname;

    if (method !== 'GET') {
        const persist = (repoIssues?: Record<string, FakeIssue[]>) => {
            if (repoIssues) {
                options.repoIssues = repoIssues;
                delete options.items;
            }

            writeFileSync(stateFile, JSON.stringify(options));
        };
        const payload = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

        const ticketLabelsMatch = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/labels(?:\/([^/]+))?$/.exec(pathname);

        if (ticketLabelsMatch && (method === 'POST' || method === 'DELETE')) {
            if (options.fail === 'ticket-labels')
                return jsonResponse({ message: 'Resource not accessible by integration' }, 403);

            const repoIssues = loadRepoIssues(options);
            const content = (repoIssues[ticketLabelsMatch[1]!] ?? []).find(
                (c) => c.number === Number(ticketLabelsMatch[2]),
            );

            if (content) {
                const added = method === 'POST' && Array.isArray(payload.labels) ? (payload.labels as string[]) : [];
                const removed = ticketLabelsMatch[3] ? decodeURIComponent(ticketLabelsMatch[3]) : null;
                const existing = content.labels?.nodes ?? [];

                content.labels = {
                    nodes: [...existing.filter((l) => l.name !== removed), ...added.map((name) => ({ name }))],
                };
                persist(repoIssues);
            }

            return method === 'DELETE' ? new Response(null, { status: 204 }) : jsonResponse([]);
        }

        const issuesPostMatch = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(pathname);

        if (issuesPostMatch && method === 'POST') {
            const repo = issuesPostMatch[1]!;

            return jsonResponse(
                {
                    number: 900001,
                    node_id: 'I_900001',
                    html_url: `https://github.com/${repo}/issues/900001`,
                    updated_at: '2026-10-21T10:00:00Z',
                },
                201,
            );
        }

        const issueCommentsPostMatch = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(pathname);

        if (issueCommentsPostMatch && method === 'POST') {
            if (options.fail === 'pr-close')
                return jsonResponse({ message: 'Resource not accessible by integration' }, 403);

            return jsonResponse({ id: 1, body: typeof payload.body === 'string' ? payload.body : '' }, 201);
        }

        const issuePatchMatch = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(pathname);

        if (issuePatchMatch && method === 'PATCH') {
            if (options.fail === 'ticket-type')
                return jsonResponse({ message: 'Resource not accessible by integration' }, 403);

            if (options.fail === 'abandon' && payload.state === 'closed')
                return jsonResponse({ message: 'Must have write access to Repository.' }, 403);

            if (options.fail === 'body' && typeof payload.body === 'string')
                return jsonResponse({ message: 'Resource not accessible by integration' }, 403);

            const repoIssues = loadRepoIssues(options);
            const content = (repoIssues[issuePatchMatch[1]!] ?? []).find(
                (c) => c.number === Number(issuePatchMatch[2]),
            );

            if (content) {
                if (typeof payload.type === 'string') content.issueType = { name: payload.type };

                if (typeof payload.body === 'string') {
                    const detailsNode = options.details?.[content.id] as { body?: string } | undefined;

                    if (detailsNode) detailsNode.body = payload.body;
                    else content.body = payload.body;
                }

                if (typeof payload.title === 'string') content.title = payload.title;

                if (typeof payload.state === 'string') content.state = payload.state.toUpperCase();

                persist(repoIssues);
            }

            return jsonResponse({
                number: Number(issuePatchMatch[2]),
                labels: content?.labels?.nodes ?? [],
                type: content?.issueType ?? null,
            });
        }

        const pullPatchMatch = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(pathname);

        if (pullPatchMatch && method === 'PATCH') {
            if (payload.state === 'closed' && options.fail === 'pr-close')
                return jsonResponse({ message: 'Resource not accessible by integration' }, 403);

            if (payload.state === 'open' && options.fail === 'pr-reopen')
                return jsonResponse({ message: 'Resource not accessible by integration' }, 403);

            if (typeof payload.body === 'string' && options.prEditHold) {
                await new Promise<void>((resolve) => {
                    const ready = () => {
                        if (existsSync(options.prEditHold!)) {
                            watcher.close();
                            resolve();
                        }
                    };
                    const watcher = watch(dirname(options.prEditHold!), ready);

                    ready();
                });
            }

            if (typeof payload.body === 'string' && options.fail === 'pr-edit')
                return jsonResponse({ message: 'Bad Gateway' }, 502);

            const prUrl = `https://github.com/${pullPatchMatch[1]!}/pull/${pullPatchMatch[2]!}`;

            if (payload.state === 'closed' || payload.state === 'open') {
                options.prs = { ...options.prs, [prUrl]: payload.state === 'closed' ? 'CLOSED' : 'OPEN' };
            }

            const repoIssues = loadRepoIssues(options);

            if (typeof payload.body === 'string') {
                const body = payload.body;

                for (const item of Object.values(repoIssues).flat()) {
                    for (const pr of item.closedByPullRequestsReferences?.nodes ?? []) {
                        if (pr.url === prUrl) pr.body = body;
                    }
                }

                if (options.liveBodies?.[prUrl] !== undefined) options.liveBodies[prUrl] = body;
            }

            persist(repoIssues);

            return jsonResponse({ url: prUrl, ...(typeof payload.body === 'string' && { body: payload.body }) });
        }

        const repoLabelsPostMatch = /^\/repos\/([^/]+\/[^/]+)\/labels$/.exec(pathname);

        if (repoLabelsPostMatch && method === 'POST') {
            if (options.vocabulary?.failCreate) return jsonResponse({ message: 'Label creation refused' }, 403);

            const name = typeof payload.name === 'string' ? payload.name : '';

            if (options.vocabulary) {
                options.vocabulary.labels ??= [];
                options.vocabulary.labels.push(name);
            } else {
                options.repoLabels ??= {};
                options.repoLabels[repoLabelsPostMatch[1]!] ??= [];
                options.repoLabels[repoLabelsPostMatch[1]!]!.push(name);
            }

            persist();

            return jsonResponse({ name }, 201);
        }

        const repoLabelWriteMatch = /^\/repos\/([^/]+\/[^/]+)\/labels\/([^/]+)$/.exec(pathname);

        if (repoLabelWriteMatch && (method === 'PATCH' || method === 'DELETE')) {
            const labels = options.vocabulary
                ? (options.vocabulary.labels ??= [])
                : (options.repoLabels?.[repoLabelWriteMatch[1]!] ?? []);
            const target = decodeURIComponent(repoLabelWriteMatch[2]!);
            const at = labels.indexOf(target);
            const nextName = method === 'PATCH' && typeof payload.new_name === 'string' ? payload.new_name : null;

            if (at >= 0) labels.splice(at, 1, ...(nextName ? [nextName] : []));

            persist();

            return nextName ? jsonResponse({ name: nextName }) : new Response(null, { status: 204 });
        }

        const refDeleteMatch = /^\/repos\/([^/]+\/[^/]+)\/git\/refs\/heads\/(.+)$/.exec(pathname);

        if (refDeleteMatch && method === 'DELETE') {
            const branch = decodeURIComponent(refDeleteMatch[2]!);

            if (options.branches && branch in options.branches) {
                delete options.branches[branch];
                persist();
            }

            return new Response(null, { status: 204 });
        }

        return jsonResponse({ message: `Unexpected ${method} ${pathname}` }, 404);
    }

    if (pathname === '/rate_limit') {
        const remaining = options.remaining ?? 5000;

        return jsonResponse({
            resources: {
                core: { limit: 5000, remaining, reset: 1 },
                graphql: { limit: 5000, remaining, reset: 1 },
            },
        });
    }

    const issueMatch = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(pathname);

    if (issueMatch) {
        const repoIssues = loadRepoIssues(options);
        const issue = (repoIssues[issueMatch[1]!] ?? []).find((item) => item.number === Number(issueMatch[2]));

        if (!issue) return jsonResponse({ message: 'Not Found' }, 404);

        return jsonResponse({
            number: issue.number,
            title: issue.title ?? '',
            html_url: issue.url,
            body: issue.body ?? '',
            labels: issue.labels?.nodes ?? [],
            state: (issue.state ?? 'OPEN').toLowerCase(),
            type: issue.issueType ?? null,
            updated_at: issue.updatedAt ?? '',
        });
    }

    if (pathname === '/search/issues') {
        const q = parsedUrl.searchParams.get('q') ?? '';
        const repoMatch = /repo:(\S+)/.exec(q);
        const words = q
            .replace(/repo:\S+|is:\S+/g, '')
            .trim()
            .toLowerCase()
            .split(/\s+/)
            .filter(Boolean);
        const repoIssues = loadRepoIssues(options);
        const items = (repoMatch ? (repoIssues[repoMatch[1]!] ?? []) : [])
            .filter(
                (item) =>
                    (item.state ?? 'OPEN').toUpperCase() === 'OPEN' &&
                    words.every((w) => (item.title ?? '').toLowerCase().includes(w)),
            )
            .map((item) => ({
                number: item.number,
                title: item.title ?? '',
                html_url: item.url,
                state: 'open',
                repository_url: `https://api.github.com/repos/${repoMatch![1]!}`,
            }));

        return jsonResponse({ items });
    }

    const issuesListMatch = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(pathname);

    if (issuesListMatch && parsedUrl.searchParams.get('state') === 'open') {
        const perPage = Number(parsedUrl.searchParams.get('per_page') ?? 30);
        const page = Number(parsedUrl.searchParams.get('page') ?? 1);
        const repoIssues = loadRepoIssues(options);
        const openIssues = (repoIssues[issuesListMatch[1]!] ?? [])
            .filter((item) => (item.state ?? 'OPEN').toUpperCase() === 'OPEN')
            .map((item) => ({
                number: item.number,
                title: item.title ?? '',
                html_url: item.url,
                state: 'open',
            }));

        return jsonResponse(openIssues.slice((page - 1) * perPage, page * perPage));
    }

    const pullsListMatch = /^\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(pathname);

    if (pullsListMatch && parsedUrl.searchParams.get('state') === 'open') {
        if (parsedUrl.searchParams.has('head')) {
            const head = parsedUrl.searchParams.get('head') ?? '';
            const colon = head.indexOf(':');
            const branch = colon >= 0 ? head.slice(colon + 1) : head;
            const url = options.branches?.[branch];

            return jsonResponse(url ? [{ head: { ref: branch }, html_url: url }] : []);
        }

        const openPrs = Object.entries(options.branches ?? {})
            .filter(([, url]) => Boolean(url))
            .map(([branch, url]) => ({ head: { ref: branch }, html_url: url }));

        return jsonResponse(openPrs);
    }

    const pullMatch = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(pathname);

    if (pullMatch) {
        if (options.prReadDelay) await new Promise((resolve) => setTimeout(resolve, options.prReadDelay));

        const prUrl = `https://github.com/${pullMatch[1]!}/pull/${pullMatch[2]!}`;
        const read = Object.values(loadRepoIssues(options))
            .flat()
            .flatMap((issue) => issue.closedByPullRequestsReferences?.nodes ?? [])
            .find((pr) => pr.url === prUrl);

        return jsonResponse({ url: prUrl, body: options.liveBodies?.[prUrl] ?? read?.body ?? null });
    }

    const refMatch = /^\/repos\/([^/]+\/[^/]+)\/git\/refs?\/heads\/(.+)$/.exec(pathname);

    if (refMatch) {
        const branch = decodeURIComponent(refMatch[2]!);

        if (branch === 'main') return jsonResponse({ object: { sha: 'abc123' } });

        if (options.branches && branch in options.branches) return jsonResponse({ object: { sha: 'def456' } });

        return jsonResponse({ message: 'Not Found' }, 404);
    }

    const treeMatch = /^\/repos\/([^/]+\/[^/]+)\/git\/trees\/([^/]+)$/.exec(pathname);

    if (treeMatch) {
        if (options.fail === 'tree') return jsonResponse({ message: 'Bad Gateway' }, 502);

        return jsonResponse({
            sha: 'tree0',
            truncated: false,
            tree: (options.files ?? []).map((path) => ({
                path,
                mode: '100644',
                type: 'blob',
                sha: `blob-${path}`,
            })),
        });
    }

    const rulesMatch = /^\/repos\/([^/]+\/[^/]+)\/rules\/branches\/(.+)$/.exec(pathname);

    if (rulesMatch) {
        const branch = decodeURIComponent(rulesMatch[2]!);

        return jsonResponse(options.branchRules?.[branch] ?? []);
    }

    const labelMatch = /^\/repos\/([^/]+\/[^/]+)\/labels\/([^/]+)$/.exec(pathname);

    if (labelMatch) {
        const label = decodeURIComponent(labelMatch[2]!);

        if (!(options.repoLabels?.[labelMatch[1]!] ?? []).includes(label))
            return jsonResponse({ message: 'Not Found' }, 404);

        return jsonResponse({ name: label });
    }

    const repoMatch = /^\/repos\/([^/]+\/[^/]+)(?:\/(labels|issue-types|assignees|milestones))?$/.exec(pathname);

    if (repoMatch) {
        if (options.vocabulary?.readFails) return jsonResponse({ message: 'Metadata read refused' }, 403);

        const [, repo, resource] = repoMatch;

        if (!resource) {
            const headers: Record<string, string> = { 'content-type': 'application/json' };

            if (options.oauthScopes !== null) headers['x-oauth-scopes'] = options.oauthScopes ?? 'repo';

            return new Response(
                JSON.stringify({
                    owner: { type: options.vocabulary?.ownerType ?? 'Organization' },
                    default_branch: 'main',
                    permissions: {
                        push: options.canPush !== false,
                        triage: options.canPush !== false,
                    },
                    has_issues: true,
                    private: options.privateRepo === true,
                }),
                { status: 200, headers },
            );
        }

        if (resource === 'labels') {
            const labels = options.vocabulary?.labels ?? options.repoLabels?.[repo!] ?? [];

            return jsonResponse(labels.map((name) => ({ name })));
        }

        if (resource === 'issue-types')
            return jsonResponse((options.vocabulary?.types ?? []).map((name) => ({ name })));

        if (resource === 'assignees')
            return jsonResponse((options.repoAssignees?.[repo!] ?? []).map((login) => ({ login })));

        return jsonResponse(options.repoMilestones?.[repo!] ?? []);
    }

    if (!options.changes) return new Response(null, { status: 304 });

    return new Response(JSON.stringify(options.changes), {
        status: 200,
        headers: {
            'content-type': 'application/json',
            etag: `W/"${options.changes.length}"`,
        },
    });
};

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier.endsWith('/item-execution.ts') && !context.parentURL?.endsWith('/execution-observations.ts'))
            return { url: new URL('./execution-observations.ts', import.meta.url).href, shortCircuit: true };

        if (specifier.endsWith('/execution-capabilities.ts'))
            return { url: new URL('./run-model-observations.ts', import.meta.url).href, shortCircuit: true };

        if (specifier.endsWith('/read-session.ts') && !context.parentURL?.endsWith('/read-session-observations.ts'))
            return { url: new URL('./read-session-observations.ts', import.meta.url).href, shortCircuit: true };

        if (specifier.endsWith('/launch-thread.ts'))
            return { url: new URL('./launch-observations.ts', import.meta.url).href, shortCircuit: true };

        if (specifier.endsWith('/repository-project-discovery.ts')) {
            return { url: new URL('./project-observations.ts', import.meta.url).href, shortCircuit: true };
        }

        return nextResolve(specifier, context);
    },
});
