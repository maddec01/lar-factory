import type { GitHubHttpClient } from '@lar-factory/work-records/github-http';
import { afterEach, expect, test, vi } from 'vite-plus/test';

vi.mock('../tools/run-tool.ts', () => ({
    runTool: vi.fn(),
}));

import { runTool } from '../tools/run-tool.ts';
import { lookUpTools } from '../tools/tools.ts';
import { githubMerge } from './github-merge.ts';
import { ghCooldown, invalidateGitHubAuthCache } from './github.ts';

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.mocked(runTool).mockReset();
    invalidateGitHubAuthCache();
    ghCooldown.reset();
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

test('githubMerge routes reads and mergePullRequest through an injected HTTP client without invoking run', async () => {
    const run = vi.fn(async (_args: string[]) => '');
    const httpClient = {
        graphql: vi.fn(async (query: string) =>
            query.includes('mergePullRequest')
                ? { data: { mergePullRequest: { pullRequest: { merged: true } } } }
                : { data: { repository: repo } },
        ) as GitHubHttpClient['graphql'],
        getPages: vi.fn(async () => [[{ type: 'merge_queue' }]]) as GitHubHttpClient['getPages'],
    };
    const provider = githubMerge(run, httpClient);
    const readiness = await provider.read('o/r', 8);

    expect(readiness.blockers.join(' ')).toContain('merge queue');
    await provider.merge('o/r', 8, 'abc', 'rebase');
    expect(httpClient.graphql).toHaveBeenCalledTimes(3);
    expect(httpClient.graphql).toHaveBeenLastCalledWith(
        expect.stringContaining('mergePullRequest'),
        { id: 'node8', head: 'abc', method: 'REBASE' },
        undefined,
    );
    expect(httpClient.getPages).toHaveBeenCalledWith('repos/o/r/rules/branches/main?per_page=100');
    expect(run).not.toHaveBeenCalled();
});

test('merge pre-reads, paginated branch rules, and mergePullRequest use the in-process HTTP client with zero gh api calls under conflicting GH_HOST and respect cooldown', async () => {
    const ghCalls: string[][] = [];

    vi.mocked(runTool).mockImplementation(async (file, args) => {
        if (file !== process.execPath) return { code: 0, stdout: '', stderr: '', detail: '' };

        ghCalls.push(args);

        if (args[0] === 'auth' && args[1] === 'token') {
            expect(args).toEqual(['auth', 'token', '--hostname', 'github.com']);

            return { code: 0, stdout: 'merge-test-token\n', stderr: '', detail: '' };
        }

        throw new Error(`Unexpected gh args: ${args.join(' ')}`);
    });

    await lookUpTools({ ...process.env, GH_PATH: process.execPath }, false);
    vi.stubEnv('GH_PATH', process.execPath);
    vi.stubEnv('GH_HOST', 'ghe.example.com');
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');

    const fetchQueries: { query: string; variables?: Record<string, unknown> }[] = [];
    const fetchRuleUrls: string[] = [];
    let rateLimitNext = false;

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

        expect(((init?.headers ?? {}) as Record<string, string>).Authorization).toBe('Bearer merge-test-token');

        if (url === 'https://api.github.com/rate_limit') {
            return new Response(
                JSON.stringify({
                    resources: {
                        core: { limit: 5000, remaining: 4000, reset: Math.floor(Date.now() / 1000) + 60 },
                        graphql: { limit: 5000, remaining: 0, reset: Math.floor(Date.now() / 1000) + 60 },
                    },
                }),
                { status: 200 },
            );
        }

        if (url === 'https://api.github.com/graphql') {
            const payload = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
                query: string;
                variables?: Record<string, unknown>;
            };

            if (rateLimitNext && payload.query.includes('mergePullRequest')) {
                return new Response(
                    JSON.stringify({
                        data: null,
                        errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }],
                    }),
                    { status: 200 },
                );
            }

            fetchQueries.push(payload);

            if (payload.query.includes('mergePullRequest')) {
                return new Response(JSON.stringify({ data: { mergePullRequest: { pullRequest: { merged: true } } } }), {
                    status: 200,
                });
            }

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

    expect(fetchQueries).toHaveLength(3);
    expect(fetchQueries[2]!.query).toContain('mergePullRequest');
    expect(fetchQueries[2]!.query).toContain('expectedHeadOid: $head');
    expect(fetchQueries[2]!.variables).toEqual({ id: 'node8', head: 'abc', method: 'SQUASH' });
    expect(fetchRuleUrls).toEqual([
        'https://api.github.com/repos/o/r/rules/branches/main?per_page=100',
        'https://api.github.com/repos/o/r/rules/branches/main?per_page=100&page=2',
    ]);
    expect(ghCalls).toEqual([['auth', 'token', '--hostname', 'github.com']]);

    rateLimitNext = true;
    await expect(provider.merge('o/r', 8, 'abc', 'squash')).rejects.toThrow(/rate limit/i);
    await expect(provider.merge('o/r', 8, 'abc', 'squash')).rejects.toThrow(/gh is rate limited/);
});
