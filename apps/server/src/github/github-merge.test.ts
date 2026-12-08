import type { GitHubHttpClient } from '@lar-factory/work-records/github-http';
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

test('merge pre-reads and paginated branch rules use the in-process HTTP client while mergePullRequest stays on gh pinned to github.com under conflicting GH_HOST', async () => {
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

        throw new Error(`Unexpected gh args: ${args.join(' ')}`);
    });

    await lookUpTools({ ...process.env, GH_PATH: process.execPath }, false);
    vi.stubEnv('GH_PATH', process.execPath);
    vi.stubEnv('GH_HOST', 'ghe.example.com');
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');

    const fetchQueries: string[] = [];
    const fetchRuleUrls: string[] = [];

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

        expect(((init?.headers ?? {}) as Record<string, string>).Authorization).toBe('Bearer merge-test-token');

        if (url === 'https://api.github.com/graphql') {
            const payload = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { query: string };

            fetchQueries.push(payload.query);

            return new Response(JSON.stringify({ data: { repository: repo } }), { status: 200 });
        }

        fetchRuleUrls.push(url);

        if (url === 'https://api.github.com/repos/o/r/rules/branches/main?per_page=100') {
            return new Response(
                JSON.stringify([{ type: 'pull_request', parameters: { allowed_merge_methods: ['merge', 'squash'] } }]),
                {
                    status: 200,
                    headers: {
                        link: '<https://api.github.com/repos/o/r/rules/branches/main?per_page=100&page=2>; rel="next"',
                    },
                },
            );
        }

        if (url === 'https://api.github.com/repos/o/r/rules/branches/main?per_page=100&page=2') {
            return new Response(JSON.stringify([{ type: 'required_linear_history' }]), { status: 200 });
        }

        throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const provider = githubMerge();
    const readiness = await provider.read('o/r', 8);

    expect(readiness).toMatchObject({ methods: ['squash'], defaultMethod: 'squash', blockers: [] });
    await provider.merge('o/r', 8, 'abc', 'squash');

    expect(fetchQueries).toHaveLength(2);
    expect(fetchQueries.every((query) => !query.includes('mergePullRequest'))).toBe(true);
    expect(fetchRuleUrls).toEqual([
        'https://api.github.com/repos/o/r/rules/branches/main?per_page=100',
        'https://api.github.com/repos/o/r/rules/branches/main?per_page=100&page=2',
    ]);

    const apiCalls = ghCalls.filter((args) => args[0] === 'api');

    expect(apiCalls).toHaveLength(1);
    expect(apiCalls[0]!.slice(0, 3)).toEqual(['api', '--hostname', 'github.com']);
    expect(apiCalls[0]!.join(' ')).toContain('mergePullRequest');
});

test('githubMerge routes reads through an injected HTTP client without invoking run', async () => {
    const run = vi.fn(async (_args: string[]) => '');
    const httpClient = {
        graphql: vi.fn(async () => ({ data: { repository: repo } })) as GitHubHttpClient['graphql'],
        getPages: vi.fn(async () => [[{ type: 'merge_queue' }]]) as GitHubHttpClient['getPages'],
    };
    const provider = githubMerge(run, httpClient);
    const readiness = await provider.read('o/r', 8);

    expect(readiness.blockers.join(' ')).toContain('merge queue');
    expect(httpClient.graphql).toHaveBeenCalledTimes(1);
    expect(httpClient.getPages).toHaveBeenCalledWith('repos/o/r/rules/branches/main?per_page=100');
    expect(run).not.toHaveBeenCalled();
});
