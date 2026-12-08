import { executionTarget } from '@lar-factory/shared/execution-target';
import {
    azureReadOnlyLines,
    frozenBuildMethodLine,
    frozenRetroLine,
    type RoleRun,
    type RoleRunInput,
    type RunLaunch,
    type RunSettings,
} from '@lar-factory/shared/run-settings';
import { randomUUID } from 'node:crypto';
import { accessSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';

import { agentWrites } from './agent-writes.ts';
import { refreshBoards } from './board-refresh.ts';
import { roleCapabilities, roleFinish } from './role-evidence.ts';
import { openWorkRecords, WorkRecordError, workRecordsPath, type WorkRecords } from './work-records.ts';

const shellPath = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const json = (path: string) => JSON.parse(readFileSync(path === '-' ? 0 : path, 'utf8')) as unknown;

/**
 * The skill entries and CLI folder a role launch names: the run's most recent recorded launch, else the parent's
 * environment. A missing path holds and never falls back to global skills.
 */
function launchPaths(recorded: RunLaunch | undefined) {
    const paths = recorded
        ? { bin: recorded.bin, shape: recorded.skillEntries['lar-shape'], build: recorded.skillEntries['lar-build'] }
        : {
              bin: process.env.LAR_FACTORY_BIN,
              shape: process.env.LAR_FACTORY_SHAPE_SKILL,
              build: process.env.LAR_FACTORY_BUILD_SKILL,
          };

    for (const [name, path] of Object.entries({
        LAR_FACTORY_BIN: paths.bin,
        LAR_FACTORY_SHAPE_SKILL: paths.shape,
        LAR_FACTORY_BUILD_SKILL: paths.build,
    })) {
        if (!path || !isAbsolute(path))
            throw new Error(
                recorded
                    ? `The run's recorded launch has no absolute ${name} path.`
                    : `${name} must carry the parent's absolute path.`,
            );

        accessSync(path);
    }

    const cli = join(paths.bin!, 'lar-work');

    accessSync(cli);

    return { bin: paths.bin!, shape: paths.shape!, build: paths.build!, cli };
}

/** A run saved before launches were recorded keeps the earlier preamble with its exports, role targets and contract. */
function preamble(records: WorkRecords, snapshot: RunSettings, role: string, dataDir: string): string {
    const { newRun, launches } = records.runLaunches(snapshot.workId, snapshot.runId);
    const { bin, shape, build, cli } = launchPaths(launches.at(-1));
    const earlier = !newRun;
    const azure = azureReadOnlyLines(process.env.LAR_FACTORY_AZURE_READ_ONLY === '1');

    return [
        '<!-- factory-runtime:start -->',
        'Runtime instructions only: carry in thread handoffs, never in product records; execution choices belong in run-settings.',
        `Factory role ${role}; work ID ${snapshot.workId}; run ID ${snapshot.runId}.`,
        `Read ${snapshot.kind === 'build' ? build : shape} first; resolve relative files there. Never discover skills independently or read global skills first. Hold if a supplied path is unavailable.`,
        `Factory skill entries: ${JSON.stringify({ 'lar-shape': shape, 'lar-build': build })}`,
        'Before factory commands, set this environment in that command shell:',
        `export LAR_FACTORY_RUN_ID=${shellPath(snapshot.runId)}`,
        `export LAR_FACTORY_DATA_DIR=${shellPath(dataDir)}`,
        `export PATH=${shellPath(bin)}:"$PATH"`,
        ...(earlier
            ? [
                  `export LAR_FACTORY_BIN=${shellPath(bin)}`,
                  `export LAR_FACTORY_SHAPE_SKILL=${shellPath(shape)}`,
                  `export LAR_FACTORY_BUILD_SKILL=${shellPath(build)}`,
                  ...azure,
                  `Use ${shellPath(cli)} for work records. Carry these exact skill entries and CLI/data environment in every handoff.`,
                  `Frozen role settings: ${JSON.stringify(snapshot.roles)}`,
              ]
            : [...azure, `Use ${shellPath(cli)} for work records.`]),
        `Frozen test runtime: ${JSON.stringify(snapshot.testRuntime)}`,
        `Frozen project skills: ${JSON.stringify(snapshot.skills)}`,
        ...(earlier || snapshot.kind === 'build' ? [frozenBuildMethodLine(snapshot), frozenRetroLine(snapshot)] : []),
        ...(earlier
            ? [
                  `For every child role, use lar-work role-launch ${snapshot.workId} --run-id ${snapshot.runId} --role ROLE --capabilities F --task F and pass its JSON to delegate_task unchanged. Call orchestrator_capabilities first (search omitted models) and save its JSON as the capabilities file. On completion, check lar-work run-settings ${snapshot.workId} --run-id ${snapshot.runId} and skip lar-work role-finish if that execution is already recorded as completed; otherwise, including running or inferred-abandonment attempts, pass T3's task result JSON to lar-work role-finish ${snapshot.workId} --execution-id ID. On a non-zero exit, follow shared/orchestration.md#recover-a-rejected-role-command; cancel a mismatched active child.`,
                  `Select reviewers with --run-id ${snapshot.runId}; carry runId and selection evidence into review records.`,
              ]
            : []),
        'Apply the supplied skill shared/orchestration.md, including its wait rules. Final report: at most 300 words; no whole files, logs or screenshots.',
        ...snapshot.reviewers
            .filter((reviewer) => role === `reviewer:${reviewer.id}`)
            .map((reviewer) => reviewer.instructions.text),
        '<!-- factory-runtime:end -->',
    ].join('\n');
}

/** Re-read once on a concurrent board completion so idempotency compares against the current revision. */
export function finishRoleAttempt(records: WorkRecords, workId: string, executionId: string, input: unknown) {
    const findAttempt = () => {
        const attempt = records.runSettings(workId).roleRuns.find((run) => run.executionId === executionId);

        if (!attempt) throw new Error('No such role execution belongs to this work record.');

        return attempt;
    };
    const tryFinish = (attempt: RoleRun) => {
        const finish = roleFinish(attempt, input);

        return { finish, result: records.finishRoleRun(workId, records.read(workId).revision, finish) };
    };
    const initial = findAttempt();

    try {
        try {
            return tryFinish(initial);
        } catch (error) {
            if (error instanceof WorkRecordError && error.code === 'stale-revision') {
                const latest = findAttempt();

                if (latest.result === 'completed') return tryFinish(latest);
            }

            throw error;
        }
    } catch (error) {
        throw new Error(
            `Agent hold: ${(error as Error).message} Retry role-finish with the matching terminal T3 result.`,
        );
    }
}

/** Mechanical local orchestration. No tracker synchronization, T3 calls or shell execution. */
export async function roleCommand(command: string, args: string[]): Promise<number> {
    let records: WorkRecords | undefined;

    try {
        const { values, positionals } = parseArgs({
            args,
            allowPositionals: true,
            options: Object.fromEntries(
                ['data-dir', 'run-id', 'role', 'capabilities', 'task', 'execution-id', 'file', 'isolation'].map(
                    (key) => [key, { type: 'string' as const }],
                ),
            ),
        });
        const workId = positionals[0];

        if (positionals.length !== 1 || !workId) throw new Error(`${command} needs a work ID.`);

        if (command === 'role-launch' && (!values['run-id'] || !values.role || !values.capabilities || !values.task))
            throw new Error('role-launch needs --run-id, --role, --capabilities and --task.');

        if (command === 'role-finish' && !values['execution-id']) throw new Error('role-finish needs --execution-id.');

        if (values.isolation && !['shared', 'worktree'].includes(values.isolation))
            throw new Error('Invalid isolation.');

        const databasePath = workRecordsPath(values['data-dir']);

        records = agentWrites(await openWorkRecords(databasePath));

        const revision = () => records!.read(workId).revision;
        const hold = (failure: string) => {
            records!.setNeedsYou(workId, revision(), failure);
            throw new Error(failure);
        };

        if (command === 'role-finish') {
            let input: unknown;

            try {
                input = json(values.file ?? '-');
            } catch {
                input = null;
            }

            const { finish, result } = finishRoleAttempt(records, workId, values['execution-id']!, input);

            if (finish.failure)
                throw new Error(
                    `Agent hold: ${finish.failure} Resolve the role evidence and retry; do not ask the user to repair bookkeeping.`,
                );

            await refreshBoards(workId, values['data-dir']);
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);

            return 0;
        }

        const snapshot = records.runSettings(workId, values['run-id']).runs[0]!;
        const role = values.role!;
        const identity = {
            runId: snapshot.runId,
            executionId: values['execution-id'] ?? randomUUID(),
            role: role as RoleRunInput['role'],
        };
        let attempt;

        try {
            const request =
                role === 'thread' ? snapshot.thread : snapshot.roles[identity.role as keyof typeof snapshot.roles];

            if (!request) throw new Error(`Unknown run role: ${role}.`);

            const capabilities = roleCapabilities(json(values.capabilities!));
            const selection = executionTarget(request, capabilities);
            const capability = capabilities.find(
                (entry) => entry.instanceId === selection.instanceId && entry.model === selection.model,
            );
            const optionDefaults = (capability?.options ?? []).flatMap((option) =>
                option.default === undefined ? [] : [{ id: option.id, value: option.default }],
            );
            const reviewer = snapshot.reviewers.find((reviewer) => role === `reviewer:${reviewer.id}`);
            const name = role === 'thread' ? snapshot.kind : role;
            const label = reviewer
                ? `${reviewer.name} review`
                : name[0]!.toUpperCase() + name.slice(1).replaceAll('-', ' ');
            const fullTitle = `${label} · ${records.read(workId).title}`.replace(/\s+/g, ' ').trim();
            // T3's explicit delegate title is limited to 512 UTF-16 code units.
            const title =
                fullTitle.length > 512 ? `${fullTitle.slice(0, 511).replace(/[\uD800-\uDBFF]$/u, '')}…` : fullTitle;
            const task = `${title}\n\n${preamble(records, snapshot, role, dirname(databasePath))}\n\n${readFileSync(values.task!, 'utf8')}`;

            attempt = records.startRoleRun(workId, revision(), {
                ...identity,
                launchOptions: selection.options,
                optionDefaults,
            });

            if (attempt.endedAt !== null) throw new Error('This attempt already finished; use a new execution ID.');

            await refreshBoards(workId, values['data-dir']);
            process.stdout.write(
                `${JSON.stringify(
                    {
                        clientRequestId: attempt.executionId,
                        title,
                        runtimeMode: 'inherit',
                        target: {
                            providerInstanceId: selection.instanceId,
                            model: selection.model,
                            options: Object.fromEntries(selection.options!.map(({ id, value }) => [id, value])),
                        },
                        isolation:
                            values.isolation ?? (['implementer', 'prototype'].includes(role) ? 'worktree' : 'shared'),
                        task,
                    },
                    null,
                    2,
                )}\n`,
            );
        } catch (error) {
            const failure = (error as Error).message;

            attempt ??= records.runSettings(workId).roleRuns.find((run) => run.executionId === identity.executionId);

            if (attempt && (attempt.runId !== identity.runId || attempt.role !== identity.role)) throw error;

            attempt ??= records.startRoleRun(workId, revision(), identity);

            if (attempt.endedAt !== null) throw error;

            records.finishRoleRun(workId, revision(), {
                executionId: attempt.executionId,
                report: null,
                result: 'failed',
                failure,
            });

            return hold(failure);
        }

        return 0;
    } catch (error) {
        process.stderr.write(`lar-work: ${(error as Error).message}\n`);

        return 1;
    } finally {
        records?.close();
    }
}
