// The commands the board's buttons send: queue, back to List, start, start build, abandon, close an
// abandoned item's ticket, restore set-aside work and act on Needs you.
// Every Status move writes the item's work record, naming the revision the board read, and never its ticket. The maps of
// commands in flight are private here, so every rule about which command blocks which lives in this file.

import {
    readTicketSpec,
    stripTrackerStructure,
    SWAP_KINDS,
    WAITS_FOR_ONBOARDING,
    blockedText,
    writeAccessProblem,
    buildBranch,
    buildMessage,
    frozenBuildInputMessage,
    approvedMoveRefusal,
    approvedUnbuilt,
    canAbandon,
    canMoveStoppedShaping,
    canResumeShaping,
    canRetryBuild,
    earlierBuildMessage,
    earlierWorkMessage,
    isLiveThread,
    isOnboarding,
    kindCanChange,
    visibleKind,
    reconcileGroupWaits,
    reconcileMessage,
    sameRepo,
    workMessage,
} from '@lar-factory/shared';
import type {
    BoardData,
    FactoryThreadContext,
    Item,
    LabelChange,
    ModelChoice,
    ModelSelection,
    ModelGroup,
    OperationAccess,
    PickedTicket,
    ShapingThreadCleanup,
    StartedThread,
    StartProgress,
    StartPurpose,
    StartResult,
    Status,
    SwapKind,
} from '@lar-factory/shared';
import { assertAzureThreadAllowed } from '@lar-factory/shared/azure-safety';
import { boardDataDir } from '@lar-factory/shared/data-dir';
import { executionMismatch } from '@lar-factory/shared/execution-target';
import { unseenMerge } from '@lar-factory/shared/group-reconciliation';
import type { BuildMethod, ExecutionSettings } from '@lar-factory/shared/run-settings';
import {
    readAutoBuild,
    readShapingThreadCleanup,
    WorkRecordError,
    type BuildPreparation,
    type LaunchIntent,
    type PullRequestState,
    type SavedShapingThreadCleanup,
    type WorkRecord,
    type WorkRecords,
} from '@lar-factory/work-records';
import { changeKind, type KindChangeDeps } from '@lar-factory/work-records/change-kind';
import { refreshSpecs } from '@lar-factory/work-records/spec-sync';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';

import type { BoardState } from '../board/board-state.ts';
import { observePr, prHost, prUrl } from '../config/pr-host.ts';
import { readRepositoryList } from '../config/repository-config.ts';
import { readRepositorySetups } from '../config/repository-settings.ts';
import { readJsonRecord } from '../json-file.ts';
import { log } from '../log.ts';
import { installHome } from '../skills/bundled-skills.ts';
import { skillEntries } from '../skills/skill-entries.ts';
import { developmentModel } from '../t3/development-model.ts';
import { verifyLaunchedExecution, verifyRecoveredExecution } from '../t3/execution-report.ts';
import { liveWorktreePaths, protocolStartedThread } from '../t3/item-execution.ts';
import { resumeLaunch, type LaunchContext } from '../t3/launch-thread.ts';
import { findModelChoice } from '../t3/model-choices.ts';
import { checkouts, repositoryProject } from '../t3/repository-project.ts';
import type { RepositoryProject } from '../t3/repository-project.ts';
import { startStep, timeStart } from '../t3/start-steps.ts';
import { findStartedThread, lookupThread, startThread } from '../t3/t3.ts';
import { sendThreadCommand } from '../t3/thread-commands.ts';
import { runTool } from '../tools/run-tool.ts';
import { fetchBaseCommit } from './base-commit.ts';
import { createBriefApproval } from './brief-approval.ts';
import { buildPreparation, type BuildStartSource } from './build-preparation.ts';
import { importPickedTicket } from './import-ticket.ts';
import type { ItemSource } from './item-source.ts';
import { createMergedCleanup } from './merged-cleanup.ts';
import { needsYouNotice, NO_THREAD, savedNeedsYou } from './needs-you-causes.ts';
import { observeWork } from './observe-records.ts';
import { createOutcomeCheck } from './outcome-check.ts';
import { reconcileOwnerActivity } from './owner-reconciliation.ts';
import { createPrLoop, type PrLoopOptions } from './pr-loop.ts';
import { createPrMerge } from './pr-merge.ts';
import { createReleaseStep } from './release-step.ts';
import { createRetro } from './retro.ts';
import { prepareRunLaunch, type RunLaunchDeps } from './run-launch.ts';
import { createShapingControl } from './stop-shaping.ts';
import { createVerification } from './verification.ts';
import { inspectCleanups, executeCleanup, type CleanupPlan } from './work-cleanup.ts';
import { inspectWorkRecovery } from './work-recovery.ts';

/** A command's answer: the HTTP status and the JSON body. */
export interface Reply {
    status: number;
    body: object;
    /** A start refused before launch by a check of saved records and board state, which `startRefusal` can repeat. */
    repeatable?: true;
}

/** A start check's answer whose refusal names a read that failed, not what the read found. */
type StartCheck = Reply & { unread?: true };

/** Whether `error` says the records couldn't be read or written, rather than what they refuse. */
const unreadRecords = (error: unknown) =>
    !(error instanceof WorkRecordError) || ['busy', 'unwritable', 'schema-too-new'].includes(error.code);

export interface ItemCommands {
    proposeOutcomeFix(itemId: string, input: Record<string, unknown>): Promise<Reply>;
    recordOutcomeCheck(itemId: string, input: Record<string, unknown>): Promise<Reply>;
    completeReleaseStep(itemId: string, input: Record<string, unknown>): Promise<Reply>;
    resumeRelease(itemId: string, input: Record<string, unknown>): Promise<Reply>;
    stopShaping(itemId: string): Promise<Reply>;
    inspectBrief(itemId: string, input: Record<string, unknown>): Promise<Reply>;
    requestBriefChanges(itemId: string, input: Record<string, unknown>): Promise<Reply>;
    retryBriefChanges(itemId: string): Promise<Reply>;
    approveBrief(itemId: string, input: Record<string, unknown>): Promise<Reply>;
    /** Displays the changed brief of work that offers Approve as is, with its digest and the passage that changed. */
    inspectApproveAsIs(itemId: string): Promise<Reply>;
    /** Approves the displayed changed brief with no new Doubt review, keeping its Status. */
    approveAsIs(itemId: string, input: Record<string, unknown>): Promise<Reply>;
    prFeedback(itemId: string, input: Record<string, unknown>): Promise<Reply>;
    chooseRetro(itemId: string, input: Record<string, unknown>): Promise<Reply>;
    inspectVerification(itemId: string): Promise<Reply>;
    recordVerification(itemId: string, input: Record<string, unknown>): Promise<Reply>;
    retryVerification(itemId: string): Promise<Reply>;
    inspectMerge(itemId: string): Promise<Reply>;
    mergePr(itemId: string, input: Record<string, unknown>): Promise<Reply>;
    /**
     * Settles each unresolved launch intent through T3, and checks each started or recorded thread missing from an
     * available thread read. A thread's state never moves Status.
     */
    reconcileStarts(items: Item[]): Promise<void>;
    queue(itemId: string): Promise<Reply>;
    /** Moves a Queued item, or stopped shaping (see `canMoveStoppedShaping`), back to the List. */
    backToList(itemId: string): Reply;
    /** Moves stopped shaping back to the Queue, so its next Start opens a new thread. */
    backToQueue(itemId: string): Reply;
    /**
     * Sends approved Ready or Queued work that hasn't started building back to shaping: clears its approval, keeps its
     * brief and messages its shaping thread, or starts a new one on `model` when none is left.
     */
    reshape(itemId: string, model: unknown): Promise<Reply>;
    /**
     * Starts a T3 thread for a Queued item that nothing open blocks, once unless its recorded thread stopped or was
     * deleted. It writes a launch intent on the work record before it asks T3, and settles an unresolved one through T3
     * before starting again. `quiet` leaves a failure to the caller to show, as Start after does.
     */
    start: (itemId: string, model: unknown, quiet?: boolean) => Promise<Reply>;
    /**
     * Starts a Ready build's thread in a new worktree, or retries a confirmed stopped or deleted one, once nothing open
     * blocks it, as lar-shape's step 5 does after Go: it fetches the default branch, refusing the start with no write when
     * that fails, moves a parent record that isn't a build to In progress and snapshots the repository's selected project
     * skills on the record. The branch starts from the fetched commit. Launch intents guard it as they guard Start.
     */
    inspectOwnedCleanup(itemId: string): Promise<Reply>;
    executeOwnedCleanup(itemId: string, input: unknown): Promise<Reply>;
    inspectRecovery(itemId: string): Promise<Reply>;
    startAgain(itemId: string, model: unknown, options: unknown): Promise<Reply>;
    setConceptBuildRun(itemId: string, revision: unknown, state: unknown): Reply;
    startBuild(itemId: string, model: unknown, quiet?: boolean, source?: BuildStartSource): Promise<Reply>;
    /** Clears the refused or failed start the item shows for `purpose`, on every page. */
    dismissStartError(itemId: string, purpose: unknown): Reply;
    /**
     * Why the board itself would refuse this start now, `error` null when it wouldn't; null when the check can't run. It
     * reads only saved records and board state, and starts nothing.
     */
    startRefusal(
        itemId: string,
        purpose: StartPurpose,
        model: unknown,
        source?: BuildStartSource,
    ): { error: string | null } | null;
    /** Repeats the check behind each refusal it can, clearing one that passes and showing a changed reason. */
    recheckStarts(): void;
    /**
     * Sets List or Queued work aside on this Mac, or work whose Needs you offers it, and leaves its ticket as it is.
     * Archive offers closeTicket separately. The combined action closes before setting work aside.
     */
    abandon(itemId: string): Promise<Reply>;
    abandonAndClose(itemId: string): Promise<Reply>;
    /**
     * Closes the open ticket of set-aside work in Archive: as not planned on GitHub, to Removed on Azure DevOps. A close
     * that succeeded answers a second press without closing again.
     */
    closeTicket(itemId: string): Promise<Reply>;
    /**
     * Brings set-aside work in Archive back to the board in the Status it had, unless retention hides it as finished, then
     * reads its PR and ticket through the observer's rules, as no observer reads set-aside work. A failed read keeps the
     * notice as last saved for the next observer pass, and the restore still succeeds.
     */
    restore(itemId: string): Promise<Reply>;
    /**
     * Acts on work that needs you as `choice`, one of its notice's offers, says, then removes every cause the notice names
     * and refuses anything else. Reopening the PR reopens it in its provider, a replacement build moves the work to Ready
     * for Start build, Keep working changes nothing else and Mark as handled also removes the free text. Setting it aside
     * is Abandon, and Start again is its own command.
     */
    resolveNeedsYou(itemId: string, choice: unknown, briefChoice?: unknown): Promise<Reply>;
    /**
     * Marks a Dependency holding the item met, as the user decided, or clears the mark when `met` is false. `revision` is
     * the Dependency's as the board showed it, so a change since then refuses the write, except the board's own observations.
     */
    markDependencyMet(itemId: string, dependencyId: unknown, revision: unknown, met: unknown): Reply;
    /** Hears that the board's own observation alone moved the Dependency from revision `from` to `to`, and whether it `changed` the kind it shows. */
    observedDependency(dependencyId: string, from: number, to: number, changed: boolean): void;
    /**
     * Gives an ordinary item `kind`, through the same path as `lar-work change-kind`, making its record first if it has none. The
     * answer's `line` says what changed, also after a failure, its `itemId` where the item is now, and `labelChanges` the
     * label writes the tracker took.
     */
    changeKind(
        itemId: string,
        kind: unknown,
    ): Promise<Reply & { labelChanges: LabelChange[]; ticketType: string | null }>;
    /** Answers a kind disagreement with no tracker write: keep both kinds, or give the item the kind `ticketKind`, the one the user saw. */
    answerKind(itemId: string, answer: unknown, ticketKind: unknown): Reply;
}

export interface ItemCommandsDeps {
    inspectWorkRecovery?: typeof inspectWorkRecovery;
    checkoutOf?: (projectId: string) => Promise<string>;
    /**
     * The data and command handoff of every thread, whose skill entries come from each run's release. Null skips run
     * settings in deterministic protocol tests, whose messages then carry this board's handoff.
     */
    factoryContext?: FactoryEnvironment | null;
    runLaunchDeps?: RunLaunchDeps;
    readRoleProjection?: (threadId: string) => Promise<unknown>;
    verifyRecoveredExecution?: typeof verifyRecoveredExecution;
    board: BoardState;
    /** The file that names the failed starts already cleared; none keeps them for this board run only. */
    clearedFailuresFile?: string | null;
    /** Where the commands write changes to tickets. */
    items: ItemSource;
    /** Where the commands write Status moves; null in sample mode, which moves nothing. */
    records: WorkRecords | null;
    /** Shows the work records as they are now, after a write or a refused one. */
    reread: () => void;
    /** Shows the writes of the board's own observations it doesn't show yet, so a write at a shown revision isn't refused for them. */
    showObservations?: () => void;
    /** Archive's work as the records are now: set aside, or finished and hidden by retention. */
    archive: () => Item[];
    /** Reads the model choices T3 offers now into the board data. */
    offerModelChoices: () => ModelGroup[];
    /** The repository's T3 project as the onboarded repositories are now; tests stand in for it. */
    projectOf?: (repo: string) => Promise<RepositoryProject>;
    /** The provider's default branch, resolved before changing or launching the build. */
    baseOf?: (repo: string) => Promise<string>;
    /** Fetches the project's `branch` from origin and resolves with its commit, or throws what to show the user. */
    fetchBase?: (projectId: string, branch: string) => Promise<string>;
    buildAccessOf?: (repo: string) => Partial<Record<'push-branch' | 'open-pr', OperationAccess>>;
    /** Starts a T3 thread; tests stand in for t3. */
    startThread?: typeof startThread;
    resumeLaunch?: typeof resumeLaunch;
    outcomeDeps?: Pick<Parameters<typeof createOutcomeCheck>[0], 'send'>;
    releaseDeps?: Pick<Parameters<typeof createReleaseStep>[0], 'send' | 'readProjection'>;
    reconcileDeps?: { send: typeof sendThreadCommand };
    retroDeps?: Pick<Parameters<typeof createRetro>[0], 'identity' | 'capture'>;
    prFeedbackDeps?: PrLoopOptions;
    verificationDeps?: Pick<Parameters<typeof createVerification>[0], 'provider' | 'send' | 'identity'>;
    shapingControlDeps?: Pick<Parameters<typeof createShapingControl>[0], 'send' | 'projection'>;
    briefApprovalDeps?: Pick<Parameters<typeof createBriefApproval>[0], 'refresh' | 'sync' | 'identity' | 'send'>;
    showThread?: typeof lookupThread;
    /** Finds the thread an unresolved start opened, through T3's protocol and then its CLI; tests stand in for both. */
    recoverThread?: (
        projectId: string,
        messages: readonly string[],
        known: readonly string[],
    ) => Promise<StartedThread | 'absent' | 'empty' | 'unknown'>;
    /** This machine's shaping thread cleanup choice, which throws when unreadable; tests stand in for the local setting. */
    shapingThreadCleanupChoice?: () => ShapingThreadCleanup;
    /** The project skills selected for the repository as builds start now; tests stand in for the local settings. */
    skillsOf?: (repo: string) => readonly string[];
    /** The repository's Build method as runs start now; tests stand in for the local settings. */
    buildMethodOf?: (repo: string) => BuildMethod;
    /** Reopens the repository's PR `number`; tests stand in for gh and az. */
    reopenPr?: (repo: string, number: number) => Promise<void>;
    /** Reads the repository's PR `number` as it is now; tests stand in for gh and az. */
    readPr?: (repo: string, number: number) => Promise<PullRequestState>;
    /** The tracker of a kind change; tests stand in for it. */
    kindTracker?: (repo: string) => Pick<KindChangeDeps, 'labels' | 'kinds'>;
}

type Action = 'queue' | 'back to List' | 'start' | 'abandon' | 'reshape';

/** A status change the board's buttons make: Queue moves List to Queued, Back to List the reverse. */
interface Move {
    action: Action;
    from: Status;
    to: Status;
    refused: (status: Status) => string;
}

const QUEUE: Move = {
    action: 'queue',
    from: 'List',
    to: 'Queued',
    refused: (status) => `Only List items can be queued; this one is in ${status}.`,
};

const BACK_TO_LIST: Move = {
    action: 'back to List',
    from: 'Queued',
    to: 'List',
    refused: (status) => `Only Queued items can be moved back to the List; this one is in ${status}.`,
};

/** A refused Start ran no t3: one of the repository project's checks failed. */
type Start = StartResult & {
    refused?: true;
    /** Refused from saved records and board state, before T3 was asked to launch. */
    local?: true;
};

/** What repeats a start's own check, as the same start would run it. */
interface RepeatableStart {
    model: unknown;
    source: BuildStartSource | undefined;
}

const GONE = 'That item is no longer on the board.';

/** Keeps `work` in `inFlight` under `key` until it settles, or for good when `keep` says so. */
function track<T>(
    inFlight: Map<string, Promise<T>>,
    key: string,
    work: Promise<T>,
    keep: (result: T) => boolean = () => false,
): Promise<T> {
    const tracked = work.then((result) => {
        if (!keep(result)) inFlight.delete(key);

        return result;
    });

    inFlight.set(key, tracked);

    return tracked;
}

/** A thread's factory context before its run's skill entries. */
type FactoryEnvironment = Omit<FactoryThreadContext, 'shapeSkill' | 'buildSkill'>;

const currentFactoryContext = (): FactoryEnvironment => ({
    dataDir: boardDataDir(),
    bin: join(installHome(), '.local/bin'),
    delegationModel: developmentModel(),
    azureReadOnly: process.env.LAR_FACTORY_AZURE_READ_ONLY === '1',
});

/** The repository project for an onboarded repository as the list is now, so a repository onboarded after a refusal starts on the next Start. */
async function currentRepositoryProject(repo: string): Promise<RepositoryProject> {
    let repos;

    try {
        repos = readRepositoryList();
    } catch (err) {
        return { error: `Can't read the onboarded Projects: ${(err as Error).message}` };
    }

    return repositoryProject(repo, repos);
}

/** The thread an unresolved start opened as T3's protocol shows it, else as its CLI does. */
async function recoverStartedThread(
    projectId: string,
    messages: readonly string[],
    known: readonly string[],
): Promise<StartedThread | 'absent' | 'empty' | 'unknown'> {
    try {
        const found = protocolStartedThread(projectId, messages, known);

        if (found) return found;
    } catch {
        /* The CLI reads T3 when the protocol can't. */
    }

    return findStartedThread(projectId, messages, known);
}

/** The Build method in the repository's local settings, or Prove it. */
function selectedBuildMethod(repo: string, dir?: string): BuildMethod {
    try {
        return readRepositorySetups(dir).find((setup) => sameRepo(setup.repo, repo))?.buildMethod ?? 'prove-it';
    } catch {
        return 'prove-it';
    }
}

/** The project skills selected for the repository in its local settings, or none. */
function selectedSkills(repo: string): readonly string[] {
    try {
        return readRepositorySetups().find((setup) => sameRepo(setup.repo, repo))?.skills ?? [];
    } catch {
        return [];
    }
}

/** How long T3 may take to show a thread it started before its absence counts. */
const SHOW_GRACE_MS = 60_000;

/** What each kind of start records its thread for, and the board data that shows it. */
const PURPOSES = { started: 'shape', startedBuilds: 'build' } as const;

type StartRecord = keyof typeof PURPOSES;

const MAY_HAVE_STARTED =
    "This work's last start may have opened a T3 thread. Check its T3 project in T3 Code. The board settles it once T3 shows it.";
const START_CRASHED = 'The start failed. Check the board log.';
const START_PURPOSES: readonly StartPurpose[] = ['shape', 'build'];
const isStartPurpose = (purpose: unknown): purpose is StartPurpose => START_PURPOSES.includes(purpose as StartPurpose);
const LIVE_SHAPING = 'A shaping thread is still at work on this item. Wait for it to finish, then start the build.';

export function createItemCommands({
    inspectWorkRecovery: inspect = inspectWorkRecovery,
    checkoutOf = async (projectId) => {
        const checkout = (await checkouts(process.env)).find((p) => p.id === projectId);

        if (!checkout) throw new Error('Cannot find the repository checkout.');

        return checkout.folder;
    },
    clearedFailuresFile = null,
    board,
    items,
    records,
    reread,
    showObservations = () => {},
    archive,
    offerModelChoices,
    kindTracker,
    projectOf = currentRepositoryProject,
    baseOf = async (repo) => (await prHost(repo).defaultBranchHead(repo)).branch,
    fetchBase = async (projectId, branch) => fetchBaseCommit(await checkoutOf(projectId), branch),
    buildAccessOf = (repo) => readRepositorySetups().find((setup) => sameRepo(setup.repo, repo))?.access ?? {},
    showThread = lookupThread,
    startThread: startIn = startThread,
    resumeLaunch: resume = resumeLaunch,
    recoverThread = recoverStartedThread,
    shapingThreadCleanupChoice = readShapingThreadCleanup,
    skillsOf = selectedSkills,
    factoryContext = currentFactoryContext(),
    buildMethodOf = (repo) => selectedBuildMethod(repo, factoryContext?.dataDir),
    runLaunchDeps,
    verificationDeps,
    prFeedbackDeps,
    briefApprovalDeps,
    shapingControlDeps,
    retroDeps,
    outcomeDeps,
    releaseDeps,
    reconcileDeps,
    readRoleProjection,
    verifyRecoveredExecution: verifyRecovered = verifyRecoveredExecution,
    reopenPr = (repo, number) => prHost(repo).reopenPr(prUrl(repo, number)),
    readPr = (repo, number) => observePr(repo, number),
}: ItemCommandsDeps): ItemCommands {
    const gating = createBriefApproval({ board, records, reread, ...briefApprovalDeps });
    const outcomes = createOutcomeCheck({ board, records, reread, ...outcomeDeps });
    const releases = createReleaseStep({ board, records, reread, ...releaseDeps });
    const retros = createRetro({ board, records, reread, ...retroDeps });
    const verifying = createVerification({ board, records, reread, ...verificationDeps });
    const merging = createPrMerge({
        readTicket: (repo, number) => items.observeTicket(repo, number),
        board,
        records,
        reread,
        busy: (id) =>
            abandoning.has(id) || combined.has(id) || running.shape.has(id) || running.build.has(id)
                ? 'Another action is running. Wait for it to finish.'
                : null,
    });
    const retryBuilds = new Set<string>();
    /** The starts running now, from the press until T3 answers or a check refuses them. */
    const running: Record<StartPurpose, Set<string>> = { shape: new Set(), build: new Set() };
    /** The latest refused or failed start's message, by item id, until it's dismissed or a start runs again. */
    const failures: Record<StartPurpose, Map<string, { message: string; check?: RepeatableStart }>> = {
        shape: new Map(),
        build: new Map(),
    };
    /** The failed launch intents whose failure was cleared, kept so a restart doesn't show it again. */
    const clearedIntents = new Set(Object.keys((clearedFailuresFile && readJsonRecord(clearedFailuresFile)) ?? {}));
    /** Thread lookups by thread ID: one in flight, or when the next may run. */
    const checks = new Map<string, { pending: boolean; retryAt: number }>();
    /** Recorded threads the T3 CLI confirmed deleted, which no longer hold a start. */
    const deleted = new Set<string>();
    /** The intents whose start is asking T3 now, which only its answer settles. */
    const asking = new Set<string>();
    /** Intent settlements in flight by intent ID, so a refresh and a Start share one. */
    const settling = new Map<string, Promise<Start>>();
    /** By intent ID, a promise each settlement resolves once its replay rereads a created thread, so a refresh stops waiting. */
    const rereading = new Map<string, Promise<void>>();
    /** Starts by item id. A kept result is reused, so one item starts at most one thread per board run. */
    const starts = new Map<string, Promise<Start>>();
    /** Start builds by item id, kept like Starts, so an item started while Queued can still start its build. */
    const buildStarts = new Map<string, Promise<Start>>();
    // Only settled starts can be retried; requests arriving during a retry share its pending result.
    const finishedStarts = new WeakMap<Promise<Start>, string>();
    const settled = new WeakSet<Promise<Start>>();
    const environment = factoryContext ?? currentFactoryContext();
    /** The factory context of a run that froze `release`, or of a start without run settings. */
    const contextFor = (release: string | undefined): FactoryThreadContext => ({
        ...environment,
        ...skillEntries(release, environment.dataDir),
        autoBuild: readAutoBuild(environment.dataDir).on,
    });

    /** Saves only this ticket, retaining its text while a closed-ticket persistence failure is retried. */
    async function abandonmentRecord(item: Item) {
        let ticket = abandonmentTickets.get(item.id);

        if (!ticket) {
            ticket = (await items.readTicket(item.repo, item.number!)) ?? undefined;

            if (!ticket) throw new Error('Could not read the ticket before abandonment. Try again.');

            abandonmentTickets.set(item.id, ticket);
        }

        const context = stripTrackerStructure(ticket.text)
            .replace(/<!-- lar-factory:create [^\n]*? -->/g, '')
            .trimEnd();
        const parsed = readTicketSpec(context);

        return records!.importTicket({
            title: ticket.title,
            repository: item.repo,
            kind: ticket.kind,
            ticket: `${item.repo}#${ticket.number}`,
            context: parsed.marked ? (parsed.original ?? '') : context,
        }).record;
    }

    /** Ticket closes by item id: one in flight, so a second press waits for it, or one that succeeded, kept. */
    const abandonmentTickets = new Map<string, PickedTicket>();
    const abandoning = new Map<string, Promise<Reply>>();
    const combined = new Map<string, Promise<Reply>>();
    const closing = new Map<string, Promise<string | null>>();

    const reply = (status: number, body: object): Reply => ({ status, body });
    const withBoard = (status: number, body: object): Reply => reply(status, { ...body, board: board.snapshot() });

    /** Sets the board data's start progress from the running starts, the failures and the unresolved launch intents. */
    function showStarts(): void {
        const progress: NonNullable<BoardData['startProgress']> = {};
        const put = (itemId: string, purpose: StartPurpose, start: StartProgress) => {
            progress[itemId] = { ...progress[itemId], [purpose]: start };
        };

        for (const purpose of START_PURPOSES)
            for (const [itemId, { message }] of failures[purpose]) put(itemId, purpose, { phase: 'failed', message });

        let intents: LaunchIntent[] = [];

        try {
            intents = records?.launchIntents({ unresolved: true }) ?? [];
        } catch {
            /* The next read shows them. */
        }

        // An intent still asking T3, or rereading the thread T3 created, is starting, not lost.
        for (const { intentId, workId, purpose } of intents)
            if (isStartPurpose(purpose))
                put(
                    workId,
                    purpose,
                    asking.has(intentId)
                        ? { phase: 'starting' }
                        : { phase: 'may-have-started', message: MAY_HAVE_STARTED },
                );
        for (const purpose of START_PURPOSES)
            for (const itemId of running[purpose]) put(itemId, purpose, { phase: 'starting' });
        board.update({ startProgress: progress });
    }

    /** Shows the starts, and pushes them only when they changed. */
    function pushStarts(): void {
        const before = JSON.stringify(board.snapshot().startProgress ?? {});

        showStarts();

        if (JSON.stringify(board.snapshot().startProgress) !== before) board.push();
    }

    /** A failure on the record survives a restart while its item can still start again; No thread shows as Needs you instead. */
    function restoreFailures(): void {
        if (!records) return;

        try {
            const latest = new Map(
                records.launchIntents({}).map((intent) => [`${intent.purpose} ${intent.workId}`, intent]),
            );

            for (const { intentId, workId, purpose, failure } of latest.values()) {
                if (!isStartPurpose(purpose) || !failure || failure === NO_THREAD || clearedIntents.has(intentId))
                    continue;

                const { status, buildPhase } = records.read(workId);

                if (
                    (purpose === 'build' ? ['Ready', 'In progress'] : ['Queued', 'Shaping']).includes(status) &&
                    (!buildPhase || buildPhase === 'plan')
                )
                    failures[purpose].set(workId, { message: failure });
            }
        } catch (err) {
            log(`can't read the failed starts: ${(err as Error).message}`);
        }
    }

    restoreFailures();
    showStarts();

    /** Clears the item's failure for `purpose`, for good: a restart shows it again only from a later failed intent. */
    function clearFailure(itemId: string, purpose: StartPurpose): void {
        failures[purpose].delete(itemId);

        if (!records || !clearedFailuresFile) return;

        try {
            const latest = records
                .launchIntents({ workId: itemId })
                .filter((intent) => intent.purpose === purpose)
                .at(-1);

            if (!latest?.failure || clearedIntents.has(latest.intentId)) return;

            clearedIntents.add(latest.intentId);
            mkdirSync(dirname(clearedFailuresFile), { recursive: true });
            writeFileSync(
                clearedFailuresFile,
                JSON.stringify(Object.fromEntries([...clearedIntents].map((id) => [id, true]))),
            );
        } catch (err) {
            log(`can't save the cleared start failure of ${itemId}: ${(err as Error).message}`);
        }
    }

    const clearFailures = (itemId: string) => {
        for (const purpose of START_PURPOSES) clearFailure(itemId, purpose);
    };

    /** Why a command in flight on the item, or a Start this board run, blocks this action; null when nothing does. */
    function busyReason(itemId: string, action: Action): string | null {
        if (merging.mergePending(itemId)) return 'A merge is pending. Wait for provider confirmation.';

        if (abandoning.has(itemId)) return 'Abandon is running. Wait for it to finish.';

        if (combined.has(itemId)) return 'Abandon and close ticket is running. Wait for it to finish.';

        const item = board.find(itemId);

        const running = buildStarts.has(itemId) || starts.has(itemId) || !!board.snapshot().started?.[itemId];

        // Approved work that hasn't started building moves unless a Start runs, a thread works on it or its Spec
        // publishes; its finished shaping thread alone never holds it.
        if (item && action !== 'start' && action !== 'queue' && approvedUnbuilt(item)) {
            if (running || records?.launchIntents({ workId: itemId, unresolved: true }).length)
                return 'Start is running for this item. Wait for it to finish.';

            return approvedMoveRefusal(item);
        }

        if (
            ['List', 'Queued'].includes(board.find(itemId)?.status ?? '') &&
            recordedThreads(itemId).length > 0 &&
            !!recordedThreads(itemId).at(-1)?.deletedAt &&
            !records?.launchIntents({ workId: itemId, unresolved: true }).length
        )
            return null;

        // Stopped shaping moved back to the Queue moves on to the List too.
        if (item && action === 'back to List' && item.status === 'Queued' && threadsAtRest(item)) return null;

        const started = running || recordedStart(itemId);

        if (started && action === 'back to List')
            return 'Start is running or has run for this item. Check its T3 thread before moving it back to the List.';

        if (started && action === 'abandon')
            return 'Start is running or has run for this item. Check its T3 thread before abandoning it.';

        return null;
    }

    /**
     * Moves the item's work record to `to` at the revision the board read: the error to show, null once it moved. A
     * revision a thread moved past refuses and shows the record as it is now; any answer reads the records again.
     */
    function setStatus(item: Item, to: Status): { status: number; error: string } | null {
        if (!records) return { status: 409, error: 'The board has no work records to move.' };

        try {
            records.update(item.id, item.revision, { status: to });

            return null;
        } catch (err) {
            const refused =
                err instanceof WorkRecordError &&
                (err.code === 'stale-revision' || err.code === 'not-found' || err.code === 'invalid');

            return { status: refused ? 409 : 502, error: (err as Error).message };
        } finally {
            reread();
        }
    }

    function move(itemId: string, { action, from, to, refused }: Move): Reply {
        showObservations();

        const item = board.find(itemId);

        if (!item) return reply(404, { error: GONE });

        if (item.status === to) return withBoard(200, { error: null });

        // Move to List takes approved Ready work too, and always clears an approval.
        const approved = action === 'back to List' && approvedUnbuilt(item);

        if (item.status !== from && !approved) return reply(409, { error: refused(item.status) });

        const busy = busyReason(itemId, action);

        if (busy) return withBoard(409, { error: busy });

        const failed = approved ? clearApproval(item, to) : setStatus(item, to);

        if (!failed) {
            clearFailures(itemId);
            pushStarts();
        }

        return withBoard(failed?.status ?? 200, { error: failed?.error ?? null });
    }

    /**
     * Whether every thread the item recorded has stopped, finished or been deleted, as T3 shows it, and no start runs.
     * A recorded thread T3 doesn't show may be one the board hasn't read yet, so it holds the item.
     */
    function threadsAtRest(item: Item): boolean {
        if (
            !Array.isArray(item.threads) ||
            running.shape.has(item.id) ||
            running.build.has(item.id) ||
            records?.launchIntents({ workId: item.id, unresolved: true }).length
        )
            return false;

        const shown = item.threads;

        if (shown.some((thread) => thread.observedAt || isLiveThread(thread))) return false;

        return recordedThreads(item.id).every(
            (thread) => thread.deletedAt || deleted.has(thread.threadId) || shown.some((s) => s.id === thread.threadId),
        );
    }

    /** Moves stopped shaping to `to`, forgetting this board run's start, so the next Start opens a new thread. */
    function moveStoppedShaping(itemId: string, to: 'Queued' | 'List'): Reply {
        showObservations();

        const item = board.find(itemId);

        if (!item) return reply(404, { error: GONE });

        if (item.status === to) return withBoard(200, { error: null });

        if (!canMoveStoppedShaping(item))
            return withBoard(409, {
                error:
                    item.status === 'Shaping'
                        ? 'A thread is still at work on this item. Stop it, then move it back.'
                        : `Only stopped shaping moves back this way; this item is in ${item.status}.`,
            });

        if (merging.mergePending(itemId) || abandoning.has(itemId) || combined.has(itemId))
            return withBoard(409, { error: 'Another action is running. Wait for it to finish.' });

        if (!threadsAtRest(item))
            return withBoard(409, {
                error: "A start is running, or T3 doesn't show this item's thread yet. Try again in a moment.",
            });

        const failed = setStatus(item, to);

        if (!failed) {
            starts.delete(itemId);
            clearFailures(itemId);
            pushStarts();
        }

        return withBoard(failed?.status ?? 200, { error: failed?.error ?? null });
    }

    /** Clears the item's approval, keeping its brief, then moves it to `to`: the error to show, null once it moved. */
    function clearApproval(item: Item, to: Status): { status: number; error: string } | null {
        try {
            const cleared = records!.invalidateGate(item.id, item.revision);

            return setStatus({ ...item, revision: cleared.revision }, to);
        } catch (err) {
            reread();

            return { status: 409, error: (err as Error).message };
        }
    }

    /** The shaping thread that owns the item's shaping: its latest one T3 still shows, not deleted or archived. */
    function shapingThreadOf(item: Item): string | null {
        const shown = Array.isArray(item.threads) ? item.threads : [];
        const owner = recordedThreads(item.id)
            .filter((t) => t.purpose === PURPOSES.started && !t.deletedAt && !deleted.has(t.threadId))
            .reverse()
            .find((t) => shown.some((thread) => thread.id === t.threadId && !thread.archived));

        return owner?.threadId ?? null;
    }

    /**
     * Refuses a start while the item's repository is still onboarding, until it saves its setup, or while a blocker's work
     * isn't complete; Start after starts it once they complete.
     */
    function blockedReply(item: Item): Reply | null {
        if (isOnboarding(board.snapshot(), item.repo)) return withBoard(409, { error: WAITS_FOR_ONBOARDING });

        const blocked = blockedText(item);

        return blocked ? withBoard(409, { error: `${blocked}; use Start after to start it then.` }) : null;
    }

    /** The choice the board offers right now for `model`, as only one of those reaches t3 as arguments. */
    const modelChoice = (model: unknown): ModelChoice | null => findModelChoice(offerModelChoices(), model) ?? null;
    const modelRefusal = (): StartCheck => ({
        ...withBoard(422, { error: "That model choice isn't offered. Pick another one." }),
        // With no choices at all, T3's couldn't be read.
        ...(!board.snapshot().modelChoices.length && { unread: true as const }),
    });
    /** The reply to a refused check, which can run again unless its read failed. */
    const refusedStart = ({ unread, ...reply }: StartCheck): Reply => (unread ? reply : { ...reply, repeatable: true });

    function azureRefusal(item: Item): Reply | null {
        try {
            assertAzureThreadAllowed(item.repo);

            return null;
        } catch (error) {
            return withBoard(403, { error: (error as Error).message });
        }
    }

    /**
     * Runs a start once until its recorded thread stops, keyed in `runs`, on the model choice the
     * board offers now, and records the thread it opened in the board data's `record`. `begin`
     * refuses the item, or returns the work that starts its thread.
     */
    async function startOnce(
        runs: Map<string, Promise<Start>>,
        record: StartRecord,
        itemId: string,
        model: unknown,
        begin: (item: Item, choice: ModelChoice | undefined) => StartCheck | (() => Promise<Start>),
    ): Promise<Reply> {
        const choice = model === undefined ? undefined : modelChoice(model);

        if (choice === null) return refusedStart(modelRefusal());

        let pending = runs.get(itemId);
        const item = board.find(itemId);
        const forbidden = item && azureRefusal(item);

        if (forbidden) return refusedStart(forbidden);

        const previous = pending && finishedStarts.get(pending);

        if (
            previous &&
            Array.isArray(item?.threads) &&
            item.threads.some((t) => t.id === previous && t.state === 'stopped') &&
            !item.threads.some((t) => t.state === 'running' || t.state === 'needs you' || t.hasLiveChildren)
        ) {
            runs.delete(itemId);
            pending = undefined;
        }

        // With work records, the record guards a settled start, so each press reads it again.
        if (records && pending && settled.has(pending)) {
            runs.delete(itemId);
            pending = undefined;
        }

        if (!pending) {
            const item = board.find(itemId);

            if (!item) return reply(404, { error: GONE });

            const work = begin(item, choice);

            startStep('board checks');

            if (typeof work !== 'function') return refusedStart(work);

            const purpose = PURPOSES[record];

            running[purpose].add(itemId);
            failures[purpose].delete(itemId);
            // Keep a started or unconfirmed thread; only a confirmed stop or a failure reported by t3 allows retry.
            pending = track(
                runs,
                itemId,
                Promise.resolve()
                    .then(work)
                    .finally(() => {
                        running[purpose].delete(itemId);
                        showStarts();
                    })
                    .then((result) => {
                        settled.add(pending!);

                        if (result.thread) finishedStarts.set(pending!, result.thread.threadId);

                        if (result.thread)
                            board.update({
                                [record]: { ...board.snapshot()[record], [itemId]: result.thread },
                            } satisfies Partial<BoardData>);

                        board.push();

                        return result;
                    }),
                (result) => !!result.thread || !!result.uncertain,
            );
            pushStarts();
        }

        const { refused, local, ...result } = await pending;
        const status = refused ? 409 : result.uncertain ? 202 : result.error ? 502 : 200;

        return { ...withBoard(status, result), ...(local && { repeatable: true as const }) };
    }

    /**
     * Runs a press of Start or Start build, showing whatever refuses or fails it on every page. A failure the caller
     * shows itself stays off the board, and so does an item that's gone.
     */
    async function press(
        record: StartRecord,
        itemId: string,
        quiet: boolean,
        check: RepeatableStart,
        run: () => Promise<Reply>,
    ): Promise<Reply> {
        const purpose = PURPOSES[record];
        const fail = (message: string, repeatable = false) => {
            if (quiet) clearFailure(itemId, purpose);
            else if (board.find(itemId)) failures[purpose].set(itemId, { message, ...(repeatable && { check }) });
        };

        try {
            // One line per Start times each step, from the request reaching the server to T3's answer.
            const answer = await timeStart(run, (steps) => log(`${purpose} start of ${itemId} took ${steps}`));
            const { error, uncertain } = answer.body as Partial<StartResult>;
            const repeatable = !!error && answer.repeatable;

            if (error && !uncertain) fail(error, repeatable);
            else failures[purpose].delete(itemId);

            showStarts();
            board.push();

            return { ...withBoard(answer.status, answer.body), ...(repeatable && { repeatable }) };
        } catch (error) {
            // The log gets the detail, as every page can read this.
            fail(START_CRASHED);
            showStarts();
            board.push();
            throw error;
        }
    }

    /** The threads the item's work record holds; none without records or a record. */
    function recordedThreads(workId: string) {
        try {
            return records?.threads(workId) ?? [];
        } catch {
            return [];
        }
    }

    /** Whether the work record holds a thread or an unresolved launch intent. */
    function recordedStart(workId: string): boolean {
        return recordedThreads(workId).length > 0 || !!records?.launchIntents({ workId, unresolved: true }).length;
    }

    /** Whether the work's recorded PR is observed closed unmerged, so its build starts again as a replacement. */
    function prClosed(workId: string): boolean {
        try {
            return records?.observations(workId).some((o) => o.of === 'pr' && o.state === 'closed') ?? false;
        } catch {
            return false;
        }
    }

    /** Writes a change to the item's work record at its current revision, then shows the records again. */
    function write<T>(workId: string, change: (revision: number) => T): T {
        try {
            return change(records!.read(workId).revision);
        } finally {
            reread();
        }
    }

    /**
     * Settles an unresolved launch intent through T3: to the thread T3 shows for it, to a failure with Needs you once T3
     * shows none after SHOW_GRACE_MS, or not yet while T3 can't answer.
     */
    function settle(item: Item, intent: LaunchIntent, projectId: string): Promise<Start> {
        const running = settling.get(intent.intentId);

        if (running) return running;

        const evidence = records!.runSettings(item.id).roleRuns.find((run) => run.executionId === intent.intentId);
        const snapshot = evidence && records!.runSettings(item.id, evidence.runId).runs[0]!;
        const launches = snapshot && records!.runLaunches(item.id, snapshot.runId);
        const recorded = launches?.launches.find((launch) => launch.executionId === intent.intentId);
        // The launch built its message from the paths it recorded, else from the run's release, so recovery rebuilds it the same way.
        const context: FactoryThreadContext = {
            ...contextFor(snapshot?.release),
            ...(recorded && {
                bin: recorded.bin,
                shapeSkill: recorded.skillEntries['lar-shape'],
                buildSkill: recorded.skillEntries['lar-build'],
            }),
            ...(snapshot && { run: snapshot, earlier: !launches!.newRun }),
        };
        // An intent recorded before thread names carried a phase started its thread with the earlier message; one with
        // no run may have started either runtime block.
        // Auto-build is a live setting, not a frozen run choice. Recovery also matches either launch-time value
        // and prompts from before the switch was supplied.
        const contexts =
            intent.purpose === PURPOSES.startedBuilds
                ? [context]
                : [context, { ...context, autoBuild: !context.autoBuild }, { ...context, autoBuild: undefined }];
        const messages = (snapshot ? contexts : contexts.flatMap((form) => [form, { ...form, earlier: true }])).flatMap(
            (form) =>
                intent.purpose === PURPOSES.startedBuilds
                    ? [buildMessage(item, form), earlierBuildMessage(item, form)]
                    : [workMessage(item, form), earlierWorkMessage(item, form), reconcileMessage(item, form)],
        );

        let rereadStarted = () => {};

        rereading.set(intent.intentId, new Promise((resolve) => (rereadStarted = resolve)));

        /** Rereads the created thread a replay returned while the intent shows as asking, so no refresh replays it again. */
        const rereadThread = async (threadId: string, requested: ExecutionSettings) => {
            asking.add(intent.intentId);
            pushStarts();
            rereadStarted();

            try {
                return await verifyLaunchedExecution(threadId, requested, readRoleProjection);
            } finally {
                asking.delete(intent.intentId);
            }
        };

        return track(
            settling,
            intent.intentId,
            (async (): Promise<Start> => {
                const known = records!.threads(item.id).map((t) => t.threadId);
                let found: Awaited<ReturnType<typeof recoverThread>>;
                let replayed: StartResult | undefined;

                try {
                    if (intent.request) {
                        const result = await resume(intent.request, intent.intentId);

                        replayed = result;

                        if (!result.thread) {
                            if (!result.uncertain)
                                write(item.id, (revision) =>
                                    records!.resolveLaunchIntent(item.id, revision, intent.intentId, {
                                        failure: result.error ?? 'T3 refused the launch.',
                                    }),
                                );

                            return result;
                        }

                        found = result.thread;
                    } else
                        found = await recoverThread(
                            projectId,
                            intent.recovery?.message ? [intent.recovery.message] : messages,
                            known,
                        );
                } catch {
                    found = 'unknown';
                }

                if (typeof found === 'object') {
                    let executionFailure: string | null = replayed?.error ?? null;

                    if (evidence && evidence.result === 'running') {
                        const { report, failure } =
                            replayed?.executionReport !== undefined
                                ? { report: replayed.executionReport, failure: replayed.error }
                                : replayed
                                  ? await rereadThread(found.threadId, evidence.requested)
                                  : await verifyRecovered(found.threadId, evidence.requested);

                        executionFailure = failure;
                        records!.finishRoleRun(item.id, records!.read(item.id).revision, {
                            executionId: evidence.executionId,
                            report,
                            result: failure ? 'failed' : 'completed',
                            ...(failure && { failure }),
                        });
                    }

                    write(item.id, (revision) =>
                        records!.resolveLaunchIntent(item.id, revision, intent.intentId, { threadId: found.threadId }),
                    );

                    const saved = savedNeedsYou(records!.read(item.id), records!.observations(item.id));

                    if (saved.causes.some((cause) => cause.type === 'no-thread'))
                        write(item.id, (revision) =>
                            records!.setNeedsYouCauses(
                                item.id,
                                revision,
                                saved.causes.filter((cause) => cause.type !== 'no-thread'),
                                { clearReason: saved.oldWording },
                            ),
                        );

                    if (executionFailure)
                        write(item.id, (revision) => records!.setNeedsYou(item.id, revision, executionFailure!));

                    return { thread: found, error: executionFailure, ...(executionFailure && { hold: true as const }) };
                }

                if (found === 'absent' && Date.now() - Date.parse(intent.requestedAt) >= SHOW_GRACE_MS) {
                    if (evidence && evidence.result === 'running')
                        records!.finishRoleRun(item.id, records!.read(item.id).revision, {
                            executionId: evidence.executionId,
                            report: null,
                            result: 'failed',
                            failure: NO_THREAD,
                        });

                    write(item.id, (revision) =>
                        records!.resolveLaunchIntent(item.id, revision, intent.intentId, { failure: NO_THREAD }),
                    );

                    const saved = savedNeedsYou(records!.read(item.id), records!.observations(item.id));
                    const causes = saved.causes.some((cause) => cause.type === 'no-thread')
                        ? saved.causes
                        : [...saved.causes, { type: 'no-thread' as const }];

                    write(item.id, (revision) =>
                        records!.setNeedsYouCauses(item.id, revision, causes, { clearReason: saved.oldWording }),
                    );

                    return { thread: null, error: `Needs you: ${NO_THREAD}`, refused: true };
                }

                if (found === 'empty')
                    return {
                        thread: null,
                        uncertain: true,
                        error: 'T3 has a matching thread, but its first message was not sent. Open it in T3 Code to continue; the board will not create a duplicate.',
                    };

                return { thread: null, error: MAY_HAVE_STARTED, uncertain: true };
            })().finally(() => rereading.delete(intent.intentId)),
        );
    }

    /**
     * The thread the work record already holds for `purpose`: one not confirmed stopped or deleted, with the item's
     * threads as T3 shows them. Null when every one stopped or was deleted, so a start may run again.
     */
    function heldThread(item: Item, purpose: string): StartedThread | null {
        const history = records!.threads(item.id).filter((t) => t.purpose === purpose);

        if (
            history.at(-1)?.deletedAt &&
            Array.isArray(item.threads) &&
            !item.threads.some((t) => t.observedAt || isLiveThread(t))
        )
            return null;

        for (const { threadId } of history.reverse()) {
            if (deleted.has(threadId) || records!.threads(item.id).find((t) => t.threadId === threadId)?.deletedAt)
                continue;

            const shown = Array.isArray(item.threads) ? item.threads.find((t) => t.id === threadId) : undefined;

            if (shown && !shown.observedAt && !isLiveThread(shown)) continue;

            return { threadId, title: shown?.title ?? item.title };
        }

        return null;
    }

    /** The choice a Start build saves. An unreadable setting never stops the build. */
    function savedShapingThreadCleanup(): SavedShapingThreadCleanup {
        try {
            return shapingThreadCleanupChoice();
        } catch {
            return 'unreadable';
        }
    }

    /** What on the work record refuses its launch: Needs you, or a thread that owns the stage. */
    function launchRefusal(item: Item, record: StartRecord): Start | null {
        const purpose = PURPOSES[record];
        const needsYou = needsYouNotice(records!.read(item.id), records!.observations(item.id));

        if (needsYou) return { thread: null, error: `Needs you: ${needsYou.reason}`, refused: true, local: true };

        // A build whose PR closed unmerged starts a replacement, so the thread that opened that PR holds no start.
        const held =
            record === 'startedBuilds' && prClosed(item.id) ? null : heldThread(board.find(item.id) ?? item, purpose);
        const shown = board.snapshot()[record]?.[item.id];

        return held
            ? {
                  thread: shown?.threadId === held.threadId ? shown : held,
                  error: `A thread already owns this item's ${purpose === 'shape' ? 'shaping' : 'build'} stage. Open thread to continue.`,
                  refused: true,
                  local: true,
              }
            : null;
    }

    /**
     * Starts the item's thread for `record` through `ask`, guarded by its work record: a held or unresolved start answers
     * for it, Needs you and a paused setup refuse it, and a launch intent is on the record before `ask` runs. Without records, `ask` alone.
     */
    async function launch(
        item: Item,
        record: StartRecord,
        projectId: string,
        messageFor: (context: FactoryThreadContext) => string,
        choice: ModelChoice | undefined,
        ask: (message: string, selection?: ModelSelection, context?: LaunchContext) => Promise<StartResult>,
        prepare: () => void = () => {},
        recovery = false,
        stagedRecovery?: { branch: string; reset: boolean; message?: string },
        preparation?: BuildPreparation,
    ): Promise<Start> {
        if (!records) return ask(messageFor(contextFor(undefined)), choice);

        const purpose = PURPOSES[record];
        const unresolved = records
            .launchIntents({ workId: item.id, unresolved: true })
            .find((intent) => intent.purpose === purpose);

        if (unresolved) return settle(item, unresolved, projectId);

        const refusal = recovery ? null : launchRefusal(item, record);

        if (refusal) return refusal;

        if (record === 'startedBuilds') {
            preparation ??= { ...buildPreparation(board.snapshot()), recovery };

            try {
                const input = records.buildReadiness(item.id, preparation);

                preparation.expectedGateId ??= input.gate.gateId;
            } catch (error) {
                return {
                    thread: null,
                    error: (error as Error).message,
                    refused: true,
                    hold: true,
                    ...(!unreadRecords(error) && { local: true as const }),
                };
            }
        }

        let run: Awaited<ReturnType<typeof prepareRunLaunch>> | undefined;
        let context: FactoryThreadContext;
        let message: string;

        // The message is built after the run is saved, so it reads the skills of the release the run froze.
        try {
            if (factoryContext)
                run = await prepareRunLaunch(
                    records,
                    item,
                    record === 'startedBuilds',
                    projectId,
                    choice,
                    factoryContext,
                    (release) => dirname(contextFor(release).buildSkill),
                    () => ({
                        skills: records.read(item.id).skills ?? skillsOf(item.repo),
                        buildMethod: buildMethodOf(item.repo),
                    }),
                    runLaunchDeps,
                );

            startStep('run settings');
            context = { ...contextFor(run?.snapshot.release), ...(run && { run: run.snapshot, earlier: run.earlier }) };
            message = messageFor(context);

            if (stagedRecovery) stagedRecovery = { ...stagedRecovery, message };
        } catch (error) {
            reread();

            return { thread: null, error: (error as Error).message, refused: true, hold: true };
        }

        const cleanup = record === 'startedBuilds' ? savedShapingThreadCleanup() : undefined;
        let intent: LaunchIntent;
        let prepared = false;

        try {
            prepare();
            prepared = true;
            ({ intent } = write(item.id, (revision) =>
                preparation
                    ? records.prepareBuild(
                          item.id,
                          revision,
                          {
                              ...preparation,
                              ...buildPreparation(board.snapshot()),
                              automatic: preparation.automatic,
                              conceptId: preparation.conceptId,
                          },
                          stagedRecovery,
                          cleanup,
                      )
                    : records.recordLaunchIntent(item.id, revision, purpose, stagedRecovery, cleanup),
            ));
        } catch (error) {
            reread();

            // Nothing repeats what prepare does, so only a refusal of the claim after it can clear by itself.
            return {
                thread: null,
                error: (error as Error).message,
                refused: true,
                hold: true,
                ...(prepared && !unreadRecords(error) && { local: true as const }),
            };
        }

        if (intent.buildInput) message += `\n\n${frozenBuildInputMessage(intent.buildInput)}`;

        if (run) {
            records.startRoleRun(item.id, records.read(item.id).revision, {
                runId: run.snapshot.runId,
                executionId: intent.intentId,
                role: 'thread',
            });

            // Role launches read the latest launch's paths, so its thread and their children name the same skills.
            if (!run.earlier)
                records.recordRunLaunch(item.id, {
                    runId: run.snapshot.runId,
                    executionId: intent.intentId,
                    skillEntries: { 'lar-shape': context.shapeSkill, 'lar-build': context.buildSkill },
                    bin: context.bin,
                });
        }

        asking.add(intent.intentId);
        startStep('launch intent and run records');

        let result: StartResult;

        // The intent stays asking until a created thread's run reports its selection, so no refresh replays it meanwhile.
        try {
            result = await ask(message, run?.selection ?? choice, {
                commandId: intent.intentId,
                remember: (request) =>
                    write(item.id, (revision) =>
                        records!.saveLaunchRequest(item.id, revision, intent.intentId, request),
                    ),
            });

            if (run && result.thread && result.executionReport === undefined) {
                const verified = await verifyLaunchedExecution(
                    result.thread.threadId,
                    run.snapshot.thread,
                    readRoleProjection,
                );

                result.executionReport = verified.report;
                result.error = verified.failure;
                startStep('model check');
            }
        } finally {
            asking.delete(intent.intentId);
        }

        if (run && !result.uncertain) {
            const report = result.executionReport ?? null;
            const failure =
                result.error ??
                (report
                    ? executionMismatch(run.snapshot.thread, report.actual)
                    : 'T3 did not report the launched model and options. Hold until the thread selection can be verified.');

            records.finishRoleRun(item.id, records.read(item.id).revision, {
                executionId: intent.intentId,
                report,
                result: failure ? 'failed' : 'completed',
                ...(failure && { failure }),
            });

            if (failure) {
                result.error = failure;
                result.hold = true;
            }
        }

        const outcome = result.thread
            ? { threadId: result.thread.threadId }
            : !result.uncertain
              ? { failure: result.error ?? 'T3 started no thread.' }
              : null;

        // An outcome the record refuses leaves the intent unresolved, for a refresh to settle through T3.
        if (outcome)
            try {
                write(item.id, (revision) => records.resolveLaunchIntent(item.id, revision, intent.intentId, outcome));
            } catch {
                /* settled later */
            }

        if (recovery && result.thread && !result.error)
            write(item.id, (revision) => records.setNeedsYouCauses(item.id, revision, [], { clearReason: true }));

        if (run && result.thread && result.error)
            write(item.id, (revision) => records.setNeedsYou(item.id, revision, result.error!));

        return result;
    }

    /**
     * Removes the causes the notice names, and a saved old wording of them, in one write with `change`. A cause raised
     * since then stays, because the user hasn't seen it.
     */
    function removeCauses(item: Item, change: { status?: Status; clearReason?: boolean }): void {
        const seen = item.needsYou!.causes.map((cause) => JSON.stringify(cause));
        const saved = savedNeedsYou(records!.read(item.id), records!.observations(item.id));
        const left = saved.causes.filter((cause) => !seen.includes(JSON.stringify(cause)));

        write(item.id, (revision) =>
            records!.setNeedsYouCauses(item.id, revision, left, {
                ...change,
                clearReason: change.clearReason || saved.oldWording,
            }),
        );
    }

    /** Whether the item's notice is one Start again answers: a deleted thread, or a start T3 shows no thread for. */
    const recovers = (item: Item) =>
        !!item.needsYou?.deletedThread || !!item.needsYou?.causes.some((cause) => cause.type === 'no-thread');

    /** Whether Start again starts a build: as its notice says, else as the last recorded thread did. */
    const recoversBuild = (item: Item) =>
        (item.needsYou?.startAgainPurpose ?? recordedThreads(item.id).at(-1)?.purpose) === 'build';

    /** Only work with no recorded thread reads no threads, and the record may hold one the board hasn't read yet. Any other read that isn't a list may hide a live one, and so may a list without a recorded thread, as T3 leaves out only deleted threads. */
    function eligibleRecovery(item: Item): boolean {
        const { threads } = item;

        return (
            !!records &&
            recovers(item) &&
            item.needsYou!.offers.includes('start-again') &&
            (threads === undefined
                ? !recordedThreads(item.id).length
                : Array.isArray(threads) &&
                  !threads.some((t) => t.state === 'running' || t.state === 'needs you' || t.hasLiveChildren) &&
                  recordedThreads(item.id).every(
                      (recorded) => recorded.deletedAt || threads.some((t) => t.id === recorded.threadId),
                  ))
        );
    }

    async function cleanupSliceBranches(item: Item): Promise<string[]> {
        const slices = records!.children(item.id).filter((child) => child.kind === 'slice');

        if (!slices.length) return [];

        const project = await projectOf(item.repo);

        if (project.error !== undefined) throw new Error(project.error);

        const checkout = await checkoutOf(project.projectId);
        const result = await runTool(
            'git',
            ['-C', checkout, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
            { timeout: 10_000 },
        );

        if (result.code !== 0) throw new Error('Cannot capture cleanup ownership');

        return result.stdout
            .split('\n')
            .filter((name) => slices.some((slice) => name.startsWith(`slice/${slice.workId.slice(0, 8)}-`)));
    }

    const cleanupMergedDeliveries = createMergedCleanup(records, {
        async context(item) {
            const project = await projectOf(item.repo);

            if (project.error !== undefined) throw new Error(project.error);

            const livePaths = liveWorktreePaths();

            if (!livePaths) throw new Error('T3 worktree activity is unavailable.');

            return {
                checkout: await checkoutOf(project.projectId),
                defaultBranch: await baseOf(item.repo),
                liveWorktreePaths: livePaths,
                writable:
                    !writeAccessProblem(item.repo, 'push-branch', buildAccessOf(item.repo)) &&
                    process.env.LAR_FACTORY_AZURE_READ_ONLY !== '1',
            };
        },
    });

    const cleanupTokens = new Map<string, { itemId: string; plans: CleanupPlan[]; expiresAt: number }>();

    function pruneCleanupTokens(itemId?: string) {
        for (const [token, saved] of cleanupTokens)
            if (saved.expiresAt <= Date.now() || saved.itemId === itemId) cleanupTokens.delete(token);

        while (cleanupTokens.size >= 100) cleanupTokens.delete(cleanupTokens.keys().next().value!);
    }

    const cleaning = new Set<string>();
    const savedCleanupBranches = (snapshots: ReturnType<WorkRecords['cleanupOwnership']>) =>
        new Set(snapshots.flatMap((snapshot) => [snapshot.branch, ...snapshot.sliceBranches]));

    async function ownedCleanup(item: Item, onlyBranch?: string) {
        if (!records) throw new Error('Work records are unavailable.');

        const snapshots = records.cleanupOwnership(item.id);
        const saved = savedCleanupBranches(snapshots);
        // A build's notice plans its branches in memory, so inspecting and Cancel write nothing. Only a saved branch or a
        // recorded build thread shows the board made them: a name derived from the ticket could be anyone's branch.
        const noticed = (item.kind === 'build' && item.needsYou) || (recovers(item) && recoversBuild(item));
        const savedBranch = noticed ? records.read(item.id).buildBranch : null;
        const planned =
            noticed &&
            (savedBranch || recordedThreads(item.id).some((thread) => thread.purpose === PURPOSES.startedBuilds))
                ? { branch: savedBranch || buildBranch(item), sliceBranches: await cleanupSliceBranches(item) }
                : null;

        if (planned) snapshots.push({ ...planned, sliceIds: [] });

        const branches = [
            ...new Set(snapshots.flatMap((snapshot) => [snapshot.branch, ...snapshot.sliceBranches]).filter(Boolean)),
        ].filter((branch) => !onlyBranch || branch === onlyBranch);

        if (!branches.length) return { checkout: '', plans: [] as CleanupPlan[], unsaved: null };

        const unsaved =
            planned && [planned.branch, ...planned.sliceBranches].some((branch) => !saved.has(branch)) ? planned : null;
        const project = await projectOf(item.repo);

        if (project.error !== undefined) throw new Error(project.error);

        const checkout = await checkoutOf(project.projectId);
        const livePaths = liveWorktreePaths();

        if (!livePaths) throw new Error('Cannot verify live T3 worktree bindings. Try again when T3 is available.');

        const writable =
            !writeAccessProblem(item.repo, 'push-branch', buildAccessOf(item.repo)) &&
            process.env.LAR_FACTORY_AZURE_READ_ONLY !== '1';
        const defaultBranch = await baseOf(item.repo);
        const plans = await inspectCleanups(branches, {
            repository: item.repo,
            checkout,
            item,
            sliceIds: [],
            sliceBranches: [],
            liveWorktreePaths: livePaths,
            defaultBranch,
            writable,
        });

        return { checkout, plans, unsaved };
    }

    async function recoveryInspection(item: Item) {
        const project = await projectOf(item.repo);

        if (project.error !== undefined) throw new Error(project.error);

        const checkout = await checkoutOf(project.projectId);
        const record = records!.read(item.id);

        return inspect({
            repository: item.repo,
            checkout,
            item,
            branch: record.buildBranch,
            recordedPr: record.pullRequest,
        });
    }

    /** The fetched commit a new build branch starts from, or the refused start, which Auto-build holds, when it can't be had. */
    async function freshBase(repo: string, projectId: string): Promise<string | Start> {
        let branch: string;

        try {
            branch = await baseOf(repo);
            startStep('default branch');
        } catch {
            return {
                thread: null,
                error: 'Could not read the repository’s default branch. Retry after checking access.',
                refused: true,
                hold: true,
            };
        }

        try {
            return await fetchBase(projectId, branch);
        } catch (error) {
            return { thread: null, error: (error as Error).message, refused: true, hold: true };
        } finally {
            startStep('base fetch');
        }
    }

    /** When each unresolved intent may be settled again on a refresh, by intent ID. */
    const settleAt = new Map<string, number>();

    /** Settles the item's unresolved launch intents, each at most every 30 seconds, and shows a thread T3 shows for one. */
    async function settleIntents(item: Item, intents: readonly LaunchIntent[]): Promise<void> {
        for (const intent of intents) {
            if (asking.has(intent.intentId) || Date.now() < (settleAt.get(intent.intentId) ?? -Infinity)) continue;

            settleAt.set(intent.intentId, Date.now() + 30_000);

            const record: StartRecord = intent.purpose === PURPOSES.startedBuilds ? 'startedBuilds' : 'started';
            const repoProject = await projectOf(item.repo);

            if (repoProject.error !== undefined) continue;

            const shown = settle(item, intent, repoProject.projectId).then(({ thread }) => {
                if (thread)
                    board.update({
                        [record]: { ...board.snapshot()[record], [item.id]: thread },
                    } satisfies Partial<BoardData>);

                showStarts();
                board.push();
            });

            // A replay rereading its created thread already shows Starting, so the refresh goes on without it, and
            // a failure after that is logged rather than left unhandled.
            shown.catch((error) => log(`can't settle the start of ${item.id}: ${(error as Error).message}`));
            await Promise.race([shown, rereading.get(intent.intentId) ?? shown]);
        }
    }

    /** Each Dependency's revisions, `from` through `to`, that differ only by the board's own observations of an unchanged kind. */
    const observedRevisions = new Map<string, { from: number; to: number }>();

    /**
     * The revision a mark at `revision` names: the Dependency's current one when only the board's own observations wrote
     * since, whether or not a page shows them yet, and none changed the kind the mark decides on.
     */
    function markedAt(dependencyId: string, revision: unknown): unknown {
        const range = observedRevisions.get(dependencyId);
        const observedOnly = range && typeof revision === 'number' && range.from <= revision && revision <= range.to;

        return observedOnly && records!.dependency(dependencyId).revision === range.to ? range.to : revision;
    }

    /**
     * After a part's PR merges, saves its group's checklist and resolves the items whose only changes are lifecycle fields.
     * Only a group whose refreshed checklist shows an unseen merge-shaped part with a merged PR is read again.
     */
    const reconcilingGroups = new Set<string>();
    /** The groups whose continuation had nothing to send, with the records' mark then: until a commit, it still has none. */
    const nothingToSend = new Map<string, string>();

    async function reconcileMergedGroups(start: ItemCommands['start']) {
        if (!records) return;

        let changed = false;

        const merged = (workId: string) => !!board.find(workId)?.linkedPrs.some((pr) => pr.state === 'merged');

        for (const item of board.snapshot().items) {
            if (
                item.recorded === false ||
                item.parentId ||
                !item.reconciliation ||
                !unseenMerge(item.reconciliation, merged)
            )
                continue;

            try {
                changed = !!records.reconcileAfterMerge(item.id) || changed;
            } catch {
                /* A group unread this refresh reconciles on the next. */
            }
        }

        if (changed) reread();

        for (const item of board.snapshot().items) {
            if (
                item.recorded === false ||
                !reconcileGroupWaits(item, board.snapshot().items) ||
                reconcilingGroups.has(item.id) ||
                board.snapshot().t3Availability?.availability !== 'available'
            )
                continue;

            reconcilingGroups.add(item.id);

            try {
                const groupIds = new Set([item.id, ...records.children(item.id).map((part) => part.workId)]);

                if (records.launchIntents({ unresolved: true }).some((intent) => groupIds.has(intent.workId))) continue;

                if (
                    [...groupIds].some((workId) =>
                        records.threads(workId).some((recorded) => {
                            if (recorded.deletedAt) return false;

                            const owner = board.find(workId);

                            return (
                                !Array.isArray(owner?.threads) ||
                                !owner.threads.some((thread) => thread.id === recorded.threadId)
                            );
                        }),
                    )
                )
                    continue;

                if (nothingToSend.get(item.id) === records.changes()) continue;

                let { ready, run } = records.prepareReconcileContinuation(item.id);

                if (!ready || run?.sent || run?.rejected) {
                    nothingToSend.set(item.id, records.changes());
                    continue;
                }

                if (!run) {
                    // A group with no retained owner uses the ordinary durable launch-intent path.
                    const result = await start(item.id, undefined);

                    if (!(result.body as StartResult).thread) continue;

                    run = records.prepareReconcileContinuation(item.id).run;

                    if (run) records.reconcileContinuationDelivered(item.id, run.commandId, 'accepted');

                    continue;
                }

                const owner = board.find(run.ownerWorkId);
                const thread = Array.isArray(owner?.threads) ? owner.threads.find((t) => t.id === run.threadId) : null;

                // Missing or stale activity cannot prove the existing owner is idle.
                if (!thread || thread.observedAt || isLiveThread(thread) || thread.hasRunningChildren) continue;

                const snapshot = records.runSettings(run.ownerWorkId).runs.at(-1);
                const result = await (reconcileDeps?.send ?? sendThreadCommand)({
                    type: 'message.dispatch',
                    commandId: run.commandId,
                    messageId: run.messageId,
                    threadId: run.threadId,
                    createdBy: 'user',
                    creationSource: 'web',
                    attachments: [],
                    dispatchMode: { type: 'queue_after_active' },
                    text: reconcileMessage(item, {
                        ...contextFor(snapshot?.release),
                        ...(snapshot && { run: snapshot }),
                    }),
                });

                records.reconcileContinuationDelivered(
                    item.id,
                    run.commandId,
                    result.outcome,
                    result.outcome === 'accepted' ? undefined : result.reason,
                );
            } catch (error) {
                log(`could not continue reconciliation of ${item.id}: ${(error as Error).message}`);
            } finally {
                reconcilingGroups.delete(item.id);
            }
        }
    }

    /** Moves the item's parent record to In progress, unless it's a build or there already: the error to show, else null. */
    function parentInProgress({ parentId }: Item): string | null {
        showObservations();

        const parent = parentId ? board.find(parentId) : undefined;

        if (!parent || parent.kind === 'build' || parent.status === 'In progress') return null;

        return setStatus(parent, 'In progress')?.error ?? null;
    }

    /** Why the board refuses to start the item's shaping thread, from its records and what the board shows. */
    function shapeRefusal(item: Item): StartCheck | null {
        const reconciling = reconcileGroupWaits(item, board.snapshot().items);
        const held =
            records && !reconciling && ['Queued', 'Shaping'].includes(item.status)
                ? heldThread(item, PURPOSES.started)
                : null;

        if (held)
            return withBoard(409, {
                thread: held,
                error: "A thread already owns this item's shaping stage. Open thread to continue.",
            });

        // A group past shaping starts its parent's thread only to settle a Reconcile group wait.
        if (item.status !== 'Queued' && !canResumeShaping(item) && !reconciling)
            return reply(409, {
                error: `Only Queued items, stopped shaping sessions or groups waiting on Reconcile group can be started; this one is in ${item.status}.`,
            });

        const busy = busyReason(item.id, 'start');

        if (busy) return withBoard(409, { error: busy });

        const blocked = blockedReply(item);

        if (blocked) return blocked;

        return null;
    }

    /** Why the board refuses to start the item's build, from its records and what the board shows, else the gate it starts on. */
    function buildRefusal(
        item: Item,
        source: BuildStartSource | undefined,
    ): StartCheck | { expectedGateId: string | undefined } {
        const held =
            records && ['Ready', 'In progress'].includes(item.status) && !prClosed(item.id)
                ? heldThread(item, PURPOSES.startedBuilds)
                : null;

        if (held)
            return withBoard(409, {
                thread: held,
                error: "A thread already owns this item's build stage. Open thread to continue.",
            });

        if (item.status !== 'Ready' && !canRetryBuild(item))
            return reply(409, {
                error: `Only Ready items can start a build; this one is in ${item.status}.`,
            });

        let accessProblem: string | null;
        let unread = false;

        try {
            accessProblem =
                (['push-branch', 'open-pr'] as const)
                    .map((operation) => writeAccessProblem(item.repo, operation, buildAccessOf(item.repo)))
                    .find((problem) => problem !== null) ?? null;
        } catch {
            accessProblem = 'Could not read repository access. Recheck it in Settings.';
            unread = true;
        }

        if (accessProblem)
            return {
                ...withBoard(403, { error: accessProblem, hold: true }),
                ...(unread && { unread: true as const }),
            };

        const busy = busyReason(item.id, 'start');

        if (busy) return withBoard(409, { error: busy, hold: true });

        if (isOnboarding(board.snapshot(), item.repo))
            return withBoard(409, { error: WAITS_FOR_ONBOARDING, hold: true });

        const blocked = blockedReply(item);

        if (blocked) return blocked;

        // While T3 can't be read the launch reports any problem, so a retained observation refuses nothing.
        if (
            Array.isArray(item.threads) &&
            item.threads.some((t) => t.purpose === PURPOSES.started && !t.observedAt && isLiveThread(t))
        )
            return withBoard(409, { error: LIVE_SHAPING, hold: true });

        let expectedGateId: string | undefined;

        if (
            records &&
            !records.launchIntents({ workId: item.id, unresolved: true }).some((intent) => intent.purpose === 'build')
        ) {
            try {
                expectedGateId = records.buildReadiness(item.id, buildPreparation(board.snapshot(), source)).gate
                    .gateId;
            } catch (error) {
                return {
                    ...withBoard(409, { error: (error as Error).message, hold: true }),
                    ...(unreadRecords(error) && { unread: true as const }),
                };
            }
        }

        return { expectedGateId };
    }

    function startRefusal(
        itemId: string,
        purpose: StartPurpose,
        model: unknown,
        source?: BuildStartSource,
    ): { error: string | null } | null {
        const item = board.find(itemId);
        const record = purpose === 'build' ? 'startedBuilds' : 'started';

        if (!item || running[purpose].has(itemId)) return null;

        const answer = (reply: StartCheck) =>
            reply.unread ? null : { error: (reply.body as Partial<StartResult>).error ?? null };

        try {
            if (model !== undefined && !modelChoice(model)) return answer(modelRefusal());

            const forbidden = azureRefusal(item);

            if (forbidden) return answer(forbidden);

            // T3 settles an unresolved launch, not a local check.
            if (
                records
                    ?.launchIntents({ workId: itemId, unresolved: true })
                    .some((intent) => intent.purpose === purpose)
            )
                return null;

            const check = purpose === 'build' ? buildRefusal(item, source) : shapeRefusal(item);

            if (check && 'status' in check) return answer(check);

            return { error: (records && launchRefusal(item, record)?.error) ?? null };
        } catch {
            return null;
        }
    }

    return {
        ...gating,
        recordOutcomeCheck: outcomes.recordOutcomeCheck,
        proposeOutcomeFix: outcomes.proposeOutcomeFix,
        ...createShapingControl({ board, records, reread, ...shapingControlDeps }),
        ...releases,
        ...verifying,
        async prFeedback(itemId, input) {
            const item = board.find(itemId);

            if (!records || !item || item.recorded === false)
                return { status: 404, body: { error: 'Work not found.' } };

            const { action, events } = input;

            if (
                (action !== 'address' && action !== 'dismiss') ||
                !Array.isArray(events) ||
                !events.length ||
                events.length > 1000 ||
                events.some((id) => typeof id !== 'string' || id.length > 300)
            )
                return { status: 400, body: { error: 'Choose Address it or Dismiss for the shown comments.' } };

            const record = records.read(itemId);
            const pr = item.linkedPrs[0];

            if (
                !pr ||
                pr.state !== 'open' ||
                !record.pullRequest ||
                record.finishedAt ||
                record.setAside ||
                !records.verification(itemId).prReview ||
                pr.url !== prUrl(record.repository, pr.number)
            )
                return { status: 409, body: { error: 'The delivery PR is no longer open.' } };

            try {
                await createPrLoop(records, { currentItems: () => board.snapshot().items, ...prFeedbackDeps }).decide(
                    record,
                    pr,
                    action,
                    events as string[],
                );
                reread();

                return { status: 200, body: { board: board.snapshot() } };
            } catch {
                return {
                    status: 409,
                    body: { error: 'Current PR feedback could not be read. Refresh and try again.' },
                };
            }
        },
        chooseRetro: retros.chooseRetro,
        inspectMerge: merging.inspectMerge,
        mergePr: merging.mergePr,
        async reconcileStarts(currentItems) {
            if (records)
                for (const item of currentItems) await reconcileOwnerActivity(records, item, readRoleProjection);

            pushStarts();
            await gating.reconcileBriefApprovals();
            await verifying.reconcileVerificationFixes();
            await cleanupMergedDeliveries(currentItems);
            await releases.reconcileReleaseContinuations();
            await outcomes.reconcileOutcomeChecks();
            await reconcileMergedGroups((...args) => this.start(...args));

            const warnings = { ...board.snapshot().startCheckFailures };

            for (const id of Object.keys(warnings))
                if (!currentItems.some((item) => item.id === id)) delete warnings[id];

            if (JSON.stringify(warnings) !== JSON.stringify(board.snapshot().startCheckFailures ?? {})) {
                board.update({ startCheckFailures: warnings });
                board.push();
            }

            // One read of the unresolved intents and one of the recorded threads for every item, which a read per item would repeat hundreds of times a refresh.
            const unresolved = new Map<string, LaunchIntent[]>();

            try {
                for (const intent of records?.launchIntents({ unresolved: true }) ?? [])
                    unresolved.set(intent.workId, [...(unresolved.get(intent.workId) ?? []), intent]);
            } catch {
                /* Intents unread this refresh settle on the next. */
            }

            let threadsOf = new Map<string, ReturnType<WorkRecords['threads']>>();

            try {
                threadsOf = records?.threadsByWork() ?? threadsOf;
            } catch {
                /* Threads unread this refresh are checked on the next. */
            }

            const recordedNow = (workId: string) => threadsOf.get(workId) ?? [];
            const runsOf = { started: starts, startedBuilds: buildStarts };
            // Each thread a start opened this board run or the record holds, which an available read may lack.
            const missing = currentItems.flatMap((item) => {
                if (!Array.isArray(item.threads)) return [];

                const shown = item.threads;
                const ids = new Map<string, StartRecord>();

                for (const record of ['started', 'startedBuilds'] as const) {
                    const run = runsOf[record].get(item.id);
                    const threadId = run && finishedStarts.get(run);

                    if (threadId) ids.set(threadId, record);
                }
                for (const { threadId, purpose } of recordedNow(item.id)) {
                    if (!ids.has(threadId) && !deleted.has(threadId))
                        ids.set(threadId, purpose === PURPOSES.startedBuilds ? 'startedBuilds' : 'started');
                }

                return [...ids].map(([threadId, record]) => ({
                    item,
                    threadId,
                    record,
                    shown: shown.some((thread) => thread.id === threadId),
                }));
            });
            const clearWarning = (id: string) => {
                const failures = { ...board.snapshot().startCheckFailures };

                if (!(id in failures)) return;

                delete failures[id];
                board.update({ startCheckFailures: failures });
                board.push();
            };

            await Promise.all([
                ...missing.map(async ({ item, threadId, record, shown }) => {
                    const id = item.id;

                    // A shown thread forgets an earlier check's answer, so once it leaves T3's list the board asks again.
                    if (shown) {
                        checks.delete(threadId);

                        return clearWarning(id);
                    }

                    const previous = checks.get(threadId);

                    if (previous?.pending || (previous && Date.now() < previous.retryAt)) return;

                    checks.set(threadId, { pending: true, retryAt: Infinity });

                    let answer: Awaited<ReturnType<typeof lookupThread>>;

                    // A deletion the record holds needs no lookup, which could only raise a warning while the CLI is unavailable.
                    try {
                        answer = recordedNow(id).some((thread) => thread.threadId === threadId && thread.deletedAt)
                            ? 'deleted'
                            : await showThread(threadId);
                    } catch {
                        answer = 'unknown';
                    }

                    checks.set(threadId, {
                        pending: false,
                        retryAt: answer === 'unknown' ? Date.now() + 30_000 : Infinity,
                    });

                    if (!board.find(id)) return;

                    const failures = { ...board.snapshot().startCheckFailures };

                    if (answer === 'unknown') failures[id] = item.title;
                    else delete failures[id];

                    if (answer === 'deleted') {
                        if (records?.threads(id).some((thread) => thread.threadId === threadId && !thread.deletedAt)) {
                            write(id, (revision) => records.confirmThreadDeleted(id, revision, threadId));
                        }

                        deleted.add(threadId);

                        const runs = runsOf[record];
                        const run = runs.get(id);

                        if (run && finishedStarts.get(run) === threadId) {
                            runs.delete(id);
                            finishedStarts.delete(run);
                        }

                        if (record === 'startedBuilds') retryBuilds.add(id);

                        if (board.snapshot()[record]?.[id]?.threadId === threadId) {
                            const shownStarts = { ...board.snapshot()[record] };

                            delete shownStarts[id];
                            board.update({ [record]: shownStarts });
                        }
                    }

                    board.update({ startCheckFailures: failures });
                    board.push();
                }),
                ...currentItems.map((item) => settleIntents(item, unresolved.get(item.id) ?? [])),
            ]);
        },
        async queue(itemId) {
            const item = board.find(itemId);

            if (!item || item.recorded !== false) return move(itemId, QUEUE);

            if (!records) return withBoard(409, { error: 'The board has no work records to queue.' });

            try {
                const ticket = await items.readTicket(item.repo, item.number);

                if (!ticket) return withBoard(404, { error: 'This issue is no longer open.' });

                const { record } = await importPickedTicket(records, item.repo, ticket);

                reread();

                const result = move(record.workId, QUEUE);

                return {
                    ...result,
                    body: { ...result.body, itemId: record.workId, item: board.find(record.workId) ?? null },
                };
            } catch (error) {
                return withBoard(502, { error: (error as Error).message });
            }
        },
        backToList: (itemId) =>
            board.find(itemId)?.status === 'Shaping' ? moveStoppedShaping(itemId, 'List') : move(itemId, BACK_TO_LIST),
        backToQueue: (itemId) => moveStoppedShaping(itemId, 'Queued'),

        async reshape(itemId, model) {
            showObservations();

            const item = board.find(itemId);

            if (!item) return reply(404, { error: GONE });

            if (!records) return withBoard(409, { error: 'The board has no work records to reshape.' });

            if (!approvedUnbuilt(item))
                return withBoard(409, {
                    error: 'Only approved Ready or Queued work that has not started building can be reshaped.',
                });

            const busy = busyReason(itemId, 'reshape');

            if (busy) return withBoard(409, { error: busy });

            const owner = shapingThreadOf(item);
            const failed = clearApproval(item, owner ? 'Shaping' : 'Queued');

            if (failed) return withBoard(failed.status, { error: failed.error });

            // With no shaping thread left, the item is Queued again and Start launches a new one.
            if (!owner) return this.start(itemId, model);

            const sent = await (reconcileDeps?.send ?? sendThreadCommand)({
                type: 'message.dispatch',
                commandId: randomUUID(),
                messageId: randomUUID(),
                threadId: owner,
                createdBy: 'user',
                creationSource: 'web',
                attachments: [],
                dispatchMode: { type: 'queue_after_active' },
                text: `The user chose Reshape for work ${itemId} on the board. Its approval is cleared and its brief is kept. Continue shaping this same item: read its current brief, revise it with the user, run Doubt and present its gate for approval through board buttons.`,
            });

            return withBoard(sent.outcome === 'accepted' ? 200 : 502, {
                error:
                    sent.outcome === 'accepted'
                        ? null
                        : `The work is back in Shaping, but its thread didn't take the message: ${sent.reason} Open thread to continue.`,
                thread: { threadId: owner, title: item.title },
            });
        },

        async changeKind(itemId, kind) {
            const refused = (status: number, error: string) => ({
                status,
                body: { error },
                labelChanges: [],
                ticketType: null,
            });

            if (!SWAP_KINDS.includes(kind as SwapKind)) return refused(422, 'Choose Bug, Feature or Improvement.');

            const item = board.find(itemId);

            if (!item) return refused(404, GONE);

            if (!kindCanChange(visibleKind(item))) return refused(422, 'Only an ordinary item can change kind here.');

            if (!records) return refused(409, 'The board has no work records.');

            try {
                let workId = itemId;

                if (item.recorded === false) {
                    const ticket = await items.readTicket(item.repo, item.number);

                    if (!ticket) return refused(404, 'This issue is no longer open.');

                    workId = (await importPickedTicket(records, item.repo, ticket)).record.workId;
                    reread();
                }

                const setup = board.snapshot().repos.find((r) => sameRepo(r.repo, item.repo))?.setup;
                const { line, error, labelChanges, ticketType } = await changeKind(
                    records,
                    workId,
                    records.read(workId).revision,
                    kind as SwapKind,
                    { setup, ...kindTracker?.(item.repo) },
                );

                reread();

                return { status: error ? 502 : 200, body: { error, line, itemId: workId }, labelChanges, ticketType };
            } catch (error) {
                reread();

                return refused(error instanceof WorkRecordError ? 409 : 502, (error as Error).message);
            }
        },

        answerKind(itemId, answer, ticketKind) {
            const item = board.find(itemId);

            if (!item) return withBoard(404, { error: GONE });

            const disagreement = item.kindDisagreement;

            if (!records || !disagreement || disagreement.ticketKind !== ticketKind)
                return withBoard(409, { error: 'The kinds changed. Check the updated item.' });

            try {
                const { revision } = records.read(itemId);

                if (answer === 'keep')
                    records.recordKindAnswer(itemId, revision, { answer: 'keep', ticketKind: disagreement.ticketKind });
                else if (answer === 'update-item' && disagreement.ticketKind)
                    records.update(itemId, revision, {
                        ...(item.kind === 'build'
                            ? { deliveryKind: disagreement.ticketKind }
                            : { kind: disagreement.ticketKind }),
                        agreedTicketKind: disagreement.ticketKind,
                    });
                else return withBoard(422, { error: 'Choose keep or update-item.' });
            } catch (error) {
                reread();

                return withBoard(error instanceof WorkRecordError ? 409 : 502, { error: (error as Error).message });
            }

            reread();

            return withBoard(200, { error: null });
        },

        dismissStartError(itemId, purpose) {
            if (!isStartPurpose(purpose)) return withBoard(422, { error: 'Name the start to dismiss.' });

            clearFailure(itemId, purpose);
            pushStarts();

            return withBoard(200, { error: null });
        },

        startRefusal,

        recheckStarts() {
            let changed = false;

            for (const purpose of START_PURPOSES)
                for (const [itemId, { message, check }] of failures[purpose]) {
                    const found = check && startRefusal(itemId, purpose, check.model, check.source);

                    if (!found || found.error === message) continue;

                    changed = true;

                    if (found.error === null) failures[purpose].delete(itemId);
                    else failures[purpose].set(itemId, { message: found.error, check: check! });
                }

            if (changed) pushStarts();
        },

        start: (itemId, model, quiet = false) =>
            press('started', itemId, quiet, { model, source: undefined }, () =>
                startOnce(starts, 'started', itemId, model, (item, choice) => {
                    if (records) {
                        reread();
                        item = board.find(itemId) ?? item;
                    }

                    const refusal = shapeRefusal(item);

                    if (refusal) return refusal;

                    const reconciling = reconcileGroupWaits(item, board.snapshot().items);
                    const repo = item.repo;

                    return async () => {
                        const repoProject = await projectOf(repo);

                        startStep('T3 project');

                        if (repoProject.error !== undefined)
                            return { thread: null, error: repoProject.error, refused: true };

                        if (
                            item.status === 'Shaping' &&
                            (!canResumeShaping(board.find(item.id) ?? item) ||
                                (records && records.read(item.id).status !== 'Shaping'))
                        ) {
                            reread();

                            return {
                                thread: null,
                                error: 'Shaping changed while the thread was starting. Check the updated item.',
                                refused: true,
                                local: true,
                            };
                        }

                        // The title can change while the project is read, so the thread is named from the record as it stands now.
                        if (records) reread();

                        const current = board.find(item.id) ?? item;

                        return launch(
                            current,
                            'started',
                            repoProject.projectId,
                            (context) =>
                                reconciling ? reconcileMessage(current, context) : workMessage(current, context),
                            choice,
                            (text, selection, context) =>
                                startIn(
                                    repoProject.projectId,
                                    text,
                                    selection,
                                    undefined,
                                    undefined,
                                    undefined,
                                    undefined,
                                    context,
                                ),
                        );
                    };
                }),
            ),

        async inspectOwnedCleanup(itemId) {
            const item = board.find(itemId);

            if (!item) return withBoard(404, { error: GONE });

            try {
                const { plans } = await ownedCleanup(item);
                const token = randomUUID();

                pruneCleanupTokens(itemId);
                cleanupTokens.set(token, { itemId, plans, expiresAt: Date.now() + 10 * 60_000 });

                return withBoard(200, { plans, token });
            } catch (error) {
                return withBoard(409, { error: (error as Error).message });
            }
        },
        async executeOwnedCleanup(itemId, input) {
            if (!input || typeof input !== 'object' || Array.isArray(input))
                return withBoard(422, { error: 'Invalid cleanup options.' });

            const options = input as Record<string, unknown>;

            if (
                Object.keys(options).some((key) => !['local', 'remote', 'confirmedLoss', 'token'].includes(key)) ||
                ['local', 'remote', 'confirmedLoss'].some(
                    (key) => options[key] !== undefined && typeof options[key] !== 'boolean',
                ) ||
                typeof options.token !== 'string'
            )
                return withBoard(422, { error: 'Invalid cleanup options.' });

            pruneCleanupTokens();

            const saved = cleanupTokens.get(options.token);

            if (!saved || saved.itemId !== itemId || cleaning.has(itemId))
                return withBoard(409, { error: 'Inspect cleanup again.' });

            const item = board.find(itemId);

            if (!item) return withBoard(404, { error: GONE });

            cleaning.add(itemId);

            try {
                const { checkout, plans, unsaved } = await ownedCleanup(item);

                if (JSON.stringify(plans) !== JSON.stringify(saved.plans))
                    throw new Error('Cleanup changed. Inspect and confirm again.');

                if (
                    options.local &&
                    plans.some((plan) => plan.dirtyFiles.length || plan.unpushedCommits.length) &&
                    options.confirmedLoss !== true
                )
                    throw new Error('Confirm loss of dirty files and unpushed commits.');

                if (options.remote && plans.some((plan) => plan.remoteBranch && !plan.remoteAvailable))
                    throw new Error('Remote cleanup is unavailable.');

                cleanupTokens.delete(options.token);

                // captureCleanup lists a branch before its slices, as the plan does, so the plans stay comparable after it.
                if (unsaved && item.kind === 'build' && (options.local || options.remote))
                    write(itemId, (revision) =>
                        records!.captureCleanup(itemId, revision, unsaved.branch, unsaved.sliceBranches),
                    );

                // A gone branch needs no tick, so it can resolve without ever being saved.
                const savedBranches = savedCleanupBranches(records!.cleanupOwnership(itemId));
                const errors: string[] = [];
                const remainingBranches: string[] = [];

                for (const plan of plans) {
                    const fresh = (await ownedCleanup(item, plan.branch)).plans.find(
                        (candidate) => candidate.branch === plan.branch,
                    );

                    if (!fresh) throw new Error('Cleanup ownership changed.');

                    const result = await executeCleanup({
                        plan: fresh,
                        expectedPlan: plan,
                        checkout,
                        repository: item.repo,
                        local: options.local === true,
                        remote: options.remote === true && plan.remoteAvailable,
                        confirmedLoss: options.confirmedLoss === true,
                    });

                    errors.push(...result.errors);
                    remainingBranches.push(...result.remainingBranches);

                    if (
                        savedBranches.has(plan.branch) &&
                        !result.remainingBranches.includes(plan.branch) &&
                        !result.errors.length
                    )
                        write(itemId, (revision) => records!.resolveCleanup(itemId, revision, [plan.branch]));
                }

                return withBoard(200, {
                    errors,
                    remainingBranches,
                    message: remainingBranches.length
                        ? 'Unticked or failed cleanup targets remain for you to remove.'
                        : 'Cleanup complete.',
                });
            } catch (error) {
                return withBoard(409, { error: (error as Error).message });
            } finally {
                cleaning.delete(itemId);
            }
        },

        async inspectRecovery(itemId) {
            const item = board.find(itemId);

            if (!item) return withBoard(404, { error: GONE });

            if (!eligibleRecovery(item)) return withBoard(409, { error: 'This work offers no Start again.' });

            try {
                const inspection = await recoveryInspection(item);

                return withBoard(200, {
                    inspection,
                    choices:
                        inspection.pr === 'open'
                            ? ['continue']
                            : inspection.branchExists
                              ? ['continue', 'new']
                              : ['new'],
                });
            } catch (error) {
                return withBoard(502, { error: (error as Error).message });
            }
        },

        async startAgain(itemId, model, options) {
            if (!options || typeof options !== 'object' || Array.isArray(options))
                return withBoard(422, { error: 'Choose recovery options.' });

            const { branchChoice, confirmedOpenPr } = options as Record<string, unknown>;

            if (
                (branchChoice !== undefined && branchChoice !== 'continue' && branchChoice !== 'new') ||
                (confirmedOpenPr !== undefined && typeof confirmedOpenPr !== 'boolean')
            )
                return withBoard(422, { error: 'Invalid recovery options.' });

            const current = board.find(itemId);
            const build = !!current && recoversBuild(current);

            return startOnce(
                build ? buildStarts : starts,
                build ? 'startedBuilds' : 'started',
                itemId,
                model,
                (item, choice) => {
                    if (!current || !eligibleRecovery(item))
                        return withBoard(409, { error: 'This work offers no Start again.' });

                    const blocked = blockedReply(item);

                    if (blocked) return blocked;

                    return async () => {
                        try {
                            const project = await projectOf(item.repo);

                            if (project.error !== undefined)
                                return { thread: null, error: project.error, refused: true };

                            if (!eligibleRecovery(board.find(itemId) ?? item))
                                return { thread: null, error: 'Recovery changed. Refresh the item.', refused: true };

                            if (!build)
                                return launch(
                                    item,
                                    'started',
                                    project.projectId,
                                    (context) => workMessage(item, context),
                                    choice,
                                    (text, selection, context) =>
                                        startIn(
                                            project.projectId,
                                            text,
                                            selection,
                                            undefined,
                                            undefined,
                                            undefined,
                                            undefined,
                                            context,
                                        ),
                                    undefined,
                                    true,
                                );

                            const inspection = await recoveryInspection(item);

                            if (inspection.pr === 'open' && (branchChoice !== 'continue' || confirmedOpenPr !== true))
                                return {
                                    thread: null,
                                    error: 'Confirm continuing on the open PR branch.',
                                    refused: true,
                                };

                            if (inspection.branchExists && branchChoice === undefined)
                                return { thread: null, error: 'Choose continue or new branch.', refused: true };

                            const continuing = inspection.branchExists && branchChoice === 'continue';

                            if (inspection.pr === 'open' && !continuing)
                                return { thread: null, error: 'The open PR branch is unavailable.', refused: true };

                            const accessProblem = (['push-branch', 'open-pr'] as const)
                                .map((operation) => writeAccessProblem(item.repo, operation, buildAccessOf(item.repo)))
                                .find(Boolean);

                            if (accessProblem) return { thread: null, error: accessProblem, refused: true };

                            if (continuing && inspection.worktreePath && !choice && !factoryContext)
                                return {
                                    thread: null,
                                    error: 'Choose a model before continuing in an existing worktree.',
                                    refused: true,
                                };

                            const base = continuing ? inspection.branch : await freshBase(item.repo, project.projectId);

                            if (typeof base !== 'string') return base;

                            const branch = continuing
                                ? inspection.branch
                                : buildBranch(item) + '-recovery-' + randomUUID().slice(0, 8);
                            const workspace =
                                continuing && inspection.worktreePath
                                    ? {
                                          type: 'existing_worktree' as const,
                                          worktreePath: inspection.worktreePath,
                                          branch,
                                      }
                                    : { base, branch };
                            const cleanupBranches = continuing ? [] : await cleanupSliceBranches(item);
                            const result = await launch(
                                item,
                                'startedBuilds',
                                project.projectId,
                                (context) => buildMessage(!continuing ? { ...item, slices: [] } : item, context),
                                choice,
                                (text, selection, context) =>
                                    startIn(
                                        project.projectId,
                                        text,
                                        selection,
                                        workspace,
                                        undefined,
                                        undefined,
                                        undefined,
                                        context,
                                    ),
                                () => {
                                    if (!continuing) {
                                        write(itemId, (revision) =>
                                            records!.captureCleanup(
                                                itemId,
                                                revision,
                                                inspection.branch,
                                                cleanupBranches,
                                            ),
                                        );
                                    }
                                },
                                true,
                                { branch, reset: !continuing },
                            );

                            return {
                                ...result,
                                warning: inspection.warning,
                                message:
                                    continuing && !inspection.worktreePath
                                        ? 'The old worktree is gone. Created a new worktree on its branch.'
                                        : undefined,
                            };
                        } catch (error) {
                            return { thread: null, error: (error as Error).message };
                        }
                    };
                },
            );
        },

        setConceptBuildRun(itemId, revision, state) {
            if (!records) return withBoard(409, { error: 'Concept runs need writable local records.' });

            if (!Number.isSafeInteger(revision) || (state !== 'running' && state !== 'paused'))
                return withBoard(422, { error: 'Read the concept revision and choose running or paused.' });

            try {
                records.setConceptBuildRun(itemId, revision as number, state);
                reread();
                board.push();

                return withBoard(200, { error: null });
            } catch (error) {
                reread();

                return withBoard(409, { error: (error as Error).message });
            }
        },

        startBuild: (itemId, model, quiet = false, source = { manual: true }) =>
            press('startedBuilds', itemId, quiet, { model, source }, () =>
                startOnce(buildStarts, 'startedBuilds', itemId, model, (item, choice) => {
                    if (records) {
                        reread();
                        item = board.find(itemId) ?? item;
                    }

                    const readiness = buildRefusal(item, source);

                    if ('status' in readiness) return readiness;

                    const { expectedGateId } = readiness;
                    const previous = board.snapshot().startedBuilds?.[itemId];
                    const retry =
                        retryBuilds.has(itemId) ||
                        (previous &&
                            Array.isArray(item.threads) &&
                            item.threads.some((t) => t.id === previous.threadId && t.state === 'stopped')) ||
                        recordedThreads(itemId).some((t) => t.purpose === PURPOSES.startedBuilds) ||
                        prClosed(itemId);
                    const branch = `${buildBranch(item)}${retry ? `-retry-${randomUUID().slice(0, 8)}` : ''}`;
                    const { repo } = item;

                    return async () => {
                        // The Spec refresh reads the ticket while the project and base are read and fetched.
                        const refreshed = records
                            ? refreshSpecs(records, { workId: item.id }).then(() => startStep('ticket Spec refresh'))
                            : undefined;

                        // A failed refresh fails the start once awaited below, not as an unhandled rejection meanwhile.
                        refreshed?.catch(() => {});

                        const repoProject = await projectOf(repo);

                        startStep('T3 project');

                        /** Waits for the Spec refresh, then shows its records. */
                        const showRefreshed = async () => {
                            await refreshed;

                            if (records) reread();
                        };

                        if (repoProject.error !== undefined) {
                            await showRefreshed();

                            return { thread: null, error: repoProject.error, refused: true, hold: true };
                        }

                        const base = await freshBase(repo, repoProject.projectId);

                        await showRefreshed();

                        if (typeof base !== 'string') return base;

                        // A build snapshots its skills once, so a retry keeps the selection its first start saw.
                        const snapshot = () => {
                            if (records!.read(item.id).skills === null)
                                write(item.id, (revision) =>
                                    records!.snapshotSkills(item.id, revision, skillsOf(repo)),
                                );
                        };
                        // Refreshing the Spec can change the title, so use the current record.
                        const current = board.find(item.id) ?? item;

                        return launch(
                            current,
                            'startedBuilds',
                            repoProject.projectId,
                            (context) => buildMessage(current, context),
                            choice,
                            (text, selection, context) =>
                                startIn(
                                    repoProject.projectId,
                                    text,
                                    selection,
                                    { base, branch },
                                    undefined,
                                    undefined,
                                    undefined,
                                    context,
                                ),
                            () => {
                                const error = parentInProgress(item);

                                if (error) throw new Error(error);

                                snapshot();

                                if (records)
                                    write(item.id, (revision) => records.setBuildBranch(item.id, revision, branch));
                            },
                            false,
                            undefined,
                            { ...buildPreparation(board.snapshot(), source), expectedGateId },
                        );
                    };
                }),
            ),

        async abandon(itemId) {
            showObservations();

            const item = board.find(itemId);

            // A second press after Abandon finished has nothing left to do.
            if (!item && board.removed(itemId)) return withBoard(200, { error: null });

            if (!item) return withBoard(404, { error: GONE });

            // Needs you offers setting work aside whatever its Status and threads, as after its PR closed unmerged.
            const offered = item.needsYou?.offers.includes('set-aside');

            if (!canAbandon(item) && !offered)
                return reply(409, {
                    error: `Only List and Queued items can be abandoned; this one is in ${item.status}.`,
                });

            const busy =
                combined.has(itemId) || abandoning.has(itemId)
                    ? 'Abandon is running. Wait for it to finish.'
                    : offered
                      ? null
                      : busyReason(itemId, 'abandon');

            if (busy) return withBoard(409, { error: busy });

            return track(
                abandoning,
                itemId,
                Promise.resolve().then(async () => {
                    if (records) {
                        try {
                            const current = item.recorded === false ? await abandonmentRecord(item) : null;

                            if (current && current.status !== item.status)
                                throw new Error(
                                    'The work changed status while its ticket was read. Check the updated work.',
                                );

                            records.setAside(current?.workId ?? item.id, current?.revision ?? item.revision);
                        } catch (err) {
                            reread();

                            return withBoard(409, { error: (err as Error).message });
                        }
                    }

                    abandonmentTickets.delete(itemId);
                    board.remove(itemId);
                    reread();

                    return withBoard(200, { error: null });
                }),
            );
        },

        abandonAndClose(itemId) {
            const pending = combined.get(itemId);

            if (pending) return pending;

            const item = board.find(itemId);

            if (!item && (board.removed(itemId) || archive().some((i) => i.id === itemId && i.archived?.setAside)))
                return Promise.resolve(withBoard(200, { error: null }));

            if (!item) return Promise.resolve(withBoard(404, { error: GONE }));

            const offered = item.needsYou?.offers.includes('set-aside');
            const busy = abandoning.has(itemId)
                ? 'Abandon is running. Wait for it to finish.'
                : offered
                  ? null
                  : busyReason(itemId, 'abandon');

            if ((!canAbandon(item) && !offered) || busy || !item.number || item.abandonRefusal)
                return Promise.resolve(
                    withBoard(409, {
                        error: busy ?? item.abandonRefusal ?? 'This work cannot be abandoned with ticket closure.',
                    }),
                );

            if (offered && !item.needsYou!.ticketOpen)
                return Promise.resolve(
                    withBoard(409, {
                        error: "The board doesn't see this work's ticket open, so it closes nothing. Press Abandon to set the work aside.",
                    }),
                );

            return track(
                combined,
                itemId,
                Promise.resolve().then(async () => {
                    try {
                        if (records && item.recorded === false && !abandonmentTickets.has(item.id)) {
                            const ticket = await items.readTicket(item.repo, item.number);

                            if (!ticket)
                                return withBoard(502, {
                                    error: 'Could not read the ticket before abandonment. Try again.',
                                });

                            abandonmentTickets.set(item.id, ticket);
                        }

                        const observation = await items.observeTicket(item.repo, item.number);

                        if (observation.state !== 'closed' || observation.abandonmentComplete === false) {
                            if (observation.state !== 'open' && observation.state !== 'closed')
                                return withBoard(502, {
                                    error: 'Could not establish the ticket state. Try again to reconcile before abandoning.',
                                });

                            const error = await items.abandon(item);

                            if (error) return withBoard(502, { error });
                        }

                        try {
                            if (records) {
                                const current =
                                    item.recorded === false ? await abandonmentRecord(item) : records.read(item.id);

                                if (current.status !== item.status)
                                    throw new Error(
                                        'The work changed status while its ticket closed. Check the updated work.',
                                    );

                                records.setAside(current.workId, current.revision);
                            }
                        } catch (error) {
                            reread();

                            return withBoard(409, {
                                error: `The ticket is closed, but the work remains on the board. Try again to finish abandonment. ${(error as Error).message}`,
                            });
                        }

                        abandonmentTickets.delete(itemId);
                        board.remove(itemId);
                        reread();

                        return withBoard(200, { error: null });
                    } catch (error) {
                        return withBoard(502, { error: (error as Error).message });
                    }
                }),
            );
        },

        async closeTicket(itemId) {
            const kept = closing.get(itemId);

            if (kept) {
                const error = await kept;

                return withBoard(error ? 502 : 200, { error });
            }

            const item = archive().find((shown) => shown.id === itemId);

            if (!item?.archived?.setAside)
                return withBoard(409, {
                    error: "That work isn't set aside, so the board closes no ticket. Abandon it first.",
                });

            if (!item.number) return withBoard(409, { error: 'That work has no ticket to close.' });

            if (item.abandonRefusal) return withBoard(409, { error: item.abandonRefusal });

            if (!item.archived.ticketOpen)
                return withBoard(409, {
                    error: "The board doesn't see that work's ticket open, so it closes nothing. Check it in its provider.",
                });

            const error = await track(closing, itemId, items.abandon(item), (failed) => failed === null);

            return withBoard(error ? 502 : 200, { error });
        },

        async restore(itemId) {
            if (!records) return withBoard(409, { error: 'The board has no work records to change.' });

            if (!archive().some((shown) => shown.id === itemId && shown.archived?.setAside)) {
                return withBoard(409, {
                    error: "That work isn't set aside in Archive, so there is nothing to restore.",
                });
            }

            let restored: WorkRecord;

            try {
                restored = write(itemId, (revision) => records.restore(itemId, revision));
            } catch (err) {
                return withBoard(409, { error: (err as Error).message });
            }

            try {
                await observeWork(
                    records,
                    restored,
                    { ticket: (repo, number) => items.observeTicket(repo, number), pr: readPr },
                    reread,
                );
            } catch (err) {
                log(`can't recheck ${itemId} after its restore: ${(err as Error).message}`);
            }

            return withBoard(200, { error: null });
        },

        async resolveNeedsYou(itemId, choice, briefChoice) {
            const item = board.find(itemId);

            if (!item) return reply(404, { error: GONE });

            if (!records) return withBoard(409, { error: 'The board has no work records to change.' });

            if (!item.needsYou) return withBoard(409, { error: "That work doesn't need you." });

            if (item.needsYou.deletedThread) {
                if (choice !== 'back-to-queue' && choice !== 'back-to-list')
                    return withBoard(409, { error: 'Choose a move offered for this work.' });

                if (
                    !item.needsYou.offers.includes(choice) ||
                    !Array.isArray(item.threads) ||
                    item.threads.some((t) => t.state === 'running' || t.state === 'needs you' || t.hasLiveChildren)
                )
                    return withBoard(409, { error: 'This work cannot move while a thread or PR is open.' });

                if (briefChoice !== undefined && briefChoice !== 'keep' && briefChoice !== 'reshape')
                    return withBoard(422, { error: 'Choose keep passing or reshape.' });

                if (records.gate(itemId).current && briefChoice === undefined)
                    return withBoard(422, { error: 'Choose keep passing or reshape.' });

                try {
                    const inspection = await recoveryInspection(item);

                    if (inspection.pr === 'open') return withBoard(409, { error: 'An open PR requires Start again.' });

                    if (briefChoice === 'reshape')
                        write(itemId, (revision) => records.invalidateGate(itemId, revision));

                    const cleanupBranches = item.kind === 'build' ? await cleanupSliceBranches(item) : [];

                    if (item.kind === 'build')
                        write(itemId, (revision) =>
                            records.captureCleanup(itemId, revision, inspection.branch, cleanupBranches),
                        );

                    if (item.kind === 'build') write(itemId, (revision) => records.resetBuild(itemId, revision));

                    removeCauses(item, { status: choice === 'back-to-queue' ? 'Queued' : 'List' });
                    starts.delete(itemId);
                    buildStarts.delete(itemId);
                    clearFailures(itemId);
                    pushStarts();
                } catch (error) {
                    return withBoard(409, { error: (error as Error).message });
                }

                return withBoard(200, { error: null });
            }

            const offered =
                choice !== 'set-aside' &&
                choice !== 'start-again' &&
                item.needsYou.offers.some((offer) => offer === choice);

            if (!offered) return withBoard(409, { error: 'Pick one of the choices the board offers for this work.' });

            try {
                if (choice === 'reopen-pr') {
                    const pullRequest = records.read(itemId).pullRequest!;

                    await reopenPr(item.repo, Number(pullRequest.slice(pullRequest.lastIndexOf('#') + 1)));
                }

                removeCauses(item, {
                    ...(choice === 'replace-pr' && { status: 'Ready' }),
                    clearReason: choice === 'mark-handled',
                });
            } catch (err) {
                reread();

                return withBoard(err instanceof WorkRecordError ? 409 : 502, { error: (err as Error).message });
            }

            return withBoard(200, { error: null });
        },

        observedDependency(dependencyId, from, to, changed) {
            const range = observedRevisions.get(dependencyId);

            // A mark made before a change of kind decided on what the page no longer shows.
            observedRevisions.set(dependencyId, { from: changed ? to : range?.to === from ? range.from : from, to });
        },

        markDependencyMet(itemId, dependencyId, revision, met) {
            const item = board.find(itemId);

            if (!item) return reply(404, { error: GONE });

            if (!records) return withBoard(409, { error: 'The board has no work records to change.' });

            if (!item.blockers.some((b) => b.dependency?.dependencyId === dependencyId))
                return withBoard(409, { error: "That Dependency doesn't hold this work." });

            if (typeof met !== 'boolean') return withBoard(400, { error: 'Say whether the Dependency is met.' });

            let refused: Error | null = null;

            try {
                const at = markedAt(dependencyId as string, revision);

                if (met) records.markDependencyMet(dependencyId as string, at as number, userInfo().username);
                else records.clearDependencyMet(dependencyId as string, at as number);
            } catch (err) {
                refused = err as Error;
            }

            reread();

            return refused
                ? withBoard(refused instanceof WorkRecordError ? 409 : 500, { error: refused.message })
                : withBoard(200, { error: null });
        },
    };
}
