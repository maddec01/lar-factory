import { defaultFactorySettings } from '@lar-factory/shared/factory-settings';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';

import { WorkRecordError } from './database.ts';
import { writeFactorySettings } from './factory-settings.ts';
import { readReviewerDiff } from './reviewer-diff.ts';
import { openWorkRecords, workRecordsPath } from './work-records.ts';

const dirs: string[] = [];
const directory = () => {
    const dir = mkdtempSync(join(tmpdir(), 'lar-reviewers-'));

    dirs.push(dir);

    return dir;
};

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repository() {
    const cwd = directory();
    const git = (...args: string[]) =>
        execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

    git('init');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    git('config', 'core.hooksPath', '/dev/null');

    const commit = () => {
        git('add', '-A');
        git('commit', '-m', 'test', '--allow-empty');

        return git('rev-parse', 'HEAD');
    };

    return { cwd, git, commit };
}

it('reads an exact pair including deleted and renamed paths, binary, odd filenames and removed text; ignores dirty files', () => {
    const { cwd, git, commit } = repository();

    writeFileSync(join(cwd, 'auth.ts'), 'fetch(url);\n');
    writeFileSync(join(cwd, 'old.ts'), 'unchanged();\n');

    const base = commit();

    rmSync(join(cwd, 'auth.ts'));
    renameSync(join(cwd, 'old.ts'), join(cwd, 'new.ts'));
    writeFileSync(join(cwd, 'odd\nname.ts'), 'call();\n');
    writeFileSync(join(cwd, 'binary'), Buffer.from([0, 1, 2]));

    const head = commit();

    writeFileSync(join(cwd, 'dirty.ts'), 'fetch(secret);\n');
    git('config', 'diff.external', 'must-not-execute');
    git('config', 'diff.noprefix', 'true');

    const { diff } = readReviewerDiff(base, head, cwd);

    expect(diff.complete).toBe(true);
    expect(diff.files).toEqual([
        { path: 'auth.ts', text: 'fetch(url);' },
        { path: 'binary', text: null },
        { path: 'new.ts', text: 'unchanged();' },
        { path: 'odd\nname.ts', text: 'call();' },
        { path: 'old.ts', text: 'unchanged();' },
    ]);
    expect(readReviewerDiff(head, head, cwd).diff.files).toEqual([]);
    expect(() => readReviewerDiff('--help', head, cwd)).toThrow('full lowercase');
    expect(() => readReviewerDiff('a'.repeat(40), head, cwd)).toThrow('unavailable');
});

it('treats executable-mode changes as uncertain content so permission changes cannot silently skip Security', () => {
    const { cwd, commit } = repository();

    writeFileSync(join(cwd, 'ordinary.ts'), 'return left + right;\n');

    const base = commit();

    chmodSync(join(cwd, 'ordinary.ts'), 0o755);

    const head = commit();

    expect(readReviewerDiff(base, head, cwd).diff.files).toEqual([{ path: 'ordinary.ts', text: null }]);
});

it('selects through the CLI with saved modes and custom rules, atomically starting Review without tracker sync', async () => {
    const { cwd, commit } = repository();
    const data = directory();
    const records = await openWorkRecords(workRecordsPath(data));
    const record = records.create({ title: 'Review fixture', repository: 'example/repo', kind: 'feature' });
    const before = records.read(record.workId);

    records.close();

    const settings = defaultFactorySettings();

    settings.reviewers[0]!.mode = { kind: 'never' };
    settings.reviewers.push({
        id: 'compatibility',
        name: 'Compatibility',
        mode: {
            kind: 'on-trigger',
            trigger: {
                version: 1,
                kind: 'rules',
                any: [{ target: 'diff-text', pattern: 'oldCall' }],
            },
        },
        instructions: { kind: 'revision', revision: 1 },
        revisions: [{ revision: 1, text: 'Check callers.' }],
    });
    writeFactorySettings(settings, data);
    mkdirSync(join(cwd, 'apps/server/src/github'), { recursive: true });
    writeFileSync(join(cwd, 'README.md'), 'fetch(url);\noldCall\n');
    writeFileSync(
        join(cwd, 'apps/server/src/github/github.ts'),
        'export async function load(): Promise<string> { return ""; }\n',
    );

    const base = commit();

    writeFileSync(join(cwd, 'README.md'), 'fetch(url);\nnewCall\n');
    writeFileSync(
        join(cwd, 'apps/server/src/github/github.ts'),
        'export async function load<T extends object>(): Promise<Map<string, T>> { return new Map(); }\n',
    );

    const head = commit();

    mkdirSync(join(cwd, 'nested'));

    const command = [
        '--disable-warning=ExperimentalWarning',
        join(import.meta.dirname, 'cli.ts'),
        'select-reviewers',
        record.workId,
        '--base',
        base,
        '--head',
        head,
        '--data-dir',
        data,
    ];
    const run = () =>
        execFileSync(process.execPath, command, {
            cwd: join(cwd, 'nested'),
            encoding: 'utf8',
            env: { ...process.env, GH_PATH: '/unavailable/gh' },
        });
    const output = run();

    writeFileSync(join(cwd, '.gitattributes'), '*.md binary\n');
    expect(run()).toBe(output);

    const selection = JSON.parse(output);

    expect(selection).toMatchObject({
        workId: record.workId,
        base,
        head,
        root: realpathSync(cwd),
        complete: true,
        triggerVersion: 3,
    });
    expect(
        selection.reviewers.filter((entry: { run: boolean }) => entry.run).map((entry: { id: string }) => entry.id),
    ).toEqual(['compatibility']);
    expect(selection.reviewers.find((entry: { id: string }) => entry.id === 'ui')).toMatchObject({
        run: false,
        outcome: 'unmatched',
        rule: 'ui.no-signal',
    });

    const reopened = await openWorkRecords(workRecordsPath(data));

    expect(reopened.read(record.workId)).toMatchObject({
        status: 'Review',
        buildPhase: 'review',
        revision: before.revision + 2,
    });
    expect(reopened.reviewRounds(record.workId)).toEqual([]);
    reopened.close();
}, 30_000);

it.each([false, true])(
    'review return selects the previous-head delta and records it (PR feedback: %s)',
    async (prFeedback) => {
        const { cwd, commit } = repository();
        const data = directory();
        const records = await openWorkRecords(workRecordsPath(data));
        let work = records.create({
            title: 'Verify return',
            repository: 'example/repo',
            kind: 'feature',
            status: prFeedback ? 'Review' : 'Verify',
        });
        const base = commit();

        writeFileSync(join(cwd, 'index.html'), '<button>Run greeting</button>\n');

        const reviewed = commit();

        records.recordReviewRound(work.workId, work.revision, {
            base: reviewed,
            reviewers: [{ axis: 'code', verdict: 'approve', findings: [] }],
        });
        work = records.setPullRequest(work.workId, records.read(work.workId).revision, 'example/repo#8');
        work = records.addThread(work.workId, work.revision, 'build-owner', 'build');

        if (!prFeedback) {
            records.observeVerificationHead(work.workId, work.pullRequest!, reviewed);
            records.recordVerification(work.workId, records.read(work.workId).revision, {
                pr: work.pullRequest!,
                head: reviewed,
                result: 'fail',
                note: 'Clarify documentation.',
                testSteps: 'Press greeting.',
                by: 'User',
            });
        }

        writeFileSync(join(cwd, 'README.md'), 'Greeting instructions.\n');

        const head = commit();

        records.close();

        const run = (...args: string[]) =>
            JSON.parse(
                execFileSync(
                    process.execPath,
                    [
                        join(import.meta.dirname, 'cli.ts'),
                        ...args,
                        ...(prFeedback && args[0] === 'select-reviewers' ? ['--feedback-head', reviewed] : []),
                        '--data-dir',
                        data,
                    ],
                    {
                        cwd,
                        encoding: 'utf8',
                    },
                ),
            );
        const selection = run('select-reviewers', work.workId, '--base', base, '--head', head);

        expect(selection).toMatchObject({ base: reviewed, head, triggerVersion: 3 });
        expect(run('select-reviewers', work.workId, '--base', base, '--head', head)).toEqual(selection);
        expect(selection.reviewers.filter((r: { run: boolean }) => r.run).map((r: { id: string }) => r.id)).toEqual([
            'code',
        ]);
        expect(
            selection.reviewers.every((r: { reason: string }) =>
                r.reason.includes(
                    `${prFeedback ? 'PR review feedback' : 'Verify rejection'}; delta ${reviewed}..${head}`,
                ),
            ),
        ).toBe(true);

        const round = join(data, 'return.json');

        writeFileSync(
            round,
            JSON.stringify({ base: head, reviewers: [{ axis: 'code', verdict: 'approve', findings: [] }] }),
        );
        run(
            'record-review-round',
            work.workId,
            '--revision',
            String(run('read', work.workId).revision),
            '--file',
            round,
        );

        const saved = run('review-rounds', work.workId)[1];

        writeFileSync(join(cwd, 'index.html'), '<button>Check greeting</button>\n');

        const visible = commit();
        const next = run('select-reviewers', work.workId, '--base', base, '--head', visible);

        expect(next.base).toBe(head);
        expect(next.reviewers.filter((r: { run: boolean }) => r.run).map((r: { id: string }) => r.id)).toEqual([
            'code',
            'performance',
            'ui',
        ]);
        writeFileSync(
            round,
            JSON.stringify({ base: visible, reviewers: [{ axis: 'code', verdict: 'approve', findings: [] }] }),
        );
        expect(() =>
            run(
                'record-review-round',
                work.workId,
                '--revision',
                String(run('read', work.workId).revision),
                '--file',
                round,
            ),
        ).toThrow(/Missing results/);

        expect(saved.reviewers).toHaveLength(4);
        expect(saved.reviewers.find((r: { axis: string }) => r.axis === 'ui')).toMatchObject({
            verdict: 'skipped',
            selection: {
                triggerVersion: 3,
                reason: expect.stringContaining(prFeedback ? 'PR review feedback; delta' : 'Verify rejection; delta'),
            },
        });
    },
    30_000,
);

it('accepts historical reviewer selections saved under trigger versions 1 and 2', async () => {
    const data = directory();
    const records = await openWorkRecords(workRecordsPath(data));
    const base = '1'.repeat(40);

    for (const triggerVersion of [1, 2] as const) {
        const work = records.create({
            title: `Historical v${triggerVersion}`,
            repository: 'example/repo',
            kind: 'feature',
        });
        const head = String(triggerVersion + 1).repeat(40);

        records.saveReviewerSelection(work.workId, {
            workId: work.workId,
            base,
            head,
            reviewers: [
                {
                    id: 'code',
                    triggerVersion,
                    outcome: 'matched',
                    rule: 'mode.always',
                    evidence: 'Saved mode is always.',
                    reason: 'matched: mode.always: Saved mode is always.',
                    run: true,
                },
            ],
        });
        expect(records.reviewerSelection(work.workId)?.reviewers[0]?.triggerVersion).toBe(triggerVersion);

        const current = records.read(work.workId);

        records.recordSelectedReviewRound(work.workId, current.revision, {
            base: head,
            reviewers: [{ axis: 'code', verdict: 'approve', findings: [] }],
        });
        expect(records.reviewRounds(work.workId)[0]?.reviewers[0]?.selection?.triggerVersion).toBe(triggerVersion);
    }

    const unsupported = records.create({
        title: 'Unsupported v4',
        repository: 'example/repo',
        kind: 'feature',
    });

    expect(() =>
        records.saveReviewerSelection(unsupported.workId, {
            workId: unsupported.workId,
            base,
            head: '4'.repeat(40),
            reviewers: [
                {
                    id: 'code',
                    triggerVersion: 4 as never,
                    outcome: 'matched',
                    rule: 'mode.always',
                    evidence: 'Saved mode is always.',
                    reason: 'matched: mode.always: Saved mode is always.',
                    run: true,
                },
            ],
        }),
    ).toThrow(WorkRecordError);
    expect(records.reviewerSelection(unsupported.workId)).toBeNull();

    records.close();
});
