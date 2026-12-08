#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// lar-work: reads and changes work records by opening the work-record database directly, so shaping and build threads
// use it from any folder while the board app is closed. It prints each result as JSON on stdout, a body as its markdown,
// and each error as one line on stderr.

import { sameRepo } from '@lar-factory/shared';
import type { Item, Status, SwapKind } from '@lar-factory/shared';
import { readRepositorySetups } from '@lar-factory/shared/repository-settings';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { changeAgentKind, createAgentTicket } from './agent-tracker-writes.ts';
import { agentWrites } from './agent-writes.ts';
import { refreshBoards } from './board-refresh.ts';
import { checkKind } from './change-kind.ts';
import { checkCommand } from './check-runner.ts';
import { formatFullHelp, formatSubcommandHelp } from './cli-help.ts';
import { exportMarkdown } from './export.ts';
import { gateWorkIds } from './gate-batch.ts';
import { groupCommand } from './group-command.ts';
import { heavyCommand } from './heavy-command.ts';
import { requireHumanAction } from './human-action.ts';
import { prAmendmentCommand } from './pr-amendment.ts';
import { publicationBodyCommand } from './publication-body.ts';
import { releaseCommand } from './release-command.ts';
import { retroCommand } from './retro-command.ts';
import { selectReviewersCommand } from './reviewer-command.ts';
import { roleCommand } from './role-command.ts';
import { runSettingsCommand } from './run-settings-command.ts';
import { scopeCommand } from './scope-command.ts';
import { refreshSpecs, syncSpecs } from './spec-sync.ts';
import { testRuntimeCommand } from './test-runtime.ts';
import { verificationCommand } from './verification-command.ts';
import { workOrder, workOrderReport } from './work-order.ts';
import {
    openWorkRecords,
    readRetention,
    WorkRecordError,
    workRecordsPath,
    writeRetention,
    type Body,
    type BuildPhase,
    type FindingDisposition,
    type DependencyChange,
    type DependencyObservationKind,
    type NewDependency,
    type NewObservation,
    type NewReviewRound,
    type Observed,
    type ReviewAxis,
    type WorkKind,
    type WorkRecords,
} from './work-records.ts';

class UsageError extends Error {}

const TAKES_WORK_ID = [
    'kind-disagreement',
    'change-kind',
    'record-kind-answer',
    'create-ticket',
    'sync-structure',
    'read',
    'context',
    'update',
    'attach-ticket',
    'retitle',
    'title-history',
    'decision-answer',
    'answer-history',
    'supersede-answer',
    'merge-build',
    'set-aside',
    'set-aside-history',
    'restore',
    'set-needs-you',
    'clear-needs-you',
    'snapshot-skills',
    'set-parent',
    'clear-parent',
    'add-blocker',
    'remove-blocker',
    'children',
    'blockers',
    'dependents',
    'completion',
    'refinement',
    'waiting-on',
    'work-order',
    'reconcile',
    'map-history',
    'resolve-reconcile',
    'release-steps',
    'concept-build-plan',
    'set-build-run',
    'set-fog',
    'finish',
    'set-body',
    'body',
    'set-phase',
    'set-pr',
    'pr-history',
    'record-review-round',
    'set-disposition',
    'set-check-list',
    'checks',
    'describe-failure',
    'resolve-failure',
    'review-rounds',
    'observe',
    'observe-failure',
    'observations',
    'confirm-thread-deleted',
    'set-build-branch',
    'invalidate-gate',
    'reset-build',
    'add-thread',
    'threads',
    'record-intent',
    'resolve-intent',
    'export',
    'gate',
    'record-gate',
    'doubt-package',
    'record-doubt',
    'add-dependency',
    'dependencies',
];
const TAKES_DEPENDENCY_ID = [
    'dependency',
    'update-dependency',
    'add-dependency-block',
    'remove-dependency-block',
    'observe-dependency',
    'mark-met',
    'clear-met',
    'replace-dependency',
];
const COMMANDS = [
    'gate-batch',
    'record-gate-batch',
    'create',
    'create-part',
    'import',
    'list',
    'intents',
    'retention',
    'hidden',
    'delete-expired',
    ...TAKES_WORK_ID,
    ...TAKES_DEPENDENCY_ID,
];

const OPTIONS = {
    item: { type: 'string' },
    json: { type: 'boolean' },
    'confirmed-missing-issue': { type: 'string' },
    plan: { type: 'string' },
    digest: { type: 'string' },
    identity: { type: 'string' },
    evidence: { type: 'string' },
    operation: { type: 'string' },
    claim: { type: 'string' },
    url: { type: 'string' },
    title: { type: 'string' },
    repository: { type: 'string' },
    kind: { type: 'string' },
    'decision-method': { type: 'string' },
    status: { type: 'string' },
    ticket: { type: 'string' },
    revision: { type: 'string' },
    parent: { type: 'string' },
    blocker: { type: 'string' },
    'blocked-by': { type: 'string', multiple: true },
    build: { type: 'string' },
    subject: { type: 'string' },
    detail: { type: 'string' },
    body: { type: 'string' },
    file: { type: 'string' },
    phase: { type: 'string' },
    pr: { type: 'string' },
    round: { type: 'string' },
    axis: { type: 'string' },
    finding: { type: 'string' },
    disposition: { type: 'string' },
    reason: { type: 'string' },
    skill: { type: 'string', multiple: true },
    fog: { type: 'string' },
    of: { type: 'string' },
    state: { type: 'string' },
    assignee: { type: 'string' },
    thread: { type: 'string' },
    branch: { type: 'string' },
    purpose: { type: 'string' },
    intent: { type: 'string' },
    failure: { type: 'string' },
    unresolved: { type: 'boolean' },
    'hide-after': { type: 'string' },
    'delete-after': { type: 'string' },
    to: { type: 'string' },
    'data-dir': { type: 'string' },
    'request-id': { type: 'string' },
    retro: { type: 'boolean' },
    answer: { type: 'string' },
    'ticket-kind': { type: 'string' },
    help: { type: 'boolean' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

type StringOption = { [K in keyof Values]-?: Values[K] extends string | undefined ? K : never }[keyof Values];

function need(values: Values, name: StringOption): string {
    const value = values[name];

    if (value === undefined) throw new UsageError(`--${name} is required.`);

    return value;
}

/** The text in the file `--file` names, or standard input for `-`. */
function readInput(values: Values): string {
    const file = need(values, 'file');

    try {
        return readFileSync(file === '-' ? 0 : file, 'utf8');
    } catch (error) {
        throw new WorkRecordError(
            'invalid',
            `Can't read ${file === '-' ? 'standard input' : file}: ${(error as Error).message}.`,
        );
    }
}

/** A publication request or Dependency in JSON, named as `what`, validated by the database writer. */
function readJson(values: Values, what = 'publication input'): unknown {
    try {
        return JSON.parse(readInput(values)) as unknown;
    } catch (error) {
        if (error instanceof WorkRecordError) throw error;

        throw new WorkRecordError('invalid', `The ${what} in ${values.file} isn't JSON.`);
    }
}

/** The review round in the JSON `--file` holds. */
function readRound(values: Values): NewReviewRound {
    try {
        return JSON.parse(readInput(values)) as NewReviewRound;
    } catch (error) {
        if (error instanceof WorkRecordError) throw error;

        throw new WorkRecordError(
            'invalid',
            `The review round in ${values.file} isn't JSON: ${(error as Error).message}.`,
        );
    }
}

/** Saves the retention options given, then returns this machine's setting. */
function retention(values: Values): unknown {
    const days = (name: 'hide-after' | 'delete-after') => {
        const value = values[name]!;

        if (!/^\d+$/.test(value))
            throw new UsageError(
                `--${name} takes a whole number of days${name === 'delete-after' ? ' or never' : ''}.`,
            );

        return Number(value);
    };
    const current = readRetention(values['data-dir']);

    if (values['hide-after'] === undefined && values['delete-after'] === undefined) return current;

    return writeRetention(
        {
            hideAfterDays: values['hide-after'] === undefined ? current.hideAfterDays : days('hide-after'),
            deleteAfterDays:
                values['delete-after'] === undefined
                    ? current.deleteAfterDays
                    : values['delete-after'] === 'never'
                      ? null
                      : days('delete-after'),
        },
        values['data-dir'],
    );
}

/** Runs `command`; `workId` is the work ID or Dependency ID for the commands that take one. A string result prints as it is, anything else as JSON. */
async function run(
    records: WorkRecords,
    command: string,
    workId: string | undefined,
    values: Values,
): Promise<unknown> {
    const revision = () => Number(need(values, 'revision'));
    const status = values.status as Status | undefined;
    const kind = values.kind as WorkKind | undefined;
    const setupOf = (repository: string) =>
        readRepositorySetups(values['data-dir']).find((setup) => sameRepo(setup.repo, repository));
    const captured = () => ({
        title: need(values, 'title'),
        repository: need(values, 'repository'),
        kind: need(values, 'kind') as WorkKind,
        status,
        context: values.file === undefined ? undefined : readInput(values),
    });

    switch (command) {
        case 'set-check-list':
            return records.setCheckList(
                workId!,
                readJson(values, 'check list') as import('./validation-records.ts').CheckEntry[],
            );
        case 'checks':
            return records.checks(workId!);
        case 'describe-failure':
            return records.describeFailure(
                workId!,
                readJson(values, 'failure') as { tests: string[]; diagnosis: string },
            );
        case 'resolve-failure':
            return records.resolveFailure(workId!, need(values, 'reason'));

        case 'map-history':
            return records.mapHistory(workId!);
        case 'reconcile':
            return records.reconcile(workId!);
        case 'resolve-reconcile':
            return records.resolveReconcile(
                workId!,
                need(values, 'item'),
                need(values, 'digest'),
                need(values, 'evidence'),
            );
        case 'release-steps':
            return records.releaseSteps(workId!);
        case 'sync-structure':
            throw new UsageError('Legacy structural publication is suspended. Local content is retained.');
        case 'gate-batch': {
            const ids = gateWorkIds(readJson(values, 'work IDs'));

            for (const id of ids) {
                await refreshSpecs(records, { workId: id, dir: values['data-dir'], initialize: true });

                if (records.specState(id).held)
                    throw new WorkRecordError(
                        'invalid',
                        `Resolve the held Spec edit for ${id} before displaying the batch.`,
                    );
            }

            return records.gateBatch(ids);
        }
        case 'record-gate-batch':
            return requireHumanAction('Approve briefs');
        case 'doubt-package':
            await refreshSpecs(records, { workId: workId!, dir: values['data-dir'], initialize: true });

            return records.doubtPackage(workId!);
        case 'record-doubt':
            await refreshSpecs(records, { workId: workId!, dir: values['data-dir'], initialize: true });

            return records.recordDoubt(
                workId!,
                need(values, 'digest'),
                need(values, 'identity'),
                need(values, 'evidence'),
            );
        case 'gate': {
            await refreshSpecs(records, { workId: workId!, dir: values['data-dir'], initialize: true });

            const state = records.specState(workId!);

            return {
                ...records.gate(workId!),
                display: records.displayGate(workId!),
                doubt: records.currentDoubt(workId!),
                specSync: {
                    pending: state.pending !== null,
                    error: state.error,
                    warning: state.warning,
                    awaitingApproval: state.held !== null,
                },
            };
        }
        case 'record-gate':
            return requireHumanAction('Approve brief');
        case 'create-part':
            return records.createPart({
                title: need(values, 'title'),
                repository: need(values, 'repository'),
                parentId: need(values, 'parent'),
                parentRevision: revision(),
                kind: need(values, 'kind') as 'build' | 'decision',
                body: readInput(values),
                blockerIds: values['blocked-by'] ?? [],
            });
        case 'create': {
            const input = { ...captured(), ticket: values.ticket };

            if (!values['request-id']) return records.create(input);

            records.claimCapture(values['request-id'], JSON.stringify(input));

            return records.completeCapture(values['request-id'], input).record;
        }
        case 'create-ticket': {
            const result = await createAgentTicket(
                workId!,
                {
                    revision: revision(),
                    requestId: need(values, 'request-id'),
                    retro: values.retro,
                },
                {
                    records,
                    repos: () =>
                        readRepositorySetups(values['data-dir']).map((setup) => ({
                            repo: setup.repo,
                            setup,
                            labels: [],
                            role: setup.role ?? '',
                            ...(setup.itemSource?.kind === 'azure-board' ? { team: setup.itemSource.team } : {}),
                        })),
                },
            );

            if (result.body.error) throw new WorkRecordError('invalid', result.body.error);

            return result.body.record;
        }
        case 'import':
            return records.importTicket({ ...captured(), ticket: need(values, 'ticket') });
        case 'concept-build-plan':
            return records.conceptBuildPlan(workId!);
        case 'set-build-run':
            return records.setConceptBuildRun(workId!, revision(), need(values, 'state') as 'running' | 'paused');
        case 'work-order': {
            const rows = await records.snapshot(async () => workOrder(records, workId!));

            return values.json ? rows : workOrderReport(rows);
        }
        case 'read':
            return records.read(workId!);
        case 'context':
            return records.initialContext(workId!);
        case 'list':
            return records.list({ repository: values.repository, status, kind });
        case 'update':
            return records.update(workId!, revision(), {
                status,
                kind,
                ...(values['decision-method'] !== undefined
                    ? {
                          decisionMethod:
                              values['decision-method'] === 'none'
                                  ? null
                                  : (values['decision-method'] as Item['decisionMethod']),
                      }
                    : {}),
            });
        case 'kind-disagreement': {
            const record = records.read(workId!);

            return { disagreement: await checkKind(record, { setup: setupOf(record.repository) }) };
        }
        case 'change-kind': {
            const record = records.read(workId!);
            const result = await changeAgentKind(records, workId!, revision(), need(values, 'kind') as SwapKind, {
                setup: setupOf(record.repository),
            });

            if (result.error)
                throw new WorkRecordError(
                    'invalid',
                    result.line ? `${result.error} Changed so far: ${result.line}` : result.error,
                );

            return { record: result.record, line: result.line };
        }
        case 'record-kind-answer': {
            const ticketKind = need(values, 'ticket-kind');

            return records.recordKindAnswer(workId!, revision(), {
                answer: need(values, 'answer') as 'keep' | 'update',
                ticketKind: ticketKind === 'none' ? null : (ticketKind as WorkKind),
            });
        }
        case 'attach-ticket':
            return records.attachTicket(workId!, revision(), need(values, 'ticket'));
        case 'retitle':
            return records.retitle(workId!, revision(), need(values, 'title'));
        case 'title-history':
            return records.titleHistory(workId!);
        case 'decision-answer':
            return records.decisionAnswer(workId!);
        case 'answer-history':
            return records.answerHistory(workId!);
        case 'supersede-answer':
            return records.supersedeAnswer(
                workId!,
                revision(),
                readJson(values, 'answer supersession') as Parameters<WorkRecords['supersedeAnswer']>[2],
            );
        case 'merge-build':
            return records.mergeBuild(
                workId!,
                revision(),
                readJson(values, 'proposed build merge') as Parameters<WorkRecords['mergeBuild']>[2],
            );
        case 'set-aside':
            return records.setAside(
                workId!,
                revision(),
                values.file === undefined
                    ? []
                    : (readJson(values, 'dependent resolutions') as import('./set-aside.ts').DependentResolution[]),
                values.reason,
            );
        case 'set-aside-history':
            return records.setAsideHistory(workId!);
        case 'restore':
            return records.restore(workId!, revision());
        case 'set-needs-you':
            return records.waitForUser(workId!, revision(), need(values, 'reason'));
        case 'clear-needs-you':
            return records.resumeFromUser(workId!, revision(), need(values, 'status') as Status);
        case 'snapshot-skills':
            return records.snapshotSkills(workId!, revision(), values.skill ?? []);
        case 'set-parent':
            return records.setParent(workId!, revision(), need(values, 'parent'));
        case 'clear-parent':
            return records.clearParent(workId!, revision());
        case 'add-blocker':
            return records.addBlocker(workId!, revision(), need(values, 'blocker'));
        case 'remove-blocker':
            return records.removeBlocker(workId!, revision(), need(values, 'blocker'));
        case 'children':
            return records.children(workId!);
        case 'blockers':
            return [...records.blockers(workId!), ...records.unmetDependencies(workId!)];
        case 'dependents':
            return records.dependents(workId!);
        case 'refinement':
            return records.refinement(workId!);
        case 'completion':
            return records.completion(workId!);
        case 'waiting-on':
            return records.waitingOn(workId!);
        case 'set-fog': {
            const fog = need(values, 'fog');

            if (fog !== 'gone' && fog !== 'remaining') throw new UsageError('--fog takes gone or remaining.');

            return records.setFogGone(workId!, revision(), fog === 'gone');
        }
        case 'finish':
            if (records.read(workId!).kind !== 'slice')
                throw new WorkRecordError(
                    'invalid',
                    'Only a slice is finished by hand; a build finishes when its PR is observed merged.',
                );

            return records.recordFinished(workId!, revision());
        case 'set-body':
            return records.setBody(workId!, revision(), need(values, 'body') as Body, readInput(values));
        case 'body': {
            if (values.body === 'brief') await refreshSpecs(records, { workId: workId!, dir: values['data-dir'] });

            const body = need(values, 'body') as Body;
            const markdown = records.body(workId!, body);

            if (markdown === null) {
                const replacement = body === 'answer' ? records.decisionAnswer(workId!).supersededBy : null;

                throw new WorkRecordError(
                    'not-found',
                    replacement
                        ? `The answer was superseded by ${JSON.stringify(replacement)}; use decision-answer or answer-history.`
                        : `The work record ${workId} has no ${body}.`,
                );
            }

            return markdown;
        }
        case 'set-phase':
            return records.setBuildPhase(workId!, revision(), need(values, 'phase') as BuildPhase);
        case 'set-pr':
            return records.setPullRequest(workId!, revision(), need(values, 'pr'));
        case 'pr-history':
            return records.replacedPullRequests(workId!);
        case 'record-review-round':
            return records.recordSelectedReviewRound(workId!, revision(), readRound(values));
        case 'set-disposition':
            return records.setFindingDisposition(
                workId!,
                revision(),
                {
                    round: Number(need(values, 'round')),
                    axis: need(values, 'axis') as ReviewAxis,
                    finding: Number(need(values, 'finding')),
                },
                need(values, 'disposition') as FindingDisposition,
                values.reason,
            );
        case 'review-rounds':
            return records.reviewRounds(workId!);
        case 'observe':
            return records.observe(workId!, revision(), {
                of: need(values, 'of'),
                state: need(values, 'state'),
                assignee: values.assignee,
            } as NewObservation);
        case 'observe-failure':
            return records.recordReadFailure(
                workId!,
                revision(),
                need(values, 'of') as Observed,
                need(values, 'failure'),
            );
        case 'observations':
            return records.observations(workId!);
        case 'confirm-thread-deleted':
            return records.confirmThreadDeleted(workId!, revision(), need(values, 'thread'));
        case 'set-build-branch':
            return records.setBuildBranch(workId!, revision(), need(values, 'branch'));
        case 'invalidate-gate':
            return records.invalidateGate(workId!, revision());
        case 'reset-build':
            return records.resetBuild(workId!, revision());
        case 'add-thread':
            return records.addThread(workId!, revision(), need(values, 'thread'), need(values, 'purpose'));
        case 'threads':
            return records.threads(workId!);
        case 'record-intent':
            return records.recordLaunchIntent(workId!, revision(), need(values, 'purpose'));
        case 'intents':
            return records.launchIntents({ repository: values.repository, unresolved: values.unresolved });
        case 'resolve-intent': {
            if ((values.thread === undefined) === (values.failure === undefined))
                throw new UsageError('resolve-intent needs --thread or --failure, not both.');

            const outcome = values.thread !== undefined ? { threadId: values.thread } : { failure: values.failure! };

            return records.resolveLaunchIntent(workId!, revision(), need(values, 'intent'), outcome);
        }
        case 'add-dependency':
            return records.addDependency(workId!, readJson(values, 'Dependency') as NewDependency);
        case 'dependencies':
            return records.dependencies(workId!);
        case 'dependency':
            return records.dependency(workId!);
        case 'update-dependency':
            return records.updateDependency(
                workId!,
                revision(),
                readJson(values, 'Dependency change') as DependencyChange,
            );
        case 'add-dependency-block':
            return records.addDependencyBlock(workId!, revision(), need(values, 'build'));
        case 'remove-dependency-block':
            return records.removeDependencyBlock(workId!, revision(), need(values, 'build'));
        case 'observe-dependency':
            return records.observeDependency(workId!, revision(), {
                subject: need(values, 'subject'),
                kind: need(values, 'state') as DependencyObservationKind,
                detail: values.detail,
            });
        case 'mark-met':
            return records.markDependencyMet(workId!, revision(), need(values, 'identity'));
        case 'clear-met':
            return records.clearDependencyMet(workId!, revision());
        case 'replace-dependency':
            return records.replaceDependencyWithBuild(workId!, revision(), need(values, 'build'));
        case 'hidden':
            return records.hidden(readRetention(values['data-dir']));
        case 'delete-expired':
            return records.deleteExpired(readRetention(values['data-dir']));
        case 'export':
            return exportMarkdown(records, workId!, resolve(need(values, 'to')));
        default:
            throw new UsageError(`Unknown command "${command}".`);
    }
}

const DELEGATED_HANDLERS: Record<string, (args: string[]) => number | Promise<number>> = {
    'begin-pr-amendment': (rest) => prAmendmentCommand(rest, 'begin'),
    'pr-amendment': (rest) => prAmendmentCommand(rest, 'display'),
    'approve-pr-amendment': (rest) => prAmendmentCommand(rest, 'approve'),
    'pr-body': (rest) => publicationBodyCommand(rest),
    'create-parts': (rest) => groupCommand('create-parts', rest),
    'sync-blockers': (rest) => groupCommand('sync-blockers', rest),
    'refresh-projections': (rest) => groupCommand('refresh-projections', rest),
    'sync-part-tickets': (rest) => groupCommand('sync-part-tickets', rest),
    'run-test': (rest) => testRuntimeCommand(rest),
    'role-launch': (rest) => roleCommand('role-launch', rest),
    'role-finish': (rest) => roleCommand('role-finish', rest),
    'run-check': (rest) => checkCommand(['run-check', ...rest]),
    'reuse-check': (rest) => checkCommand(['reuse-check', ...rest]),
    'select-reviewers': (rest) => selectReviewersCommand(rest),
    'run-settings': (rest) => runSettingsCommand('run-settings', rest),
    'snapshot-run': (rest) => runSettingsCommand('snapshot-run', rest),
    'start-role-run': (rest) => runSettingsCommand('start-role-run', rest),
    'finish-role-run': (rest) => runSettingsCommand('finish-role-run', rest),
    retro: (rest) => retroCommand('retro', rest),
    'propose-retro': (rest) => retroCommand('propose-retro', rest),
    verification: (rest) => verificationCommand('verification', rest),
    'verification-head': (rest) => verificationCommand('verification-head', rest),
    'record-verification': (rest) => verificationCommand('record-verification', rest),
    'pr-agent-comment': (rest) => verificationCommand('pr-agent-comment', rest),
    'release-plan': (rest) => releaseCommand('release-plan', rest),
    'set-release-plan': (rest) => releaseCommand('set-release-plan', rest),
    'complete-release-step': (rest) => releaseCommand('complete-release-step', rest),
    'record-outcome-check': (rest) => releaseCommand('record-outcome-check', rest),
    'confirm-scope': (rest) => scopeCommand('confirm-scope', rest),
    'confirmed-scope': (rest) => scopeCommand('confirmed-scope', rest),
    'brief-scope-check': (rest) => scopeCommand('brief-scope-check', rest),
    'choose-structure': (rest) => scopeCommand('choose-structure', rest),
    heavy: (rest) => heavyCommand(['heavy', ...rest]),
};

export const ALL_COMMANDS = [...COMMANDS, ...Object.keys(DELEGATED_HANDLERS)];

interface CliIo {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
}

const DEFAULT_IO: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
};

const STRING_OPTIONS = new Set(
    Object.entries(OPTIONS)
        .filter(([, spec]) => spec.type === 'string')
        .map(([name]) => `--${name}`),
);

/** Scans arguments before `--` for `--help`, returning the subcommand name when one precedes it. */
function helpRequest(args: string[]): { requested: boolean; command?: string } {
    const separator = args.indexOf('--');
    const before = separator < 0 ? args : args.slice(0, separator);

    if (!before.includes('--help')) return { requested: false };

    let command: string | undefined;

    for (let index = 0; index < before.length; index++) {
        const arg = before[index]!;

        if (STRING_OPTIONS.has(arg)) {
            index++;
            continue;
        }

        if (arg.startsWith('-')) continue;

        command = arg;
        break;
    }

    return { requested: true, command };
}

export async function main(args: string[], io: CliIo = DEFAULT_IO): Promise<number> {
    const help = helpRequest(args);

    if (help.requested) {
        if (!help.command) {
            io.stdout(formatFullHelp());

            return 0;
        }

        if (!ALL_COMMANDS.includes(help.command)) {
            io.stderr(`lar-work: Unknown command "${help.command}".\nRun lar-work --help for usage.\n`);

            return 2;
        }

        io.stdout(formatSubcommandHelp(help.command) ?? formatFullHelp());

        return 0;
    }

    if (args[0] && Object.hasOwn(DELEGATED_HANDLERS, args[0])) return DELEGATED_HANDLERS[args[0]]!(args.slice(1));

    let parsed;

    try {
        parsed = parseArgs({ args, options: OPTIONS, allowPositionals: true });
    } catch (error) {
        io.stderr(`lar-work: ${(error as Error).message}\nRun lar-work --help for usage.\n`);

        return 2;
    }

    const {
        values,
        positionals: [command, workId, ...extra],
    } = parsed;

    if (!command) {
        io.stdout(formatFullHelp());

        return 2;
    }

    let records: WorkRecords | undefined;

    try {
        if (extra.length) throw new UsageError(`Unexpected arguments: ${extra.join(' ')}.`);

        if (!COMMANDS.includes(command)) throw new UsageError(`Unknown command "${command}".`);

        const takesId = TAKES_WORK_ID.includes(command) || TAKES_DEPENDENCY_ID.includes(command);

        if (takesId !== (workId !== undefined)) {
            const id = TAKES_DEPENDENCY_ID.includes(command) ? 'a Dependency ID' : 'a work ID';

            throw new UsageError(workId === undefined ? `${command} needs ${id}.` : `${command} takes no work ID.`);
        }

        if (command === 'retention') {
            io.stdout(`${JSON.stringify(retention(values), null, 2)}\n`);

            return 0;
        }

        records = agentWrites(await openWorkRecords(workRecordsPath(values['data-dir'])));

        const result = await run(records, command, workId, values);

        if (['set-phase', 'set-build-run', 'reconcile', 'resolve-reconcile'].includes(command))
            await refreshBoards(workId!, values['data-dir']);

        const validationCommand = [
            'map-history',
            'reconcile',
            'resolve-reconcile',
            'release-steps',
            'set-check-list',
            'checks',
            'describe-failure',
            'resolve-failure',
            'work-order',
            'concept-build-plan',
        ].includes(command);

        if (!validationCommand) await syncSpecs(records, { dir: values['data-dir'] });

        if (!validationCommand && workId && !TAKES_DEPENDENCY_ID.includes(command)) {
            const sync = records.specState(workId);

            if (sync.error || sync.warning) io.stderr(`lar-work: ${sync.warning ?? sync.error}\n`);
        }

        io.stdout(typeof result === 'string' ? result : `${JSON.stringify(result, null, 2)}\n`);

        return 0;
    } catch (error) {
        if (error instanceof UsageError) {
            io.stderr(`lar-work: ${error.message}\nRun lar-work --help for usage.\n`);

            return 2;
        }

        if (error instanceof WorkRecordError) {
            io.stderr(`lar-work: ${error.message}\n`);

            return 1;
        }

        throw error;
    } finally {
        records?.close();
    }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
