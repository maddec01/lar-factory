import { afterEach, expect, test, vi } from 'vite-plus/test';

import { createGitHubHttpClient } from './github-http.ts';
import { ticketKinds, trackerLabels } from './tracker-labels.ts';

afterEach(() => {
    vi.unstubAllEnvs();
});

/** A GitHub HTTP client stub that records each request and its JSON body, answering from `answer`. */
function fakeGitHubHttp(answer: (method: string, path: string) => unknown = () => ({ name: 'x' })) {
    const calls: { method: string; url: string; body?: unknown }[] = [];
    const githubHttp = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            const method = init?.method ?? 'GET';
            const path = url.replace(/^https:\/\/api\.github\.com\//, '');

            calls.push({
                method,
                url,
                ...(typeof init?.body === 'string' && { body: JSON.parse(init.body) as unknown }),
            });

            const answered = answer(method, path);

            if (answered === undefined) return new Response(null, { status: 204 });

            return new Response(JSON.stringify(answered), { status: method === 'POST' ? 201 : 200 });
        },
    });

    return {
        calls,
        commands: {
            githubHttp,
            az: async () => {
                throw new Error('az is not for a GitHub repository');
            },
        },
    };
}

test('GitHub label mutations route through GitHubHttpClient without spawning gh api', async () => {
    vi.stubEnv('GH_HOST', 'ghe.example.com');

    const { calls, commands } = fakeGitHubHttp((method, path) => {
        if (method === 'DELETE') return undefined;

        if (method === 'PATCH') return { name: 'renamed', color: '123456', description: 'Updated' };

        if (path.endsWith('/labels')) return { name: 'triage', color: 'ededed' };

        return [];
    });
    const labels = trackerLabels('team/app', commands);

    expect(await labels.create({ name: 'triage' })).toEqual({ name: 'triage', color: 'ededed' });
    expect(await labels.update('triage', { name: 'renamed', color: '123456', description: 'Updated' })).toEqual({
        name: 'renamed',
        color: '123456',
        description: 'Updated',
    });
    await labels.delete('renamed');
    await labels.addToTicket(7, ['one', 'two']);
    await labels.removeFromTicket(7, ['three', 'four five']);
    expect(calls).toEqual([
        {
            method: 'POST',
            url: 'https://api.github.com/repos/team/app/labels',
            body: { name: 'triage', color: 'ededed' },
        },
        {
            method: 'PATCH',
            url: 'https://api.github.com/repos/team/app/labels/triage',
            body: { new_name: 'renamed', color: '123456', description: 'Updated' },
        },
        { method: 'DELETE', url: 'https://api.github.com/repos/team/app/labels/renamed' },
        {
            method: 'POST',
            url: 'https://api.github.com/repos/team/app/issues/7/labels',
            body: { labels: ['one', 'two'] },
        },
        { method: 'DELETE', url: 'https://api.github.com/repos/team/app/issues/7/labels/three' },
        { method: 'DELETE', url: 'https://api.github.com/repos/team/app/issues/7/labels/four%20five' },
    ]);
});

const azureRepo = 'contoso/Fabrikam%20Fiber/api';
const noAz = (calls: string[][]) => ({
    az: async (args: string[]) => {
        calls.push(args);

        return '{"value":[]}';
    },
});

test('in a read-only session every Azure label write is refused with the existing reason, before az runs', async () => {
    vi.stubEnv('LAR_FACTORY_AZURE_READ_ONLY', '1');

    const calls: string[][] = [];
    const labels = trackerLabels(azureRepo, noAz(calls));
    const reason = 'Azure DevOps is read-only in this test session.';

    await expect(labels.create({ name: 'new' })).rejects.toThrow(reason);
    await expect(labels.update('old', { name: 'new' })).rejects.toThrow(reason);
    await expect(labels.delete('old')).rejects.toThrow(reason);
    await expect(labels.addToTicket(1, ['new'])).rejects.toThrow(reason);
    await expect(labels.removeFromTicket(1, ['old'])).rejects.toThrow(reason);
    expect(calls).toEqual([]);
    await labels.list();
    expect(calls).toHaveLength(1);
});

test("neither tracker addresses a label named .., which encoding can't keep inside its route", async () => {
    const name = '..';
    const calls: string[][] = [];
    const { calls: httpCalls, commands } = fakeGitHubHttp();

    await expect(trackerLabels(azureRepo, noAz(calls)).update(name, { name: 'new' })).rejects.toThrow("can't address");
    await expect(trackerLabels(azureRepo, noAz(calls)).delete(name)).rejects.toThrow("can't address");
    await expect(trackerLabels('team/app', commands).delete(name)).rejects.toThrow("can't address");
    await expect(trackerLabels('team/app', commands).update(name, { name: 'new' })).rejects.toThrow("can't address");
    await expect(trackerLabels('team/app', commands).removeFromTicket(7, [name])).rejects.toThrow("can't address");
    expect([calls, httpCalls]).toEqual([[], []]);
});

test("GitHub reads and sets a ticket's type through GitHubHttpClient without spawning gh api", async () => {
    vi.stubEnv('GH_HOST', 'ghe.example.com');

    const requests: { method: string; url: string; body?: unknown }[] = [];
    const githubHttp = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            const method = init?.method ?? 'GET';

            requests.push({
                method,
                url,
                ...(typeof init?.body === 'string' && { body: JSON.parse(init.body) as unknown }),
            });

            if (method === 'PATCH' && url === 'https://api.github.com/repos/team/app/issues/12')
                return new Response(JSON.stringify({ number: 12, type: { name: 'Feature' } }), { status: 200 });

            if (url === 'https://api.github.com/repos/team/app/issues/12')
                return new Response(
                    JSON.stringify({
                        number: 12,
                        labels: [{ name: 'bug' }, { name: 'docs' }],
                        type: { name: 'Bug' },
                    }),
                    { status: 200 },
                );

            return new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 });
        },
    });
    const kinds = ticketKinds('team/app', { githubHttp });

    expect(await kinds.read(12)).toEqual({ labels: ['bug', 'docs'], type: 'Bug' });
    await expect(kinds.read(99)).rejects.toThrow('HTTP 403: Forbidden');
    await kinds.setType(12, 'Feature');
    expect(requests).toEqual([
        { method: 'GET', url: 'https://api.github.com/repos/team/app/issues/12' },
        { method: 'GET', url: 'https://api.github.com/repos/team/app/issues/99' },
        { method: 'PATCH', url: 'https://api.github.com/repos/team/app/issues/12', body: { type: 'Feature' } },
    ]);
    expect(await kinds.boardTypes()).toBeNull();
});

test('GitHub lists repository labels across pages through GitHubHttpClient and propagates HTTP errors', async () => {
    const githubHttp = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

            if (url === 'https://api.github.com/repos/team/app/labels?per_page=100')
                return new Response(JSON.stringify([{ name: 'bug', color: 'd73a4a', description: 'Broken' }]), {
                    status: 200,
                    headers: {
                        link: '<https://api.github.com/repos/team/app/labels?per_page=100&page=2>; rel="next"',
                    },
                });

            if (url === 'https://api.github.com/repos/team/app/labels?per_page=100&page=2')
                return new Response(JSON.stringify([{ name: 'docs', color: '0075ca' }]), { status: 200 });

            return new Response(JSON.stringify({ message: 'Bad Gateway' }), { status: 502 });
        },
    });

    expect(await trackerLabels('team/app', { githubHttp }).list()).toEqual([
        { name: 'bug', color: 'd73a4a', description: 'Broken' },
        { name: 'docs', color: '0075ca' },
    ]);
    await expect(trackerLabels('team/broken', { githubHttp }).list()).rejects.toThrow('HTTP 502: Bad Gateway');
});
