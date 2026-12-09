// The repository issues item source: reads one repository's issues through github.ts, and closes one on Abandon's close.

import { TICKET_MATCHES, ticketNumberOf, type ItemSource } from '../items/item-source.ts';
import {
    changedSince,
    abandonIssue,
    fetchIssues,
    fetchRepoIssues,
    getIfChanged,
    githubAuthGeneration,
    type GitHubHttpClient,
    findIssues,
    observeIssue,
    readIssue,
} from './github.ts';

/** How many of the latest updated issues and PRs a change check lists; when all of them changed, the whole source reads. */
const CHANGES_PAGE = 30;

/** `run` and `httpClient` stand in for gh and the GitHub HTTP client in tests. */
export function repoIssues(
    repo: string,
    run?: (args: string[]) => Promise<string>,
    httpClient?: Pick<GitHubHttpClient, 'get' | 'getWithHeaders' | 'getIfChanged' | 'graphql' | 'patch'>,
): ItemSource {
    // Whether a read succeeded, after which a read searches the closed issues only when their one page might miss some.
    let readOnce = false;
    // The last change check's ETag, so the next one is a free 304 while nothing changed.
    let etag: string | undefined;
    let etagGeneration = githubAuthGeneration();

    return {
        async read() {
            const items = await fetchRepoIssues(repo, Date.now(), { searchRanges: !readOnce });

            readOnce = true;

            return { title: repo, items };
        },
        readSome: (items) => fetchIssues(items.map((item) => item.id)),
        // Labels, closes and sub-issues each move an issue's updated_at, and pushes a PR's, so the check sees every edit to an item.
        seesEdits: true,
        async changes(since) {
            const generation = githubAuthGeneration();

            if (etagGeneration !== generation) {
                etag = undefined;
                etagGeneration = generation;
            }

            const answer = await getIfChanged<{ html_url: string; updated_at: string; closed_at: string | null }[]>(
                `repos/${repo}/issues?state=all&sort=updated&direction=desc&per_page=${CHANGES_PAGE}`,
                etag,
                httpClient,
            );

            if (!answer) return [];

            etag = answer.etag;

            if (
                answer.body.length === CHANGES_PAGE &&
                answer.body.every((issue) => changedSince(issue.updated_at, since))
            )
                return null;

            // An edit to an issue that closed before the check, such as a comment on an old one, changes nothing the board shows.
            return answer.body
                .filter(
                    (issue) =>
                        changedSince(issue.updated_at, since) &&
                        (!issue.closed_at || changedSince(issue.closed_at, since)),
                )
                .map((issue) => issue.html_url);
        },
        async searchTickets(_repo, query) {
            const number = ticketNumberOf(query);

            if (number === null) return findIssues(repo, query, TICKET_MATCHES, run, httpClient);

            const issue = await readIssue(repo, number, run, httpClient);

            return issue ? [{ number: issue.number, title: issue.title, url: issue.url }] : [];
        },
        readTicket: (_repo, number) => readIssue(repo, number, run, httpClient),
        observeTicket: (_repo, number) =>
            observeIssue(repo, number, run, httpClient ? { client: httpClient } : undefined),
        abandon: (item) => abandonIssue(item, httpClient),
    };
}
