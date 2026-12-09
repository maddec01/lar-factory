import { createGitHubHttpClient } from '@lar-factory/work-records/github-http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vite-plus/test';

import { prHost } from '../config/pr-host.ts';
import { lookUpTools } from '../tools/tools.ts';
import { deleteRemoteBranch, editPrBody, ghCooldown, invalidateGitHubAuthCache, readPrBody } from './github.ts';

const dirs: string[] = [];

afterEach(() => {
    invalidateGitHubAuthCache();
    ghCooldown.reset();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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

test('deleteRemoteBranch rechecks the branch SHA through boardGitHubHttpClient before retrying DELETE after a 401 token refresh', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-delete-retry-'));

    dirs.push(dir);

    const countFile = join(dir, 'count.txt');
    const fakeGh = join(dir, 'gh.mjs');

    writeFileSync(countFile, '0');
    writeFileSync(
        fakeGh,
        `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const n = Number(readFileSync(${JSON.stringify(countFile)}, 'utf8'));
writeFileSync(${JSON.stringify(countFile)}, String(n + 1));
process.stdout.write(n === 0 ? 'stale-token\\n' : 'fresh-token\\n');
`,
        { mode: 0o755 },
    );
    await lookUpTools({ ...process.env, GH_PATH: fakeGh }, false);
    vi.stubEnv('GH_PATH', fakeGh);
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    invalidateGitHubAuthCache();

    let headSha = 'abc123';
    const calls: { method?: string; auth?: string }[] = [];

    vi.stubGlobal('fetch', async (_input: string | URL | Request, init?: RequestInit) => {
        const auth = ((init?.headers ?? {}) as Record<string, string>).Authorization;

        calls.push({ method: init?.method, auth });

        if (init?.method === 'DELETE' && auth === 'Bearer stale-token') {
            headSha = 'moved-sha';

            return new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
        }

        if (init?.method === 'GET') return new Response(JSON.stringify({ object: { sha: headSha } }), { status: 200 });

        return new Response(null, { status: 204 });
    });

    await expect(deleteRemoteBranch('owner/repo', 'feat/a#b', 'abc123')).rejects.toThrow('branch changed');
    expect(calls).toEqual([
        { method: 'GET', auth: 'Bearer stale-token' },
        { method: 'DELETE', auth: 'Bearer stale-token' },
        { method: 'GET', auth: 'Bearer fresh-token' },
    ]);
});
