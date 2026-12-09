import { defaultFactorySettings } from '@lar-factory/shared/factory-settings';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import { agentWrites } from './agent-writes.ts';
import { readFactorySettings, writeFactorySettings } from './factory-settings.ts';
import { finishRoleAttempt, roleCommand } from './role-command.ts';
import { openWorkRecords, workRecordsPath, type WorkRecords } from './work-records.ts';

const fixtures: { dir: string; records: WorkRecords }[] = [];

afterEach(() => {
    for (const { dir, records } of fixtures.splice(0)) {
        records.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

async function fixture(
    instanceId = 'codex',
    effort: string | null = 'high',
    {
        earlier = false,
        kind = 'build',
        model = 'configured',
        options = [],
        capabilityOptions = [{ id: instanceId === 'claude' ? 'effort' : 'reasoningEffort', values: ['high'] }],
    }: {
        earlier?: boolean;
        kind?: 'build' | 'shaping';
        model?: string;
        options?: { id: string; value: string | boolean }[];
        capabilityOptions?: { id: string; values: (string | boolean)[]; default?: string | boolean }[];
    } = {},
) {
    const dir = mkdtempSync(join(tmpdir(), "lar-role-O'Brien-"));
    const records = await openWorkRecords(workRecordsPath(dir));

    fixtures.push({ dir, records });

    const settings = defaultFactorySettings();

    settings.threadKinds[kind] = { model: { instanceId, model }, ...(effort && { effort }) };
    settings.reviewers.push({
        id: 'custom',
        name: 'Custom',
        mode: { kind: 'always' },
        instructions: { kind: 'revision', revision: 1 },
        revisions: [{ revision: 1, text: 'Frozen custom instructions' }],
    });
    writeFactorySettings(settings, dir);

    const { workId } = records.create({
        title: 'Role command fixture',
        repository: 'test/repo',
        kind: kind === 'shaping' ? 'concept' : 'build',
    });

    records.snapshotRun(workId, records.read(workId).revision, {
        runId: 'frozen-run',
        kind,
        ...(options.length > 0 && { projectDefault: { instanceId, model, options } }),
        skills: [],
        packaged: {
            version: 'fixture',
            reviewers: { code: 'Frozen Code', security: 'Security', ui: 'UI', performance: 'Performance' },
        },
    });

    // A run saved before launches were recorded has no new-run mark.
    if (earlier) {
        const db = new DatabaseSync(workRecordsPath(dir));

        db.prepare('DELETE FROM new_runs WHERE work_id=?').run(workId);
        db.close();
    }

    const shape = join(dir, 'shape.md');
    const build = join(dir, 'build.md');
    const capabilities = join(dir, 'capabilities.json');
    const task = join(dir, 'task.md');

    for (const path of [shape, build, join(dir, 'lar-work')]) writeFileSync(path, 'fixture');

    writeFileSync(task, 'Implement the brief.');
    writeFileSync(
        capabilities,
        JSON.stringify({
            providers: [
                {
                    providerInstanceId: instanceId,
                    canRunChildTask: true,
                    models: [{ id: model, options: capabilityOptions }],
                },
            ],
        }),
    );

    const processCli = (args: string[], input?: string, env: Record<string, string | undefined> = {}) =>
        spawnSync(
            process.execPath,
            ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'cli.ts'), ...args, '--data-dir', dir],
            {
                encoding: 'utf8',
                timeout: 20_000,
                input,
                env: {
                    ...process.env,
                    LAR_FACTORY_BIN: dir,
                    LAR_FACTORY_SHAPE_SKILL: shape,
                    LAR_FACTORY_BUILD_SKILL: build,
                    LAR_FACTORY_AZURE_READ_ONLY: '1',
                    ...env,
                },
            },
        );
    const cli = async (args: string[], input?: string, env: Record<string, string | undefined> = {}) => {
        let stdout = '';
        let stderr = '';
        const out = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
            stdout += String(chunk);

            return true;
        });
        const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderr += String(chunk);

            return true;
        });

        for (const [key, value] of Object.entries({
            LAR_FACTORY_BIN: dir,
            LAR_FACTORY_SHAPE_SKILL: shape,
            LAR_FACTORY_BUILD_SKILL: build,
            LAR_FACTORY_AZURE_READ_ONLY: '1',
            ...env,
        }))
            vi.stubEnv(key, value);

        try {
            if (input !== undefined && !args.includes('--file')) {
                const file = join(dir, 'stdin-fixture.json');

                writeFileSync(file, input);
                args = [...args, '--file', file];
            }

            const status = await roleCommand(args[0]!, [...args.slice(1), '--data-dir', dir]);

            return { status, stdout, stderr };
        } finally {
            out.mockRestore();
            err.mockRestore();
            vi.unstubAllEnvs();
        }
    };
    const launch = (role = 'implementer', extra: string[] = [], env?: Record<string, string | undefined>) =>
        cli(
            [
                'role-launch',
                workId,
                '--run-id',
                'frozen-run',
                '--role',
                role,
                '--capabilities',
                capabilities,
                '--task',
                task,
                ...extra,
            ],
            undefined,
            env,
        );
    const finish = (executionId: string, input: unknown, extra: string[] = []) =>
        cli(
            ['role-finish', workId, '--execution-id', executionId, ...extra],
            typeof input === 'string' ? input : JSON.stringify(input),
        );

    return { dir, records, workId, shape, build, capabilities, task, launch, finish, processCli };
}

it.each([
    ['saved before launches were recorded', true],
    ['with no recorded launch', false],
])(
    'prints exact targets for every claude role of a run %s, using advertised effort, frozen instructions and the environment paths',
    async (_name, earlier) => {
        const f = await fixture('claude', 'high', { earlier });

        // Later Settings must not affect any role launched in this run.
        const changed = readFactorySettings(f.dir).settings;

        changed.threadKinds.build = { model: { instanceId: 'later', model: 'later' }, effort: 'low' };
        changed.reviewers.find((reviewer) => reviewer.id === 'custom')!.name = 'Later name';
        writeFactorySettings(changed, f.dir);

        for (const [role, label] of Object.entries({
            thread: 'Build',
            explore: 'Explore',
            diagnose: 'Diagnose',
            research: 'Research',
            prototype: 'Prototype',
            planner: 'Planner',
            implementer: 'Implementer',
            checks: 'Checks',
            'domain-docs': 'Domain docs',
            fixer: 'Fixer',
            approver: 'Approver',
            'ci-fixer': 'Ci fixer',
            doubt: 'Doubt',
            'reviewer:code': 'Code review',
            'reviewer:security': 'Security review',
            'reviewer:ui': 'UI review',
            'reviewer:performance': 'Performance review',
            'reviewer:custom': 'Custom review',
        })) {
            const result = await f.launch(role);

            expect(result.stderr).toBe('');
            expect(result.status).toBe(0);

            const args = JSON.parse(result.stdout);
            const attempt = f.records.runSettings(f.workId).roleRuns.at(-1)!;

            expect(args.target).toEqual({
                providerInstanceId: 'claude',
                model: 'configured',
                options: { effort: 'high' },
            });

            const title = `${label} · Role command fixture`;

            expect(args.title).toBe(title);
            expect(args.task.split('\n')[0]).toBe(title);
            expect(args.task).toContain('\n\n<!-- factory-runtime:start -->\n');
            expect(args.task).toContain('<!-- factory-runtime:end -->');
            expect(args.runtimeMode).toBe('inherit');
            expect(args.clientRequestId).toBe(attempt.executionId);
            expect(args.isolation).toBe(['implementer', 'prototype'].includes(role) ? 'worktree' : 'shared');
            expect(args.task).toContain(`work ID ${f.workId}; run ID frozen-run`);
            expect(args.task).toContain(`Read ${f.build} first`);
            expect(args.task).toContain(JSON.stringify({ 'lar-shape': f.shape, 'lar-build': f.build }));
            expect(args.task).toContain("'\\''");
            expect(args.task).toContain('export LAR_FACTORY_DATA_DIR=');
            expect(args.task).toContain(`export PATH='${f.dir.replaceAll("'", "'\\''")}':"$PATH"`);
            expect(args.task).toContain("export LAR_FACTORY_RUN_ID='frozen-run'");
            expect(args.task).toContain("export LAR_FACTORY_AZURE_READ_ONLY='1'");
            expect(args.task).toContain('All Azure DevOps organizations are read-only.');
            expect(args.task).toContain(`Use '${join(f.dir, 'lar-work').replaceAll("'", "'\\''")}' for work records.`);
            expect(args.task).toContain('Frozen project skills: []\nFrozen build method: Prove it\nFrozen retro: on\n');
            expect(args.task).toContain('shared/orchestration.md');
            expect(args.task).toContain('Implement the brief.');

            if (earlier) {
                expect(args.task).toContain('export LAR_FACTORY_BIN=');
                expect(args.task).toContain('export LAR_FACTORY_SHAPE_SKILL=');
                expect(args.task).toContain('export LAR_FACTORY_BUILD_SKILL=');
                expect(args.task).toContain('Frozen role settings: ');
                expect(args.task).toContain('Frozen retro: on\nFor every child role');
                expect(args.task).toContain('role-finish');
                expect(args.task).toContain('Select reviewers with --run-id frozen-run');
            } else {
                expect(args.task).not.toMatch(/LAR_FACTORY_(?:BIN|SHAPE_SKILL|BUILD_SKILL)/);
                expect(args.task).not.toContain('Frozen role settings');
                expect(args.task).not.toContain('role-finish');
                expect(args.task).not.toContain('Select reviewers');
                expect(args.task.match(/"lar-shape"/g)).toHaveLength(1);
            }

            if (role === 'reviewer:custom') expect(args.task).toContain('Frozen custom instructions');

            if (role === 'reviewer:code') expect(args.task).toContain('Frozen Code');
        }
    },
    30_000,
);

it('prints explicit empty options and reuses an execution ID for launch recovery', async () => {
    const f = await fixture('codex', null);
    const first = await f.launch('planner', ['--execution-id', 'stable-attempt']);
    const again = await f.launch('planner', ['--execution-id', 'stable-attempt']);

    expect(first.status).toBe(0);
    expect(again.stdout).toBe(first.stdout);
    expect(JSON.parse(first.stdout).target.options).toEqual({});
    expect(f.records.runSettings(f.workId).roleRuns).toHaveLength(1);
});

it('records capability and missing-entry holds without printing delegate arguments', async () => {
    const f = await fixture();

    writeFileSync(f.capabilities, JSON.stringify({ providers: [] }));

    const unavailable = await f.launch();

    expect(unavailable.status).toBe(1);
    expect(unavailable.stdout).toBe('');
    expect(unavailable.stderr).toContain('codex/configured is unavailable');
    expect(f.records.read(f.workId).needsYou).toContain('codex/configured is unavailable');
    expect(f.records.runSettings(f.workId).roleRuns[0]).toMatchObject({ result: 'failed', report: null, actual: null });

    const g = await fixture();
    const missing = await g.launch('approver', [], { LAR_FACTORY_BUILD_SKILL: join(g.dir, 'missing.md') });

    expect(missing.status).toBe(1);
    expect(missing.stdout).toBe('');
    expect(g.records.read(g.workId).needsYou).toContain('missing.md');
});

it("reads the run's most recent recorded launch instead of the environment paths", async () => {
    const f = await fixture();
    const recorded = mkdtempSync(join(tmpdir(), 'lar-launch-'));
    const entries = {
        'lar-shape': join(recorded, 'lar-shape/SKILL.md'),
        'lar-build': join(recorded, 'lar-build/SKILL.md'),
    };

    fixtures.push({ dir: recorded, records: { close() {} } as WorkRecords });
    mkdirSync(join(recorded, 'lar-shape'));
    mkdirSync(join(recorded, 'lar-build'));
    mkdirSync(join(recorded, 'bin'));

    for (const path of [...Object.values(entries), join(recorded, 'bin/lar-work')]) writeFileSync(path, 'fixture');

    f.records.recordRunLaunch(f.workId, {
        runId: 'frozen-run',
        executionId: 'first-launch',
        skillEntries: { 'lar-shape': f.shape, 'lar-build': f.build },
        bin: f.dir,
    });
    f.records.recordRunLaunch(f.workId, {
        runId: 'frozen-run',
        executionId: 'retry',
        skillEntries: entries,
        bin: join(recorded, 'bin'),
    });

    const unset = {
        LAR_FACTORY_BIN: undefined,
        LAR_FACTORY_SHAPE_SKILL: undefined,
        LAR_FACTORY_BUILD_SKILL: undefined,
    };
    const result = await f.launch('implementer', [], unset);

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);

    const { task } = JSON.parse(result.stdout);

    expect(task).toContain(`Read ${entries['lar-build']} first`);
    expect(task).toContain(`Factory skill entries: ${JSON.stringify(entries)}`);
    expect(task).toContain(`export PATH='${join(recorded, 'bin')}':"$PATH"`);
    expect(task).toContain(`Use '${join(recorded, 'bin/lar-work')}' for work records.`);
    expect(task).not.toContain(f.build);

    // A recorded path that no longer exists holds, as a missing environment path does.
    rmSync(entries['lar-shape']);

    const moved = await f.launch('approver', [], unset);

    expect(moved.status).toBe(1);
    expect(moved.stdout).toBe('');
    expect(f.records.read(f.workId).needsYou).toContain(entries['lar-shape']);
});

it.each([
    ['saved before launches were recorded', true],
    ['made with snapshot-run', false],
])('holds a run %s with no recorded launch when the environment paths are missing', async (_name, earlier) => {
    const f = await fixture('codex', 'high', { earlier });
    const missing = await f.launch('planner', [], { LAR_FACTORY_BIN: undefined });

    expect(missing.status).toBe(1);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toContain('LAR_FACTORY_BIN');
    expect(f.records.read(f.workId).needsYou).toContain('LAR_FACTORY_BIN');
});

const reported = (overrides: Record<string, unknown> = {}) => ({
    taskId: 't3-task',
    providerInstanceId: 'codex',
    model: 'configured',
    executedModel: 'configured',
    options: [{ id: 'reasoningEffort', value: 'high' }],
    status: 'completed',
    hasPendingChildRuns: false,
    ...overrides,
});

it('recovers a grouped brief review on the shaping run owner while keeping each child review separate', async () => {
    const f = await fixture('codex', 'high', { kind: 'shaping' });
    const children = ['producer', 'consumer'].map((name) =>
        f.records.createPart({
            parentId: f.workId,
            parentRevision: f.records.read(f.workId).revision,
            title: name,
            repository: `test/${name}`,
            kind: 'build',
            body: `## What\nDeliver the ${name} part.`,
            blockerIds: [],
        }),
    );
    const child = children[0]!;
    const before = f.records.read(child.workId);
    const input = join(f.dir, 'attempt.json');

    writeFileSync(input, JSON.stringify({ runId: 'frozen-run', executionId: 'wrong-owner', role: 'doubt' }));

    // Both public launch paths reject a parent's run paired with a child work ID.
    const refused = [
        f.processCli([
            'role-launch',
            child.workId,
            '--run-id',
            'frozen-run',
            '--role',
            'doubt',
            '--capabilities',
            f.capabilities,
            '--task',
            f.task,
        ]),
        f.processCli(['start-role-run', child.workId, '--revision', String(before.revision), '--file', input]),
    ];

    for (const result of refused) {
        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain(`No run frozen-run belongs to ${child.workId}.`);
    }
    expect(f.records.read(child.workId)).toEqual(before);
    expect(f.records.runSettings(f.workId).roleRuns).toEqual([]);

    // Retry with the supplied runtime's owner, carrying both exact review packages.
    const packages = children.map(({ workId }) => f.records.doubtPackage(workId));

    writeFileSync(f.task, JSON.stringify(packages));

    const launched = await f.launch('doubt');

    expect(launched.status).toBe(0);

    const args = JSON.parse(launched.stdout);

    expect(args.task).toContain(`work ID ${f.workId}; run ID frozen-run`);
    expect(args.task).toContain(`Read ${f.shape} first`);
    expect(args.task).toContain(JSON.stringify(packages));
    expect(args.target).toEqual({
        providerInstanceId: 'codex',
        model: 'configured',
        options: { reasoningEffort: 'high' },
    });
    expect((await f.finish(args.clientRequestId, reported())).status).toBe(0);
    expect(f.records.runSettings(f.workId).roleRuns).toEqual([
        expect.objectContaining({ workId: f.workId, runId: 'frozen-run', role: 'doubt', result: 'completed' }),
    ]);

    for (const pack of packages) {
        f.records.recordDoubt(pack.workId, pack.packageDigest, args.clientRequestId, 'Clean fixture review.');
        expect(f.records.currentDoubt(pack.workId)).toMatchObject({
            identity: args.clientRequestId,
            packageDigest: pack.packageDigest,
        });
        expect(f.records.runSettings(pack.workId)).toEqual({ workId: pack.workId, runs: [], roleRuns: [] });
        expect(f.records.read(pack.workId).needsYou).toBeNull();
    }
    expect(f.records.read(f.workId).needsYou).toBeNull();
}, 30_000);

it('configured child roles preserve the skill stage owner', async () => {
    const f = await fixture();

    const { intent, record } = f.records.recordLaunchIntent(f.workId, f.records.read(f.workId).revision, 'build');

    f.records.resolveLaunchIntent(f.workId, record.revision, intent.intentId, { threadId: 'owner' });

    const owners = f.records.threads(f.workId);
    const launched = await f.launch('implementer');

    expect(launched.status).toBe(0);

    const { clientRequestId, target } = JSON.parse(launched.stdout);

    expect(target).toEqual({
        providerInstanceId: 'codex',
        model: 'configured',
        options: { reasoningEffort: 'high' },
    });
    expect((await f.finish(clientRequestId, reported({ childThreadId: 'implementer' }))).status).toBe(0);
    expect(f.records.runSettings(f.workId).roleRuns.at(-1)).toMatchObject({
        role: 'implementer',
        result: 'completed',
    });
    expect(f.records.threads(f.workId)).toEqual(owners);
    expect(f.records.launchIntents({ workId: f.workId, unresolved: true })).toEqual([]);
});

it('finishes from a file and preserves T3 evidence', async () => {
    const f = await fixture();
    const { clientRequestId } = JSON.parse((await f.launch()).stdout);
    const result = await f.finish(clientRequestId, reported());

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
        result: 'completed',
        report: {
            source: 't3',
            reference: 't3-task',
            actual: { model: { instanceId: 'codex', model: 'configured' }, effort: 'high' },
        },
    });
    expect(f.records.read(f.workId).needsYou).toBeNull();

    const file = join(f.dir, 'result.json');

    writeFileSync(file, JSON.stringify({ structuredContent: reported() }));
    expect((await f.finish(clientRequestId, '', ['--file', file])).status).toBe(0);

    // Contradictory evidence is an agent hold and cannot overwrite a completed report.
    expect((await f.finish(clientRequestId, reported({ executedModel: 'other' }))).status).toBe(1);
    expect(f.records.read(f.workId).needsYou).toBeNull();
    expect(f.records.runSettings(f.workId).roleRuns.at(-1)!.actual!.model!.model).toBe('configured');
});

for (const [name, input] of [
    ['executed model', reported({ executedModel: 'substituted' })],
    ['unavailable', reported({ status: 'failed' })],
    ['unfinished children', reported({ hasPendingChildRuns: true })],
] as const) {
    it(`holds and exits non-zero on ${name}`, async () => {
        const f = await fixture();
        const { clientRequestId } = JSON.parse((await f.launch()).stdout);
        const result = await f.finish(clientRequestId, input);
        const attempt = f.records.runSettings(f.workId).roleRuns.at(-1)!;

        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(attempt.result).toBe('failed');
        expect(attempt.failure).toBeTruthy();
        expect(f.records.read(f.workId).needsYou).toBeNull();
        expect(result.stderr).toContain(attempt.failure!);
    });
}

it('routes the executable commands and reads a terminal T3 result from stdin', async () => {
    const f = await fixture();
    const launch = f.processCli([
        'role-launch',
        f.workId,
        '--run-id',
        'frozen-run',
        '--role',
        'checks',
        '--capabilities',
        f.capabilities,
        '--task',
        f.task,
    ]);

    expect(launch.status).toBe(0);

    const { clientRequestId } = JSON.parse(launch.stdout);
    const finish = f.processCli(
        ['role-finish', f.workId, '--execution-id', clientRequestId],
        JSON.stringify(reported()),
    );

    expect(finish.status).toBe(0);
    expect(JSON.parse(finish.stdout).result).toBe('completed');
}, 30_000);

it('keeps role runtime prompts out of product records after the title line', async () => {
    const f = await fixture();
    const result = await f.launch('explore');
    const args = JSON.parse(result.stdout);
    const before = f.records.read(f.workId);

    expect(result.status).toBe(0);
    expect(args.title).toBe('Explore · Role command fixture');
    expect(() => f.records.setBody(f.workId, before.revision, 'brief', args.task)).toThrow(/product content/i);
    expect(f.records.read(f.workId)).toEqual(before);
});

it('accepts provider default options and model suffixes while holding on actual mismatches', async () => {
    const check = async (
        providerInstanceId: string,
        model: string,
        effort: string | null,
        options: { id: string; value: string | boolean }[],
        capabilityOptions: { id: string; values: (string | boolean)[]; default?: string | boolean }[],
        cases: [Record<string, unknown>, 0 | 1][],
    ) => {
        const f = await fixture(providerInstanceId, effort, { model, options, capabilityOptions });

        for (const [overrides, status] of cases) {
            const { clientRequestId } = JSON.parse((await f.launch('planner')).stdout);
            const result = await f.finish(
                clientRequestId,
                reported({ providerInstanceId, model, executedModel: model, options: [], ...overrides }),
            );

            expect(result.status).toBe(status);
        }
    };

    const agCaps = [{ id: 'thought_level', values: ['low', 'medium', 'high'], default: 'high' }];
    const claudeCaps = [
        { id: 'effort', values: ['low', 'medium', 'high'], default: 'medium' },
        { id: 'fastMode', values: [false, true] },
    ];
    const codexCaps = [
        { id: 'reasoningEffort', values: ['low', 'medium', 'high'], default: 'low' },
        { id: 'serviceTier', values: ['default', 'priority'], default: 'default' },
    ];

    await check('antigravity', 'gemini-4-neon', null, [], agCaps, [[{ executedModel: 'gemini-4-neon-high' }, 0]]);
    await check('antigravity', 'gemini-4-neon', 'medium', [], agCaps, [
        [{ options: [{ id: 'thought_level', value: 'medium' }] }, 0],
        [{ executedModel: 'gemini-4-neon-medium' }, 0],
        [{ options: [{ id: 'thought_level', value: 'high' }] }, 1],
        [
            {
                options: [
                    { id: 'thought_level', value: 'medium' },
                    { id: 'effort', value: 'medium' },
                ],
            },
            1,
        ],
    ]);
    await check('antigravity', 'gemini-4-neon', null, [{ id: 'thought_level', value: 'low' }], agCaps, [
        [{ options: [{ id: 'thought_level', value: 'low' }] }, 0],
        [{ executedModel: 'gemini-4-neon-low' }, 0],
        [{ executedModel: 'gemini-4-neon-high' }, 1],
        [{}, 1],
    ]);
    await check('claudeAgent', 'claude-opus-5-5', null, [], claudeCaps, [
        [
            {
                options: [
                    { id: 'effort', value: 'medium' },
                    { id: 'fastMode', value: false },
                ],
            },
            0,
        ],
    ]);
    await check('claudeAgent', 'claude-opus-5-5', 'high', [], claudeCaps, [
        [
            {
                options: [
                    { id: 'effort', value: 'high' },
                    { id: 'fastMode', value: false },
                ],
            },
            0,
        ],
        [
            {
                options: [
                    { id: 'effort', value: 'high' },
                    { id: 'fastMode', value: true },
                ],
            },
            1,
        ],
    ]);
    await check('codex', 'gpt-6.2-sol', null, [], codexCaps, [
        [
            {
                options: [
                    { id: 'reasoningEffort', value: 'low' },
                    { id: 'serviceTier', value: 'default' },
                ],
            },
            0,
        ],
        [{ executedModel: 'gpt-6.2-astra' }, 1],
        [{ providerInstanceId: 'other' }, 1],
        [{ options: [{ id: 'serviceTier', value: 'priority' }] }, 1],
        [{ options: [{ id: 'unlisted', value: 'default' }] }, 1],
    ]);
});

it('keeps exact matching for legacy role runs saved without saved option defaults', async () => {
    const f = await fixture('antigravity', null, {
        model: 'gemini-4-neon',
        capabilityOptions: [{ id: 'thought_level', values: ['low', 'high'], default: 'high' }],
    });
    const base = { providerInstanceId: 'antigravity', model: 'gemini-4-neon', options: [] };

    for (const [executionId, executedModel, status] of [
        ['legacy-exact', 'gemini-4-neon', 0],
        ['legacy-default', 'gemini-4-neon-high', 1],
    ] as const) {
        f.records.startRoleRun(f.workId, f.records.read(f.workId).revision, {
            runId: 'frozen-run',
            executionId,
            role: 'planner',
            launchOptions: [],
        });
        expect((await f.finish(executionId, reported({ ...base, executedModel }))).status).toBe(status);
    }
});

it('propagates stage-inherited thought_level through role-launch and role-finish for approver and custom reviewers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lar-role-stage-'));
    const records = await openWorkRecords(workRecordsPath(dir));

    fixtures.push({ dir, records });

    const settings = defaultFactorySettings();

    settings.stages.building = { model: { instanceId: 'antigravity', model: 'gemini-4-neon' }, effort: 'high' };
    settings.stages.review = { effort: 'medium' };
    settings.reviewers.push({
        id: 'api',
        name: 'API',
        mode: { kind: 'always' },
        instructions: { kind: 'revision', revision: 1 },
        revisions: [{ revision: 1, text: 'Check API contracts.' }],
    });
    writeFactorySettings(settings, dir);

    const { workId } = records.create({ title: 'Stage role fixture', repository: 'test/repo', kind: 'build' });

    records.snapshotRun(workId, records.read(workId).revision, {
        runId: 'stage-run',
        kind: 'build',
        skills: [],
        packaged: {
            version: 'fixture',
            reviewers: { code: 'Code', security: 'Security', ui: 'UI', performance: 'Performance' },
        },
    });

    const shape = join(dir, 'shape.md');
    const build = join(dir, 'build.md');
    const capabilities = join(dir, 'capabilities.json');
    const task = join(dir, 'task.md');

    for (const path of [shape, build, join(dir, 'lar-work')]) writeFileSync(path, 'fixture');
    writeFileSync(task, 'Review the changes.');
    writeFileSync(
        capabilities,
        JSON.stringify({
            providers: [
                {
                    providerInstanceId: 'antigravity',
                    canRunChildTask: true,
                    models: [
                        {
                            id: 'gemini-4-neon',
                            options: [{ id: 'thought_level', values: ['low', 'medium', 'high'], default: 'high' }],
                        },
                    ],
                },
            ],
        }),
    );

    const run = async (args: string[], stdin?: string) => {
        let stdout = '';
        let stderr = '';
        const out = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
            stdout += String(chunk);

            return true;
        });
        const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderr += String(chunk);

            return true;
        });

        for (const [key, value] of Object.entries({
            LAR_FACTORY_BIN: dir,
            LAR_FACTORY_SHAPE_SKILL: shape,
            LAR_FACTORY_BUILD_SKILL: build,
        }))
            vi.stubEnv(key, value);

        try {
            if (stdin !== undefined) {
                const file = join(dir, 'finish.json');

                writeFileSync(file, stdin);
                args = [...args, '--file', file];
            }

            const status = await roleCommand(args[0]!, [...args.slice(1), '--data-dir', dir]);

            return { status, stdout, stderr };
        } finally {
            out.mockRestore();
            err.mockRestore();
            vi.unstubAllEnvs();
        }
    };

    for (const role of ['approver', 'reviewer:api'] as const) {
        const launched = await run([
            'role-launch',
            workId,
            '--run-id',
            'stage-run',
            '--role',
            role,
            '--capabilities',
            capabilities,
            '--task',
            task,
        ]);

        expect(launched.stderr).toBe('');
        expect(launched.status).toBe(0);

        const args = JSON.parse(launched.stdout);

        expect(args.target).toEqual({
            providerInstanceId: 'antigravity',
            model: 'gemini-4-neon',
            options: { thought_level: 'medium' },
        });

        const finished = await run(
            ['role-finish', workId, '--execution-id', args.clientRequestId],
            JSON.stringify(
                reported({
                    providerInstanceId: 'antigravity',
                    model: 'gemini-4-neon',
                    executedModel: 'gemini-4-neon',
                    options: [{ id: 'thought_level', value: 'medium' }],
                }),
            ),
        );

        expect(finished.stderr).toBe('');
        expect(finished.status).toBe(0);
    }
});

it('exits 0 idempotently and preserves the saved record after a board-recorded completion, while rejecting mismatches', async () => {
    const f = await fixture('codex', 'high', {
        model: 'gpt-6.2-sol',
        options: [
            { id: 'serviceTier', value: 'priority' },
            { id: 'cyberAccessProgram', value: 'standard' },
        ],
        capabilityOptions: [
            { id: 'reasoningEffort', values: ['low', 'medium', 'high'], default: 'low' },
            { id: 'serviceTier', values: ['default', 'priority'], default: 'default' },
            { id: 'cyberAccessProgram', values: ['standard'], default: 'standard' },
        ],
    });
    const { clientRequestId } = JSON.parse((await f.launch('implementer')).stdout);
    const saved = f.records.finishRoleRun(f.workId, f.records.read(f.workId).revision, {
        executionId: clientRequestId,
        result: 'completed',
        summary: 'Board recorded summary.',
        report: {
            source: 't3',
            reference: 't3-task',
            actual: {
                model: { instanceId: 'codex', model: 'gpt-6.2-sol' },
                effort: 'high',
                options: [
                    { id: 'serviceTier', value: 'priority' },
                    { id: 'cyberAccessProgram', value: 'standard' },
                ],
            },
        },
    });
    const beforeRevision = f.records.read(f.workId).revision;
    const base = {
        providerInstanceId: 'codex',
        model: 'gpt-6.2-sol',
        executedModel: 'gpt-6.2-sol',
        options: [
            { id: 'cyberAccessProgram', value: 'standard' },
            { id: 'reasoningEffort', value: 'high' },
            { id: 'serviceTier', value: 'priority' },
        ],
    };

    // Omitted summary and reordered report options succeed idempotently without mutating the saved record.
    const same = await f.finish(clientRequestId, reported(base));

    expect(same.stderr).toBe('');
    expect(same.status).toBe(0);
    expect(JSON.parse(same.stdout)).toEqual(saved);
    expect(f.records.read(f.workId).revision).toBe(beforeRevision);
    expect(f.records.runSettings(f.workId).roleRuns.at(-1)).toEqual(saved);

    // Mismatching executedModel or taskId still exits non-zero and preserves the saved record.
    const wrongModel = await f.finish(clientRequestId, reported({ ...base, executedModel: 'gpt-6.2-astra' }));
    const wrongTask = await f.finish(clientRequestId, reported({ ...base, taskId: 'other-task' }));

    expect(wrongModel.status).toBe(1);
    expect(wrongModel.stderr).toContain('immutable');
    expect(wrongTask.status).toBe(1);
    expect(wrongTask.stderr).toContain('immutable');
    expect(f.records.read(f.workId).revision).toBe(beforeRevision);
    expect(f.records.runSettings(f.workId).roleRuns.at(-1)).toEqual(saved);
});

it('retries finishRoleAttempt on a stale-revision race when the board records completion first', async () => {
    const f = await fixture('codex', 'high', {
        model: 'gpt-6.2-sol',
        capabilityOptions: [
            { id: 'reasoningEffort', values: ['low', 'medium', 'high'], default: 'low' },
            { id: 'serviceTier', values: ['default', 'priority'], default: 'default' },
        ],
    });
    const { clientRequestId } = JSON.parse((await f.launch('implementer')).stdout);
    const wrapped = agentWrites(f.records);
    let raced = false;
    let saved: ReturnType<WorkRecords['finishRoleRun']> | undefined;
    const racing: WorkRecords = {
        ...wrapped,
        read: (id) => {
            const record = wrapped.read(id);

            if (!raced && id === f.workId) {
                raced = true;
                saved = f.records.finishRoleRun(f.workId, record.revision, {
                    executionId: clientRequestId,
                    result: 'completed',
                    summary: 'Board recorded during race.',
                    report: {
                        source: 't3',
                        reference: 't3-task',
                        actual: {
                            model: { instanceId: 'codex', model: 'gpt-6.2-sol' },
                            effort: 'high',
                            options: [],
                        },
                    },
                });
            }

            return record;
        },
    };
    const input = reported({
        providerInstanceId: 'codex',
        model: 'gpt-6.2-sol',
        executedModel: 'gpt-6.2-sol',
        options: [
            { id: 'reasoningEffort', value: 'high' },
            { id: 'serviceTier', value: 'default' },
        ],
    });
    const outcome = finishRoleAttempt(racing, f.workId, clientRequestId, input);

    expect(raced).toBe(true);
    expect(outcome.finish.failure).toBeUndefined();
    expect(outcome.result).toEqual(saved);

    // Concurrent non-completion conflicts (such as a branch change while running) are preserved.
    const { clientRequestId: runningId } = JSON.parse((await f.launch('planner')).stdout);
    let branchRaced = false;
    const branchConflict: WorkRecords = {
        ...wrapped,
        read: (id) => {
            const record = wrapped.read(id);

            if (!branchRaced && id === f.workId) {
                branchRaced = true;
                f.records.setBuildBranch(f.workId, record.revision, 'feat/other-branch');
            }

            return record;
        },
    };

    expect(() => finishRoleAttempt(branchConflict, f.workId, runningId, input)).toThrow(/buildBranch|revision/i);
    expect(f.records.runSettings(f.workId).roleRuns.at(-1)?.result).toBe('running');
});
