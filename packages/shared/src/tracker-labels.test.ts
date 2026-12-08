import { afterEach, expect, test, vi } from 'vite-plus/test';

import { createGitHubHttpClient } from './github-http.ts';
import { ticketKinds, trackerLabels } from './tracker-labels.ts';

afterEach(() => {
    vi.unstubAllEnvs();
});

/** A gh that records each call and its JSON body, answering from `answer`. */
function fakeGh(answer: (method: string, path: string) => unknown = () => ({ name: 'x' })) {
    const calls: { hostname?: string; method: string; path: string; body?: unknown }[] = [];
    const gh = async (args: string[], input?: string) => {
        const hostnameIdx = args.indexOf('--hostname');
        const hostname = hostnameIdx >= 0 ? args[hostnameIdx + 1] : undefined;
        const method = args[args.indexOf('--method') + 1]!;
        const path = args[args.indexOf('--method') + 2]!;

        calls.push({ hostname, method, path, ...(input !== undefined && { body: JSON.parse(input) as unknown }) });

        const answered = answer(method, path);

        return answered === undefined ? '' : JSON.stringify(answered);
    };

    return {
        calls,
        commands: {
            gh,
            az: async () => {
                throw new Error('az is not for a GitHub repository');
            },
        },
    };
}

test('GitHub adds and removes labels on a ticket one change at a time, never setting the whole list', async () => {
    vi.stubEnv('GH_HOST', 'ghe.example.com');

    const { calls, commands } = fakeGh(() => ({ name: 'triage' }));
    const labels = trackerLabels('team/app', commands);

    await labels.create({ name: 'triage' });
    await labels.addToTicket(7, ['one', 'two']);
    await labels.removeFromTicket(7, ['three', 'four five']);
    expect(calls).toEqual([
        {
            hostname: 'github.com',
            method: 'POST',
            path: 'repos/team/app/labels',
            body: { name: 'triage', color: 'ededed' },
        },
        {
            hostname: 'github.com',
            method: 'POST',
            path: 'repos/team/app/issues/7/labels',
            body: { labels: ['one', 'two'] },
        },
        { hostname: 'github.com', method: 'DELETE', path: 'repos/team/app/issues/7/labels/three' },
        { hostname: 'github.com', method: 'DELETE', path: 'repos/team/app/issues/7/labels/four%20five' },
    ]);
});

const azureRepo = 'contoso/Fabrikam%20Fiber/api';
const noAz = (calls: string[][]) => ({
    gh: async () => {
        throw new Error('gh is not for an Azure repository');
    },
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
    const { calls: ghCalls, commands } = fakeGh();

    await expect(trackerLabels(azureRepo, noAz(calls)).update(name, { name: 'new' })).rejects.toThrow("can't address");
    await expect(trackerLabels(azureRepo, noAz(calls)).delete(name)).rejects.toThrow("can't address");
    await expect(trackerLabels('team/app', commands).delete(name)).rejects.toThrow("can't address");
    await expect(trackerLabels('team/app', commands).update(name, { name: 'new' })).rejects.toThrow("can't address");
    await expect(trackerLabels('team/app', commands).removeFromTicket(7, [name])).rejects.toThrow("can't address");
    expect([calls, ghCalls]).toEqual([[], []]);
});

test("GitHub reads a ticket's labels and type through GitHubHttpClient, and changes its type by name via gh", async () => {
    vi.stubEnv('GH_HOST', 'ghe.example.com');

    const { calls, commands } = fakeGh(() => ({}));
    const readPaths: string[] = [];
    const githubHttp = createGitHubHttpClient({
        env: { GH_TOKEN: 'test-token' },
        fetch: async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

            readPaths.push(url);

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
    const kinds = ticketKinds('team/app', { ...commands, githubHttp });

    expect(await kinds.read(12)).toEqual({ labels: ['bug', 'docs'], type: 'Bug' });
    await expect(kinds.read(99)).rejects.toThrow('HTTP 403: Forbidden');
    await kinds.setType(12, 'Feature');
    expect(readPaths).toEqual([
        'https://api.github.com/repos/team/app/issues/12',
        'https://api.github.com/repos/team/app/issues/99',
    ]);
    expect(calls).toEqual([
        { hostname: 'github.com', method: 'PATCH', path: 'repos/team/app/issues/12', body: { type: 'Feature' } },
    ]);
    expect(await kinds.boardTypes()).toBeNull();
});

test('GitHub lists repository labels across pages through GitHubHttpClient and propagates HTTP errors without calling gh', async () => {
    const { calls, commands } = fakeGh();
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

    expect(await trackerLabels('team/app', { ...commands, githubHttp }).list()).toEqual([
        { name: 'bug', color: 'd73a4a', description: 'Broken' },
        { name: 'docs', color: '0075ca' },
    ]);
    await expect(trackerLabels('team/broken', { ...commands, githubHttp }).list()).rejects.toThrow(
        'HTTP 502: Bad Gateway',
    );
    expect(calls).toEqual([]);
});
