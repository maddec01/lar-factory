import { createGitHubHttpClient } from '@lar-factory/work-records/github-http';
import { afterEach, expect, test, vi } from 'vite-plus/test';

import { prHost } from '../config/pr-host.ts';
import { deleteRemoteBranch, editPrBody, readPrBody } from './github.ts';

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

test('the facade deletes the encoded exact branch ref via GitHubHttpClient', async () => {
    const requests: { method?: string; url: string }[] = [];
    const client = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

            requests.push({ method: init?.method, url });

            return new Response(null, { status: 204 });
        },
    });

    expect(prHost('owner/repo').deleteRemoteBranch).toBe(deleteRemoteBranch);
    await deleteRemoteBranch('owner/repo', 'feat/a#b', undefined, undefined, client);
    expect(requests).toEqual([
        { method: 'DELETE', url: 'https://api.github.com/repos/owner/repo/git/refs/heads/feat%2Fa%23b' },
    ]);
});

test('deleteRemoteBranch checks remote head and deletes via GitHubHttpClient without spawning gh api', async () => {
    vi.stubEnv('GH_HOST', 'enterprise.example.com');

    const requests: { method?: string; url: string }[] = [];
    const client = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

            requests.push({ method: init?.method, url });

            if (init?.method === 'DELETE') return new Response(null, { status: 204 });

            return new Response(JSON.stringify({ object: { sha: 'abc123' } }), { status: 200 });
        },
    });
    const run = vi.fn().mockRejectedValue(new Error('gh api must not be called when client is provided'));

    await deleteRemoteBranch('owner/repo', 'feat/a#b', 'abc123', run, client);
    expect(requests).toEqual([
        { method: 'GET', url: 'https://api.github.com/repos/owner/repo/git/refs/heads/feat%2Fa%23b' },
        { method: 'DELETE', url: 'https://api.github.com/repos/owner/repo/git/refs/heads/feat%2Fa%23b' },
    ]);
    expect(run).not.toHaveBeenCalled();

    requests.length = 0;
    await expect(deleteRemoteBranch('owner/repo', 'feat/a#b', 'stale-sha', undefined, client)).rejects.toThrow(
        'branch changed',
    );
    expect(requests).toEqual([
        { method: 'GET', url: 'https://api.github.com/repos/owner/repo/git/refs/heads/feat%2Fa%23b' },
    ]);
});

test('editPrBody patches the PR body via GitHubHttpClient pinned to api.github.com without spawning gh api', async () => {
    vi.stubEnv('GH_HOST', 'enterprise.example.com');

    const requests: { method?: string; url: string; body?: unknown }[] = [];
    const client = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

            requests.push({
                method: init?.method,
                url,
                ...(typeof init?.body === 'string' && { body: JSON.parse(init.body) as unknown }),
            });

            if (init?.method === 'PATCH') return new Response(JSON.stringify({ number: 12 }), { status: 200 });

            return new Response(JSON.stringify({ body: 'Private GitHub.com PR body' }), { status: 200 });
        },
    });

    const body = await readPrBody('https://github.com/owner/repo/pull/12', undefined, client);

    expect(body).toBe('Private GitHub.com PR body');
    await editPrBody('https://github.com/owner/repo/pull/12', `${body}\nupdated`, undefined, client);

    expect(requests).toEqual([
        { method: 'GET', url: 'https://api.github.com/repos/owner/repo/pulls/12' },
        {
            method: 'PATCH',
            url: 'https://api.github.com/repos/owner/repo/pulls/12',
            body: { body: 'Private GitHub.com PR body\nupdated' },
        },
    ]);
});
