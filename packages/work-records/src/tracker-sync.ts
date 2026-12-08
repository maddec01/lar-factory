import {
    formatTicketSpec,
    readTicketSpec,
    trackerMarkdownHtml,
    type TicketOptions,
    mapConcurrent,
    STRUCTURE_LABEL,
    trackerKind,
    readTrackerStructure,
    sameRepo,
    ticketUrl,
    trackerReference,
    writeTrackerStructure,
    type Kind,
    type RepositorySetup,
    type TrackerStructure,
} from '@lar-factory/shared';
import { providerCommand } from '@lar-factory/shared/provider-command';
// One durable structural writer. A manifest commits only after every immutable chunk is readable.
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { getDefaultGitHubHttpClient, setDefaultGitHubHttpClient, type GitHubHttpClient } from './github-http.ts';
import { type TrackerSnapshot } from './tracker-cache.ts';
import { validateTrackerSnapshot } from './tracker-snapshot.ts';
import type { WorkRecords } from './work-records.ts';

export interface StructureTicket {
    repository: string;
    number: number;
    body: string;
    version: string;
    title?: string;
    kind?: Kind;
    bodyField?: 'System.Description' | 'Microsoft.VSTS.TCM.ReproSteps';
    editorWrite?: boolean;
    titleEditorWrite?: boolean;
    /** A GitHub Spec read's issue state and assignees, which tell the board what the ticket shows without reading it again. */
    issue?: { state: string; assignees: { login: string }[] };
}
export interface StructureProvider {
    readSpec?: (
        repository: string,
        number: number,
        previous?: Pick<StructureTicket, 'body' | 'title'>,
    ) => Promise<StructureTicket>;
    replaceTitle?: (ticket: StructureTicket, title: string) => Promise<StructureTicket>;
    replaceSpec?: (ticket: StructureTicket, body: string) => Promise<StructureTicket>;
    read: (repository: string, number: number) => Promise<StructureTicket>;
    find(repository: string, identity: string): Promise<StructureTicket[]>;
    create(
        repository: string,
        title: string,
        body: string,
        type?: string,
        areaPath?: string,
        options?: TicketOptions,
    ): Promise<StructureTicket>;
    creationTarget?(repository: string, team: string): Promise<{ type: string; areaPath: string }>;
    comment(ticket: StructureTicket, body: string): Promise<string>;
    readComment(ticket: StructureTicket, id: string): Promise<string>;
    replace(ticket: StructureTicket, body: string): Promise<void>;
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const fail = (error: unknown) => (error instanceof Error ? error.message : String(error));
const httpErrorStatus = (error: unknown): number | null => {
    if (error && typeof error === 'object' && typeof (error as { status?: unknown }).status === 'number')
        return (error as { status: number }).status;

    const match = /^GitHub API [A-Z]+ [^\s]+ failed: HTTP (\d+)(?::|$)/.exec(fail(error));

    return match ? Number(match[1]) : null;
};
const numberOf = (reference: string) => Number(reference.slice(reference.lastIndexOf('#') + 1));
/** A text field of a GitHub or Azure DevOps reply; anything but text reads as empty. */
const textField = (value: unknown): string => (typeof value === 'string' ? value : '');

const repoFromUrl = (url: string, setups: readonly RepositorySetup[], hint?: string) => {
    const reference = trackerReference(url);

    if (!reference) throw Error('The saved structure links to an unsupported issue URL.');

    if (url.includes('github.com')) return { ...reference };

    const repository =
        hint ??
        setups.find((setup) => setup.repo.toLowerCase().startsWith(`${reference.repository.toLowerCase()}/`))?.repo;

    if (!repository || !repository.toLowerCase().startsWith(`${reference.repository.toLowerCase()}/`))
        throw Error('Add the Azure repository before loading its saved structure.');

    return { repository, number: reference.number };
};

const githubCommentPages = new Map<string, { etag?: string; comments: { body: string }[] }>();
let commentCacheGeneration = 0;

export { setDefaultGitHubHttpClient };

/** Clears cached GitHub comment-page ETags and bodies, e.g. after local `gh` auth changes. */
export function clearGithubCommentCache(): void {
    commentCacheGeneration++;
    githubCommentPages.clear();
}

/** Local HTTP/CLI login transport, with Azure safety enforced in providerCommand before execution. */
export function structureProvider(options?: {
    httpClient?: Partial<Pick<GitHubHttpClient, 'get' | 'getPages' | 'getIfChanged' | 'graphql' | 'post' | 'patch'>>;
}): StructureProvider {
    const defaultClient = getDefaultGitHubHttpClient();
    const restGet = <T>(path: string): Promise<T> =>
        options?.httpClient?.get ? options.httpClient.get<T>(path) : defaultClient.get<T>(path);
    const restGetPages = <T>(path: string): Promise<T[]> =>
        options?.httpClient?.getPages ? options.httpClient.getPages<T>(path) : defaultClient.getPages<T>(path);
    const restGetIfChanged = <T>(path: string, etag?: string) =>
        options?.httpClient?.getIfChanged
            ? options.httpClient.getIfChanged<T>(path, etag)
            : defaultClient.getIfChanged<T>(path, etag);
    const graphqlClient: Pick<GitHubHttpClient, 'graphql'> = options?.httpClient?.graphql
        ? { graphql: options.httpClient.graphql.bind(options.httpClient) }
        : defaultClient;
    const github = async (path: string, method: 'POST' | 'PATCH', body?: unknown): Promise<Record<string, unknown>> => {
        const raw =
            method === 'POST'
                ? options?.httpClient?.post
                    ? await options.httpClient.post<Record<string, unknown>>(path, body)
                    : await defaultClient.post<Record<string, unknown>>(path, body)
                : options?.httpClient?.patch
                  ? await options.httpClient.patch<Record<string, unknown>>(path, body)
                  : await defaultClient.patch<Record<string, unknown>>(path, body);

        if (!raw || typeof raw !== 'object') throw new Error('GitHub returned an unreadable response.');

        return raw;
    };
    const pageCache = githubCommentPages;
    const commentPage = async (path: string): Promise<{ body: string }[]> => {
        const cacheKey = `${process.env.GH_PATH ?? 'gh'}:${path}`;
        const generation = commentCacheGeneration;
        const cached = pageCache.get(cacheKey);
        const answer = await restGetIfChanged<{ body: string }[]>(path, cached?.etag);

        if (!answer) {
            if (cached) return cached.comments;

            throw new Error(`GitHub API GET ${path} returned HTTP 304 without a cached response.`);
        }

        if (generation === commentCacheGeneration) {
            pageCache.set(cacheKey, { etag: answer.etag, comments: answer.body });
        }

        return answer.body;
    };
    const latestMetadata = async (repository: string, number: number, count: number, original: string) => {
        const ownUrl = ticketUrl(repository, number);
        const managed: TrackerStructure[] = [];

        for (let page = Math.max(1, Math.ceil(count / 100)); page >= 1; page--) {
            const comments = await commentPage(
                `repos/${repository}/issues/${number}/comments?per_page=100&page=${page}`,
            );

            for (const comment of [...comments].reverse()) {
                if (!comment.body.trimStart().startsWith('<!-- lar-factory:structure')) continue;

                const metadata = readTrackerStructure(comment.body);

                if (!metadata) continue;

                managed.push(metadata);

                const latest = managed[0]!;

                if (managed.length > 1) {
                    const before = metadata.snapshot;
                    const after = latest.snapshot;

                    if (
                        after &&
                        after.root === ownUrl &&
                        before &&
                        before.root === ownUrl &&
                        after.digest !== before.digest &&
                        after.previous !== before.digest
                    )
                        throw Error(
                            'This concept has concurrent tracker versions. Both versions were kept; resolve the structural conflict before continuing.',
                        );

                    return latest;
                }

                if (!latest.snapshot || latest.snapshot.root !== ownUrl) return latest;
            }
        }

        const latest = managed[0];
        const before = readTrackerStructure(original)?.snapshot;

        if (
            latest?.snapshot &&
            latest.snapshot.root === ownUrl &&
            before &&
            before.root === ownUrl &&
            latest.snapshot.digest !== before.digest &&
            latest.snapshot.previous !== before.digest
        )
            throw Error('This concept has concurrent tracker versions. Both versions were kept.');

        return latest;
    };
    const labelRepos = new Set<string>();
    const markStructural = async (repository: string, number: number) => {
        if (!labelRepos.has(repository)) {
            try {
                await restGet<Record<string, unknown>>(`repos/${repository}/labels/${STRUCTURE_LABEL}`);
            } catch (error) {
                if (httpErrorStatus(error) !== 404) throw error;

                try {
                    await github(`repos/${repository}/labels`, 'POST', {
                        name: STRUCTURE_LABEL,
                        color: '6F42C1',
                        description: 'Concept and cross-repository relationships',
                    });
                } catch (createError) {
                    if (httpErrorStatus(createError) !== 422) throw createError;
                }
            }

            labelRepos.add(repository);
        }

        await github(`repos/${repository}/issues/${number}/labels`, 'POST', { labels: [STRUCTURE_LABEL] });
    };
    const azure = async (
        repository: string,
        resource: string,
        route: string[] = [],
        body?: unknown,
        method = body === undefined ? 'GET' : 'POST',
    ) => {
        const [org, project] = repository.split('/');
        let folder: string | undefined;

        try {
            const flags = [
                'devops',
                'invoke',
                '--area',
                'wit',
                '--resource',
                resource,
                '--organization',
                `https://dev.azure.com/${org}`,
                '--route-parameters',
                `project=${decodeURIComponent(project!)}`,
                ...route,
                '--http-method',
                method,
                '--api-version',
                resource === 'comments' ? '7.1-preview.4' : '7.1',
                '--output',
                'json',
            ];

            if (resource === 'comments' && method === 'POST') flags.push('--query-parameters', 'format=markdown');

            if (body !== undefined) {
                folder = await mkdtemp(join(tmpdir(), 'factory-structure-'));

                const file = join(folder, 'body.json');

                await writeFile(file, JSON.stringify(body), { mode: 0o600 });
                flags.push('--in-file', file);

                if (resource === 'workitems') flags.push('--media-type', 'application/json-patch+json');
            }

            return JSON.parse(await providerCommand('az', flags)) as Record<string, unknown>;
        } finally {
            if (folder) await rm(folder, { recursive: true, force: true });
        }
    };
    const asTicket = (repository: string, raw: Record<string, unknown>, spec = false): StructureTicket => {
        const azure = repository.split('/').length !== 2;

        return {
            repository,
            number: Number(raw[azure ? 'id' : 'number']),
            body: azure
                ? textField(
                      (raw.fields as Record<string, unknown>)[
                          spec &&
                          String((raw.fields as Record<string, unknown>)['System.WorkItemType']).toLowerCase() === 'bug'
                              ? 'Microsoft.VSTS.TCM.ReproSteps'
                              : 'System.Description'
                      ],
                  )
                : textField(raw.body),
            ...(azure
                ? {
                      bodyField:
                          spec &&
                          String((raw.fields as Record<string, unknown>)['System.WorkItemType']).toLowerCase() === 'bug'
                              ? ('Microsoft.VSTS.TCM.ReproSteps' as const)
                              : ('System.Description' as const),
                  }
                : {}),
            title: azure ? textField((raw.fields as Record<string, unknown>)['System.Title']) : textField(raw.title),
            kind: azure
                ? trackerKind([], textField((raw.fields as Record<string, unknown>)['System.WorkItemType']))
                : trackerKind(
                      ((raw.labels as { name: string }[]) ?? []).map((label) => label.name),
                      String((raw.type as { name?: string } | undefined)?.name ?? ''),
                  ),
            version: String(raw[azure ? 'rev' : 'updated_at']),
        };
    };
    const read = async (repository: string, number: number) => {
        if (repository.split('/').length === 2) {
            const raw = await restGet<Record<string, unknown>>(`repos/${repository}/issues/${number}`);
            const ticket = asTicket(repository, raw);

            if ((raw.labels as { name: string }[] | undefined)?.some((label) => label.name === STRUCTURE_LABEL)) {
                const metadata = await latestMetadata(repository, number, Number(raw.comments ?? 0), ticket.body);

                if (metadata) {
                    ticket.body = writeTrackerStructure(ticket.body, metadata);
                    ticket.kind = metadata.kind;
                }
            }

            return ticket;
        }

        // invoke's workitems discovery route selects {type}, so numeric reads use the unambiguous batch resource.
        const batch = await azure(repository, 'workitemsbatch', [], {
            ids: [number],
            $expand: 'None',
            errorPolicy: 'Fail',
        });
        const raw = (batch.value as Record<string, unknown>[])[0];

        if (!raw) throw Error('Azure did not return the saved work item.');

        return asTicket(repository, raw);
    };
    const readSpec = async (
        repository: string,
        number: number,
        previous?: Pick<StructureTicket, 'body' | 'title'>,
    ): Promise<StructureTicket> => {
        if (repository.split('/').length !== 2) {
            const batch = await azure(repository, 'workitemsbatch', [], {
                ids: [number],
                $expand: 'None',
                errorPolicy: 'Fail',
            });
            const raw = (batch.value as Record<string, unknown>[])[0];

            if (!raw) throw Error('Azure did not return the saved work item.');

            return asTicket(repository, raw, true);
        }

        // Read the issue's own body, never the structure metadata projected from comments.
        // The HTTP client pins api.github.com so issue, GraphQL edit-history, and permission reads stay on one host.
        const raw = await restGet<Record<string, unknown>>(`repos/${repository}/issues/${number}`);
        const ticket: StructureTicket = {
            ...asTicket(repository, raw),
            issue: { state: String(raw.state), assignees: (raw.assignees as { login: string }[] | undefined) ?? [] },
        };

        if (previous && ticket.body === previous.body && ticket.title === previous.title) return ticket;

        try {
            const [owner, name] = repository.split('/');
            const result = await graphqlClient.graphql<{
                data?: {
                    repository?: {
                        issue?: {
                            body: string;
                            title: string;
                            editor?: { login: string };
                            timelineItems: { nodes: { actor?: { login: string } }[] };
                        };
                    };
                };
            }>(
                `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){body title editor{login} timelineItems(last:1,itemTypes:[RENAMED_TITLE_EVENT]){nodes{... on RenamedTitleEvent{actor{login}}}}}}}`,
                { owner: owner!, name: name!, number },
            );
            const issue = result.data?.repository?.issue;
            const permissions = new Map<string, Promise<boolean | undefined>>();
            const readPermission = async (login: string) => {
                try {
                    const raw = await restGet<Record<string, unknown>>(
                        `repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`,
                    );

                    return ['admin', 'maintain', 'write'].includes(String(raw.permission));
                } catch {
                    return undefined;
                }
            };
            const canWrite = (login?: string) => {
                if (!login) return Promise.resolve(undefined);

                let permission = permissions.get(login);

                if (!permission) {
                    permission = readPermission(login);
                    permissions.set(login, permission);
                }

                return permission;
            };

            // A history read racing a body/title read cannot attest to the earlier bytes.
            if (issue?.body === ticket.body && issue.title === ticket.title) {
                [ticket.editorWrite, ticket.titleEditorWrite] = await Promise.all([
                    canWrite(issue.editor?.login),
                    canWrite(issue.timelineItems.nodes[0]?.actor?.login),
                ]);
            }
        } catch {
            /* Missing edit history is unknown provenance, so the sync holds the edit. */
        }

        return ticket;
    };
    const patchAzure = async (ticket: StructureTicket, body: string, field = 'System.Description') => {
        const [org, project] = ticket.repository.split('/');
        const folder = await mkdtemp(join(tmpdir(), 'factory-spec-patch-'));

        try {
            const file = join(folder, 'patch.json');

            await writeFile(
                file,
                JSON.stringify([
                    { op: 'test', path: '/rev', value: Number(ticket.version) },
                    { op: 'add', path: `/fields/${field}`, value: body },
                ]),
                { mode: 0o600 },
            );

            return asTicket(
                ticket.repository,
                JSON.parse(
                    await providerCommand('az', [
                        'rest',
                        '--method',
                        'patch',
                        '--resource',
                        '499b84ac-1321-427f-aa17-267ca6975798',
                        '--url',
                        `https://dev.azure.com/${org}/${encodeURIComponent(decodeURIComponent(project!))}/_apis/wit/workitems/${ticket.number}?api-version=7.1`,
                        '--headers',
                        'Content-Type=application/json-patch+json',
                        '--body',
                        `@${file}`,
                        '--output',
                        'json',
                    ]),
                ),
                field === 'Microsoft.VSTS.TCM.ReproSteps',
            );
        } finally {
            await rm(folder, { recursive: true, force: true });
        }
    };

    return {
        readSpec,
        replaceTitle: async (ticket, title) => {
            const fresh = await readSpec(ticket.repository, ticket.number, ticket);

            if (
                fresh.title !== ticket.title ||
                (ticket.repository.split('/').length !== 2 && fresh.version !== ticket.version)
            )
                throw Error('The ticket changed before the title write. Retry to read its latest title.');

            return ticket.repository.split('/').length === 2
                ? asTicket(
                      ticket.repository,
                      await github(`repos/${ticket.repository}/issues/${ticket.number}`, 'PATCH', { title }),
                  )
                : patchAzure(fresh, title, 'System.Title');
        },
        replaceSpec: async (ticket, body) => {
            const fresh = await readSpec(ticket.repository, ticket.number, ticket);

            if (
                fresh.body !== ticket.body ||
                fresh.title !== ticket.title ||
                (ticket.repository.split('/').length !== 2 && fresh.version !== ticket.version)
            )
                throw Error('The ticket changed before the Spec write. Retry to read its latest text.');

            // GitHub has no conditional body PATCH; the small remaining read/write window is unavoidable.
            return ticket.repository.split('/').length === 2
                ? asTicket(
                      ticket.repository,
                      await github(`repos/${ticket.repository}/issues/${ticket.number}`, 'PATCH', { body }),
                  )
                : patchAzure(ticket, body, ticket.bodyField);
        },
        read,
        find: async (repository, identity) => {
            if (repository.split('/').length === 2) {
                const pages = await restGetPages<Record<string, unknown>[]>(
                    `repos/${repository}/issues?state=all&per_page=100`,
                );

                return pages
                    .flat()
                    .filter((raw) => !raw.pull_request && textField(raw.body).includes(`"identity":"${identity}"`))
                    .map((raw) => asTicket(repository, raw));
            }

            // A lost Azure create never triggers another create automatically. Query recent descriptions by durable identity.
            const project = decodeURIComponent(repository.split('/')[1]!);
            const raw = await azure(repository, 'wiql', [], {
                query: `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '${project.replaceAll("'", "''")}' AND ([System.Description] CONTAINS '${identity.replaceAll("'", "''")}' OR [Microsoft.VSTS.TCM.ReproSteps] CONTAINS '${identity.replaceAll("'", "''")}')`,
            });

            return mapConcurrent((raw.workItems as { id: number }[]) ?? [], async (item) => {
                const ticket = await readSpec(repository, item.id);

                return ticket.body.includes(identity) ? ticket : read(repository, item.id);
            });
        },
        creationTarget: async (repository, team) => {
            const [org, project] = repository.split('/');
            const invoke = async (resource: string) =>
                JSON.parse(
                    await providerCommand('az', [
                        'devops',
                        'invoke',
                        '--area',
                        'work',
                        '--resource',
                        resource,
                        '--organization',
                        `https://dev.azure.com/${org}`,
                        '--route-parameters',
                        `project=${decodeURIComponent(project!)}`,
                        `team=${team}`,
                        '--http-method',
                        'GET',
                        '--api-version',
                        '7.1',
                        '--output',
                        'json',
                    ]),
                );
            const [backlog, fields] = await Promise.all([invoke('backlogconfiguration'), invoke('teamfieldvalues')]);
            const type = backlog.requirementBacklog?.workItemTypes?.[0]?.name;

            if (typeof type !== 'string' || typeof fields.defaultValue !== 'string')
                throw Error('The Azure team has no readable issue type or default area. Check its list source.');

            return { type, areaPath: fields.defaultValue };
        },
        create: async (repository, title, body, type, areaPath, options = {}) => {
            if (repository.split('/').length !== 2 && !type)
                throw Error('The Azure team has no verified issue type for concept parts.');

            const parsed = readTicketSpec(body.replace(/\s*<!-- lar-factory:create [^\n]*? -->\s*$/, ''));
            const marker = /<!-- lar-factory:create [^\n]*? -->/.exec(body)?.[0];
            const html = parsed.marked
                ? formatTicketSpec(parsed.spec, parsed.original ?? '', { format: 'html' }) +
                  (marker ? `\n${marker}` : '')
                : trackerMarkdownHtml(body);
            const raw =
                repository.split('/').length === 2
                    ? await github(`repos/${repository}/issues`, 'POST', {
                          title,
                          body,
                          ...(type ? { type } : {}),
                          ...(options.labels?.length ? { labels: options.labels } : {}),
                          ...(options.assignee ? { assignees: [options.assignee] } : {}),
                          ...(options.milestone ? { milestone: Number(options.milestone) } : {}),
                      })
                    : await azure(
                          repository,
                          'workitems',
                          [`type=${type}`],
                          [
                              { op: 'add', path: '/fields/System.Title', value: title },
                              {
                                  op: 'add',
                                  path:
                                      type?.toLowerCase() === 'bug'
                                          ? '/fields/Microsoft.VSTS.TCM.ReproSteps'
                                          : '/fields/System.Description',
                                  value: html,
                              },
                              ...(options.labels?.length
                                  ? [{ op: 'add', path: '/fields/System.Tags', value: options.labels.join('; ') }]
                                  : []),
                              ...(options.assignee
                                  ? [{ op: 'add', path: '/fields/System.AssignedTo', value: options.assignee }]
                                  : []),
                              ...(options.iteration
                                  ? [{ op: 'add', path: '/fields/System.IterationPath', value: options.iteration }]
                                  : []),
                              ...(areaPath ? [{ op: 'add', path: '/fields/System.AreaPath', value: areaPath }] : []),
                          ],
                      );

            return asTicket(repository, raw, true);
        },
        comment: async (ticket, body) => {
            const raw =
                ticket.repository.split('/').length === 2
                    ? await github(`repos/${ticket.repository}/issues/${ticket.number}/comments`, 'POST', { body })
                    : await azure(ticket.repository, 'comments', [`workItemId=${ticket.number}`], { text: body });

            return String(raw.id);
        },
        readComment: async (ticket, id) => {
            const raw =
                ticket.repository.split('/').length === 2
                    ? await restGet<Record<string, unknown>>(`repos/${ticket.repository}/issues/comments/${id}`)
                    : await azure(ticket.repository, 'comments', [`workItemId=${ticket.number}`, `commentId=${id}`]);

            return textField(raw[ticket.repository.split('/').length === 2 ? 'body' : 'text']);
        },
        replace: async (ticket, body) => {
            const fresh = await read(ticket.repository, ticket.number);

            if (ticket.repository.split('/').length === 2) {
                if (
                    JSON.stringify(readTrackerStructure(fresh.body)) !==
                    JSON.stringify(readTrackerStructure(ticket.body))
                )
                    throw Error('The issue structure changed while saving. The pending save will recheck it.');

                const metadata = readTrackerStructure(body);

                if (!metadata) throw Error('The structural update has no metadata.');

                await markStructural(ticket.repository, ticket.number);
                // Structure uses comments to preserve authored bytes. replaceSpec separately writes gated text with Original.
                await github(`repos/${ticket.repository}/issues/${ticket.number}/comments`, 'POST', {
                    body: writeTrackerStructure('', metadata).trim(),
                });
            } else {
                if (fresh.version !== ticket.version || fresh.body !== ticket.body)
                    throw Error('The issue changed while saving its structure. The pending save will recheck it.');

                await patchAzure(ticket, body);
            }
        },
    };
}

export async function readStructureSnapshot(
    ticket: StructureTicket,
    metadata: TrackerStructure,
    provider: StructureProvider,
    setups: readonly RepositorySetup[],
): Promise<{ snapshot: TrackerSnapshot; digest: string }> {
    if (!metadata.snapshot) throw Error('This issue has no saved concept structure yet.');

    const rootRef = repoFromUrl(metadata.snapshot.root, setups, metadata.snapshot.repository);

    if (!setups.some((setup) => sameRepo(setup.repo, rootRef.repository)))
        throw Error(`Add ${rootRef.repository} before loading this saved structure.`);

    const root =
        rootRef.repository === ticket.repository && rootRef.number === ticket.number
            ? ticket
            : await provider.read(rootRef.repository, rootRef.number);
    const manifest = readTrackerStructure(root.body)?.snapshot;

    if (!manifest || manifest.root !== ticketUrl(root.repository, root.number))
        throw Error('The concept has no committed structure manifest.');

    if (!manifest.chunks.length) throw Error('The saved concept structure has no chunks.');

    const chunks = await mapConcurrent(manifest.chunks, async ({ id, digest }, index) => {
        const body = await provider.readComment(root, id);
        const match = /^<!-- lar-factory:chunk ([a-f0-9-]{36}) (\d+)\n([A-Za-z0-9+/=]+)\n-->$/.exec(body);

        if (!match || match[1] !== manifest.generation || Number(match[2]) !== index || sha(match[3]!) !== digest)
            throw Error('A saved concept structure chunk is missing or changed.');

        return match[3]!;
    });
    const text = gunzipSync(Buffer.from(chunks.join(''), 'base64'), { maxOutputLength: 16 * 1024 * 1024 }).toString(
        'utf8',
    );

    if (sha(text) !== manifest.digest) throw Error('The saved concept structure checksum does not match.');

    const snapshot = validateTrackerSnapshot(JSON.parse(text));

    for (const node of snapshot.nodes)
        if (!setups.some((setup) => sameRepo(setup.repo, node.repository)))
            throw Error(`Add ${node.repository} before loading this saved structure.`);

    const rootNode = snapshot.nodes.find((node) => node.key === snapshot.root)!;

    if (rootNode.repository !== root.repository || !rootNode.ticket || numberOf(rootNode.ticket) !== root.number)
        throw Error('The saved structure root does not match its manifest.');

    if (
        !snapshot.nodes.some(
            (node) =>
                sameRepo(node.repository, ticket.repository) && node.ticket && numberOf(node.ticket) === ticket.number,
        )
    )
        throw Error('The saved structure does not contain this issue.');

    return { snapshot, digest: manifest.digest };
}

export interface StructureSyncOptions {
    provider?: StructureProvider;
    setups?: RepositorySetup[];
    dir?: string;
    workId?: string;
    confirmedMissingIssue?: string;
}
/** Structural publication is suspended. Keep all journals intact for recovery. */
export function syncStructures(_records: WorkRecords, _options: StructureSyncOptions = {}): Promise<void> {
    return Promise.resolve();
}
