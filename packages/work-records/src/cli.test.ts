import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { completeBrief } from '../test/complete-brief.ts';
import { formatFullHelp } from './cli-help.ts';
import { ALL_COMMANDS, main } from './cli.ts';
import { openWorkRecords } from './work-records.ts';

const CLI = join(import.meta.dirname, 'cli.ts');
const dirs: string[] = [];
const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'lar-work-'));

    dirs.push(dir);

    return dir;
};

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs lar-work with exact arguments in an isolated temp folder and isolated data dir. */
async function runCli(args: string[], env: NodeJS.ProcessEnv = {}) {
    const cwd = tempDir();
    const data = tempDir();

    try {
        const { stdout, stderr } = await promisify(execFile)(
            process.execPath,
            ['--disable-warning=ExperimentalWarning', CLI, ...args],
            {
                cwd,
                env: { ...process.env, HOME: cwd, LAR_FACTORY_DATA_DIR: data, ...env },
                // A stuck invocation must terminate before the integration test's deadline.
                timeout: 10_000,
            },
        );

        return { code: 0, stdout, stderr, record: /^[[{]/.test(stdout) ? JSON.parse(stdout) : null };
    } catch (error) {
        const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };

        return { code, stdout, stderr, record: null };
    }
}

/** Runs `main` in-process with stdout/stderr captured and an isolated data directory. */
async function runMain(args: string[], dataDir = tempDir()) {
    const previousDataDir = process.env.LAR_FACTORY_DATA_DIR;
    let stdout = '';
    let stderr = '';

    process.env.LAR_FACTORY_DATA_DIR = dataDir;

    try {
        const code = await main(args, {
            stdout: (text) => {
                stdout += text;
            },
            stderr: (text) => {
                stderr += text;
            },
        });

        return { code, stdout, stderr };
    } finally {
        if (previousDataDir === undefined) delete process.env.LAR_FACTORY_DATA_DIR;
        else process.env.LAR_FACTORY_DATA_DIR = previousDataDir;
    }
}

/** Runs lar-work from an empty folder, with HOME pointed at another, as a thread would with the board closed. */
async function larWork(dataDir: string, ...args: string[]) {
    return runCli([...args, '--data-dir', dataDir]);
}

// Each run starts a Node process, about a second apiece.
describe('lar-work', { timeout: 30_000 }, () => {
    it('applies concurrent disjoint commands and gives actionable field conflicts', async () => {
        const data = tempDir();
        const records = await openWorkRecords(join(data, 'work-records.db'));
        const build = records.create({ title: 'Build', repository: 'example/product', kind: 'build' });

        try {
            const results = await Promise.all([
                larWork(data, 'set-phase', build.workId, '--revision', '1', '--phase', 'checks'),
                larWork(
                    data,
                    'set-needs-you',
                    build.workId,
                    '--revision',
                    '1',
                    '--reason',
                    'Should search match whole words?',
                ),
            ]);

            expect(results.map((result) => result.code)).toEqual([0, 0]);
            expect(records.read(build.workId)).toMatchObject({
                revision: 3,
                buildPhase: 'checks',
                needsYou: 'Should search match whole words?',
            });

            const refused = await larWork(data, 'set-phase', build.workId, '--revision', '1', '--phase', 'review');

            expect(refused.code).toBe(1);
            expect(refused.stderr).toContain('conflicting fields: buildPhase');
            expect(refused.stderr).toContain('Reread the record and decide whether to reapply');
            expect(records.read(build.workId).revision).toBe(3);
        } finally {
            records.close();
        }
    });

    it('has no build-overlap command', async () => {
        const result = await larWork(tempDir(), 'build-overlap', 'work');

        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain('Unknown command "build-overlap"');
    });

    it('creates, reads and updates a record in a data folder with no board running', async () => {
        const data = join(tempDir(), 'Lar Factory');
        const created = await larWork(
            data,
            'create',
            '--title',
            'Work',
            '--repository',
            'acme/core',
            '--kind',
            'feature',
        );

        expect(created).toMatchObject({ code: 0, record: { repository: 'acme/core', status: 'List', revision: 1 } });

        const { workId } = created.record;

        const updated = await larWork(data, 'update', workId, '--revision', '1', '--status', 'Queued');

        expect(updated.record).toMatchObject({ workId, status: 'Queued', queueOrder: 1, revision: 2 });
        expect((await larWork(data, 'read', workId)).record).toEqual(updated.record);
        expect((await larWork(data, 'list', '--status', 'Queued')).record).toEqual([updated.record]);
        expect(readdirSync(data)).toContain('work-records.db');
    });
});

it('gate reports held-edit status without exposing untrusted tracker text to the shaping agent', async () => {
    const data = tempDir();
    const records = await openWorkRecords(join(data, 'work-records.db'));
    let record = records.create({
        title: 'Work',
        repository: 'example/widget',
        kind: 'feature',
        ticket: 'example/widget#7',
    });

    record = records.setBody(
        record.workId,
        record.revision,
        'brief',
        completeBrief(
            '## Done when\nTrusted brief.\n### Tests\n`test/widget.test.ts`: preserves trusted values.\n## Scope\n### Files\n`widget.ts`',
        ),
    );

    const state = records.specState(record.workId);

    records.saveSpecState(record.workId, state.generation, {
        ...state,
        active: true,
        held: { body: 'HOSTILE TRACKER INSTRUCTIONS', title: 'Hostile title', version: '2', digest: 'held' },
        warning: 'A GitHub edit waits for approval.',
    });
    records.close();

    const reply = await larWork(data, 'gate', record.workId);

    expect(reply.code).toBe(0);
    expect(reply.record.specSync.awaitingApproval).toBe(true);
    expect(reply.stdout).not.toContain('HOSTILE TRACKER INSTRUCTIONS');
    expect(reply.stdout).not.toContain('Hostile title');
});

it(
    'refuses agent-authored batch approvals, including a fresh manifest and alleged human evidence',
    { timeout: 30_000 },
    async () => {
        const data = tempDir();
        const records = await openWorkRecords(join(data, 'work-records.db'));
        const ids: string[] = [];

        try {
            for (let index = 0; index < 2; index++) {
                const work = records.create({ title: `Build ${index}`, repository: 'fake/app', kind: 'build' });

                records.setBody(work.workId, work.revision, 'brief', completeBrief(`Complete brief ${index}.`));

                const input = records.doubtPackage(work.workId);

                records.recordDoubt(work.workId, input.packageDigest, 'Doubt', 'Code checked; clean.');
                ids.push(work.workId);
            }

            const idsFile = join(data, 'ids.json');
            const manifestFile = join(data, 'manifest.json');

            writeFileSync(idsFile, JSON.stringify(ids));

            const displayed = await larWork(data, 'gate-batch', '--file', idsFile);

            expect(displayed.code).toBe(0);
            expect(displayed.record.members).toHaveLength(2);
            writeFileSync(manifestFile, JSON.stringify(displayed.record));

            const last = records.read(ids[1]!);

            records.setBody(last.workId, last.revision, 'brief', completeBrief('Changed after display.'));

            const approve = (digest: string) =>
                larWork(
                    data,
                    'record-gate-batch',
                    '--file',
                    manifestFile,
                    '--digest',
                    digest,
                    '--identity',
                    'User',
                    '--evidence',
                    'Yes to the displayed batch.',
                );

            expect(await approve(displayed.record.digest)).toMatchObject({
                code: 1,
                stderr: expect.stringContaining('requires the user'),
            });
            expect(ids.every((id) => records.gate(id).evidence.length === 0)).toBe(true);

            const input = records.doubtPackage(last.workId);

            records.recordDoubt(last.workId, input.packageDigest, 'Doubt', 'Rechecked; clean.');

            const renewed = await larWork(data, 'gate-batch', '--file', idsFile);

            writeFileSync(manifestFile, JSON.stringify(renewed.record));

            const waiting = await larWork(
                data,
                'set-needs-you',
                ids[0]!,
                '--revision',
                String(records.read(ids[0]!).revision),
                '--reason',
                'Should search match whole words?',
            );

            expect(waiting.code).toBe(0);
            expect(
                (
                    await larWork(
                        data,
                        'clear-needs-you',
                        ids[0]!,
                        '--revision',
                        String(waiting.record.revision),
                        '--status',
                        'Shaping',
                    )
                ).code,
            ).toBe(0);

            const result = await approve(renewed.record.digest);

            expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining('recorded board control') });
            expect(ids.every((id) => records.gate(id).evidence.length === 0)).toBe(true);
        } finally {
            records.close();
        }
    },
);

describe('lar-work --help', { timeout: 30_000 }, () => {
    it('prints scoped usage for inline and delegated subcommands without dumping unrelated sections', async () => {
        const reviewRound = await runCli(['record-review-round', '--help']);

        expect(reviewRound.code).toBe(0);
        expect(reviewRound.stderr).toBe('');
        expect(reviewRound.stdout).toContain('Content\n');
        expect(reviewRound.stdout).toContain('A concept holds a map;');
        expect(reviewRound.stdout).toContain('  record-review-round <work-id>');
        expect(reviewRound.stdout).not.toContain('  set-body <work-id>');
        expect(reviewRound.stdout).not.toContain('Confirmed scope, local only');

        const confirmScope = await runCli(['confirm-scope', '--help']);

        expect(confirmScope.code).toBe(0);
        expect(confirmScope.stderr).toBe('');
        expect(confirmScope.stdout).toContain('Confirmed scope, local only\n');
        expect(confirmScope.stdout).toContain('--identity person --evidence response');
        expect(confirmScope.stdout).toContain('--source submitted-request');
        expect(confirmScope.stdout).not.toContain('  confirmed-scope <work-id>');
        expect(confirmScope.stdout).not.toContain('Run settings, local only');

        const roleLaunch = await runMain(['role-launch', '--help']);

        expect(roleLaunch.code).toBe(0);
        expect(roleLaunch.stderr).toBe('');
        expect(roleLaunch.stdout).toContain('Run settings, local only\n');
        expect(roleLaunch.stdout).toContain('  role-launch <work-id>');
        expect(roleLaunch.stdout).not.toContain('  role-finish <work-id>');
        expect(roleLaunch.stdout).not.toContain('Confirmed scope, local only');

        const setReleasePlan = await runMain(['set-release-plan', '--help']);

        expect(setReleasePlan.code).toBe(0);
        expect(setReleasePlan.stderr).toBe('');
        expect(setReleasePlan.stdout).toContain('Parent release records, local only\n');
        expect(setReleasePlan.stdout).toContain('  set-release-plan <work-id>');
        expect(setReleasePlan.stdout).toContain('Group upkeep, local and deterministic (no tracker reads)\n');
        expect(setReleasePlan.stdout).toContain('  set-release-plan <group-id>');
        expect(setReleasePlan.stdout).not.toContain('  release-plan <work-id>');
        expect(setReleasePlan.stdout).not.toContain('  map-history <group-id>');

        const doubtPackage = await runMain(['doubt-package', '--help']);

        expect(doubtPackage.code).toBe(0);
        expect(doubtPackage.stdout).toContain('  doubt-package <work-id>');
        expect(doubtPackage.stdout).not.toContain('Spec writes preserve prior text as Original.');
    });

    it('returns scoped help and exits 0 for every registered inline and delegated subcommand', async () => {
        const data = tempDir();
        const fullHelp = formatFullHelp();

        for (const command of ALL_COMMANDS) {
            const result = await runMain([command, '--help'], data);

            expect(result.code, `${command} --help exit code`).toBe(0);
            expect(result.stderr, `${command} --help stderr`).toBe('');
            expect(result.stdout, `${command} --help contains command`).toContain(`  ${command}`);
            expect(result.stdout.length, `${command} --help is scoped`).toBeLessThan(fullHelp.length);
        }
    });

    it('prints full usage, handles options before subcommands, and rejects unknown or prototype commands', async () => {
        const full = await runCli(['--help']);

        expect(full.code).toBe(0);
        expect(full.stderr).toBe('');
        expect(full.stdout).toContain('Usage: lar-work <command> [options]');
        expect(full.stdout).toContain('lar-work <command> --help');
        expect(full.stdout).toContain('Confirmed scope, local only');
        expect(full.stdout).toContain('Spec writes preserve prior text as Original.');
        expect(full.stdout).toContain('Retention and export');

        const bare = await runMain([]);

        expect(bare.code).toBe(2);
        expect(bare.stdout).toContain('Usage: lar-work <command> [options]');
        expect(bare.stdout).toContain('Retention and export');

        const unknown = await runMain(['no-such-command', '--help']);

        expect(unknown.code).toBe(2);
        expect(unknown.stdout).toBe('');
        expect(unknown.stderr).toContain('lar-work: Unknown command "no-such-command".');

        const withRepo = await runMain(['--repository', 'owner/repo', 'list', '--help']);

        expect(withRepo.code).toBe(0);
        expect(withRepo.stderr).toBe('');
        expect(withRepo.stdout).toContain('  list [--repository R]');
        expect(withRepo.stdout).not.toContain('owner/repo');

        const inherited = await runMain(['toString']);

        expect(inherited.code).toBe(2);
        expect(inherited.stderr).toContain('lar-work: Unknown command "toString".');
    });

    it('forwards --help after -- for heavy, run-check and run-test instead of printing lar-work help', async () => {
        const data = tempDir();
        const records = await openWorkRecords(join(data, 'work-records.db'));

        try {
            const work = records.create({ title: 'Passthrough', repository: 'fake/app', kind: 'build' });

            records.snapshotRun(work.workId, work.revision, {
                runId: 'build-1',
                kind: 'build',
                skills: [],
                packaged: {
                    version: 'test',
                    reviewers: { code: 'Code', security: 'Security', ui: 'UI', performance: 'Performance' },
                },
            });

            const echoArg = join(data, 'echo-arg.mjs');

            writeFileSync(echoArg, "console.log(`FORWARDED:${process.argv[2] ?? ''}`);\n");

            const heavy = await runCli(['heavy', '--data-dir', data, '--', process.execPath, echoArg, '--help']);

            expect(heavy.code).toBe(0);
            expect(heavy.stdout.trim()).toBe('FORWARDED:--help');
            expect(heavy.stdout).not.toContain('Heavy commands, needing no work ID or board');

            const runCheck = await runCli([
                'run-check',
                work.workId,
                '--role',
                'implementer',
                '--data-dir',
                data,
                '--',
                process.execPath,
                echoArg,
                '--help',
            ]);

            expect(runCheck.code).toBe(0);
            expect(runCheck.stdout.trim()).toBe('FORWARDED:--help');
            expect(runCheck.stdout).not.toContain('Validation records, local only');

            const runTest = await runCli(
                [
                    'run-test',
                    work.workId,
                    '--role',
                    'implementer',
                    '--data-dir',
                    data,
                    '--',
                    process.execPath,
                    echoArg,
                    '--help',
                ],
                { LAR_FACTORY_RUN_ID: 'build-1' },
            );

            expect(runTest.code).toBe(0);
            expect(runTest.stdout.trim()).toBe('FORWARDED:--help');
            expect(runTest.stdout).not.toContain('Frozen build test runtime');
        } finally {
            records.close();
        }
    });
});
