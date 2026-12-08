import './sample/sample-data-dir.ts';

import {
    ACTIVITY_STALE_MS,
    GH_FLOOR,
    SLOW_CHECKS_MS,
    ghBlocksRead,
    itemSource,
    limitNumber,
    onAzure,
    providerTool,
    refKey,
    sameLabel,
    sameRepo,
    usesGh,
    type FirstRead,
    type Item,
    type ItemSource,
    type LabelChange,
    type ModelGroup,
    type ProviderTool,
    type Status,
    type ToolChecks,
    type ToolProgress,
} from '@lar-factory/shared';
import { boardDataDir } from '@lar-factory/shared/data-dir';
import { openWorkRecords, WorkRecordError, type WorkRecords } from '@lar-factory/work-records';
// The board server: reads each item source through `gh` or `az` at its own pace, every 15 s while it holds active work
// and every 5 min while idle, refreshes T3's threads and stats every 2 s without either, keeps the last good copy in
// memory, serves it on 127.0.0.1 and pushes each change to open pages over /api/events.
import { refreshSpecs, syncSpecs } from '@lar-factory/work-records/spec-sync';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { createAutoBuildSetting } from './auto-build/auto-build-setting.ts';
import { createAutoBuild } from './auto-build/auto-build.ts';
import { createBoardState } from './board/board-state.ts';
import { coalesced } from './board/coalesced.ts';
import { createLocalWork } from './board/local-work.ts';
import { oneAtATime, oneRunAndOneMore } from './board/one-at-a-time.ts';
import { showInTurns } from './board/show-in-turns.ts';
import { observePr } from './config/pr-host.ts';
import {
    readBoardSettings,
    readRepositoryList,
    stillOnboarding,
    type OnboardedRepository,
} from './config/repository-config.ts';
import { changeRepositoryLabels } from './config/repository-labels.ts';
import { changeRepositorySettings, readOnboardedConfigs } from './config/repository-settings.ts';
import { editPrBody, ghCooldown, ghQuotaLow, issueObservation, observeIssue, readPrBody } from './github/github.ts';
import { prStatsEdits, updatedBody } from './github/pr-stats.ts';
import { createBoardServer } from './http/http.ts';
import { createItemDetails } from './item-details/item-details.ts';
import { createCapture } from './items/capture.ts';
import { deletedThreadNotice } from './items/deleted-thread-notice.ts';
import { createItemCommands } from './items/item-commands.ts';
import type { ItemsRead, ReadPace, ReadProgress, TicketObservation } from './items/item-source.ts';
import { ACTIVE_READ_MS, onboardedSources, repoView } from './items/item-sources.ts';
import { createLimitSettings } from './items/limit-setting.ts';
import { finishCompleted, observeRecords } from './items/observe-records.ts';
import { reconcileOwnerQuestion } from './items/owner-reconciliation.ts';
import { createPrObserver } from './items/pr-observer.ts';
import { agreedKind, archivedItems, recordItems, recordItemsReader, ticketsByReference } from './items/record-items.ts';
import { createRetention } from './items/retention.ts';
import {
    createShapingThreadCleanup,
    createShapingThreadSweep,
    shapingThreadCleanupProblems,
} from './items/shaping-thread-cleanup.ts';
import { log } from './log.ts';
import { startMemorySampler } from './memory/memory-sampler.ts';
import { createProject } from './onboarding/create-project.ts';
import { detectSetup } from './onboarding/detect-setup.ts';
import { keepOnboarding } from './onboarding/keep-onboarding.ts';
import { projectChoices } from './onboarding/project-choices.ts';
import { saveSetup } from './onboarding/save-setup.ts';
import { loadBuild } from './page/page.ts';
import { recordBoard } from './port/board-record.ts';
import { BOARD_PORTS, listenOnFreePort, reportListening } from './port/port.ts';
import { createSampleBoard } from './sample/sample-board.ts';
import { sampleFixture } from './sample/sample-fixture.ts';
import { SAMPLE_DESK_SCENARIOS } from './sample/sample-scenarios.ts';
import { factorySettingsService } from './settings/factory-settings.ts';
import { loadBundledSkills } from './skills/bundled-skills.ts';
import { refreshReleaseFolders, runningRelease } from './skills/release-folders.ts';
import { armedWorkGone, createStartAfter } from './start-after/start-after.ts';
import { loopTrace, nextTurn } from './startup/loop-trace.ts';
import type { StatsSources } from './stats/item-stats.ts';
import { createShownStats } from './stats/shown-stats.ts';
import { createActivityDatabase } from './t3/activity-database.ts';
import { readServerConfig } from './t3/execution-capabilities.ts';
import {
    protocolActivityFamilies,
    protocolAwaitingFirstShell,
    protocolItemThreads,
    threadCleanupState,
} from './t3/item-execution.ts';
import { awaitsModels, loadModelChoices, type ModelSources } from './t3/model-choices.ts';
import { createProjectIcons, type ProjectImage } from './t3/project-icons.ts';
import { createProjectRefresh } from './t3/project-refresh.ts';
import { setReadSessions } from './t3/read-session.ts';
import { createReportedModels } from './t3/reported-models.ts';
import {
    reconnectRepositoryProjects,
    reauthorizeRepositoryProjects,
    repositoryProjectAccess,
} from './t3/repository-project-discovery.ts';
import { anyOnAzureDevOps } from './t3/repository-project.ts';
import { sampleT3Session } from './t3/sample-t3-session.ts';
import type { T3Reads } from './t3/t3-reads.ts';
import {
    environmentIdPath,
    clientSettingsPath,
    modelManifestPath,
    readEnvironmentId,
    statsDbPath,
    t3SettingsPath,
    usageRatesPath,
} from './t3/t3-settings.ts';
import { lookupThread } from './t3/t3.ts';
import { activityReads, holdsActivityRead, withoutReadTimes } from './t3/thread-activity.ts';
import { sendThreadCommand } from './t3/thread-commands.ts';
import { createUsageCatchUp } from './t3/usage-catch-up.ts';
import { createThreadOwnerDiscovery } from './threads/thread-owners.ts';
import { TOOL_NAMES, checkTools, lookUpTools, missingTool, probeGh, tools } from './tools/tools.ts';

const HOST = '127.0.0.1';
const settings = readBoardSettings();

// A settings file the board can't use leaves it on the defaults; the problem stays the board's read error until it restarts.
if (settings.problem) log(`using the default settings: ${settings.problem}`);

const stopMemorySampler = startMemorySampler();
const fixture = process.env.BOARD_DATA_FILE;
const sampleData = fixture ? sampleFixture() : null;
/** `pnpm run sample:t3`: the sample board also reads T3's projects, threads, models and availability, with a read session of its own. */
const sampleT3 = fixture && process.env.BOARD_SAMPLE_T3 ? sampleT3Session() : null;

if (sampleT3) setReadSessions(sampleT3);

const capture = { session: randomUUID(), enabled: !fixture };
const bundled = loopTrace.span('bundled skills', loadBundledSkills);

if (bundled.error) log(`no bundled skills in Settings: ${bundled.error}`);

const board = createBoardState({
    capture,
    repos: [],
    refreshSeconds: settings.refreshSeconds,
    fetchedAt: null,
    error: settings.problem ?? null,
    items: [],
    firstRead: { step: 'repositories', running: [], settled: false },
    modelChoices: [],
    bundledSkills: bundled.skills,
});

/**
 * The work records the board shows and moves, which threads change through lar-work too; null in sample mode and when
 * the database can't be opened, which `recordsProblem` names as the board's error until it restarts.
 */
let records: WorkRecords | null = null;
/** Reads the records in turns on a second connection, which only reads, each read in one snapshot as the board's own writes go on. */
let readRecordsInTurns: ReturnType<typeof recordItemsReader> | null = null;
let recordsProblem: string | null = null;
const localWork = createLocalWork(board, log, (problem) => {
    recordsProblem = problem;
});
const runLocal = localWork.run;

if (!fixture) {
    try {
        const opened = await openWorkRecords();

        readRecordsInTurns = recordItemsReader(await openWorkRecords());
        records = opened;
    } catch (err) {
        recordsProblem = `Can't open the work records: ${(err as Error).message}`;
        log(recordsProblem);
        board.update({ error: settings.problem ?? recordsProblem });
    }
}

/** A packaged app's release, whose folder in the data folder runs started on it read; none without a packaged app. */
const release = runningRelease();

if (!fixture && release && process.env.BOARD_BUNDLE_DIR)
    loopTrace.span('release folders', () =>
        refreshReleaseFolders({
            bundle: process.env.BOARD_BUNDLE_DIR!,
            dataDir: boardDataDir(),
            release,
            records,
            log,
        }),
    );

/** This Mac's retention setting, which hides finished and set-aside work in Archive and runs the timed delete Settings chose. */
// A saved change shows at once; `reread` is defined below, before any request arrives.
const retention = createRetention({ records, changed: () => reread() });
/** This Mac's choice for an item's shaping threads after Start build. */
const shapingThreadCleanup = createShapingThreadCleanup({ records, changed: () => reread() });
/** How many heavy commands, and how many builds, may run at once on this Mac. Auto-build acts on a saved change at once. */
const { heavyCommandLimit, buildLimit } = createLimitSettings({
    changed: () => {
        reread();
        runLocal('auto build', () => autoBuildRun.pass());
    },
});
/** This Mac's Auto-build switch and the model it starts builds on. */
const autoBuild = createAutoBuildSetting({
    offerModelChoices,
    changed: () => {
        reread();
        runLocal('auto build', () => autoBuildRun.pass());
    },
});
/** Work whose retained stats count a shaping thread the sweep deleted, until a fresh read replaces them. */
const overcountedStats = new Set<string>();
const { shown: shownStats, prune: pruneShownStats } = createShownStats(overcountedStats);
const sweepShapingThreads =
    records &&
    createShapingThreadSweep({
        records,
        stateOf: threadCleanupState,
        lookup: lookupThread,
        send: sendThreadCommand,
        deleted: (workId) => {
            overcountedStats.add(workId);
            statsGeneration++;
            statsReadAt = -Infinity;
        },
    });
/** The tickets the item sources read last, which give the records their ticket context. */
let tickets: Item[] = [];
let ticketsByRef = new Map<string, Item>();
/** The repositories whose source that read hadn't read yet, whose records wait for their tickets. */
let unread: string[] = [];
/** The ticket item a board item's record names, as the item sources read it last; undefined for work with no ticket. */
const ticketOf = (item: Item): Item | undefined =>
    item.number ? ticketsByRef.get(refKey(item.repo, item.number).toLowerCase()) : undefined;

/**
 * The board items: the onboarded repositories' work records, as they are now, with `read`'s tickets, kept for later,
 * less the work in Archive, which `archive` reads when Settings › Archive asks. Work a repository's changed setup
 * affects waits, as the rows' setups say.
 */
function recordedItems(read: Pick<ItemsRead, 'items' | 'waiting'> = { items: tickets, waiting: unread }): Item[] {
    const args = recordArgs(read);

    return args ? loopTrace.span('records', () => recordItems(...args)) : [];
}

/** Reads of the records in turns, which would each map records in the same turns if they overlapped. */
const mapInTurns = oneAtATime();

/** recordedItems, mapping the records in turns of the event loop once the read running now ends; with no `read`, the tickets read last by then. */
function recordedItemsInTurns(read?: Pick<ItemsRead, 'items' | 'waiting'>): Promise<Item[]> {
    return mapInTurns(async () => {
        const args = loopTrace.span('records setup', () => recordArgs(read ?? { items: tickets, waiting: unread }));

        if (!args || !readRecordsInTurns) return [];

        const [, ...mapped] = args;

        return readRecordsInTurns(...mapped, nextTurn);
    });
}

/** Keeps `read`'s tickets for later and gives what recordItems reads the records with, or null with no records. */
function recordArgs(read: Pick<ItemsRead, 'items' | 'waiting'>) {
    if (read.items !== tickets) ticketsByRef = ticketsByReference(read.items);

    tickets = read.items;
    unread = read.waiting ?? [];

    if (!records) return null;

    const repos = items.repos().map((r) => r.repo);
    const hidden = retention.hidden();

    board.update({
        retention: retention.state(),
        shapingThreadCleanup: shapingThreadCleanup.state(),
        heavyCommandLimit: heavyCommandLimit.state(),
        buildLimit: buildLimit.state(),
        autoBuild: autoBuild.state(),
    });

    const setups = board.snapshot().repos.flatMap((r) => (r.setup ? [r.setup] : []));

    return [records, tickets, repos, unread, hidden, setups] as const;
}

/** Archive's work as the records are now, with the last tickets read: set aside, or finished and hidden by retention. */
const archive = (): Item[] =>
    records
        ? archivedItems(
              records,
              tickets,
              items.repos().map((r) => r.repo),
              retention.hidden(),
          )
        : [];

const statsSources: StatsSources = {
    db: statsDbPath(),
    settings: t3SettingsPath(),
    rates: usageRatesPath(),
    home: homedir(),
    cursorCacheDir: boardDataDir(),
};
const activityDatabase = createActivityDatabase(statsSources.db);
const discoverThreadOwners = createThreadOwnerDiscovery(statsSources.db);
const modelManifest = modelManifestPath();
const clientSettings = clientSettingsPath();
/** The models T3 reports, read in the background. */
const reportedModels = createReportedModels({
    read: readServerConfig,
    available: () => !fixture && !!repositoryProjectAccess(),
    changed: () => {
        offerModelChoices();
        board.push();
    },
});
const environmentIdFile = environmentIdPath();
// Each read publishes the repositories once their configs load, so Add item offers them while the items still load.
const items = onboardedSources(async () => {
    let list: OnboardedRepository[];

    try {
        list = readRepositoryList();
    } catch (err) {
        // A list the board can't read onboards nothing, so no repository or notice of the last good read stays beside its error.
        board.update({ repos: [], repositoryConfigProblems: [], onboarding: [] });
        throw err;
    }

    const read = await readOnboardedConfigs(list);

    board.update({
        repos: read.configs.map((config, index) => ({ ...repoView(config), setup: read.setups[index]! })),
        repositoryConfigProblems: read.problems,
        onboarding: stillOnboarding(list),
    });

    // Each repository waits from here until its read lands. A later load leaves what has landed by then.
    const { settled, waiting } = board.snapshot().firstRead;

    if (!settled && waiting === undefined) unread = read.configs.map((config) => config.repo);

    moveFirstRead({ step: 'items', waiting: waiting ?? unread, ...(read.configs.length === 0 ? { ready: true } : {}) });

    return read;
});
const choices = async () =>
    projectChoices(fixture ? board.snapshot().repos : onboarded(), (await projectIcons?.byProject()) ?? new Map());
let refreshing = false;
/** Set when a read is asked for during a running one, so exactly one more starts after it. */
let readAgain = false;
let syncingPrStats = false;
/** When the board last wrote each PR's stats block, by PR URL. */
const prStatsSyncedAt = new Map<string, number>();
const PR_STATS_MS = 5 * 60_000;
/** The running tool check, so Recheck and the retry never run two at once. */
let checkingTools: Promise<void> | null = null;
/**
 * The startup check of gh, while an onboarded repository needs it, which runs once the board listens; requests that run
 * tools wait for it, as a gh that blocks the read has its notice. They wait for no other check: an
 * Azure DevOps source names its own az problems, and the other tools' notices show as their checks land.
 */
let firstGhCheck: Promise<void> | undefined;
/** Whether the first tool lookup is done, which the first read waits for, as every source runs a tool it found. */
let lookedUp = false;
/** The providers' tools being checked with no result yet, whose sources wait for them, as the first read does. */
const unchecked = new Set<ProviderTool>();
/** Every command a check may run. */
const CHECKED_TOOLS = ['gh', 't3', 'git', 'jq', 'curl', 'az'] as const;

/** Shows the check's progress, keeping what `progress` leaves out. */
function showToolProgress(progress: Partial<ToolProgress>): void {
    const before = board.snapshot().toolProgress ?? { checking: [], skipped: [] };

    board.update({ toolProgress: { ...before, ...progress } });
    board.push();
}

let toolRetry: NodeJS.Timeout | undefined;
let toolLog = '';
/** How often the board looks again while a check fails that retriesTools names. Tests shorten it with BOARD_TOOL_RETRY_MS. */
const TOOL_RETRY_MS = Number(process.env.BOARD_TOOL_RETRY_MS) || 10_000;

/**
 * Changes the first read's progress and pushes it at once, so a page names what runs now. A settled first read stays
 * settled: the polls and reads after it report nothing.
 */
function moveFirstRead(change: Partial<FirstRead>): void {
    const current = board.snapshot().firstRead;

    if (current.settled) return;

    board.update({ firstRead: { ...current, ...change } });
    board.push();
}

/** Marks each item source of the first read as running while it reads. */
const firstReadProgress: ReadProgress = {
    started: (name) => moveFirstRead({ running: [...board.snapshot().firstRead.running, name] }),
    finished: (name) => {
        const running = [...board.snapshot().firstRead.running];
        const at = running.indexOf(name);

        if (at !== -1) running.splice(at, 1);

        moveFirstRead({ running });
    },
};

/** When the server started listening, which the startup log lines count from. */
let listeningAt = 0;
/** Logs a startup step with its time since the server started listening, so a slow restart names the step that took the time. */
const timed = (step: string) => log(`startup ${Math.round(performance.now() - listeningAt)} ms: ${step}`);

/**
 * The first read ends: it read the repositories, failed, or the provider's tool blocked it. If the board showed no thread
 * yet, usage catch-up starts now, and its last stats read waits for this.
 */
const settleFirstRead = () => {
    if (board.snapshot().firstRead.settled) return;

    moveFirstRead({ running: [], waiting: undefined, ready: undefined, settled: true });
    timed('first read settled');
    runLocal('stats', () => usageCatchUp?.advance());
};

/** Whether gh's check blocks sources of `kind`. A gh that wasn't checked, as no listed repository was on GitHub, blocks nothing. */
function blockedByTool(kind: ItemSource): boolean {
    const gh = board.snapshot().tools?.gh;

    return gh !== undefined && ghBlocksRead(gh, kind);
}

/** Whether sources of `kind` wait for their provider's tool: while its first check runs, or while it blocks them. */
const waitsForTool = (kind: ItemSource) => unchecked.has(providerTool(kind)) || blockedByTool(kind);

/** Logs `whenSet` or `whenCleared` each time the condition it's given flips; it starts cleared. */
function flipLog(whenSet: string, whenCleared: string): (set: boolean) => void {
    let last = false;

    return (set) => {
        if (set !== last) log(set ? whenSet : whenCleared);

        last = set;
    };
}

const statsUnavailable = flipLog('usage totals are waiting for T3 details', 'usage totals are current');
const pricingUnavailable = flipLog(
    `API cost unavailable: can't read rates from ${statsSources.rates}`,
    `API cost readable again from ${statsSources.rates}`,
);
const modelsUnavailable = flipLog(
    `only T3 Project default offered: no models read from ${statsSources.settings} and ${modelManifest}`,
    'model choices readable again',
);

/**
 * Whether usage caught up once since the board started: every thread of the settled first read's items was read or failed,
 * and a warm read their transcripts. Until then only usageCatchUp reads stats, and the board writes no PR's stats.
 */
let transcriptsRead = false;

/** Only board work and its slices need usage reads; unrelated T3 threads are outside this board. */
function recordedThreadIds(items: readonly Item[]): string[] {
    if (!records) return [];

    const workIds = items
        .filter((item) => item.recorded !== false)
        .flatMap((item) => [item.id, ...item.slices.flatMap((slice) => slice.workId ?? [])]);

    return loopTrace.span('thread ids', () => [
        ...new Set(
            workIds.flatMap((workId) =>
                records!
                    .threads(workId)
                    .filter((thread) => !thread.deletedAt)
                    .map((thread) => thread.threadId),
            ),
        ),
    ]);
}

/** A deleted thread never counts, even before T3's shells drop it, and an ID T3 can't show would make a read during an outage unavailable. */
const liveThreadIds = (workId: string | undefined): string[] =>
    workId && records
        ? records
              .threads(workId)
              .filter((t) => !t.deletedAt)
              .map((t) => t.threadId)
        : [];

/**
 * Shows a stats read's figures on the items as they are, as one change, so a page never sees part of a read. Applies no read over
 * the revision guard, shows no record a read hasn't, and leaves PR writes that wait for a final read to the read itself.
 */
function showStatsRead(reads: T3Reads): void {
    const { stats, usage, statsUnavailable: unreadable, priced, allObserved } = reads;
    const now = Date.now();

    statsReadAt = now;
    statsUnavailable(unreadable);

    // T3's thread list not read yet reads nothing, which says nothing of the last read.
    if (unreadable || priced !== null)
        board.update({
            usageRead: unreadable
                ? { readable: false, readAt: board.snapshot().usageRead?.readAt }
                : { readable: true, readAt: new Date(now).toISOString() },
        });

    if (priced !== null) pricingUnavailable(!priced);

    // A partial set moves shared records between items, and needed covers only the items shown, so figures wait for both.
    const provisional = !(allObserved && board.snapshot().firstRead.settled);

    board.update({
        items: board.snapshot().items.map((item) => {
            if (item.recorded === false) return item;

            const ids = liveThreadIds(item.id);
            const shown = {
                ...item,
                stats: shownStats(item, item.stats, true, { live: stats(ids), provisional }),
                usageState: ids.length ? usage(ids) : undefined,
            };

            // An item the board just changed carries its old stats until a read reports the change.
            if (overcountedStats.has(item.id) && usage(ids) === 'current' && !board.changing(item.id))
                overcountedStats.delete(item.id);

            return shown;
        }),
    });
}

/**
 * Attaches each item's T3 threads, read afresh from its work record, and the figures it already shows, or those frozen in its
 * latest merged linked PR's block; `withStats` false leaves figures alone. Stats reads run apart, through usageCatchUp, and
 * show through showStatsRead. The board keeps working without either.
 */
function withT3Reads(items: Item[], withStats = true): Item[] {
    return loopTrace.span('threads', () => itemsWithThreads(prObserver?.project(items) ?? items, withStats));
}

function itemsWithThreads(items: Item[], withStats: boolean): Item[] {
    if (records && !fixture) discoverThreadOwners(records, items);

    const now = Date.now();
    // Each item and slice asks several times below, and the records can't change during this synchronous pass, so one read serves them all.
    const rows = loopTrace.span('thread rows', () => records?.threadsByWork());
    const recorded = (workId: string) => rows?.get(workId) ?? [];
    const liveIds = (workId: string | undefined) =>
        workId && records
            ? recorded(workId)
                  .filter((t) => !t.deletedAt)
                  .map((t) => t.threadId)
            : [];
    const threads = (workId: string | undefined) => {
        const ids = liveIds(workId);
        // Work whose every thread was deleted still reads as an empty list, which its deleted-thread notice needs.
        const observed = protocolItemThreads(
            ids.length || !workId || !records ? ids : recorded(workId).map((t) => t.threadId),
        );

        if (!Array.isArray(observed) || !workId || !records) return observed;

        const purposes = new Map(recorded(workId).map((thread) => [thread.threadId, thread.purpose]));

        return observed.map((thread) => ({ ...thread, purpose: purposes.get(thread.id) }));
    };
    const previousStats = new Map(board.snapshot().items.map((item) => [item.id, item.stats]));
    const previousUsage = new Map(board.snapshot().items.map((item) => [item.id, item.usageState]));
    const cleanupProblems = records && loopTrace.span('thread cleanup', () => shapingThreadCleanupProblems(records!));

    pruneShownStats(new Set(items.map((item) => item.id)));

    // One open database and one read per thread however many times this pass asks for a thread.
    const activity = activityReads(
        activityDatabase.open,
        protocolActivityFamilies,
        activityDatabase.release,
        board.snapshot().items.flatMap((item) => (Array.isArray(item.threads) ? item.threads : [])),
    );
    const withActivity = (found: ReturnType<typeof threads>) =>
        Array.isArray(found) ? found.map(activity.read) : found;

    try {
        return items.map((item) => {
            if (item.recorded === false) return item;

            const ids = liveIds(item.id);
            const observed = threads(item.id);
            // Until a stats read answers, recorded threads are still to come, unless T3 stopped and so has nothing coming.
            const usageState = ids.length
                ? (previousUsage.get(item.id) ??
                  (observed !== 'unavailable' || protocolAwaitingFirstShell() ? 'loading' : undefined))
                : undefined;
            const shown = {
                ...item,
                stats: shownStats(item, previousStats.get(item.id), withStats),
                usageState,
                threads: withActivity(observed),
            };

            shown.slices = item.slices.map((slice): typeof slice => {
                if (slice.progress === 'done' || slice.progress === 'blocked') return slice;

                const ids =
                    slice.workId && records
                        ? recorded(slice.workId)
                              .filter((t) => t.purpose === 'implement')
                              .map((t) => t.threadId)
                        : [];
                const observed = protocolItemThreads(ids);
                const current = Array.isArray(observed) ? observed.filter((t) => !t.observedAt) : [];
                const progress = !ids.length
                    ? 'waiting'
                    : current.some((t) => t.state === 'running' || t.hasLiveChildren || t.hasRunningChildren)
                      ? 'active'
                      : current.some((t) => t.state === 'needs you')
                        ? 'blocked'
                        : current.length !== ids.length
                          ? 'unknown'
                          : 'waiting';

                return { ...slice, progress };
            });

            // A slice records its implementer thread, so a build is running while a thread runs for it or any slice.
            const running = (found: ReturnType<typeof threads>) =>
                Array.isArray(found) && found.some((t) => t.state === 'running');

            if (running(shown.threads) || item.slices.some((slice) => running(threads(slice.workId))))
                lastRunning.set(item.id, now);

            if (records) {
                const notice = deletedThreadNotice(records, shown, recorded(item.id));

                if (notice) shown.needsYou = notice;

                shown.shapingCleanupProblem = cleanupProblems?.get(item.id);
            }

            return records && !fixture ? reconcileOwnerQuestion(records, shown) : shown;
        });
    } finally {
        activity.close();
    }
}

/** Tests read every source this often, whatever its work; unset, sources read at their pace. */
const TEST_READ_MS = Number(process.env.BOARD_READ_MS) || 0;
/** How often the board reads T3's database for threads, and for stats, which cost several times more; neither calls gh or az. */
const LOCAL_REFRESH_MS = 2_000;
const LOCAL_STATS_MS = 30_000;
/** How often pages get new activity read times when nothing else changed, well inside ACTIVITY_STALE_MS. */
const ACTIVITY_PUSH_MS = ACTIVITY_STALE_MS / 3;
let readTimesPushedAt = -Infinity;
let statsReadAt = -Infinity;
/** Moves when a stats read already running can no longer be shown. */
let statsGeneration = 0;
let figuresShown = false;
/** How often a stats read may run while thread reads land. Tests shorten it with BOARD_CATCH_UP_MS. */
const CATCH_UP_STATS_MS = Number(process.env.BOARD_CATCH_UP_MS) || 5_000;
/** The sample board reads no T3 data. */
const usageCatchUp = fixture
    ? null
    : createUsageCatchUp({
          sources: statsSources,
          threadIds: () => recordedThreadIds(board.snapshot().items),
          itemThreads: () =>
              board
                  .snapshot()
                  .items.filter((item) => item.recorded !== false)
                  .map((item) => liveThreadIds(item.id)),
          generation: () => statsGeneration,
          settled: () => board.snapshot().firstRead.settled,
          sinceStatsRead: () => Date.now() - statsReadAt,
          // An unreadable database recovers at the normal pace; only landing reads hurry a stats read.
          paceMs: () => (board.snapshot().usageRead?.readable === false ? LOCAL_STATS_MS : CATCH_UP_STATS_MS),
          quietMs: LOCAL_STATS_MS,
          publish: (reads) => {
              showStatsRead(reads);

              if (
                  !figuresShown &&
                  board.snapshot().items.some((item) => typeof item.stats === 'object' && !item.stats.frozen)
              ) {
                  figuresShown = true;
                  timed('first item with figures');
              }

              board.push();
              void syncPrStats(board.snapshot().items);
          },
          caughtUp: () => {
              transcriptsRead = true;
              refreshLocal();
              // The first read had no fresh stats to write to the builds' open PRs; they have now.
              void syncPrStats(board.snapshot().items);
          },
          timed,
          log,
      });
/** How long an item stays active after its thread stops running or it closes, so a source reads what the agent wrote last. */
const SETTLE_MS = 5 * 60_000;
/** The statuses an agent works in, which keep an item active while T3 can't say whether its thread runs. */
const AGENT_STATUSES = new Set<Status>(['Shaping', 'In progress', 'Review']);
/** When each item last had a running thread of its own or of one of its slices, by Item.id. */
const lastRunning = new Map<string, number>();

/**
 * Whether an item keeps its source on the fast cadence: its thread runs or ran in the last SETTLE_MS, it sits in an
 * agent's status while T3 can't say, it closed in the last SETTLE_MS, its PR's checks run, the board shows a change to
 * it GitHub hasn't reported, or an armed start waits on it or for it.
 */
function isActive(
    ticket: Item,
    now: number,
    waitedOn: ReadonlySet<string>,
    shownFor: ReadonlyMap<Item, Item>,
): boolean {
    // A source paces its tickets; the board knows each by its record's work ID.
    const item = shownFor.get(ticket) ?? ticket;

    if (now - (lastRunning.get(item.id) ?? -Infinity) < SETTLE_MS) return true;

    if (item.state === 'open' && AGENT_STATUSES.has(item.status) && board.snapshot().tools?.t3?.result !== 'ok')
        return true;

    if (item.closedAt && now - Date.parse(item.closedAt) < SETTLE_MS) return true;

    if (checksRunning(item, now)) return true;

    if (board.changing(item.id) || board.snapshot().armed?.[item.id]) return true;

    return waitedOn.has(refKey(item.repo, item.number));
}

/** When the board first saw each PR's checks running, by its URL, for checks GitHub gives no start time. */
const checksSeenAt = new Map<string, number>();

/** Whether the item's PR's checks run, short of SLOW_CHECKS_MS: a check stuck past it, as an EXPECTED one that never reports, stops polling. */
const checksRunning = (item: Item, now: number) =>
    item.linkedPrs
        .map((pr) => [pr.url, pr] as const)
        .some(([key, pr]) => {
            if (!pr?.checks?.running) return void checksSeenAt.delete(key);

            if (!checksSeenAt.has(key)) checksSeenAt.set(key, now);

            return now - (pr.checks.since ? Date.parse(pr.checks.since) : checksSeenAt.get(key)!) < SLOW_CHECKS_MS;
        });

/** The idle pace: the list file's refreshSeconds, at least a minute, so an older setting spends no more. */
const idleMs = () => TEST_READ_MS || Math.max(60, settings.refreshSeconds) * 1000;

/** The pace reads run at now: slow while gh's quota runs low. */
function readPace(): ReadPace {
    const now = Date.now();
    const armed = board.snapshot().armed ?? {};
    const waitedOn = new Set(
        board
            .snapshot()
            .items.filter((i) => armed[i.id])
            .flatMap((i) => i.blockers.map((b) => refKey(b.repo, b.number))),
    );
    // The board item showing each ticket, built once a pace as a source asks about each of its tickets.
    const shownFor = new Map<Item, Item>();

    for (const shown of board.snapshot().items) {
        const ticket = ticketOf(shown);

        if (ticket && !shownFor.has(ticket)) shownFor.set(ticket, shown);
    }

    return {
        now,
        slow: quotaLow,
        activeMs: TEST_READ_MS || ACTIVE_READ_MS,
        idleMs: idleMs(),
        active: (item) => isActive(item, now, waitedOn, shownFor),
        polled: (item) => checksRunning(item, now),
        waits: waitsForTool,
        blocked: blockedByTool,
    };
}

/** Whether gh's quota ran low at its last check, made at most every QUOTA_CHECK_MS. */
let quotaLow = false;
let quotaCheckedAt = -Infinity;
const QUOTA_CHECK_MS = 5 * 60_000;

async function checkQuota(): Promise<void> {
    if (Date.now() - quotaCheckedAt < QUOTA_CHECK_MS) return;

    quotaCheckedAt = Date.now();

    const low = await ghQuotaLow().catch(() => quotaLow);

    if (low !== quotaLow) log(low ? "gh's quota is low: every source reads at the idle pace" : "gh's quota recovered");

    quotaLow = low;
}

/** A local refresh asked for while one runs, by a tick or a record write, runs once after it instead of beside it. */
const localRefresh = oneRunAndOneMore(
    (recordsChanged: boolean) => loopTrace.span('local refresh', () => refreshLocalNow(recordsChanged)),
    (a, b) => a || b,
);

/**
 * Shows the work records as they are now, which threads may have changed, with T3's threads and every LOCAL_STATS_MS
 * its stats, pushing only when they changed, and starts the armed parts a record's change unblocked. Before the first
 * read lands, there are no records to show yet. `recordsChanged` publishes the board's own observation writes,
 * already copied into its snapshot, even while a provider read runs.
 */
function refreshLocal(recordsChanged = false): void {
    runLocal('local refresh', () => localRefresh(recordsChanged));
}

function showT3Availability(): void {
    void refreshProjects().catch(() => log('reading T3 launch prerequisites failed'));
}

async function refreshLocalNow(recordsChanged: boolean) {
    // T3 request changes must keep reaching the desk while a remote tracker read is in flight.
    // showInTurns already protects a newer publication from an overlapping read.
    const before = board.snapshot().items;

    if (board.snapshot().fetchedAt !== null || before.length) await showRecordsInTurns();

    // What the refresh showed is checked in a turn of its own.
    await nextTurn();
    loopTrace.span('local refresh', () => afterLocalRefresh(before, recordsChanged));
}

/** Clears the start failures whose cause is gone, before anything starts. */
function recheckStarts(): void {
    commands.recheckStarts();
    startAfter.recheck();
}

function afterLocalRefresh(before: Item[], recordsChanged: boolean): void {
    if (Date.now() - statsReadAt >= LOCAL_STATS_MS && !usageCatchUp?.reading()) askForStats();

    const after = board.snapshot().items;
    const running = (item: Item) => Array.isArray(item.threads) && item.threads.some((t) => t.state === 'running');
    // A run can finish between stats reads. Read its final turn before writing the settled PR block.
    const finished = after.some((item) => running(before.find((b) => b.id === item.id) ?? item) && !running(item));

    if (finished) askForStats(true);

    runLocal('reconcile starts', () => loopTrace.span('reconcile starts', () => commands.reconcileStarts(after)));
    runLocal('start failures', () => loopTrace.span('start failures', recheckStarts));
    runLocal('shaping sweep', () => loopTrace.span('shaping sweep', () => sweepShapingThreads?.()));
    // Before the return below, so a build that finished, or a hold that passed, starts the next build with nothing else changed.
    runLocal('auto build', () => loopTrace.span('auto build', () => autoBuildRun.pass()));

    if (
        !recordsChanged &&
        loopTrace.span(
            'local compare',
            () => JSON.stringify(withoutReadTimes(after)) === JSON.stringify(withoutReadTimes(before)),
        )
    ) {
        // Only read times moved, so nothing else here has work, and pages get them at their own pace.
        if (holdsActivityRead(after) && Date.now() - readTimesPushedAt >= ACTIVITY_PUSH_MS) {
            readTimesPushedAt = Date.now();
            board.push();
        }

        return;
    }

    readTimesPushedAt = Date.now();
    board.push();
    void loopTrace.span('pr stats', () => syncPrStats(after));
    // A blocker completes from local facts, as a decision's answer the shaping session records, without any ticket read.
    runLocal('start after', () => startAfter.startUnblocked());
}

/** Asks for a stats read, which runs apart from what asks; a board that hasn't caught up reads at its own pace. */
const askForStats = (urgent = false) => runLocal('stats request', () => usageCatchUp?.want(urgent));

/** Changes the ticket as last read and shows it, since each refresh of the records goes back to that read. */
function showLabelChange(item: Item, { label, action }: LabelChange): void {
    const ticket = ticketOf(item);
    const labels = ticket?.labels.filter((name) => !sameLabel(name, label)) ?? [];

    recordedItems({
        items: tickets.map((t) =>
            t === ticket ? { ...t, labels: action === 'add' ? [...labels, label] : labels } : t,
        ),
        waiting: unread,
    });
    showRecords();
    board.push();
}

/** Shows a type the tracker just took, the way showLabelChange shows a label, until the next read reports it. */
function showTicketType(item: Item, type: string): void {
    const ticket = ticketOf(item);

    recordedItems({
        items: tickets.map((t) =>
            t === ticket ? { ...t, ...(t.azure ? { azure: { ...t.azure, type } } : { issueType: type }) } : t,
        ),
        waiting: unread,
    });
    showRecords();
    board.push();
}

/** The observations' writes so far, and how many of them the board shows; a command shows the rest before it writes at a shown revision. */
let observations = 0;
let shownObservations = 0;

/** Shows the work records as they are now with the last tickets read, and their T3 threads; stats only when `withStats`. */
function showRecords(withStats = false): void {
    shownObservations = observations;
    board.applyRead(recordedItems(), board.revision(), (shown) => withT3Reads(shown, withStats));

    if (board.snapshot().items.length > 0) moveFirstRead({ ready: true });

    recordsShown();
    localWork.succeeded('local refresh');
}

/** showRecords for the board's own refreshes, in turns of the event loop, which a command's change needn't wait for. */
async function showRecordsInTurns(): Promise<void> {
    const seen = observations;

    await showInTurns(
        board,
        () => recordedItemsInTurns(),
        null,
        (read) =>
            loopTrace.span('records apply', () => {
                board.applyRead(read, board.revision(), (shown) => withT3Reads(shown));
                shownObservations = seen;
            }),
    );

    if (board.snapshot().items.length > 0) moveFirstRead({ ready: true });

    recordsShown();
}

let recordsLogged = false;

/** The board shows its first items, which may have threads for usage catch-up to read. */
function recordsShown(): void {
    const { length } = board.snapshot().items;

    if (recordsLogged || !length) return;

    recordsLogged = true;
    timed(`records shown (${length} items)`);
    runLocal('stats', () => usageCatchUp?.advance());
}

/**
 * Brings the stats block in each open PR linked to a build up to date;
 * a failed edit is logged and tried again next refresh. Runs beside the refreshes,
 * never two at once: a refresh while one runs starts none.
 */
async function syncPrStats(items: Item[]): Promise<void> {
    // A run just finished, and the read of its final turn writes the settled block when it lands.
    if (syncingPrStats || !transcriptsRead || usageCatchUp?.owed()) return;

    syncingPrStats = true;

    try {
        const now = Date.now();

        for (const edit of prStatsEdits(items)) {
            // Stats grow while a build runs; each PR's block is written at most every PR_STATS_MS, not on every read.
            if (!edit.final && now - (prStatsSyncedAt.get(edit.url) ?? -Infinity) < PR_STATS_MS) continue;

            prStatsSyncedAt.set(edit.url, now);

            try {
                // The board read the body a while ago; apply the block to the body as it is now, so no one's edit is lost.
                const body = updatedBody(await readPrBody(edit.url), edit.block);

                if (body === null) continue;

                await editPrBody(edit.url, body);
                log(`updated item stats in ${edit.url}`);
            } catch (err) {
                log(`could not update item stats in ${edit.url}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    } finally {
        syncingPrStats = false;
    }
}

/** Reads the model choices T3 offers now into the board data. */
function offerModelChoices(): ModelGroup[] {
    const { modelChoices, modelNames = [] } = board.snapshot();
    const { groups, names } =
        fixture && modelChoices.length ? { groups: modelChoices, names: modelNames } : loadModelChoices(modelSources());

    modelsUnavailable(!groups.length);
    board.update({ modelChoices: groups, modelNames: names });

    return groups;
}

function modelSources(): ModelSources {
    return {
        settings: statsSources.settings,
        manifest: modelManifest,
        clientSettings,
        reported: reportedModels.list(),
    };
}

/** Whether T3 has yet to report the enabled instance's models, so a model missing there may still be offered. */
function modelsPending(instanceId: string): boolean {
    return awaitsModels(modelSources(), instanceId);
}

/** Logs where each tool is, or why it's missing, when that changes. */
function logTools(): void {
    const lines = TOOL_NAMES.map((name) => {
        const path = tools()?.[name].path;

        return path ? `${name} at ${path}` : missingTool(name);
    });
    const checks = board.snapshot().tools;
    const gh = checks?.gh;

    if (gh?.result === 'logged-out') lines.push('gh is logged out');

    if (gh?.result === 'outdated') lines.push(`gh is older than ${GH_FLOOR}`);

    if (checks?.t3?.result === 'not-running') lines.push('T3 Code is not running');

    const az = checks?.az?.result;

    if (az === 'logged-out') lines.push('az is logged out');

    if (az === 'no-extension') lines.push('az has no azure-devops extension');

    const message = lines.join('; ');

    if (message !== toolLog) log(message);

    toolLog = message;
}

/**
 * Whether the board looks again by itself: while gh is missing or logged out, which stops
 * reads, while t3 is missing or T3 Code isn't running, once its check landed. An old gh, a missing git, jq or curl and az wait for Recheck.
 */
function retriesTools(checks: ToolChecks): boolean {
    return (
        ['missing', 'logged-out'].includes(checks.gh?.result ?? 'ok') ||
        (checks.t3 !== undefined && checks.t3.result !== 'ok')
    );
}

/** Shows the checks, whose failures have notices, and looks again in TOOL_RETRY_MS while retriesTools says so. */
function showToolChecks(checks: ToolChecks): void {
    board.update({ tools: checks });
    logTools();
    clearTimeout(toolRetry);

    if (retriesTools(checks)) toolRetry = setTimeout(() => void recheckTools(false), TOOL_RETRY_MS);
}

/**
 * Looks every tool up again and checks each command, gh only while a listed repository is on GitHub or `asked.gh` asks
 * for it, and az only while one is on Azure DevOps or `asked.az` asks for it. Each check shows as it lands, and a
 * provider's tool checked for the first time reads its sources then; `ghChecked` hears when gh's check landed or none runs.
 * Reads every source again if gh no longer stops the read. Startup and Recheck reread the login shell PATH; the timed
 * retry passes false to keep the last one. A check asked for during a running one waits for it, then runs.
 */
async function recheckTools(
    rereadLoginPath = true,
    asked: { gh?: boolean; az?: boolean } = {},
    ghChecked = () => {},
): Promise<void> {
    while (checkingTools) await checkingTools;

    const { tools: before } = board.snapshot();
    const ghBlocked = before !== undefined && ghStopsRead(before);

    checkingTools = (async () => {
        // Until the lookup tells which providers' tools are needed, every command counts as checking.
        showToolProgress({ checking: [...CHECKED_TOOLS] });

        const listed = onboarded();
        const [, withAz] = await Promise.all([lookUpTools(process.env, rereadLoginPath), anyOnAzureDevOps(listed)]);

        lookedUp = true;

        const needs = { gh: usesGh(listed) || asked.gh === true, az: withAz || asked.az === true };

        // A check run before keeps its sources reading until the new one lands.
        for (const tool of ['gh', 'az'] as const) if (needs[tool] && !before?.[tool]) unchecked.add(tool);

        if (!unchecked.has('gh')) ghChecked();

        showToolProgress({
            checking: CHECKED_TOOLS.filter((tool) => (tool !== 'gh' && tool !== 'az') || needs[tool]),
            skipped: (['gh', 'az'] as const).filter((tool) => !needs[tool]),
        });
        readNow();

        const { tools: checks, ghError } = await checkTools(needs, undefined, (check) => {
            board.update({ tools: { ...board.snapshot().tools, ...check } });
            showToolProgress({
                checking: (board.snapshot().toolProgress?.checking ?? []).filter((tool) => !(tool in check)),
            });

            const provider = (['gh', 'az'] as const).find((tool) => tool in check && unchecked.delete(tool));

            if (!provider) return;

            if (provider === 'gh') ghChecked();

            readNow();
        });

        showToolChecks(checks);

        if (ghError) log(`gh probe failed: ${ghError}`);
    })().finally(() => {
        checkingTools = null;
        showToolProgress({ checking: [] });

        // A check that failed before its providers' tools landed lets their sources read now, not at the next tick.
        if (unchecked.size) {
            unchecked.clear();
            readNow();
        }

        ghChecked();
    });
    await checkingTools;
    board.push();

    if (ghBlocked && !ghStopsRead(board.snapshot().tools)) readSoon();
}

/** The onboarded repositories as the list is now; none while it can't be read, which the read reports. */
function onboarded(): OnboardedRepository[] {
    try {
        return readRepositoryList();
    } catch {
        return [];
    }
}

/**
 * Whether the checks in `checks` stop the read: before the first check, or when gh's check blocks every repository the
 * board lists. With none, only a missing or logged-out gh stops it. A gh that wasn't
 * checked, as no listed repository was on GitHub, stops nothing.
 */
function ghStopsRead(checks: ToolChecks | undefined): boolean {
    if (!checks) return true;

    const check = checks.gh;

    if (!check) return false;

    const repos = items.repos();
    const sources: ItemSource[] = repos.length ? repos.map(itemSource) : ['issues'];

    return sources.every((source) => ghBlocksRead(check, source));
}

/**
 * Reads the sources due at the pace now; while a read runs this one is skipped, so two reads never run together, and
 * a tick with no source due reads nothing.
 */
async function refresh() {
    if (refreshing || localWork.blocked()) return false;

    // Every source reads with a tool the first lookup finds; each waits for its own provider's check through the pace.
    if (!lookedUp) return false;

    refreshing = true;
    readAgain = false;

    let read = false;
    let specWorkIds: string[] = [];
    const readRevision = board.revision();

    try {
        await checkQuota();

        const pace = loopTrace.span('read pace', readPace);

        await items.probe(pace);

        if (!items.due(pace)) return false;

        loopTrace.span('read start', () => {
            loopTrace.span('model choices', offerModelChoices);
        });

        const { error, fetchedAt } = board.snapshot();
        // During the first read, each source's read shows its repositories' items as it lands, though another still reads.
        const landed = (partial: ItemsRead) =>
            loopTrace.span('read landed', () => {
                if (board.snapshot().firstRead.settled) return;

                // A read so far confirms no change the board made, as the source of one may not have read yet, and isn't the
                // whole read fetchedAt times.
                board.applyRead(
                    recordedItems(partial),
                    readRevision,
                    (shown) => withT3Reads(shown),
                    () => false,
                );
                recordsShown();
                board.update({ itemSourceProblems: partial.problems ?? [] });

                const successful = items
                    .repos()
                    .some(
                        (repo) =>
                            !partial.waiting?.includes(repo.repo) &&
                            !partial.problems?.some((problem) => problem.repo === repo.repo),
                    );

                moveFirstRead({
                    waiting: partial.waiting ?? [],
                    ...(successful || board.snapshot().items.length > 0 ? { ready: true } : {}),
                });
            });
        const snapshot = await items.read({ ...firstReadProgress, landed }, pace);
        const repos = items.repos();

        // Before the first whole read, every source waited for its tool's check or was blocked by it, so nothing read: the
        // board keeps showing no read, as before it. After one, a source its tool blocks keeps its last read, which stays fresh.
        if (
            fetchedAt === null &&
            repos.length > 0 &&
            repos.every((repo) => snapshot.waiting?.includes(repo.repo) || blockedByTool(itemSource(repo)))
        )
            return false;

        const recovered = (error !== null && error !== (settings.problem ?? recordsProblem)) || fetchedAt === null;
        const fresh = snapshot.items.filter((item) => items.readAfresh(item));

        await prObserver?.known(fresh);

        if (records) {
            const refs = new Set(ticketsByReference(fresh).keys());

            specWorkIds = records
                .list({})
                .filter((record) => record.ticket && refs.has(record.ticket.toLowerCase()))
                .map((record) => record.workId);
        }

        await showInTurns(
            board,
            () => recordedItemsInTurns(snapshot),
            () => recordedItems(snapshot),
            (read) =>
                loopTrace.span('records apply', () =>
                    board.applyRead(read, readRevision, (shown) => withT3Reads(shown), items.readAfresh),
                ),
        );
        recordsShown();
        askForStats();
        moveFirstRead({ step: 'finishing', waiting: snapshot.waiting ?? [], ready: true });
        board.update({
            fetchedAt: new Date().toISOString(),
            error: settings.problem ?? recordsProblem,
            itemSourceProblems: snapshot.problems ?? [],
            t3EnvironmentId: readEnvironmentId(environmentIdFile),
        });

        if (recovered) log(`read ${snapshot.items.length} items from ${repos.length} repositories`);

        read = true;
    } catch (err) {
        if (err instanceof WorkRecordError) throw err;

        // While a listed repository is on GitHub, probe gh, so a gh that went missing or logged out shows its notice instead
        // of Stale; a cooling gh calls nothing. An Azure DevOps source names its own az problems.
        const checks = board.snapshot().tools ?? {};
        const ghInUse = usesGh(items.repos());
        const gh = !ghInUse || ghCooldown.until() ? { check: checks.gh } : await probeGh();

        if (gh.check && gh.check.result !== 'ok') showToolChecks({ ...checks, gh: gh.check });

        const ghError = 'error' in gh ? gh.error : undefined;
        const error = ghStopsRead({ ...checks, ...(gh.check && { gh: gh.check }) })
            ? null
            : (ghError ?? (err instanceof Error ? err.message : String(err)));

        board.update({ error });

        if (error) log(`refresh failed, serving data from ${board.snapshot().fetchedAt ?? 'never'}: ${error}`);
    } finally {
        refreshing = false;

        // A source still waiting for its provider's first check reads once it lands, which asks for the read that settles
        // the first read then.
        if (
            !localWork.blocked() &&
            !readAgain &&
            !items.repos().some((repo) => unchecked.has(providerTool(itemSource(repo))))
        )
            settleFirstRead();

        // A read asked for during this one starts once this one ends, though it read nothing.
        if (readAgain && !localWork.blocked()) queueMicrotask(() => runLocal('refresh', () => refresh()));
    }

    board.push();

    if (read && records && specWorkIds.length) {
        const local = records;

        runLocal('Spec refresh', async () => {
            await refreshSpecs(local, { workIds: specWorkIds });
            refreshLocal(true);
        });
    }
    // Repositories not answered yet take a gh call each, so the offers follow the read instead of holding it up, at the idle
    // pace or after a read request naming no item, not after each read of active work.

    // PR edits take a gh call or two each, and a start runs t3; the board doesn't wait for them.
    if (read) void syncPrStats(board.snapshot().items);

    if (read) runLocal('start failures', recheckStarts);

    if (read) runLocal('start after', () => startAfter.startUnblocked());

    if (read) runLocal('auto build', () => autoBuildRun.pass());

    if (read) runLocal('provider observations', () => observeProviders());

    return read;
}

/**
 * The ticket as the item sources' last read showed it, when that read shows it open with its assignees; undefined when
 * it doesn't, as for a closed ticket, which takes a read of its own.
 */
function knownTicket(repo: string, number: number): TicketObservation | undefined {
    const ticket = ticketsByRef.get(refKey(repo, number).toLowerCase());
    const assignee = ticket?.azure ? ticket.azure.assignee : ticket?.assignee;

    if (ticket?.state !== 'open' || assignee === undefined) return undefined;

    return { state: 'open', ...(assignee && { assignee }) };
}

/** How far apart a pass of observations shows the records, whose every read lands with changes to show. */
const OBSERVED_SHOW_MS = 1_000;
const showPass = coalesced(() => runLocal('local refresh', () => showRecordsInTurns()), OBSERVED_SHOW_MS);
const showObserved = () => {
    observations++;
    showPass();
};

/** When the records' tickets and PRs were last observed, which runs at the idle pace as each record takes a call or two. */
let observedAt = -Infinity;
let observing = false;
const prObserver = records
    ? createPrObserver(records, {
          readTicket: (repo, number) =>
              onAzure(repo) ? items.observeTicket(repo, number) : observeIssue(repo, number),
          repositories: () => items.repos().map((repo) => repo.repo),
          currentItems: () => board.snapshot().items,
          hidden: () => retention.hidden(),
          waits: (repo) =>
              (quotaLow && !onAzure(repo)) ||
              waitsForTool(onAzure(repo) ? 'azure-board' : 'issues') ||
              blockedByTool(onAzure(repo) ? 'azure-board' : 'issues'),
          changed: () => {
              finishCompleted(
                  records,
                  items.repos().map((repo) => repo.repo),
              );
              refreshLocal(true);
          },
      })
    : null;

/**
 * Records what each onboarded repository's tickets and PRs show now, then finishes the decisions and concepts now
 * complete; the next local refresh shows what changed.
 */
async function observeProviders(): Promise<void> {
    if (!records || observing || Date.now() - observedAt < idleMs()) return;

    observing = true;
    observedAt = Date.now();

    const repos = items.repos().map((r) => r.repo);

    try {
        // While gh's quota runs low, GitHub repositories' reads wait and their records and Dependencies keep their last
        // observation; az reads go on. A GitHub ticket reads through gh whether or not its repository is onboarded, as a
        // Dependency's owner may not be.
        const specs = await refreshSpecs(records, {
            workIds: records
                .list({})
                .filter((record) => !quotaLow || onAzure(record.repository))
                .map((record) => record.workId),
        });
        // A GitHub Spec read just read the whole issue, so its record's observation needs no read of its own.
        const specIssues = new Map(
            specs.flatMap((ticket) =>
                ticket.issue ? [[refKey(ticket.repository, ticket.number).toLowerCase(), ticket.issue] as const] : [],
            ),
        );

        await observeRecords(
            records,
            quotaLow ? repos.filter(onAzure) : repos,
            {
                ticket: async (repo, number) => {
                    const issue = specIssues.get(refKey(repo, number).toLowerCase());

                    if (issue) return issueObservation(issue);

                    return onAzure(repo) ? items.observeTicket(repo, number) : observeIssue(repo, number);
                },
                pr: (repo, number) => observePr(repo, number),
                known: (repo, number) => knownTicket(repo, number),
                waits: (repo) => quotaLow && !onAzure(repo),
                agreedKind: (record) =>
                    agreedKind(
                        record,
                        ticketsByRef,
                        board.snapshot().repos.find((r) => sameRepo(r.repo, record.repository))?.setup?.vocabulary,
                    ),
                observed: (dependencyId, from, to, changed) =>
                    commands.observedDependency(dependencyId, from, to, changed),
            },
            retention.hidden(),
            showObserved,
        );
        // After the PR reads, so a concept whose last build merged finishes in the same pass.
        finishCompleted(records, repos);
        // The timed delete, once Settings turned it on, runs at the same idle pace.
        retention.deleteDue();
    } finally {
        observing = false;
    }

    refreshLocal(true);
}

/**
 * Reads the source listing the item at `url` now, or every source after loading the configs again when there is none;
 * or once more after the running read, so a change made during that read is read too.
 */
function readSoon(url?: string): void {
    if (url === undefined) {
        items.reload();
    } else items.invalidate(url);

    readNow();
}

/** Reads the sources due now, or once more after the running read. */
function readNow(): void {
    if (refreshing) readAgain = true;
    else void refresh();
}

// The page `pnpm run build` wrote, read once at startup. The path is relative to this
// entry, so it holds both for the source and for the packaged app's bundle in
// Resources/server/dist/, beside Resources/web/dist/.
const page = loopTrace.span('page', () => loadBuild(new URL('../../web/dist/', import.meta.url)));

const reread = () => {
    showRecords();
    board.push();
};
const commands = createItemCommands({
    clearedFailuresFile: fixture ? null : join(boardDataDir(), 'cleared-start-failures.json'),
    board,
    items,
    records,
    reread,
    showObservations: () => {
        if (shownObservations !== observations) reread();
    },
    archive,
    offerModelChoices,
});
const adding = createCapture({ board, items, records, reread, repos: () => board.snapshot().repos });
// Sample mode keeps no armed starts: it serves a fixed file and starts nothing.
const startAfter = createStartAfter({
    board,
    records,
    commands,
    offerModelChoices,
    modelsPending,
    gone: armedWorkGone(records, readRepositoryList),
    file: fixture ? null : join(boardDataDir(), 'armed-starts.json'),
});
/** Starts eligible Ready builds up to the build limit while the switch is on; sample mode has no records, so it starts none. */
const autoBuildRun = createAutoBuild({
    board,
    records,
    commands,
    offerModelChoices,
    modelsPending,
    setting: () => autoBuild.state(),
    limit: () => limitNumber(buildLimit.state()),
});
// Sample mode asks T3 for nothing, so its boards show toned initials, unless it reads T3.
const refreshProjects = createProjectRefresh(board, onboarded, () => {
    void reportedModels.refresh();
    offerModelChoices();
});
const projectIcons = fixture && !sampleT3 ? null : createProjectIcons(board);

/** `BOARD_SAMPLE_ICON_DIR` gives the sample board its projects' images, as `<projectId>.svg` or `.png` in that folder,
 *  so a sample can show real icons without reading T3. */
function sampleProjectIcon(projectId: string): ProjectImage | undefined {
    const dir = fixture && process.env.BOARD_SAMPLE_ICON_DIR;

    if (!dir || !/^[\w-]+$/.test(projectId)) return undefined;

    for (const [extension, type] of [
        ['svg', 'image/svg+xml'],
        ['png', 'image/png'],
    ] as const) {
        try {
            return { type, body: readFileSync(join(dir, `${projectId}.${extension}`)) };
        } catch {
            /* No image of that type. */
        }
    }

    return undefined;
}

const sample = sampleData ? await createSampleBoard(board, sampleData) : null;

// `pnpm run sample` puts the desk's other waits in place through the sample's own controls, as a reader would.
if (sample && process.env.BOARD_SAMPLE_SCENARIOS)
    for (const input of SAMPLE_DESK_SCENARIOS) {
        const { status } = await sample.sampleControl(input);

        if (status >= 400) log(`sample scenario ${String(input.action)} did not apply (${status})`);
    }

const { server, endStreams } = createBoardServer({
    factorySettings: factorySettingsService(),
    board,
    commands,
    capture: adding,
    startAfter,
    retention,
    shapingThreadCleanup,
    heavyCommandLimit,
    buildLimit,
    autoBuild,
    archive,
    page,
    appSecret: process.env.BOARD_APP_SECRET || null,
    sample: !!fixture,
    sampleReadsT3: !!sampleT3,
    reauthorizeT3: async () => {
        const read = await reauthorizeRepositoryProjects();

        board.update({ t3Availability: { availability: read.availability, observedAt: read.observation?.observedAt } });

        await refreshProjects(true);

        if (read.availability !== 'available') throw new Error('T3 unavailable');
    },
    recheck: async (options) => {
        await recheckTools(true, options);
        await reconnectRepositoryProjects();
        await refreshProjects(true);
    },
    itemDetails: createItemDetails(null, ticketOf, { records }),
    showLabelChange,
    showTicketType,
    readSoon,
    ready: () => firstGhCheck,
    projectIcon: async (projectId) => (await projectIcons?.image(projectId)) ?? sampleProjectIcon(projectId),
    projectChoices: choices,
    keepOnboarding: (input) => keepOnboarding(input),
    createProject: (input) => createProject(input, choices),
    detectSetup: (input) => detectSetup(input),
    saveSetup: (input) => saveSetup(input),
    changeRepositorySettings: (input) => changeRepositorySettings(input),
    changeRepositoryLabels: (input) => changeRepositoryLabels(input),
    ...sample,
});

/** Logs why the board can't start and exits. */
async function exitWith(message: string): Promise<never> {
    log(message);
    // Piped output is asynchronous on macOS: let the line out before exiting.
    await new Promise((resolve) => process.stdout.write('', resolve));
    process.exit(1);
}

// BOARD_PORT pins the port; zero lets the OS assign it. Otherwise try the normal board range.
const pinned = process.env.BOARD_PORT;

if (pinned && !(/^\d+$/.test(pinned) && Number(pinned) >= 0 && Number(pinned) <= 65535)) {
    await exitWith(`BOARD_PORT=${pinned} is not a port; choose one from 0 to 65535 or unset it`);
}

const ports = pinned ? [Number(pinned)] : BOARD_PORTS;
const port =
    (await listenOnFreePort(server, HOST, ports)) ??
    (await exitWith(
        ports.length === 1
            ? `port ${ports[0]} is taken; stop what holds it or choose another BOARD_PORT`
            : `ports ${ports[0]} to ${ports.at(-1)} are all taken; stop a board or set BOARD_PORT`,
    ));

listeningAt = performance.now();
timed('server listening');
loopTrace.begin(timed, listeningAt);
log(
    `board on http://${HOST}:${port}, reading active work every ${ACTIVE_READ_MS / 1000} s and the rest every ${settings.refreshSeconds} s`,
);
reportListening(port);

// status.sh finds live boards by their records; a sample board isn't one to refresh.
if (!fixture) process.on('exit', recordBoard(port));

// Sample mode runs no tools, so it looks none up. The lookup starts the first read, each source once its tool checks.
if (!fixture) firstGhCheck = new Promise((resolve, reject) => void recheckTools(true, {}, resolve).catch(reject));

// Onboarding progress shows before the first read, which waits for the tool lookup.
if (!fixture) board.update({ onboarding: stillOnboarding(onboarded()) });

// The sample composition owns its fake tracker and disposable settings.
if (sample) {
    if (sampleT3) board.update({ projectIcons: {} });

    offerModelChoices();
    log(`serving ${fixture} with a writable fake tracker`);
    log(`sample data folder: ${boardDataDir()}`);

    if (sampleT3) showT3Availability();
}

const stopProjectIcons = projectIcons?.start();
// Each tick only checks whether a source is due; refresh reads nothing when none is.
const timer = setInterval(() => {
    if (fixture) {
        if (Date.now() - Date.parse(board.snapshot().fetchedAt ?? '') >= 15_000) {
            board.update({ fetchedAt: new Date().toISOString() });
            board.push();
        }
    } else loopTrace.span('read tick', () => runLocal('refresh', () => refresh()));
}, 1_000);
const localTimer = setInterval(() => {
    if (!fixture || sampleT3) showT3Availability();

    if (!fixture) {
        loopTrace.span('local tick', () =>
            runLocal('local tick', () => {
                refreshLocal();
                runLocal('stats', () => usageCatchUp?.advance());
                runLocal('pr poll', () => loopTrace.span('pr poll', () => prObserver?.poll()));

                if (loopTrace.span('spec check', () => records?.specPending().length))
                    runLocal('Spec sync', () => loopTrace.span('spec sync', () => syncSpecs(records!)));
            }),
        );
    }
}, LOCAL_REFRESH_MS);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
        clearInterval(timer);
        clearInterval(localTimer);
        stopMemorySampler();
        sample?.close();
        activityDatabase.close();
        discoverThreadOwners.close();
        clearTimeout(toolRetry);
        stopProjectIcons?.();
        void autoBuildRun.release();
        endStreams();

        const revoked = sampleT3?.revoke().catch(() => log("revoking the sample board's T3 session failed"));

        server.close(() => void Promise.resolve(revoked).finally(() => process.exit(0)));
        setTimeout(() => process.exit(0), 2000).unref();
    });
}
