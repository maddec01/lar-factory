import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'vite-plus/test';

import { t3Settings, tempDir } from '../../test/stats-db.ts';
import { readStoredCursorApiKey, readT3Settings, t3Running } from './t3-settings.ts';

test('T3 Code runs while its runtime file names a live process', (t) => {
    const dir = tempDir(t, 'lar-t3-runtime-');
    const runtime = (name: string, text: string) => {
        writeFileSync(join(dir, name), text);

        return join(dir, name);
    };
    const state = (pid: unknown) =>
        JSON.stringify({
            version: 1,
            pid,
            port: 3773,
            origin: 'http://127.0.0.1:3773',
            startedAt: '2026-10-25T09:04:46.754Z',
        });

    assert.equal(t3Running(runtime('live', state(process.pid))), true);
    // pid 1 belongs to root: signalling it fails with EPERM, which still means it runs.
    assert.equal(t3Running(runtime('root', state(1))), true);
    assert.equal(t3Running(join(dir, 'missing')), false, 'T3 removes the file when it stops');
    assert.equal(t3Running(runtime('blank', '\n')), false);
    assert.equal(t3Running(runtime('garbled', '{"pid":')), false);
    assert.equal(t3Running(runtime('no-pid', state('15454'))), false);
    // A pid past the system's largest belongs to no process, as after a crash that left the file.
    assert.equal(t3Running(runtime('stale', state(2 ** 30))), false);
});

test("an instance's homePath expands `~`, other drivers are left out, and only valid prices and aliases are kept", (t) => {
    const path = t3Settings(
        t,
        {
            work: '~/work-claude',
            box: { driver: 'codex', homePath: '/box/codex' },
            cursor: { driver: 'cursor', homePath: '/c' },
        },
        {
            usagePriceOverrides: {
                ' m ': { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 },
                bad: { inputCostPerMillionTokens: -1, outputCostPerMillionTokens: 2 },
            },
            usageModelAliases: { ' a ': ' b ', empty: ' ' },
        },
    );
    const settings = readT3Settings(path, '/home');

    assert.deepEqual(settings.instanceHomes.get('work'), { driver: 'claudeAgent', home: '/home/work-claude' });
    assert.deepEqual(settings.instanceHomes.get('box'), { driver: 'codex', home: '/box/codex' });
    assert.equal(settings.instanceHomes.has('cursor'), false);
    assert.deepEqual(settings.priceOverrides, { m: { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 } });
    assert.deepEqual(settings.modelAliases, { a: 'b' });
});

test('readT3Settings resolves default and configured homes for Pi, OpenCode, Muse and Grok', (t) => {
    const dir = tempDir(t, 'lar-t3-all-drivers-');
    const settingsPath = join(dir, 'settings.json');

    writeFileSync(
        join(dir, 'usage-muse-home-cache-v1.json'),
        JSON.stringify({ version: 1, entries: { hash1: '/cached/muse-home' } }),
    );
    writeFileSync(
        settingsPath,
        JSON.stringify({
            providerInstances: {
                pi: {
                    driver: 'pi',
                    config: { launchArgs: '--session-dir /custom/pi\\ dir/' },
                    environment: [{ name: 'PI_CODING_AGENT_DIR', value: '~/pi-agent', sensitive: false }],
                },
                opencode: {
                    driver: 'opencode',
                    environment: [{ name: 'OPENCODE_DATA_DIR', value: '~/oc-a, /var/oc-b', sensitive: false }],
                },
                grok: {
                    driver: 'grok',
                    environment: [{ name: 'GROK_HOME', value: '~/my-grok', sensitive: false }],
                },
                'antigravity-work': {
                    driver: 'antigravity',
                    environment: [{ name: 'ANTIGRAVITY_DATA_DIR', value: '~/ag-a, /var/ag-b', sensitive: false }],
                },
            },
        }),
    );

    const settings = readT3Settings(settingsPath, '/home');
    const hash = (id: string) => createHash('sha256').update(id).digest('hex');

    assert.deepEqual(settings.instanceHomes.get('pi'), {
        driver: 'pi',
        home: '/custom/pi dir/',
        extraHomes: ['/home/pi-agent/sessions'],
    });
    assert.deepEqual(settings.instanceHomes.get('opencode'), {
        driver: 'opencode',
        home: '/home/oc-a',
        extraHomes: ['/var/oc-b'],
    });
    assert.deepEqual(settings.instanceHomes.get('muse'), {
        driver: 'muse',
        home: '/cached/muse-home',
        extraHomes: ['/home/.muse'],
    });
    assert.deepEqual(settings.instanceHomes.get('grok'), {
        driver: 'grok',
        home: '/home/my-grok',
    });
    assert.deepEqual(settings.instanceHomes.get('antigravity'), {
        driver: 'antigravity',
        home: '/home/.gemini/antigravity',
        extraHomes: [
            '/home/.gemini/antigravity-cli',
            '/home/.gemini/antigravity-ide',
            '/home/.gemini/antigravity-backup',
            '/home/.config/antigravity',
            join(dir, 'providers', 'antigravity', hash('antigravity'), 'antigravity-acp'),
        ],
    });
    assert.deepEqual(settings.instanceHomes.get('antigravity-work'), {
        driver: 'antigravity',
        home: '/home/ag-a',
        extraHomes: ['/var/ag-b', join(dir, 'providers', 'antigravity', hash('antigravity-work'), 'antigravity-acp')],
    });
});

test('readT3Settings exposes Cursor instances with trimmed CURSOR_API_KEY and stateDir', (t) => {
    const dir = tempDir(t, 'lar-t3-cursor-settings-');
    const missingSettings = readT3Settings(join(dir, 'missing.json'), '/home');

    assert.equal(missingSettings.stateDir, dir);
    assert.deepEqual(missingSettings.cursorInstances.get('cursor'), {});

    const settingsPath = join(dir, 'settings.json');

    writeFileSync(
        settingsPath,
        JSON.stringify({
            providerInstances: {
                cursor: {
                    driver: 'cursor',
                    environment: [{ name: 'CURSOR_API_KEY', value: '  key-default  ' }],
                },
                'cursor-work': {
                    driver: 'cursor',
                    environment: [{ name: 'CURSOR_API_KEY', value: 'key-work' }],
                },
                'cursor-blank': {
                    driver: 'cursor',
                    environment: [{ name: 'CURSOR_API_KEY', value: '   ' }],
                },
            },
        }),
    );

    const settings = readT3Settings(settingsPath, '/home');

    assert.equal(settings.stateDir, dir);
    assert.deepEqual(settings.cursorInstances.get('cursor'), { apiKey: 'key-default' });
    assert.deepEqual(settings.cursorInstances.get('cursor-work'), { apiKey: 'key-work' });
    assert.deepEqual(settings.cursorInstances.get('cursor-blank'), {});
});

test('readStoredCursorApiKey loads unexpired T3 sign-in credentials and skips missing, expired, or malformed files', (t) => {
    const stateDir = tempDir(t, 'lar-t3-cursor-secrets-');
    const secretsDir = join(stateDir, 'secrets');
    const now = Date.parse('2026-10-20T12:00:00Z');
    const secretFile = (instanceId: string) =>
        join(secretsDir, `provider-auth-${createHash('sha256').update(`6:cursor${instanceId}`).digest('hex')}.bin`);

    mkdirSync(secretsDir, { recursive: true });

    assert.equal(readStoredCursorApiKey(stateDir, 'cursor', now), undefined, 'missing file');

    writeFileSync(
        secretFile('cursor'),
        JSON.stringify({
            version: 1,
            backendUrl: 'https://api2.cursor.sh',
            apiKey: '  stored-key-1  ',
            createdAtMs: now - 60_000,
            apiKeyExpiresAtMs: now + 60_000,
            email: 'dev@example.com',
        }),
    );
    assert.equal(readStoredCursorApiKey(stateDir, 'cursor', now), 'stored-key-1');

    writeFileSync(
        secretFile('cursor-no-expiry'),
        JSON.stringify({
            version: 1,
            backendUrl: 'https://api2.cursor.sh',
            apiKey: 'stored-key-2',
            createdAtMs: now - 60_000,
        }),
    );
    assert.equal(readStoredCursorApiKey(stateDir, 'cursor-no-expiry', now), 'stored-key-2');

    writeFileSync(
        secretFile('cursor-expired'),
        JSON.stringify({
            version: 1,
            backendUrl: 'https://api2.cursor.sh',
            apiKey: 'expired-key',
            createdAtMs: now - 120_000,
            apiKeyExpiresAtMs: now,
        }),
    );
    assert.equal(readStoredCursorApiKey(stateDir, 'cursor-expired', now), undefined);

    writeFileSync(secretFile('cursor-malformed'), '{not json');
    assert.equal(readStoredCursorApiKey(stateDir, 'cursor-malformed', now), undefined);

    writeFileSync(
        secretFile('cursor-wrong-version'),
        JSON.stringify({ version: 2, backendUrl: 'https://api2.cursor.sh', apiKey: 'k', createdAtMs: now }),
    );
    assert.equal(readStoredCursorApiKey(stateDir, 'cursor-wrong-version', now), undefined);
});
