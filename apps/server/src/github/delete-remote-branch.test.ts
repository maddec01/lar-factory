import { createGitHubHttpClient } from '@lar-factory/work-records/github-http';
import { afterEach, expect, test, vi } from 'vite-plus/test';

import { prHost } from '../config/pr-host.ts';
import { deleteRemoteBranch, editPrBody, readPrBody } from './github.ts';

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

test('the facade deletes the encoded exact branch ref', async () => {
    const run = vi.fn().mockResolvedValue('');

    expect(prHost('owner/repo').deleteRemoteBranch).toBe(deleteRemoteBranch);
    await deleteRemoteBranch('owner/repo', 'feat/a#b', undefined, run);
    expect(run).toHaveBeenCalledWith([
        'api',
        '--hostname',
        'github.com',
        '--method',
        'DELETE',
        'repos/owner/repo/git/refs/heads/feat%2Fa%23b',
    ]);
});

test('a changed remote head prevents GitHub deletion', async () => {
    const run = vi.fn().mockResolvedValue('new-head');

    await expect(deleteRemoteBranch('owner/repo', 'topic', 'old-head', run)).rejects.toThrow('branch changed');
    expect(run).toHaveBeenCalledTimes(1);
});

test('deleteRemoteBranch checks remote head via GitHubHttpClient before deleting with gh', async () => {
    const seenUrls: string[] = [];
    const client = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

            seenUrls.push(url);

            return new Response(JSON.stringify({ object: { sha: 'abc123' } }), { status: 200 });
        },
    });
    const run = vi.fn().mockResolvedValue('');

    await deleteRemoteBranch('owner/repo', 'feat/a#b', 'abc123', run, client);
    expect(seenUrls).toEqual(['https://api.github.com/repos/owner/repo/git/refs/heads/feat%2Fa%23b']);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith([
        'api',
        '--hostname',
        'github.com',
        '--method',
        'DELETE',
        'repos/owner/repo/git/refs/heads/feat%2Fa%23b',
    ]);

    run.mockClear();
    await expect(deleteRemoteBranch('owner/repo', 'feat/a#b', 'stale-sha', run, client)).rejects.toThrow(
        'branch changed',
    );
    expect(run).not.toHaveBeenCalled();
});

test('paired gh mutations and fallback CLI reads pin github.com under a conflicting GH_HOST', async () => {
    vi.stubEnv('GH_HOST', 'enterprise.example.com');

    const run = vi.fn(async (args: string[]) => {
        if (args.includes('--jq')) return 'abc123\n';

        if (!args.includes('--method')) return JSON.stringify({ body: 'Private GitHub.com PR body' });

        return '';
    });

    await deleteRemoteBranch('owner/repo', 'feat/a#b', 'abc123', run);

    const body = await readPrBody('https://github.com/owner/repo/pull/12', run);

    expect(body).toBe('Private GitHub.com PR body');
    await editPrBody('https://github.com/owner/repo/pull/12', `${body}\nupdated`, run);

    expect(run.mock.calls.map(([args]) => args)).toEqual([
        ['api', '--hostname', 'github.com', 'repos/owner/repo/git/refs/heads/feat%2Fa%23b', '--jq', '.object.sha'],
        ['api', '--hostname', 'github.com', '--method', 'DELETE', 'repos/owner/repo/git/refs/heads/feat%2Fa%23b'],
        ['api', '--hostname', 'github.com', 'repos/owner/repo/pulls/12'],
        [
            'api',
            '--hostname',
            'github.com',
            '--method',
            'PATCH',
            'repos/owner/repo/pulls/12',
            '-f',
            'body=Private GitHub.com PR body\nupdated',
        ],
    ]);
});
