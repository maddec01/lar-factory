#!/usr/bin/env node
// Test-only GitHub transport. Never contacts GitHub.
const fs = require('node:fs');
const { dirname } = require('node:path');
const args = process.argv.slice(2);
const options = JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, 'utf8'));

options.delayedRepos ??= (options.repositories ?? ['acme/api', 'acme/ios', 'maddec01/lar-factory']).filter(
    (repo) => !(repo in (options.repoIssues ?? {})),
);
for (const { content } of options.items ?? []) {
    if (!content || content.__typename !== 'Issue') continue;

    const repo = content.repository.nameWithOwner;

    options.repoIssues ??= {};

    if (!options.repoIssues[repo]) options.repoIssues[repo] = [];

    if (!options.repoIssues[repo].some((issue) => issue.id === content.id)) options.repoIssues[repo].push(content);
}
delete options.items;

const output = (value) => process.stdout.write(JSON.stringify(value));

fs.appendFileSync(process.env.FAKE_GH_STATE + '.calls', JSON.stringify(args) + '\n');

if (args[0] === 'api' && args[1] === '--hostname') {
    if (args[2] !== 'github.com') {
        process.stderr.write('expected --hostname github.com\n');
        process.exit(1);
    }

    args.splice(1, 2);
}

const WORKFLOW_LABELS = [
    'bug',
    'feature',
    'improvement',
    'concept',
    'decision-grill',
    'decision-prototype',
    'decision-research',
    'decision-task',
    'build',
    'active',
    'blocked',
];
const main = async () => {
    if (args[0] === '--version')
        return void process.stdout.write(`gh version ${options.ghVersion ?? '2.96.0'} (2026-09-01)\n`);

    if (args[0] === 'auth' && args[1] === 'token') {
        if (args[2] !== '--hostname' || args[3] !== 'github.com') {
            process.stderr.write('expected --hostname github.com\n');
            process.exitCode = 1;

            return;
        }

        if (options.ghAuth === 'logged-out') {
            process.stderr.write('no oauth token found for github.com\n');
            process.exitCode = 1;

            return;
        }

        return void process.stdout.write(`${options.ghToken ?? 'fake-gh-token'}\n`);
    }

    if (args[0] === 'auth' && args[1] === 'status') {
        // options.authHold names a file the check waits for, as a slow gh.
        while (options.authHold && !fs.existsSync(options.authHold)) await new Promise((r) => setTimeout(r, 50));

        if (options.ghAuth === 'logged-out')
            process.stderr.write('You are not logged into any GitHub hosts. To log in, run: gh auth login\n');
        else if (options.ghAuth === 'failed') process.stderr.write('error connecting to api.github.com\n');
        else return void process.stdout.write('github.com\n  ✓ Logged in to github.com account maddec01\n');

        process.exitCode = 1;

        return;
    }

    // A ticket's labels, by the REST calls item details makes: later reads see the change, like GitHub.
    const ticketLabels =
        args[0] === 'api' &&
        args[1] === '--method' &&
        /^repos\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/labels(?:\/([^/]+))?$/.exec(args[3]);

    if (ticketLabels) {
        if (options.fail === 'ticket-labels') {
            process.stderr.write('HTTP 403: Resource not accessible by integration');
            process.exitCode = 1;

            return;
        }

        const content = (options.repoIssues?.[ticketLabels[1]] ?? []).find(
            (c) => c?.number === Number(ticketLabels[2]),
        );

        if (content) {
            const added = args[2] === 'POST' ? JSON.parse(fs.readFileSync(0, 'utf8')).labels : [];
            const removed = ticketLabels[3] ? decodeURIComponent(ticketLabels[3]) : null;

            content.labels.nodes = [
                ...content.labels.nodes.filter((l) => l.name !== removed),
                ...added.map((name) => ({ name })),
            ];
            fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(options));
        }

        return output([]);
    }

    // A ticket's labels and type as a kind change reads them, and its type as that change writes it.
    const ticketRead =
        args[0] === 'api' && args[1] === '--method' && /^repos\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/.exec(args[3]);

    if (ticketRead && ['GET', 'PATCH'].includes(args[2])) {
        const content = (options.repoIssues?.[ticketRead[1]] ?? []).find((c) => c?.number === Number(ticketRead[2]));

        if (content && args[2] === 'PATCH') {
            if (options.fail === 'ticket-type') {
                process.stderr.write('HTTP 403: Resource not accessible by integration');
                process.exitCode = 1;

                return;
            }

            content.issueType = { name: JSON.parse(fs.readFileSync(0, 'utf8')).type };
            fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(options));
        }

        return output({
            number: Number(ticketRead[2]),
            labels: content?.labels.nodes ?? [],
            type: content?.issueType ?? null,
        });
    }

    // Vocabulary fixtures answer only metadata discovery and explicitly saved new labels.
    const vocabularyPath =
        args[0] === 'api' &&
        args.find((arg) => /^repos\/[\w.-]+\/[\w.-]+(?:\/(?:labels\?per_page=100|labels|issue-types))?$/.test(arg));

    if (options.vocabulary && vocabularyPath && args.includes('--method')) {
        const vocabulary = options.vocabulary;
        const method = args[args.indexOf('--method') + 1];

        if (method === 'GET') {
            if (vocabulary.readFails) {
                process.stderr.write('HTTP 403: Metadata read refused');
                process.exitCode = 1;

                return;
            }

            if (vocabularyPath.includes('/labels')) return output([vocabulary.labels.map((name) => ({ name }))]);

            if (vocabularyPath.endsWith('/issue-types')) return output([vocabulary.types.map((name) => ({ name }))]);

            return output([{ owner: { type: 'Organization' } }]);
        }

        if (method === 'POST' && vocabularyPath.endsWith('/labels')) {
            if (vocabulary.failCreate) {
                process.stderr.write('HTTP 403: Label creation refused');
                process.exitCode = 1;

                return;
            }

            const { name } = JSON.parse(fs.readFileSync(0, 'utf8'));

            vocabulary.labels.push(name);
            fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(options));

            return output({ name });
        }

        throw new Error('Unexpected vocabulary write');
    }

    // A vocabulary fixture's label renamed or deleted by name.
    const labelWrite =
        options.vocabulary &&
        args[0] === 'api' &&
        ['PATCH', 'DELETE'].includes(args[2]) &&
        /^repos\/[\w.-]+\/[\w.-]+\/labels\/([^/]+)$/.exec(args[3]);

    if (labelWrite) {
        const { labels } = options.vocabulary;
        const at = labels.indexOf(decodeURIComponent(labelWrite[1]));
        const name = args[2] === 'PATCH' ? JSON.parse(fs.readFileSync(0, 'utf8')).new_name : null;

        labels.splice(at, 1, ...(name ? [name] : []));
        fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(options));

        return name ? output({ name }) : undefined;
    }

    // Repository configuration reads are forbidden. Keep this sentinel to catch regressions.
    if (args[0] === 'api' && args.some((arg) => arg.includes('/contents/.lar-factory.json'))) {
        throw new Error('Factory configuration must come from local settings');
    }

    // Onboarding's PR: options.fail names the call that fails. An opened PR goes in options.prs, by URL, with its
    // state, which a test changes to MERGED to merge it; gh pr close and gh pr reopen change it too. options.branches
    // holds the lar-factory/ branches that exist, each with its open PR's URL or null.
    const fail = (call, text) => {
        if (options.fail !== call) return false;

        process.stderr.write(text);
        process.exitCode = 1;

        return true;
    };

    if (args[0] === 'api' && /\/git\/blobs\/blob-/.test(args[1]))
        return void process.stdout.write(`# ${args[1].split('/git/blobs/blob-')[1]}\n`);

    if (args[0] === 'pr' && args[1] === 'list' && args.includes('--head')) {
        return void process.stdout.write(`${options.branches?.[args[args.indexOf('--head') + 1]] ?? ''}\n`);
    }

    if (args[0] === 'pr' && (args[1] === 'close' || args[1] === 'reopen')) {
        if (fail(`pr-${args[1]}`, 'HTTP 403: Resource not accessible by integration\n')) return;

        options.prs = { ...options.prs, [args[2]]: args[1] === 'close' ? 'CLOSED' : 'OPEN' };

        return void fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(options));
    }

    if (args[0] === 'api' && args[1].endsWith('/git/refs'))
        return void (fail('branch', 'gh: Reference already exists (HTTP 422)\n') || output({}));

    // Onboarding's PR commit: its tree, then the commit, each answered with its SHA.
    if (args[0] === 'api' && args[1].endsWith('/git/trees')) return void process.stdout.write('tree1\n');

    if (args[0] === 'api' && args[1].endsWith('/git/commits')) return void process.stdout.write('commit1\n');

    if (args[0] === 'pr' && args[1] === 'create') {
        if (
            fail(
                'pr-create',
                'pull request create failed: GraphQL: No commits between main and lar-factory/onboarding\n',
            )
        )
            return;

        const url = `https://github.com/${args[args.indexOf('-R') + 1]}/pull/77`;

        options.prs = { ...options.prs, [url]: 'OPEN' };
        fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(options));

        return void process.stdout.write(`${url}\n`);
    }

    if (args[0] === 'pr' && args[1] === 'view')
        return void process.stdout.write(`${options.prs?.[args[2]] ?? 'OPEN'}\n`);

    if (args[0] === 'api' && args[1] === 'graphql') {
        throw new Error('Unexpected gh api graphql call; GraphQL reads must use the in-process HTTP client');
    }

    // A ticket observation, defaulting to open with no one assigned. Keep explicit fixture observations separate from
    // listed issues so an external Dependency need not become local board work just to give its real state.
    if (args[0] === 'issue' && args[1] === 'view' && args.includes('state,assignees')) {
        const ticket = `${args[args.indexOf('-R') + 1]}#${args[2]}`;

        return output(options.ticketObservations?.[ticket] ?? { state: 'OPEN', assignees: [] });
    }

    // The ticket picker's search and a pick's read, of options.repoIssues: open issues whose title has every word, and one issue by number.
    if (args[0] === 'issue' && (args[1] === 'list' || args[1] === 'view')) {
        const issues = options.repoIssues?.[args[args.indexOf('-R') + 1]] ?? [];

        if (args[1] === 'view') {
            const issue = issues.find((i) => i.number === Number(args[2]));

            if (!issue) {
                process.stderr.write(
                    `GraphQL: Could not resolve to an issue or pull request with the number of ${args[2]}.`,
                );
                process.exitCode = 1;

                return;
            }

            return output({
                number: issue.number,
                title: issue.title,
                url: issue.url,
                body: issue.body ?? '',
                labels: issue.labels?.nodes ?? [],
                state: issue.state,
            });
        }

        const words = (args.includes('--search') ? args[args.indexOf('--search') + 1] : '')
            .toLowerCase()
            .split(/\s+/)
            .filter(Boolean);

        return output(
            issues
                .filter((i) => i.state === 'OPEN' && words.every((w) => i.title.toLowerCase().includes(w)))
                .map((i) => ({ number: i.number, title: i.title, url: i.url })),
        );
    }

    if (options.fail === 'abandon' && args[1] === 'close') {
        process.stderr.write('HTTP 403: Must have write access to Repository.');
        process.exitCode = 1;

        return;
    }

    // A description save writes the body file to the issue's details node, so a later details read answers it.
    if (args[0] === 'issue' && args[1] === 'edit' && args.includes('--body-file')) {
        if (options.fail === 'body') {
            process.stderr.write('HTTP 403: Resource not accessible by integration');
            process.exitCode = 1;

            return;
        }

        const content = (options.repoIssues?.[args[4]] ?? []).find((c) => c?.number === Number(args[2]));
        const node = content && options.details?.[content.id];

        if (node) node.body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');

        fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(options));

        return;
    }

    if (args[0] === 'issue' && args[1] === 'edit') {
        if (options.writeDelay) await new Promise((r) => setTimeout(r, options.writeDelay));

        if (options.fail === 'label' || (options.fail === 'status' && args.some((a) => a.startsWith('status-')))) {
            process.stderr.write('HTTP 403: Resource not accessible by integration');
            process.exitCode = 1;

            return;
        }

        // Later reads see the labels added and removed on the repositories' issues, like GitHub.
        const contents = options.repoIssues?.[args[4]] ?? [];
        const content = contents.find((c) => c?.number === Number(args[2]) && c.repository?.nameWithOwner === args[4]);
        const values = (flag) => args.filter((_, i) => args[i - 1] === flag);

        if (content && !options.ignoreEdits) {
            const kept = content.labels.nodes.filter((l) => !values('--remove-label').includes(l.name));

            content.labels.nodes = [
                ...kept,
                ...values('--add-label')
                    .filter((name) => !kept.some((l) => l.name === name))
                    .map((name) => ({ name })),
            ];
        }

        fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(options));

        return;
    }

    // A label check: options.repoLabels holds the labels each repository has, by owner/name; any other is missing.
    const labelPath = args[0] === 'api' && /^repos\/([\w.-]+\/[\w.-]+)\/labels\/([^/]+)$/.exec(args[1]);

    if (labelPath) {
        if (!(options.repoLabels?.[labelPath[1]] ?? []).includes(labelPath[2])) {
            process.stderr.write('HTTP 404: Not Found');
            process.exitCode = 1;

            return;
        }

        return output({ name: labelPath[2] });
    }

    // gh label list lists every workflow label for a repository options.repoLabels doesn't name, so onboarding can finish.
    if (args[0] === 'label' && args[1] === 'list')
        return output(
            (options.repoLabels?.[args[args.indexOf('-R') + 1]] ?? WORKFLOW_LABELS).map((name) => ({ name })),
        );

    // A label's name comes after --, for gh label create and gh label edit alike.
    const named = args[args.indexOf('--') + 1];

    if (args[0] === 'label' && args[1] === 'edit') {
        const repo = args[args.indexOf('--repo') + 1];
        const to = args.find((a) => a.startsWith('--name=')).slice('--name='.length);

        options.repoLabels = {
            ...options.repoLabels,
            [repo]: (options.repoLabels?.[repo] ?? []).map((name) => (name === named ? to : name)),
        };
        fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(options));

        return;
    }

    if (args[0] === 'label' && args[1] === 'create') {
        if (options.fail === 'label-create') {
            process.stderr.write('HTTP 403: Must have admin rights to Repository.');
            process.exitCode = 1;

            return;
        }

        const repo = args[args.indexOf('-R') + 1];

        options.repoLabels = { ...options.repoLabels, [repo]: [...(options.repoLabels?.[repo] ?? []), named] };
        fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(options));

        return;
    }

    if (options.writeDelay && ['edit', 'close'].includes(args[1]))
        await new Promise((r) => setTimeout(r, options.writeDelay));

    // Deletes leave options.items alone, like a GitHub read that still lags behind.
    if (args[0] === 'issue' && args[1] === 'close') return;

    if (args[0] === 'api' && args[2] === 'PATCH') {
        if (options.prEditHold)
            await new Promise((resolve) => {
                const ready = () => {
                    if (fs.existsSync(options.prEditHold)) {
                        watcher.close();
                        resolve();
                    }
                };
                const watcher = fs.watch(dirname(options.prEditHold), ready);

                ready();
            });

        if (options.fail === 'pr-edit') {
            process.stderr.write('HTTP 502: Bad Gateway');
            process.exitCode = 1;

            return;
        }

        // Later reads see the new body, like GitHub.
        const url = `https://github.com/${args[3].slice('repos/'.length).replace('/pulls/', '/pull/')}`;
        const body = args[args.indexOf('-f') + 1].slice('body='.length);

        for (const item of Object.values(options.repoIssues ?? {}).flat()) {
            for (const pr of item.closedByPullRequestsReferences?.nodes ?? []) if (pr.url === url) pr.body = body;
        }

        if (options.liveBodies?.[url] !== undefined) options.liveBodies[url] = body;

        fs.writeFileSync(process.env.FAKE_GH_STATE, JSON.stringify(options));

        return output({});
    }

    if (
        args[0] === 'api' &&
        args[1] === '--method' &&
        args[2] === 'POST' &&
        /^repos\/[\w.-]+\/[\w.-]+\/issues$/.test(args[3] ?? '')
    ) {
        const repo = args[3].slice('repos/'.length, -'/issues'.length);

        return output({
            number: 900001,
            node_id: 'I_900001',
            html_url: `https://github.com/${repo}/issues/900001`,
            updated_at: '2026-10-21T10:00:00Z',
        });
    }

    if (args[0] === 'api') {
        throw new Error(`Unexpected gh api call (${args.join(' ')}); read-only REST calls must use the HTTP client`);
    }

    throw new Error('Unexpected fake gh command');
};

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
