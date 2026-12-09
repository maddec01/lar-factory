import type { Item } from '@lar-factory/shared';
import { createGitHubHttpClient } from '@lar-factory/work-records/github-http';
import assert from 'node:assert/strict';
import { test } from 'vite-plus/test';

import { readGithubItemDetails, readGithubOlderComments, saveGithubDescription } from './github-details.ts';

const item = (id: string): Item => ({ id }) as Item;

/** A fake gh whose one GraphQL answer is `node`; `calls` holds each call's arguments. */
function fakeGh(node: unknown) {
    const calls: string[][] = [];

    return {
        calls,
        run: async (args: string[]) => {
            calls.push(args);

            return JSON.stringify({ data: { node } });
        },
    };
}

const comment = (n: number, author: string | null = 'maddec01') => ({
    id: `IC_${n}`,
    author: author && { login: author },
    createdAt: `2026-10-${10 + n}T08:00:00Z`,
    body: `Comment ${n}`,
});
const people = {
    author: { login: 'maddec01' },
    assignees: { nodes: [{ login: 'maddec01' }, { login: 'claude-bot' }] },
    createdAt: '2026-10-12T09:14:00Z',
};
const sub = (number: number, state: 'OPEN' | 'CLOSED') => ({
    number,
    title: `Slice ${number}`,
    url: `https://github.com/acme/api/issues/${number}`,
    state,
    repository: { nameWithOwner: 'acme/api' },
});

test('an issue answers its body, people, milestone, sub-tickets and comments, newest first', async () => {
    const gh = fakeGh({
        __typename: 'Issue',
        body: '## Team accounts',
        ...people,
        milestone: { title: 'Cloud v0.1' },
        subIssues: { nodes: [sub(144, 'CLOSED'), sub(145, 'OPEN')] },
        comments: {
            pageInfo: { hasPreviousPage: true, startCursor: 'CUR_1' },
            nodes: [comment(1), comment(2, null), comment(3)],
        },
    });

    assert.deepEqual(await readGithubItemDetails(item('I_1'), gh.run), {
        body: '## Team accounts',
        format: 'markdown',
        author: 'maddec01',
        assignees: ['maddec01', 'claude-bot'],
        createdAt: '2026-10-12T09:14:00Z',
        milestone: 'Cloud v0.1',
        subTickets: [
            {
                number: 144,
                title: 'Slice 144',
                url: 'https://github.com/acme/api/issues/144',
                repo: 'acme/api',
                state: 'closed',
            },
            {
                number: 145,
                title: 'Slice 145',
                url: 'https://github.com/acme/api/issues/145',
                repo: 'acme/api',
                state: 'open',
            },
        ],
        comments: [
            {
                id: 'IC_3',
                author: 'maddec01',
                createdAt: '2026-10-13T08:00:00Z',
                body: 'Comment 3',
                format: 'markdown',
            },
            { id: 'IC_2', author: 'ghost', createdAt: '2026-10-12T08:00:00Z', body: 'Comment 2', format: 'markdown' },
            {
                id: 'IC_1',
                author: 'maddec01',
                createdAt: '2026-10-11T08:00:00Z',
                body: 'Comment 1',
                format: 'markdown',
            },
        ],
        hasOlderComments: true,
        olderCursor: 'CUR_1',
    });
});

/** A paginated issue history, oldest first, using the requested GraphQL page size and cursor. */
function historyGh(history: ReturnType<typeof comment>[]) {
    const calls: string[][] = [];
    const run = async (args: string[]) => {
        calls.push(args);

        const query = args.find((arg) => arg.startsWith('query='))!;
        const limit = Number(query.match(/comments\(last: (\d+)/)![1]);
        const end = Number(args.find((arg) => arg.startsWith('before='))?.slice(7) ?? history.length);
        const start = Math.max(0, end - limit);

        return JSON.stringify({
            data: {
                node: {
                    body: 'Human description.\n\n<!-- lar-factory:structure\n{}\n-->',
                    comments: {
                        pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) },
                        nodes: history.slice(start, end),
                    },
                },
            },
        });
    };

    return { calls, run };
}

const managed = (n: number) => ({
    ...comment(n),
    body: n % 2 ? '<!-- lar-factory:chunk version=1 -->\nc2VjcmV0LWJhc2U2NA==' : '<!-- lar-factory:structure\n{}\n-->',
});

test('details and older pages skip managed-only history to its end without exposing transport comments', async () => {
    const history = Array.from({ length: 125 }, (_, i) => managed(i));

    for (const older of [false, true]) {
        const gh = historyGh(history);
        const page = older
            ? await readGithubOlderComments(item('I_managed'), '125', gh.run)
            : await readGithubItemDetails(item('I_managed'), gh.run);

        assert.ok(!('error' in page));
        assert.deepEqual([page.comments, page.olderCursor], [[], null]);

        if ('hasOlderComments' in page && 'body' in page)
            assert.deepEqual([page.hasOlderComments, page.body], [false, 'Human description.']);

        assert.equal(gh.calls.length, 3);
        assert.doesNotMatch(JSON.stringify(page), /lar-factory:|c2VjcmV0/);
    }
});

const issue = (number: number): Item => ({ id: `I_${number}`, repo: 'acme/api', number }) as Item;

test('a saved description patches the issue body through GitHubHttpClient', async () => {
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

            return new Response(JSON.stringify({ number: 12 }), { status: 200 });
        },
    });

    assert.equal(await saveGithubDescription(issue(12), '- a\n- b', client), null);
    assert.deepEqual(requests, [
        { method: 'PATCH', url: 'https://api.github.com/repos/acme/api/issues/12', body: { body: '- a\n- b' } },
    ]);
});
