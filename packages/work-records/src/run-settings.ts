import { executionMismatch, executionSettingsOf } from '@lar-factory/shared/execution-target';
import { roleTaskMatches } from '@lar-factory/shared/run-settings';
import type {
    RoleRun,
    RoleRunFinish,
    RoleRunInput,
    RunLaunch,
    RunLaunches,
    RunSettings,
    SnapshotRunInput,
} from '@lar-factory/shared/run-settings';

import { WorkRecordError, type Database } from './database.ts';
import { readFactorySettings } from './factory-settings.ts';
import { resolveTestRuntime } from './project-runtime.ts';
import { sameRoleReport } from './role-evidence.ts';
import { recordRolePhase } from './role-phases.ts';
import {
    captureRunSettings,
    executionSettings,
    invalidRun,
    runObject,
    runText,
    selectionOptions,
} from './run-settings-input.ts';
import type { WorkRecord } from './work-records.ts';

export interface RunSettingsRecords {
    reconcileRoleRuns(
        workId: string,
        observation: { ownerEnded: boolean; executionIds?: string[]; holds?: Record<string, string> },
    ): void;
    snapshotRun(workId: string, revision: number, input: SnapshotRunInput): RunSettings;
    runSettings(workId: string, runId?: string): { workId: string; runs: RunSettings[]; roleRuns: RoleRun[] };
    startRoleRun(workId: string, revision: number, input: RoleRunInput): RoleRun;
    finishRoleRun(workId: string, revision: number, input: RoleRunFinish): RoleRun;
    /** The board server's record of what one launch sent its thread; no agent command reaches it. */
    recordRunLaunch(workId: string, launch: RunLaunch): RunLaunch;
    runLaunches(workId: string, runId: string): RunLaunches;
}

/** Used inside the caller's read/write transaction; a run ID never resolves across work records. */
export function savedRun(database: Database, workId: string, runId: string): RunSettings {
    const row = database.db
        .prepare('SELECT content FROM run_settings WHERE work_id=? AND run_id=?')
        .get(workId, runText(runId));

    if (!row) throw new WorkRecordError('not-found', `No run ${runId} belongs to ${workId}.`);

    return JSON.parse(String(row.content)) as RunSettings;
}

/** Local evidence only. No provider calls, tracker sync, repository configuration or launch side effects. */
export function runSettingsRecords(
    database: Database,
    read: (id: string) => WorkRecord,
    dir: string,
): RunSettingsRecords {
    const { db } = database;
    const bump = (workId: string) =>
        db
            .prepare('UPDATE work_records SET revision=revision+1, updated_at=? WHERE work_id=?')
            .run(new Date().toISOString(), workId);
    const expected = (workId: string, revision: number) => {
        const record = read(workId);

        if (!Number.isSafeInteger(revision) || revision < 1) invalidRun('Expected a positive work revision.');

        if (record.revision !== revision)
            throw new WorkRecordError(
                'stale-revision',
                `The work record ${workId} is at revision ${record.revision}, not ${revision}.`,
            );
    };
    const execution = (workId: string, executionId: string): RoleRun | null => {
        const row = db
            .prepare('SELECT content FROM role_runs WHERE work_id=? AND execution_id=?')
            .get(workId, executionId);

        return row ? (JSON.parse(String(row.content)) as RoleRun) : null;
    };

    return {
        recordRunLaunch: (workId, launch) =>
            database.write(() => {
                read(workId);

                const input = runObject(launch, ['runId', 'executionId', 'skillEntries', 'bin']);
                const entries = runObject(input.skillEntries, ['lar-shape', 'lar-build']);
                const saved: RunLaunch = {
                    runId: savedRun(database, workId, runText(input.runId)).runId,
                    executionId: runText(input.executionId),
                    skillEntries: {
                        'lar-shape': runText(entries['lar-shape']),
                        'lar-build': runText(entries['lar-build']),
                    },
                    bin: runText(input.bin),
                };

                db.prepare('INSERT INTO run_launches(work_id,run_id,execution_id,content) VALUES (?,?,?,?)').run(
                    workId,
                    saved.runId,
                    saved.executionId,
                    JSON.stringify(saved),
                );

                return saved;
            }),
        runLaunches: (workId, runId) =>
            database.read(() => {
                read(workId);
                savedRun(database, workId, runId);

                return {
                    newRun: !!db.prepare('SELECT 1 FROM new_runs WHERE work_id=? AND run_id=?').get(workId, runId),
                    launches: db
                        .prepare('SELECT content FROM run_launches WHERE work_id=? AND run_id=? ORDER BY rowid')
                        .all(workId, runId)
                        .map((row) => JSON.parse(String(row.content)) as RunLaunch),
                };
            }),
        reconcileRoleRuns: (workId, { ownerEnded, executionIds, holds }) =>
            database.write(() => {
                if (!ownerEnded && !holds) return;

                read(workId);
                for (const row of db.prepare('SELECT content FROM role_runs WHERE work_id=?').all(workId)) {
                    const run = JSON.parse(String(row.content)) as RoleRun;

                    if (run.role === 'thread' || run.result !== 'running') continue;

                    const hold = holds?.[run.executionId];

                    if (hold) {
                        if (run.reconciliationHold !== hold) {
                            db.prepare('UPDATE role_runs SET content=? WHERE work_id=? AND execution_id=?').run(
                                JSON.stringify({ ...run, reconciliationHold: hold }),
                                workId,
                                run.executionId,
                            );
                            bump(workId);
                        }

                        continue;
                    }

                    if (!ownerEnded || (executionIds && !executionIds.includes(run.executionId))) continue;

                    db.prepare('UPDATE role_runs SET content=? WHERE work_id=? AND execution_id=?').run(
                        JSON.stringify({
                            ...run,
                            result: 'failed',
                            inferredAbandonment: true,
                            endedAt: new Date().toISOString(),
                            failure:
                                'Abandoned execution: owner ended with no live child and never recorded a terminal T3 result.',
                        }),
                        workId,
                        run.executionId,
                    );
                    bump(workId);
                }
            }),
        snapshotRun: (workId, revision, input) =>
            database.write(() => {
                expected(workId, revision);

                const runId = runText(input?.runId);
                const existing = db
                    .prepare('SELECT 1 FROM run_settings WHERE work_id=? AND run_id=?')
                    .get(workId, runId);

                if (existing) {
                    const snapshot = savedRun(database, workId, runId);

                    if (snapshot.kind !== input.kind) invalidRun('A run ID cannot change kind.');

                    return snapshot;
                }

                const { settings, problem } = readFactorySettings(dir);

                // The caller must surface recovery instead of silently freezing a policy from a backup.
                if (problem) invalidRun(problem);

                const snapshot = captureRunSettings(workId, input, settings);

                snapshot.testRuntime = resolveTestRuntime(dir, read(workId).repository);

                db.prepare('INSERT INTO run_settings(work_id,run_id,content) VALUES (?,?,?)').run(
                    workId,
                    runId,
                    JSON.stringify(snapshot),
                );
                bump(workId);

                return snapshot;
            }),
        runSettings: (workId, runId) =>
            database.read(() => {
                read(workId);

                const runs =
                    runId === undefined
                        ? db
                              .prepare('SELECT content FROM run_settings WHERE work_id=? ORDER BY rowid')
                              .all(workId)
                              .map((row) => JSON.parse(String(row.content)) as RunSettings)
                        : [savedRun(database, workId, runId)];
                const roleRuns = db
                    .prepare('SELECT content FROM role_runs WHERE work_id=? ORDER BY rowid')
                    .all(workId)
                    .map((row) => JSON.parse(String(row.content)) as RoleRun)
                    .filter((run) => runId === undefined || run.runId === runId);

                return { workId, runs, roleRuns };
            }),
        startRoleRun: (workId, revision, input) =>
            database.write(() => {
                expected(workId, revision);
                runObject(input, [
                    'runId',
                    'executionId',
                    'role',
                    'threadId',
                    'taskId',
                    'launchOptions',
                    'optionDefaults',
                ]);

                const executionId = runText(input.executionId);
                const snapshot = savedRun(database, workId, input.runId);
                const role = runText(input.role) as RoleRunInput['role'];
                const requested =
                    role === 'thread'
                        ? snapshot.thread
                        : Object.hasOwn(snapshot.roles, role)
                          ? snapshot.roles[role]
                          : undefined;

                if (!requested) invalidRun(`Unknown run role: ${role}.`);

                const launchOptions =
                    input.launchOptions === undefined
                        ? undefined
                        : executionSettings({
                              model: requested!.model,
                              effort: requested!.effort,
                              options: input.launchOptions,
                          }).options;

                if (
                    launchOptions &&
                    (!requested!.model ||
                        executionMismatch(
                            requested!,
                            executionSettingsOf({
                                ...requested!.model!,
                                options: launchOptions,
                            }),
                        ))
                )
                    invalidRun('Launch options must match the frozen requested settings.');

                const optionDefaults =
                    input.optionDefaults === undefined ? undefined : selectionOptions(input.optionDefaults);

                const identity = {
                    workId,
                    runId: snapshot.runId,
                    executionId,
                    role,
                    ...(input.threadId === undefined ? {} : { threadId: runText(input.threadId) }),
                    ...(input.taskId === undefined ? {} : { taskId: runText(input.taskId) }),
                    ...(launchOptions === undefined ? {} : { launchOptions }),
                    ...(optionDefaults === undefined ? {} : { optionDefaults }),
                };
                const old = execution(workId, executionId);

                if (old) {
                    if (
                        Object.entries(identity).some(
                            ([key, value]) => JSON.stringify(old[key as keyof RoleRun]) !== JSON.stringify(value),
                        ) ||
                        old.threadId !== identity.threadId ||
                        old.taskId !== identity.taskId ||
                        JSON.stringify(old.launchOptions) !== JSON.stringify(identity.launchOptions) ||
                        JSON.stringify(old.optionDefaults) !== JSON.stringify(identity.optionDefaults)
                    )
                        invalidRun('An execution ID cannot be reused for another attempt.');

                    return old;
                }

                const run: RoleRun = {
                    ...identity,
                    requested: requested!,
                    actual: null,
                    report: null,
                    startedAt: new Date().toISOString(),
                    endedAt: null,
                    result: 'running',
                    failure: null,
                };

                db.prepare('INSERT INTO role_runs(work_id,run_id,execution_id,content) VALUES (?,?,?,?)').run(
                    workId,
                    snapshot.runId,
                    executionId,
                    JSON.stringify(run),
                );

                if (snapshot.kind === 'build') recordRolePhase(database, read(workId), role);

                bump(workId);

                return run;
            }),
        finishRoleRun: (workId, revision, input) =>
            database.write(() => {
                expected(workId, revision);
                runObject(input, ['executionId', 'report', 'result', 'failure', 'summary']);

                const summary = input.summary === undefined ? undefined : runText(input.summary);

                const old = execution(workId, runText(input.executionId));

                if (!old) throw new WorkRecordError('not-found', 'No such role execution belongs to this work record.');

                if (!['completed', 'failed'].includes(input.result)) invalidRun('Invalid role result.');

                let report: RoleRunFinish['report'] = null;

                if (input.report !== null) {
                    const supplied = runObject(input.report, ['source', 'reference', 'actual']);

                    if (supplied.source !== 't3') invalidRun('Actual settings must come from a T3 report.');

                    report = {
                        source: 't3',
                        reference: runText(supplied.reference),
                        actual: executionSettings(supplied.actual),
                    };
                }

                const failure = input.result === 'failed' ? runText(input.failure) : null;

                if (input.result === 'completed' && input.failure !== undefined)
                    invalidRun('A completed role cannot carry a failure.');

                const inferred =
                    old.inferredAbandonment === true ||
                    (old.report === null &&
                        old.actual === null &&
                        old.failure ===
                            'Abandoned execution: owner ended with no live child and never recorded a terminal T3 result.');
                const recovery = inferred && report !== null && roleTaskMatches(old, report.reference);

                if (old.endedAt !== null && !recovery) {
                    if (
                        !sameRoleReport(old, old.report, report) ||
                        old.result !== input.result ||
                        old.failure !== failure ||
                        (summary !== undefined && old.summary !== summary)
                    )
                        invalidRun('A completed role execution is immutable; record a new attempt.');

                    return old;
                }

                const run: RoleRun = {
                    ...old,
                    inferredAbandonment: false,
                    ...(summary && { summary }),
                    report,
                    actual: report?.actual ?? null,
                    result: input.result,
                    failure,
                    endedAt: new Date().toISOString(),
                };

                delete run.reconciliationHold;
                db.prepare('UPDATE role_runs SET content=? WHERE work_id=? AND execution_id=?').run(
                    JSON.stringify(run),
                    workId,
                    old.executionId,
                );

                if (input.result === 'completed' && savedRun(database, workId, old.runId).kind === 'build')
                    recordRolePhase(database, read(workId), old.role, true);

                bump(workId);

                return run;
            }),
    };
}

export { roleFinish } from './role-evidence.ts';
