import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vite-plus/test';

const FAKE_GH = fileURLToPath(new URL('./fake-gh.cjs', import.meta.url));

const createState = async (
    t: { onTestFinished: (fn: () => Promise<void>) => void },
    state: Record<string, unknown> = {},
) => {
    const dir = await mkdtemp(join(tmpdir(), 'lar-fake-gh-'));

    t.onTestFinished(() => rm(dir, { recursive: true, force: true }));

    const stateFile = join(dir, 'state.json');

    await writeFile(stateFile, JSON.stringify(state));

    return { dir, stateFile };
};

const runFakeGh = (stateFile: string, args: string[]) =>
    spawnSync(process.execPath, [FAKE_GH, ...args], {
        env: { ...process.env, FAKE_GH_STATE: stateFile },
        encoding: 'utf8',
    });

const readCalls = async (stateFile: string): Promise<string[][]> => {
    const raw = await readFile(`${stateFile}.calls`, 'utf8');

    return raw
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
};

test('fake-gh supports --version, auth status, and auth token and records every call', async (t) => {
    const { stateFile } = await createState(t, { ghVersion: '2.99.0', ghToken: 'test-token-123' });

    const version = runFakeGh(stateFile, ['--version']);

    assert.equal(version.status, 0);
    assert.match(version.stdout, /^gh version 2\.99\.0 /);

    const statusOk = runFakeGh(stateFile, ['auth', 'status']);

    assert.equal(statusOk.status, 0);
    assert.match(statusOk.stdout, /Logged in to github\.com/);

    const tokenOk = runFakeGh(stateFile, ['auth', 'token', '--hostname', 'github.com']);

    assert.equal(tokenOk.status, 0);
    assert.equal(tokenOk.stdout, 'test-token-123\n');

    assert.deepEqual(await readCalls(stateFile), [
        ['--version'],
        ['auth', 'status'],
        ['auth', 'token', '--hostname', 'github.com'],
    ]);
});

test('fake-gh reports logged-out and failed auth states and records calls', async (t) => {
    const { stateFile: loggedOutState } = await createState(t, { ghAuth: 'logged-out' });

    const statusLoggedOut = runFakeGh(loggedOutState, ['auth', 'status']);

    assert.notEqual(statusLoggedOut.status, 0);
    assert.match(statusLoggedOut.stderr, /not logged into any GitHub hosts/);

    const tokenLoggedOut = runFakeGh(loggedOutState, ['auth', 'token', '--hostname', 'github.com']);

    assert.notEqual(tokenLoggedOut.status, 0);
    assert.match(tokenLoggedOut.stderr, /no oauth token found/);

    assert.deepEqual(await readCalls(loggedOutState), [
        ['auth', 'status'],
        ['auth', 'token', '--hostname', 'github.com'],
    ]);

    const { stateFile: failedState } = await createState(t, { ghAuth: 'failed' });
    const statusFailed = runFakeGh(failedState, ['auth', 'status']);

    assert.notEqual(statusFailed.status, 0);
    assert.match(statusFailed.stderr, /error connecting to api\.github\.com/);
    assert.deepEqual(await readCalls(failedState), [['auth', 'status']]);
});

test('fake-gh auth status waits for authHold file before succeeding', async (t) => {
    const { dir, stateFile } = await createState(t);
    const holdFile = join(dir, 'release-auth');

    await writeFile(stateFile, JSON.stringify({ authHold: holdFile }));

    const child = spawn(process.execPath, [FAKE_GH, 'auth', 'status'], {
        env: { ...process.env, FAKE_GH_STATE: stateFile },
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    t.onTestFinished(() => {
        if (child.exitCode === null) child.kill();
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
    });

    const exited = new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
    });

    const deadline = Date.now() + 5_000;

    while (child.exitCode === null) {
        try {
            const calls = await readCalls(stateFile);

            if (calls.length > 0) break;
        } catch {
            // Wait for fake-gh to append its call log.
        }

        assert.ok(Date.now() < deadline, `timed out waiting for authHold call log; stderr: ${stderr}`);
        await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(child.exitCode, null, `expected auth status to wait on authHold, exited early: ${stderr}`);

    // Confirm auth status stays pending across a poll interval while holdFile is absent.
    const earlyExit = await Promise.race([
        exited.then((code) => ({ exited: true as const, code })),
        new Promise<{ exited: false }>((r) => setTimeout(() => r({ exited: false }), 120)),
    ]);

    assert.equal(
        earlyExit.exited,
        false,
        `expected auth status to stay held before holdFile exists; stderr: ${stderr}`,
    );

    await writeFile(holdFile, 'go');

    const code = await exited;

    assert.equal(code, 0, stderr);
    assert.match(stdout, /Logged in to github\.com/);
    assert.deepEqual(await readCalls(stateFile), [['auth', 'status']]);
});

test('fake-gh rejects obsolete issue and pr subcommands and unexpected commands with diagnostics', async (t) => {
    const initialState = { repoIssues: { 'acme/api': [] }, prs: {} };
    const { stateFile } = await createState(t, initialState);

    const issueArgs = ['issue', 'list', '-R', 'acme/api'];
    const prArgs = ['pr', 'view', 'https://github.com/acme/api/pull/1'];
    const apiFallbackArgs = ['api', '--hostname', 'github.com', 'repos/acme/api/git/trees'];
    const genericArgs = ['repo', 'view', 'acme/api'];

    for (const args of [issueArgs, prArgs]) {
        const result = runFakeGh(stateFile, args);

        assert.notEqual(result.status, 0, `expected non-zero exit for gh ${args.join(' ')}`);
        assert.match(result.stderr, /GitHubHttpClient/);
        assert.ok(
            result.stderr.includes(args.join(' ')),
            `expected stderr to include "${args.join(' ')}", got: ${result.stderr}`,
        );
    }

    for (const args of [apiFallbackArgs, genericArgs]) {
        const result = runFakeGh(stateFile, args);

        assert.notEqual(result.status, 0, `expected non-zero exit for gh ${args.join(' ')}`);
        assert.ok(
            result.stderr.includes(args.join(' ')),
            `expected stderr to include "${args.join(' ')}", got: ${result.stderr}`,
        );
    }

    assert.deepEqual(await readCalls(stateFile), [issueArgs, prArgs, apiFallbackArgs, genericArgs]);

    // State file remains read-only.
    assert.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')), initialState);
});
