import { afterEach, expect, test, vi } from 'vite-plus/test';

vi.mock('../tools/run-tool.ts', () => ({
    runTool: vi.fn(),
}));

import { runTool } from '../tools/run-tool.ts';
import { lookUpTools } from '../tools/tools.ts';
import { githubMerge } from './github-merge.ts';
import { invalidateGitHubAuthCache } from './github.ts';

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.mocked(runTool).mockReset();
    invalidateGitHubAuthCache();
});

const pr = {
    id: 'node8',
    number: 8,
    url: 'https://github.com/o/r/pull/8',
    state: 'OPEN',
    isDraft: false,
    headRefOid: 'abc',
    baseRefName: 'main',
    baseRef: { branchProtectionRule: null },
    mergeStateStatus: 'CLEAN',
    isMergeQueueEnabled: false,
    reviewDecision: 'APPROVED',
    statusCheckRollup: { state: 'SUCCESS' },
};
const repo = {
    viewerPermission: 'WRITE',
    viewerDefaultMergeMethod: 'SQUASH',
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    rebaseMergeAllowed: false,
    pullRequest: pr,
};
const fake = (changes = {}, rules: unknown[] = []) =>
    vi.fn(async (args: string[]) =>
        args.includes('graphql')
            ? JSON.stringify({ data: { repository: { ...repo, ...changes } } })
            : JSON.stringify([rules]),
    );

test('GitHub reads effective method rules, permission and queues; mutation uses the expected revision', async () => {
    const run = fake({}, [{ type: 'pull_request', parameters: { allowed_merge_methods: ['squash'] } }]);
    const provider = githubMerge(run);

    expect(await provider.read('o/r', 8)).toMatchObject({ methods: ['squash'], defaultMethod: 'squash' });
    await provider.merge('o/r', 8, 'abc', 'squash');
    expect(run.mock.calls.at(-1)![0]).toContain('head=abc');
    expect(run.mock.calls.at(-1)![0].join(' ')).toContain('expectedHeadOid: $head');
    expect((await githubMerge(fake({ viewerPermission: 'READ' })).read('o/r', 8)).blockers.join(' ')).toContain(
        'permission',
    );
    expect(
        (await githubMerge(fake({ pullRequest: { ...pr, isMergeQueueEnabled: true } })).read('o/r', 8)).blockers.join(
            ' ',
        ),
    ).toContain('Open PR');
});

test('GitHub retains the provider blocker of failed checks', async () => {
    const evidence = await githubMerge(fake({ pullRequest: { ...pr, statusCheckRollup: { state: 'FAILURE' } } })).read(
        'o/r',
        8,
    );

    expect(evidence.blockers.length).toBeGreaterThan(0);
});

test('merge pre-reads use the in-process GraphQL client while branch rules and mergePullRequest stay on gh pinned to github.com under conflicting GH_HOST', async () => {
    const ghCalls: string[][] = [];

    vi.mocked(runTool).mockImplementation(async (file, args) => {
        if (file !== process.execPath) return { code: 0, stdout: '', stderr: '', detail: '' };

        ghCalls.push(args);

        if (args[0] === 'auth' && args[1] === 'token') {
            expect(args).toEqual(['auth', 'token', '--hostname', 'github.com']);

            return { code: 0, stdout: 'merge-test-token\n', stderr: '', detail: '' };
        }

        if (args[0] === 'api' && args.includes('graphql')) {
            return {
                code: 0,
                stdout: JSON.stringify({ data: { mergePullRequest: { pullRequest: { merged: true } } } }),
                stderr: '',
                detail: '',
            };
        }

        if (args[0] === 'api') return { code: 0, stdout: '[[]]', stderr: '', detail: '' };

        throw new Error(`Unexpected gh args: ${args.join(' ')}`);
    });

    await lookUpTools({ ...process.env, GH_PATH: process.execPath }, false);
    vi.stubEnv('GH_PATH', process.execPath);
    vi.stubEnv('GH_HOST', 'ghe.example.com');
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');

    const fetchQueries: string[] = [];

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

        expect(url).toBe('https://api.github.com/graphql');
        expect(((init?.headers ?? {}) as Record<string, string>).Authorization).toBe('Bearer merge-test-token');

        const payload = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { query: string };

        fetchQueries.push(payload.query);

        return new Response(JSON.stringify({ data: { repository: repo } }), { status: 200 });
    });

    const provider = githubMerge();

    await provider.read('o/r', 8);
    await provider.merge('o/r', 8, 'abc', 'squash');

    expect(fetchQueries).toHaveLength(2);
    expect(fetchQueries.every((query) => !query.includes('mergePullRequest'))).toBe(true);

    const apiCalls = ghCalls.filter((args) => args[0] === 'api');

    expect(apiCalls.length).toBe(2);
    expect(apiCalls.every((args) => args[1] === '--hostname' && args[2] === 'github.com')).toBe(true);

    const ghGraphqlCalls = apiCalls.filter((args) => args.includes('graphql'));

    expect(ghGraphqlCalls).toHaveLength(1);
    expect(ghGraphqlCalls[0]!.join(' ')).toContain('mergePullRequest');
});
