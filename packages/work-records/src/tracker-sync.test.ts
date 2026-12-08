import {
    readTrackerStructure,
    writeTrackerStructure,
    type TrackerStructure,
    type RepositorySetup,
} from '@lar-factory/shared';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vite-plus/test';

import { trackerDigest } from './tracker-cache.ts';
import {
    clearGithubCommentCache,
    readStructureSnapshot,
    structureProvider,
    type StructureProvider,
    type StructureTicket,
} from './tracker-sync.ts';
import { openWorkRecords, type WorkRecords } from './work-records.ts';

const handles: { records: WorkRecords; dir: string }[] = [];

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const { records, dir } of handles.splice(0)) {
        records.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

async function cache() {
    const dir = mkdtempSync(join(tmpdir(), 'structure-'));
    const records = await openWorkRecords(join(dir, 'work-records.db'));

    handles.push({ records, dir });

    return records;
}

const settings = (repo: string, structureSync = true): RepositorySetup =>
    ({
        repo,
        structureSync,
        access: {
            'publish-ticket': 'allowed',
            'edit-ticket': 'allowed',
            'comment-ticket': 'allowed',
            'tag-ticket': 'allowed',
        },
        vocabulary: {},
    }) as unknown as RepositorySetup;

function fakeProvider() {
    const issues = new Map<string, StructureTicket>();
    const comments = new Map<string, string>();
    const writes: string[] = [];
    let counter = 100;
    let commentCount = 1000;
    let failComment = 0;
    const key = (repo: string, number: number) => `${repo}#${number}`;
    const put = (repository: string, number: number, body = 'Author text.\n') => {
        issues.set(key(repository, number), { repository, number, body, version: '1' });
    };
    const read = async (repository: string, number: number) => {
        const ticket = issues.get(key(repository, number));

        if (!ticket) throw Error('No issue.');

        return { ...ticket };
    };
    const provider: StructureProvider = {
        read,
        find: async (repo, id) =>
            [...issues.values()].filter(
                (issue) => issue.repository === repo && readTrackerStructure(issue.body)?.identity === id,
            ),
        create: async (repo, title, body) => {
            writes.push(`create ${repo} ${title}`);
            put(repo, ++counter, body);

            return read(repo, counter);
        },
        comment: async (ticket, body) => {
            writes.push('comment');

            if (failComment && --failComment === 0) throw Error('Comment unavailable.');

            const id = String(++commentCount);

            comments.set(id, body);

            return id;
        },
        readComment: async (_ticket, id) => {
            const body = comments.get(id);

            if (!body) throw Error('No comment.');

            return body;
        },
        replace: async (ticket, body) => {
            const current = await read(ticket.repository, ticket.number);

            if (current.version !== ticket.version) throw Error('Issue changed.');

            writes.push(`replace ${key(ticket.repository, ticket.number)}`);
            issues.set(key(ticket.repository, ticket.number), {
                ...ticket,
                body,
                version: String(Number(ticket.version) + 1),
            });
        },
    };

    put('team/relay', 6, 'Relay author text.');

    return {
        provider,
        issues,
        comments,
        writes,
        put,
        failComment: (n: number) => {
            failComment = n;
        },
    };
}

const MAP =
    '## Destination\nWatch anywhere.\n\n## Decisions so far\n- Use a shared contract.\n\n## Fog\n- none\n\n## Domain docs\n- PRIVATE DOMAIN DRAFT\n\n## Map\n```mermaid\nflowchart LR\n A[Server] --> B[Apple]\n```\n';

async function concept(records: WorkRecords) {
    let root = records.create({
        repository: 'team/server',
        title: 'Watch anywhere',
        kind: 'concept',
        ticket: 'team/server#42',
    });

    root = records.setBody(root.workId, root.revision, 'map', MAP);

    let decision = records.create({ repository: 'team/server', title: 'Choose contract', kind: 'decision' });

    decision = records.setParent(decision.workId, decision.revision, root.workId);
    decision = records.setBody(decision.workId, decision.revision, 'decision', 'PRIVATE DECISION');
    decision = records.setBody(decision.workId, decision.revision, 'answer', 'PRIVATE ANSWER');

    let build = records.create({ repository: 'team/apple', title: 'Play media', kind: 'build' });

    build = records.setParent(build.workId, build.revision, root.workId);
    build = records.setBody(build.workId, build.revision, 'brief', 'PRIVATE BRIEF');
    build = records.update(build.workId, build.revision, { status: 'Queued' });

    let slice = records.create({ repository: 'team/apple', title: 'PRIVATE SLICE', kind: 'slice' });

    slice = records.setParent(slice.workId, slice.revision, build.workId);

    const dependency = records.addDependency(root.workId, {
        need: 'Relay contract',
        owner: 'team/relay',
        ticket: 'team/relay#6',
        contract: 'Stream URL',
        evidence: 'Version 1',
    });

    records.addDependencyBlock(dependency.dependencyId, dependency.revision, build.workId);

    return { root, build, decision, slice };
}

test('GitHub structural commits append comments, preserve interleaved author edits, find older managed comments and reject forks', async () => {
    await cache();

    const dir = handles.at(-1)!.dir;
    const state = join(dir, 'github.json');
    const fake = join(dir, 'gh.mjs');

    writeFileSync(
        state,
        JSON.stringify({ body: 'Author original.', labels: [], comments: [], writes: [], next: 100, interleave: true }),
    );
    writeFileSync(
        fake,
        `#!/usr/bin/env node
import {readFileSync,writeFileSync,renameSync} from 'node:fs';
const args=process.argv.slice(2),stateFile=${JSON.stringify(state)},state=JSON.parse(readFileSync(stateFile,'utf8'));
if(args[0]==='auth'&&args[1]==='token'&&args[2]==='--hostname'&&args[3]==='github.com'){state.tokenReads=(state.tokenReads||0)+1;const next=stateFile+'.'+process.pid;writeFileSync(next,JSON.stringify(state));renameSync(next,stateFile);process.stdout.write('fixture-token\\n');process.exit(0);}
throw Error('GitHub REST calls must use GitHubHttpClient, not gh api: '+JSON.stringify(args));
`,
        { mode: 0o755 },
    );
    vi.stubEnv('GH_PATH', fake);
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');

    const commentRequests: { url: string; ifNoneMatch?: string }[] = [];

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();

        if (url.origin !== 'https://api.github.com') throw Error(`Unexpected fetch ${url.href}`);

        const current = JSON.parse(readFileSync(state, 'utf8')) as {
            body: string;
            labels: { name: string }[];
            comments: { id: string; body: string }[];
            writes: { path: string; method: string; payload?: unknown }[];
            next: number;
            interleave: boolean;
        };

        if (method !== 'GET') {
            const payload = typeof init?.body === 'string' ? (JSON.parse(init.body) as { body?: string }) : undefined;

            current.writes.push({ path: url.pathname.slice(1), method, payload });

            if (method === 'PATCH') throw Error('Structural writes must never PATCH authored issue bodies');

            if (url.pathname.endsWith('/issues/1/labels')) {
                current.labels = [{ name: 'linked-work' }];
                writeFileSync(state, JSON.stringify(current));

                return new Response(JSON.stringify(current.labels), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }

            if (url.pathname.endsWith('/issues/1/comments')) {
                if (current.interleave) {
                    current.body = 'Author edited between the structure read and append.';
                    current.interleave = false;
                }

                const id = String(++current.next);

                current.comments.push({ id, body: payload?.body ?? '' });
                writeFileSync(state, JSON.stringify(current));

                return new Response(JSON.stringify({ id }), {
                    status: 201,
                    headers: { 'content-type': 'application/json' },
                });
            }

            throw Error(`Unexpected ${method} fetch ${url.href}`);
        }

        if (url.pathname.endsWith('/labels/linked-work'))
            return new Response(JSON.stringify({ name: 'linked-work' }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });

        if (url.pathname.endsWith('/issues/1'))
            return new Response(
                JSON.stringify({
                    number: 1,
                    html_url: 'https://github.com/team/server/issues/1',
                    body: current.body,
                    labels: current.labels,
                    comments: current.comments.length,
                    updated_at: String(current.comments.length),
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            );

        if (!url.pathname.endsWith('/issues/1/comments')) throw Error(`Unexpected fetch ${url.href}`);

        const page = Number(url.searchParams.get('page') || 1);
        const value = current.comments.slice((page - 1) * 100, page * 100);
        const etag = `"fixture-${current.comments.length}-${page}"`;
        const ifNoneMatch = (init?.headers as Record<string, string> | undefined)?.['If-None-Match'];

        commentRequests.push({ url: url.href, ifNoneMatch });

        if (ifNoneMatch === etag) return new Response(null, { status: 304 });

        return new Response(JSON.stringify(value), {
            status: 200,
            headers: { 'content-type': 'application/json', etag },
        });
    });

    const provider = structureProvider();
    const ticket = await provider.read('team/server', 1);
    const { writeTrackerStructure } = await import('@lar-factory/shared');
    const base = {
        version: 1 as const,
        kind: 'concept' as const,
        identity: '11111111-1111-4111-8111-111111111111',
        repository: 'team/server',
    };

    await provider.replace(ticket, writeTrackerStructure(ticket.body, base));

    let fixture = JSON.parse(readFileSync(state, 'utf8'));

    expect(fixture.body).toBe('Author edited between the structure read and append.');
    expect(fixture.writes.some((write: { method: string }) => write.method === 'PATCH')).toBe(false);
    // More than a page of ordinary discussion must not hide the latest saved structural projection.
    fixture.comments.push(
        ...Array.from({ length: 120 }, (_, index) => ({ id: String(500 + index), body: `Ordinary comment ${index}` })),
    );
    writeFileSync(state, JSON.stringify(fixture));

    const found = await provider.read('team/server', 1);

    expect(readTrackerStructure(found.body)).toMatchObject(base);

    // Repeating an unchanged read sends the cached ETag, reuses cached comments on 304, and reads the gh token once.
    const unchanged = await provider.read('team/server', 1);

    expect(readTrackerStructure(unchanged.body)).toMatchObject(base);
    expect(commentRequests.some((req) => req.ifNoneMatch === '"fixture-121-2"')).toBe(true);
    expect(commentRequests.some((req) => req.ifNoneMatch === '"fixture-121-1"')).toBe(true);
    expect((JSON.parse(readFileSync(state, 'utf8')) as { tokenReads?: number }).tokenReads).toBe(1);

    const manifest = {
        root: 'https://github.com/team/server/issues/1',
        repository: 'team/server',
        generation: '22222222-2222-4222-8222-222222222222',
        digest: 'a'.repeat(64),
        previous: null,
        chunks: [{ id: '4', digest: 'd'.repeat(64) }],
    };

    fixture = JSON.parse(readFileSync(state, 'utf8'));
    fixture.comments.push({ id: '800', body: writeTrackerStructure('', { ...base, snapshot: manifest }).trim() });
    fixture.comments.push({
        id: '801',
        body: writeTrackerStructure('', { ...base, snapshot: { ...manifest, digest: 'b'.repeat(64) } }).trim(),
    });
    writeFileSync(state, JSON.stringify(fixture));
    await expect(provider.read('team/server', 1)).rejects.toThrow('concurrent tracker versions');

    // In-flight comment reads invalidated by clearGithubCommentCache() must not repopulate the cache.
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    let releaseComment!: () => void;
    let commentCalls = 0;
    const seenEtags: (string | undefined)[] = [];
    const racingProvider = structureProvider({
        httpClient: {
            async get<T>() {
                return {
                    number: 2,
                    html_url: 'https://github.com/team/server/issues/2',
                    body: '',
                    labels: [{ name: 'linked-work' }],
                    comments: 1,
                    updated_at: '1',
                } as unknown as T;
            },
            async getIfChanged<T>(_path: string, etag?: string) {
                commentCalls++;
                seenEtags.push(etag);

                if (commentCalls === 1) {
                    const gate = new Promise<void>((resolve) => (releaseComment = resolve));

                    markStarted();
                    await gate;

                    return { etag: '"stale-etag"', body: [] as unknown as T };
                }

                return { etag: '"fresh-etag"', body: [] as unknown as T };
            },
        },
    });
    const inFlight = racingProvider.read('team/server', 2);

    await started;
    clearGithubCommentCache();
    releaseComment();
    await inFlight;
    await racingProvider.read('team/server', 2);
    expect(seenEtags).toEqual([undefined, undefined]);
}, 30_000);

test('untrusted snapshot shape and repository mismatches fail before any context reads or import writes', async () => {
    const { gzipSync } = await import('node:zlib');
    const { createHash } = await import('node:crypto');
    const { writeTrackerStructure } = await import('@lar-factory/shared');
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    const identity = '11111111-1111-4111-8111-111111111111';
    const generation = '22222222-2222-4222-8222-222222222222';
    const valid = {
        version: 1,
        root: identity,
        nodes: [
            {
                key: identity,
                repository: 'team/server',
                ticket: 'team/server#1',
                kind: 'concept',
                title: 'Concept',
                parent: null,
                blockers: [],
            },
        ],
        dependencies: [],
    };

    for (const [payload, message] of [
        [
            { ...valid, nodes: [{ ...valid.nodes[0], ticket: 'unrelated/secret#1' }] },
            'The saved structure has invalid parts or a repository/ticket mismatch.',
        ],
    ] as const) {
        const raw = JSON.stringify(payload);
        const encoded = gzipSync(raw).toString('base64');
        let contextReads = 0;
        const metadata = {
            version: 1 as const,
            kind: 'concept' as const,
            snapshot: {
                root: 'https://github.com/team/server/issues/1',
                repository: 'team/server',
                generation,
                digest: digest(raw),
                chunks: [{ id: '5', digest: digest(encoded) }],
            },
        };
        const ticket = {
            repository: 'team/server',
            number: 1,
            version: '1',
            body: writeTrackerStructure('', metadata),
        };
        const provider = {
            read: async () => {
                contextReads++;
                throw Error('Unexpected authenticated context read');
            },
            readComment: async () => `<!-- lar-factory:chunk ${generation} 0\n${encoded}\n-->`,
        } as unknown as StructureProvider;
        const fresh = await cache();

        await expect(
            readStructureSnapshot(ticket, metadata, provider, [settings('team/server')]).then((saved) => {
                return Promise.all(saved.snapshot.nodes.map((node) => provider.read(node.repository, 1))).then(() =>
                    fresh.trackerRestore(saved.snapshot, saved.digest),
                );
            }),
        ).rejects.toThrow(message);
        expect(contextReads).toBe(0);
        expect(fresh.list({})).toEqual([]);
    }
});

test('a stale failure checkpoint cannot overwrite a later structural outbox entry', async () => {
    const records = await cache();
    const root = records.create({
        repository: 'team/server',
        kind: 'concept',
        title: 'Concept',
        ticket: 'team/server#42',
    });
    const digest = trackerDigest(records.trackerSnapshot(root.workId));

    records.setBody(root.workId, root.revision, 'map', '## Destination\nLater map');
    records.trackerFailed(root.workId, 'An obsolete request failed.', true, digest);
    expect(records.trackerState(root.workId)).toEqual({ state: 'pending' });
    expect(records.trackerCheckpoint(root.workId).error).toBeNull();
});

test('the existing create transport sends GitHub options and Azure Bug HTML with tags, identity, iteration and default area', async () => {
    await cache();

    const dir = handles.at(-1)!.dir;
    const cli = join(dir, 'provider.mjs');

    writeFileSync(
        cli,
        `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const args=process.argv.slice(2), value=flag=>args[args.indexOf(flag)+1];
if(args[0]==='auth' && args[1]==='token') {
 assert.equal(value('--hostname'),'github.com');
 process.stdout.write('create-test-token\\n');
} else if(args[0]==='api') {
 throw new Error('GitHub create must use GitHubHttpClient, not gh api');
} else {
 assert.equal(value('--http-method'),'POST');
 const patch=JSON.parse(readFileSync(value('--in-file'),'utf8'));
 const fields=Object.fromEntries(patch.map(op=>[op.path.slice('/fields/'.length),op.value]));
 assert.equal(fields['System.Title'],'Failure');
 assert.equal(fields['System.Description'],undefined);
 assert.equal(fields['System.Tags'],'backend; triage');
 assert.equal(fields['System.AssignedTo'],'writer@example.test');
 assert.equal(fields['System.IterationPath'],'Project\\\\Sprint');
 assert.equal(fields['System.AreaPath'],'Project\\\\Team');
 assert.match(fields['Microsoft.VSTS.TCM.ReproSteps'],/<h2>Steps<\\/h2>/);
 assert.match(fields['Microsoft.VSTS.TCM.ReproSteps'],/<!-- lar-factory:create/);
 process.stdout.write(JSON.stringify({id:9,rev:1,fields:{...fields,'System.WorkItemType':'Bug'}}));
}
`,
        { mode: 0o755 },
    );
    vi.stubEnv('GH_HOST', 'ghe.example.com');
    vi.stubEnv('GH_PATH', cli);
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('AZ_PATH', cli);
    vi.stubEnv('LAR_FACTORY_AZURE_READ_ONLY', '');
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

        expect(url).toBe('https://api.github.com/repos/example/source/issues');
        expect(init?.method).toBe('POST');

        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;

        expect(body).toEqual({
            title: 'Failure',
            body: '## Steps',
            labels: ['backend'],
            type: 'Bug',
            assignees: ['writer'],
            milestone: 12,
        });

        return new Response(JSON.stringify({ number: 8, title: body.title, body: body.body, updated_at: '1' }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
        });
    });

    const provider = structureProvider();

    expect(
        (
            await provider.create('example/source', 'Failure', '## Steps', 'Bug', undefined, {
                labels: ['backend'],
                assignee: 'writer',
                milestone: '12',
            })
        ).number,
    ).toBe(8);

    const bug = await provider.create(
        'example/Project/source',
        'Failure',
        '## Steps\n\n<!-- lar-factory:create {"identity":"request"} -->',
        'Bug',
        'Project\\Team',
        { labels: ['backend', 'triage'], assignee: 'writer@example.test', iteration: 'Project\\Sprint' },
    );

    expect(bug.body).toContain('<h2>Steps</h2>');
    expect(bug.number).toBe(9);
});

test('legacy upgrade preserves every stored row and repeats without changing pending identities', async () => {
    const records = await cache();
    const { root, decision } = await concept(records);
    const finished = records.create({ repository: 'team/apple', title: 'Completed earlier build', kind: 'build' });

    records.setBody(finished.workId, finished.revision, 'brief', 'Retained finished history');
    records.recordFinished(finished.workId, records.read(finished.workId).revision);
    records.trackerReserveCreation(decision.workId);
    records.trackerFailed(root.workId, 'Retained conflict', true, 'local-digest');

    const { DatabaseSync } = await import('node:sqlite');
    const { MIGRATIONS } = await import('./migrations.ts');
    const { openDatabase } = await import('./database.ts');
    const path = records.trackerDatabasePath();
    const raw = new DatabaseSync(path);

    // Replay only the no-op structural-writer fence (schema 24), never a later schema change.
    const migrations = MIGRATIONS.slice(0, 24);

    raw.exec('PRAGMA user_version = 23');

    const rows = () =>
        raw
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .all()
            .map(({ name }) => [name, raw.prepare(`SELECT * FROM "${String(name).replaceAll('"', '""')}"`).all()]);
    const before = JSON.stringify(rows());

    for (let attempt = 0; attempt < 2; attempt++) {
        const upgraded = await openDatabase(path, { migrations });

        expect(JSON.stringify(rows())).toBe(before);
        upgraded.close();
    }
    raw.close();
});

test('legacy snapshot chunks still recover without structural publication', async () => {
    const { gzipSync } = await import('node:zlib');
    const { createHash } = await import('node:crypto');
    const records = await cache();
    const root = records.create({
        repository: 'team/server',
        title: 'Legacy concept',
        kind: 'concept',
        ticket: 'team/server#42',
    });
    const snapshot = records.trackerSnapshot(root.workId);
    const payload = JSON.stringify(snapshot);
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    const data = gzipSync(payload).toString('base64');
    const fake = fakeProvider();

    fake.put('team/server', 42);
    fake.comments.set('123', `<!-- lar-factory:chunk 11111111-1111-1111-1111-111111111111 0\n${data}\n-->`);

    const ticket = await fake.provider.read('team/server', 42);
    const metadata: TrackerStructure = {
        version: 1,
        kind: 'concept',
        identity: root.workId,
        snapshot: {
            root: 'https://github.com/team/server/issues/42',
            repository: 'team/server',
            generation: '11111111-1111-1111-1111-111111111111',
            digest: digest(payload),
            previous: null,
            chunks: [{ id: '123', digest: digest(data) }],
        },
    };

    ticket.body = writeTrackerStructure('', metadata);

    const recovered = await readStructureSnapshot(ticket, metadata, fake.provider, [settings('team/server')]);

    expect(recovered.snapshot).toEqual(snapshot);
    expect(fake.writes).toEqual([]);
});

test('structureProvider routes find, readComment, and label checks through injected httpClient without gh api reads', async () => {
    const getPaths: string[] = [];
    const pagePaths: string[] = [];
    const provider = structureProvider({
        httpClient: {
            async get<T>(path: string) {
                getPaths.push(path);

                if (path === 'repos/team/server/issues/comments/55') return { body: 'chunk-body' } as T;

                throw new Error(`GitHub API GET ${path} failed: HTTP 500: boom`);
            },
            async getPages<T>(path: string) {
                pagePaths.push(path);

                return [
                    [
                        { number: 1, body: '<!-- {"identity":"id-1"} -->', updated_at: '1' },
                        { number: 2, body: '<!-- {"identity":"id-1"} -->', pull_request: {}, updated_at: '1' },
                    ],
                    [{ number: 3, body: '<!-- {"identity":"id-1"} -->', updated_at: '2' }],
                ] as unknown as T[];
            },
        },
    });

    const matches = await provider.find('team/server', 'id-1');

    expect(matches.map((ticket) => ticket.number)).toEqual([1, 3]);
    expect(pagePaths).toEqual(['repos/team/server/issues?state=all&per_page=100']);

    const comment = await provider.readComment({ repository: 'team/server', number: 1, body: '', version: '1' }, '55');

    expect(comment).toBe('chunk-body');
    expect(getPaths).toEqual(['repos/team/server/issues/comments/55']);
    await expect(provider.read('team/server', 99)).rejects.toThrow('HTTP 500: boom');
});

test('structureProvider routes GitHub POST and PATCH mutations through httpClient and ignores 422 on structural label create', async () => {
    const { writeTrackerStructure } = await import('@lar-factory/shared');
    const writes: { method: string; path: string; body?: unknown }[] = [];
    const provider = structureProvider({
        httpClient: {
            async get<T>(path: string) {
                if (path === 'repos/team/server/labels/linked-work')
                    throw new Error(`GitHub API GET ${path} failed: HTTP 404: Not Found`);

                return {
                    number: 7,
                    title: 'Old title',
                    body: 'Old body',
                    labels: [],
                    state: 'open',
                    assignees: [],
                    updated_at: '1',
                } as unknown as T;
            },
            async post<T>(path: string, body?: unknown) {
                writes.push({ method: 'POST', path, body });

                if (path === 'repos/team/server/labels')
                    throw new Error(`GitHub API POST ${path} failed: HTTP 422: already_exists`);

                if (path === 'repos/team/server/issues')
                    return { number: 8, title: 'Created', body: 'Body', labels: [], updated_at: '1' } as unknown as T;

                if (path.endsWith('/comments')) return { id: 99 } as unknown as T;

                return [] as unknown as T;
            },
            async patch<T>(path: string, body?: unknown) {
                writes.push({ method: 'PATCH', path, body });

                return {
                    number: 7,
                    title: (body as { title?: string })?.title ?? 'Old title',
                    body: (body as { body?: string })?.body ?? 'Old body',
                    labels: [],
                    updated_at: '2',
                } as unknown as T;
            },
        },
    });

    const created = await provider.create('team/server', 'Created', 'Body', 'Bug', undefined, {
        labels: ['triage'],
        assignee: 'alice',
        milestone: '3',
    });

    expect(created.number).toBe(8);

    const commentId = await provider.comment(created, 'chunk');

    expect(commentId).toBe('99');

    const ticket = { repository: 'team/server', number: 7, title: 'Old title', body: 'Old body', version: '1' };

    expect((await provider.replaceTitle!(ticket, 'New title')).title).toBe('New title');
    expect((await provider.replaceSpec!(ticket, 'New body')).body).toBe('New body');

    const structure = {
        version: 1 as const,
        kind: 'concept' as const,
        identity: '11111111-1111-4111-8111-111111111111',
        repository: 'team/server',
    };

    await provider.replace(ticket, writeTrackerStructure(ticket.body, structure));
    expect(writes).toEqual([
        {
            method: 'POST',
            path: 'repos/team/server/issues',
            body: {
                title: 'Created',
                body: 'Body',
                type: 'Bug',
                labels: ['triage'],
                assignees: ['alice'],
                milestone: 3,
            },
        },
        { method: 'POST', path: 'repos/team/server/issues/8/comments', body: { body: 'chunk' } },
        { method: 'PATCH', path: 'repos/team/server/issues/7', body: { title: 'New title' } },
        { method: 'PATCH', path: 'repos/team/server/issues/7', body: { body: 'New body' } },
        {
            method: 'POST',
            path: 'repos/team/server/labels',
            body: {
                name: 'linked-work',
                color: '6F42C1',
                description: 'Concept and cross-repository relationships',
            },
        },
        { method: 'POST', path: 'repos/team/server/issues/7/labels', body: { labels: ['linked-work'] } },
        {
            method: 'POST',
            path: 'repos/team/server/issues/7/comments',
            body: { body: writeTrackerStructure('', structure).trim() },
        },
    ]);

    // A non-422 error whose repository path or response detail contains "HTTP 422" must not be mistaken for a 422 race.
    const repo422Writes: string[] = [];
    const repo422Provider = structureProvider({
        httpClient: {
            async get<T>(path: string) {
                if (path === 'repos/team/app-422/labels/linked-work')
                    throw Object.assign(new Error(`GitHub API GET ${path} failed: HTTP 404: Not Found`), {
                        status: 404,
                    });

                return { number: 7, title: 'T', body: 'B', labels: [], updated_at: '1' } as unknown as T;
            },
            async post<T>(path: string) {
                repo422Writes.push(path);

                if (path === 'repos/team/app-422/labels')
                    throw Object.assign(
                        new Error(`GitHub API POST ${path} failed: HTTP 403: HTTP 422 already_exists`),
                        {
                            status: 403,
                        },
                    );

                return {} as unknown as T;
            },
        },
    });
    const ticket422 = { repository: 'team/app-422', number: 7, title: 'T', body: 'B', version: '1' };

    await expect(
        repo422Provider.replace(
            ticket422,
            writeTrackerStructure(ticket422.body, { ...structure, repository: 'team/app-422' }),
        ),
    ).rejects.toThrow(/HTTP 403: HTTP 422 already_exists/);
    expect(repo422Writes).toEqual(['repos/team/app-422/labels']);

    // An empty or unreadable mutation response is rejected before constructing a ticket.
    const emptyProvider = structureProvider({
        httpClient: {
            async post() {
                return undefined;
            },
        },
    });

    await expect(emptyProvider.create('team/server', 'Created', 'Body')).rejects.toThrow(
        'GitHub returned an unreadable response.',
    );
});
