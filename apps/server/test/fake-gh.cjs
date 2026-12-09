#!/usr/bin/env node
// Test-only GitHub transport. Never contacts GitHub.
const fs = require('node:fs');
const rawArgs = process.argv.slice(2);
const options = JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, 'utf8'));

fs.appendFileSync(process.env.FAKE_GH_STATE + '.calls', JSON.stringify(rawArgs) + '\n');

const main = async () => {
    let args = rawArgs;

    if (rawArgs[0] === 'api' && rawArgs[1] === '--hostname') {
        if (rawArgs[2] !== 'github.com') {
            process.stderr.write(`expected --hostname github.com (received: ${rawArgs.join(' ')})\n`);
            process.exitCode = 1;

            return;
        }

        args = [rawArgs[0], ...rawArgs.slice(3)];
    }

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

    // Migrated GitHub REST mutations must use the in-process HTTP client, never `gh api`.
    const migratedRestApi =
        args[0] === 'api' &&
        args[1] === '--method' &&
        (['POST', 'PATCH', 'DELETE'].includes(args[2]) || args[2] === 'GET') &&
        /^repos\/[\w.-]+\/[\w.-]+\/(?:issues\/\d+(?:\/labels(?:\/[^/]+)?)?|labels(?:\/[^/]+)?|pulls\/\d+|git\/refs\/heads\/.+)$/.test(
            args[3] ?? '',
        );

    if (migratedRestApi) {
        throw new Error(`Unexpected gh api ${args[2]} ${args[3]} call; GitHub REST calls must use GitHubHttpClient`);
    }

    // Repository configuration reads are forbidden. Keep this sentinel to catch regressions.
    if (args[0] === 'api' && args.some((arg) => arg.includes('/contents/.lar-factory.json'))) {
        throw new Error('Factory configuration must come from local settings');
    }

    if (args[0] === 'api' && args[1] === 'graphql') {
        throw new Error('Unexpected gh api graphql call; GraphQL reads must use the in-process HTTP client');
    }

    if (args[0] === 'api') {
        throw new Error(`Unexpected gh api call (${rawArgs.join(' ')}); GitHub REST calls must use the HTTP client`);
    }

    if (args[0] === 'issue' || args[0] === 'pr') {
        throw new Error(
            `Unexpected gh ${rawArgs.join(' ')} call; GitHub issue and pull request operations must use GitHubHttpClient`,
        );
    }

    throw new Error(`Unexpected fake gh command: ${rawArgs.join(' ') || '(no arguments)'}`);
};

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
