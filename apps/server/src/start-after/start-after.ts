import { buildWaitsForSlot, isOnboarding, isRecord, openBlockers, sameRepo, startHold } from '@lar-factory/shared';
import type { ArmedStart, Item, ModelGroup } from '@lar-factory/shared';
import { WorkRecordError, type WorkRecords } from '@lar-factory/work-records';
// Start after: work authorized to start once its prerequisites and capacity allow it, persisted in the board's
// data folder across restarts. After reads and local changes, the board tries Start build for a Ready build or
// Start for a Queued item on its armed model. Capacity and prerequisite holds retain that authorization.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { BoardState } from '../board/board-state.ts';
import type { ItemCommands, Reply } from '../items/item-commands.ts';
import { readJsonRecord } from '../json-file.ts';
import { log } from '../log.ts';
import { findModelChoice } from '../t3/model-choices.ts';

export interface StartAfter {
    /**
     * Arms a blocked Ready or Queued item's start, or a Ready build waiting for capacity, on `model`.
     */
    arm(itemId: string, model: unknown): Reply;
    /** Disarms the item's start and clears the error its last one left. */
    disarm(itemId: string): Reply;
    /** Repeats the check behind each error it can, clearing one that passes and showing a changed reason; it starts nothing. */
    recheck(): void;
    /** Starts every armed part whose blockers have all completed and whose repository is done onboarding; a started or failed one is disarmed. */
    startUnblocked(): Promise<void>;
}

export interface StartAfterDeps {
    board: BoardState;
    /** Concept Shape authorizes its follow-on decisions, independently of Auto-build. */
    records?: WorkRecords | null;
    /** Start after passes `quiet`, as it shows a failure itself. */
    commands: Pick<ItemCommands, 'start' | 'startBuild' | 'startRefusal'>;
    /** Reads the model choices T3 offers now into the board data. */
    offerModelChoices: () => ModelGroup[];
    /** Whether T3 has yet to report the enabled instance's models. */
    modelsPending: (instanceId: string) => boolean;
    /** The file armed starts live in; null in sample mode, which keeps none. */
    file: string | null;
    /** Whether an armed item the board doesn't show has nothing left to start, as `armedWorkGone` answers. */
    gone: (itemId: string) => boolean;
}

const ARMABLE = ['Ready', 'Queued'];
const GONE = 'That item is no longer on the board.';

const isOpen = (item: Item) => openBlockers(item).length > 0;

/**
 * Whether armed work has nothing left to start, from the sources that can say so: its record is gone, set aside or past
 * Ready and Queued, or its repository left the onboarded list. The board can't: its items stay empty or partial during
 * the first read and while the records can't be read. A source that can't be read proves nothing, so the start stays armed.
 */
export const armedWorkGone =
    (records: WorkRecords | null, repositories: () => readonly { repo: string }[]) =>
    (itemId: string): boolean => {
        if (!records) return false;

        try {
            const record = records.read(itemId);

            if (record.setAside || !ARMABLE.includes(record.status)) return true;

            return !repositories().some(({ repo }) => sameRepo(repo, record.repository));
        } catch (err) {
            return err instanceof WorkRecordError && err.code === 'not-found';
        }
    };

/** The armed starts in `file`, leaving out any entry that isn't one. */
function readArmed(file: string | null): Record<string, ArmedStart> {
    const entries = Object.entries((file && readJsonRecord(file)) ?? {}).flatMap(([itemId, entry]) => {
        if (!isRecord(entry)) return [];

        const { model } = entry;

        if (model === undefined) return [[itemId, {}]];

        return isRecord(model) && typeof model.instanceId === 'string' && typeof model.model === 'string'
            ? [[itemId, { model: { instanceId: model.instanceId, model: model.model } }]]
            : [];
    });

    return Object.fromEntries(entries);
}

export function createStartAfter({
    board,
    records,
    commands,
    offerModelChoices,
    modelsPending,
    file,
    gone,
}: StartAfterDeps): StartAfter {
    if (file) board.update({ armed: readArmed(file), armedErrors: {} });

    const armed = () => board.snapshot().armed ?? {};
    const errors = () => board.snapshot().armedErrors ?? {};
    const starting = new Set<string>();
    /** The start behind each error whose check can run again. */
    const checks = new Map<string, { purpose: 'shape' | 'build'; model: unknown }>();
    /** Items whose error cleared by itself, which never arms them again: only a person's arm does. */
    const selfCleared = new Set<string>();
    const without = <T>(record: Record<string, T>, key: string) =>
        Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));
    const withBoard = (status: number, body: object): Reply => ({ status, body: { ...body, board: board.snapshot() } });

    /** Writes `next` to the file, then shows it; returns the error when the file can't be written. */
    function save(next: Record<string, ArmedStart>, nextErrors: Record<string, string>): string | null {
        if (!file) return 'Start after is disabled in sample mode.';

        try {
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, JSON.stringify(next));
        } catch (err) {
            return `Could not save the armed starts to ${file}. ${(err as Error).message}`;
        }

        board.update({ armed: next, armedErrors: nextErrors });
        board.push();

        return null;
    }

    /** Whether the start's model isn't offered only because T3 hasn't reported its instance's models yet. */
    const awaitsModel = ({ model }: ArmedStart) =>
        !!model && !findModelChoice(offerModelChoices(), model) && modelsPending(model.instanceId);

    /** Runs an authorized start, retaining holds and disarming successes or failures. */
    async function startNow(item: Item, { model }: ArmedStart): Promise<void> {
        starting.add(item.id);

        try {
            const purpose = item.status === 'Ready' ? 'build' : 'shape';

            checks.delete(item.id);

            const { body, repeatable } = await (item.status === 'Ready'
                ? commands.startBuild(item.id, model, true, { automatic: true })
                : commands.start(item.id, model, true));
            const { error, hold } = body as { error?: string | null; hold?: boolean };

            // A capacity or prerequisite hold keeps the person's authorization for the next pass.
            const failed = save(hold ? armed() : without(armed(), item.id), errors());

            if (failed) return log(failed);

            if (hold) return;

            if (!error) return log(`started #${item.number} after its wait cleared`);

            log(`could not start #${item.number} after its wait cleared: ${error}`);

            if (repeatable) checks.set(item.id, { purpose, model });

            board.update({ armedErrors: { ...errors(), [item.id]: error } });
            board.push();
        } finally {
            starting.delete(item.id);
        }
    }

    function armConceptDecisions(): void {
        if (!records || !file) return;

        const next = { ...armed() };

        for (const item of board.snapshot().items) {
            if (
                item.kind !== 'decision' ||
                item.decisionMethod === 'research' ||
                item.status !== 'Queued' ||
                !item.parentId ||
                item.setAside ||
                item.needsYou ||
                next[item.id] ||
                errors()[item.id] ||
                selfCleared.has(item.id)
            )
                continue;

            try {
                const parent = records.read(item.parentId);

                if (
                    parent.kind !== 'concept' ||
                    parent.setAside ||
                    !records.threads(parent.workId).some((thread) => thread.purpose === 'shape') ||
                    records.threads(item.id).length ||
                    records.launchIntents({ workId: item.id }).length
                )
                    continue;

                const run = records
                    .runSettings(parent.workId)
                    .runs.findLast((run) => run.kind === 'concept' || run.kind === 'shaping');
                const model = run?.thread.model;

                next[item.id] = model ? { model } : {};
            } catch {
                // An unreadable parent proves no authorization; try again after the next read.
            }
        }

        if (JSON.stringify(next) !== JSON.stringify(armed())) {
            const error = save(next, errors());

            if (error) log(error);
        }
    }

    return {
        arm(itemId, model) {
            const item = board.find(itemId);

            if (!item) return { status: 404, body: { error: GONE } };

            if (!ARMABLE.includes(item.status)) {
                return withBoard(409, {
                    error: `Only Ready and Queued items can start after their blockers; this one is in ${item.status}.`,
                });
            }

            if (!isOpen(item) && !buildWaitsForSlot(item, board.snapshot()))
                return withBoard(409, { error: 'Nothing blocks this item now. Start it instead.' });

            // Its start would fail while its repository is onboarding or has no T3 project, so the hold shows now, not once its blockers complete.
            const hold = startHold(board.snapshot(), item.repo);

            if (hold) return withBoard(409, { error: hold });

            let entry: ArmedStart = {};

            if (model !== undefined) {
                const choice = findModelChoice(offerModelChoices(), model);

                if (!choice) return withBoard(422, { error: "That model choice isn't offered. Pick another one." });

                entry = { ...entry, model: choice };
            }

            const error = save({ ...armed(), [itemId]: entry }, without(errors(), itemId));

            if (!error) selfCleared.delete(itemId);

            return withBoard(error ? 500 : 200, { error });
        },

        disarm(itemId) {
            const error = save(without(armed(), itemId), without(errors(), itemId));

            return withBoard(error ? 500 : 200, { error });
        },

        recheck() {
            const next = { ...errors() };

            for (const [itemId, { purpose, model }] of checks) {
                if (!next[itemId]) {
                    checks.delete(itemId);
                    continue;
                }

                if (starting.has(itemId)) continue;

                const found = commands.startRefusal(itemId, purpose, model, { automatic: true });

                if (!found) continue;

                if (found.error === null) {
                    delete next[itemId];
                    checks.delete(itemId);
                    selfCleared.add(itemId);
                } else next[itemId] = found.error;
            }

            if (JSON.stringify(next) === JSON.stringify(errors())) return;

            board.update({ armedErrors: next });
            board.push();
        },

        async startUnblocked() {
            armConceptDecisions();

            const runs = Object.entries(armed()).flatMap(([itemId, entry]) => {
                const item = board.find(itemId);

                // A part that moved on from Ready or Queued, or is gone from what the board reads, has nothing left to start.
                if (item ? !ARMABLE.includes(item.status) : gone(itemId)) {
                    log(`disarmed ${itemId}: it has nothing left to start`);

                    const error = save(without(armed(), itemId), errors());

                    if (error) log(error);

                    return [];
                }

                // The board doesn't show it yet, so its first read may still.
                if (!item) return [];

                // A part whose repository is still onboarding stays armed until onboarding finishes.
                return starting.has(item.id) ||
                    isOpen(item) ||
                    isOnboarding(board.snapshot(), item.repo) ||
                    startHold(board.snapshot(), item.repo) ||
                    awaitsModel(entry)
                    ? []
                    : [startNow(item, entry)];
            });

            await Promise.all(runs);
        },
    };
}
