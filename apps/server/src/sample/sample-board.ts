import {
    onAzure,
    sampleActivityFrom,
    sameLabel,
    sameRepo,
    type LabelChange,
    SETTLED_FIRST_READ,
    trackerCapabilities,
    type BoardData,
    type Item,
} from '@lar-factory/shared';
import { boardDataDir } from '@lar-factory/shared/data-dir';
import { discoverTicketOptions } from '@lar-factory/shared/publication-settings';
import { openWorkRecords } from '@lar-factory/work-records';
import { refreshSpecs, syncSpecs } from '@lar-factory/work-records/spec-sync';
import { join } from 'node:path';

import type { BoardState } from '../board/board-state.ts';
import { changeRepositoryLabels } from '../config/repository-labels.ts';
import { changeRepositorySettings } from '../config/repository-settings.ts';
import { createItemDetails, recordDetails } from '../item-details/item-details.ts';
import { createCapture } from '../items/capture.ts';
import { createItemCommands } from '../items/item-commands.ts';
import { mergeSources } from '../items/item-sources.ts';
import { recordItems } from '../items/record-items.ts';
import { fakeItemSource } from './fake-item-source.ts';
import { fakeRepo } from './fake-tracker-seed.ts';
import { createFakeTracker } from './fake-tracker.ts';
import { sampleProvider, sampleRepositories, sampleVocabulary } from './sample-adapters.ts';
import { sampleApproval } from './sample-approval.ts';
import { sampleBriefApproval } from './sample-brief-approval.ts';
import { sampleControls } from './sample-controls.ts';
import { sampleDelivery } from './sample-delivery.ts';
import { sampleGrowingConcept } from './sample-growing-concept.ts';
import { sampleLocalPlanning } from './sample-local-planning.ts';
import { sampleOutcome } from './sample-outcome.ts';
import { samplePartThreads } from './sample-part-threads.ts';
import { samplePullRequests } from './sample-pull-requests.ts';
import { sampleRetro } from './sample-retro.ts';
import { sampleReviewControls } from './sample-review-controls.ts';
import { sampleRuntimeBatch } from './sample-runtime-batch.ts';
import { sampleShapingRuntime } from './sample-shaping-runtime.ts';
import { sampleVerification } from './sample-verification.ts';

/** All writable sample dependencies live here. No real source, tracker or T3 command is reachable from them. */
export async function createSampleBoard(board: BoardState, fixture: BoardData) {
    const tracker = createFakeTracker({ mode: 'sample' });
    let remapped = JSON.stringify(fixture);

    for (const repo of fixture.repos) remapped = remapped.replaceAll(repo.repo, fakeRepo(repo.repo));

    const localPlanning = sampleLocalPlanning(JSON.parse(remapped) as BoardData);
    const partThreads = samplePartThreads(JSON.parse(remapped) as BoardData);
    const pullRequests = samplePullRequests(sampleActivityFrom(JSON.parse(remapped) as BoardData, Date.now()));
    const dir = boardDataDir();
    const repos = sampleRepositories(tracker, dir);
    const records = await openWorkRecords(join(dir, 'work-records.db'));
    const delivery = sampleDelivery(records);
    const runtimeBatch = sampleRuntimeBatch(records);
    const shapingRuntime = sampleShapingRuntime(records);
    const growingConcept = sampleGrowingConcept(records);
    const approval = sampleApproval(records);
    const sources = new Map(repos().map(({ repo }) => [repo, fakeItemSource(tracker, repo)]));
    const items = mergeSources(sources, new Map([...sources.values()].map((source) => [source, 'issues' as const])));
    const vocabulary = sampleVocabulary(tracker);
    let tickets: Item[] = [];
    const reviewControls = sampleReviewControls(records);
    const failedOutcome = sampleOutcome(records);
    const verification = sampleVerification(
        records,
        () => tickets,
        () => reread(),
    );
    const reread = () => {
        const configs = repos();
        const projected = recordItems(
            records,
            tickets,
            configs.map((r) => r.repo),
            [],
            new Set(),
            configs.flatMap((r) => (r.setup ? [r.setup] : [])),
        );

        // The fake tracker owns sample relationships; capture records supply stable IDs and local kinds.
        const byTicket = new Map(tickets.map((item) => [`${item.repo}#${item.number}`, item]));
        const shownIds = new Map(
            projected.flatMap((item) => {
                const ticket = byTicket.get(`${item.repo}#${item.number}`);

                return ticket ? [[ticket.id, item.id] as const] : [];
            }),
        );

        board.update({
            repos: configs,
            items: localPlanning.project(
                projected.map((item) => {
                    const ticket = byTicket.get(`${item.repo}#${item.number}`);

                    if (!ticket)
                        return runtimeBatch.project(
                            approval.project(reviewControls.project(growingConcept.project(delivery.project(item)))),
                        );

                    return verification.project(
                        partThreads.project(
                            pullRequests.project({
                                ...(item.recorded === false ? { ...ticket, recorded: false } : item),
                                parentId: ticket.parentId ? (shownIds.get(ticket.parentId) ?? ticket.parentId) : null,
                                parent: ticket.parent,
                                subIssues: ticket.subIssues,
                                tracker: ticket.tracker,
                                blockers: ticket.blockers,
                            }),
                        ),
                    );
                }),
            ),
        });
        board.push();
    };
    const refresh = async () => {
        items.invalidate();

        const read = await items.read();

        tickets = read.items;
        board.update({ itemSourceProblems: read.problems, error: null });
        reread();
    };
    const baseProvider = sampleProvider(tracker, refresh);
    let unlistedAzureId: string | undefined;
    const provider = {
        ...baseProvider,
        async readSpec(repo: string, number: number) {
            if (unlistedAzureId) {
                const record = records.read(unlistedAzureId);

                if (
                    sameRepo(record.repository, repo) &&
                    record.ticket?.toLowerCase() === `${repo}#${number}`.toLowerCase()
                )
                    return {
                        repository: record.repository,
                        number,
                        title: record.title,
                        body: records.initialContext(record.workId),
                        version: String(record.revision),
                        kind: record.kind === 'slice' ? 'issue' : record.kind,
                        editorWrite: true,
                        titleEditorWrite: true,
                    };
            }

            return baseProvider.readSpec!(repo, number);
        },
    };
    const adding = createCapture({
        board,
        items,
        records,
        repos,
        reread,
        provider,
        labels: tracker.labels,
        discoverOptions: (repo) =>
            discoverTicketOptions(repo, {
                ...vocabulary,
                azureOptions: async () => {
                    throw Error('Sample mode never calls Azure.');
                },
            }),
    });
    const commands = createItemCommands({
        board,
        items,
        records,
        reread,
        archive: () => [],
        offerModelChoices: () => board.snapshot().modelChoices,
        clearedFailuresFile: null,
        verificationDeps: verification.dependencies,
        shapingControlDeps: {
            send: async (command) => {
                if (command.type === 'run.interrupt') reviewControls.stop(command.threadId);

                return verification.dependencies.send!(command);
            },
            projection: async () => ({ runs: [{ id: 'sample-shaping-run', status: 'running' }] }),
        },
        briefApprovalDeps: {
            refresh: (id) => refreshSpecs(records, { provider, dir, workId: id }),
            sync: () => syncSpecs(records, { provider, dir }),
            identity: () => 'Sample user',
            send: verification.dependencies.send,
        },
        outcomeDeps: { send: verification.dependencies.send },
        readRoleProjection: async (id) => ({ thread: { id }, subagents: [], runs: [] }),
        releaseDeps: {
            send: verification.dependencies.send,
            readProjection: async (id) => ({ thread: { id }, runtimeRequests: [], turnItems: [], runs: [] }),
        },
        retroDeps: {
            identity: verification.dependencies.identity,
            capture: { provider, labels: tracker.labels },
        },
        kindTracker: (repo) => ({ labels: tracker.labels(repo), kinds: tracker.kinds(repo) }),
    });
    const details = createItemDetails(
        null,
        (item) => tickets.find((ticket) => ticket.repo === item.repo && ticket.number === item.number),
        {
            records,
            specSync: { provider, dir },
            setupOf: (repo) => repos().find((config) => config.repo === repo)?.setup,
            labelsOf: tracker.labels,
            kindsOf: tracker.kinds,
            readDetails: async (item) => (await tracker.read(item.repo, item.number))!.details,
            readComments: async () => ({ comments: [], olderCursor: null }),
            saveTicketDescription: async (item, { body }) => {
                try {
                    await tracker.edit(item.repo, item.number, { body });
                    await refresh();

                    return null;
                } catch (error) {
                    return { status: 502, error: (error as Error).message };
                }
            },
        },
    );

    board.update({
        ...sampleActivityFrom(JSON.parse(remapped) as BoardData, Date.now()),
        capture: { ...board.snapshot().capture!, enabled: true },
        // `BOARD_SAMPLE_FIRST_READ` holds the sample on an unsettled first read, to show the loading screen.
        firstRead: process.env.BOARD_SAMPLE_FIRST_READ
            ? JSON.parse(process.env.BOARD_SAMPLE_FIRST_READ)
            : SETTLED_FIRST_READ,
    });
    await refresh();

    return {
        commands,
        capture: adding,
        itemDetails: {
            ...details,
            async details(item: Item) {
                const local = localPlanning.details(item);

                if (local) return local;

                const read = await details.details(item);
                const record = recordDetails(records, item.id);

                // Frozen local evidence needs no tracker or Spec synchronisation.
                return record?.runSettings?.length && !('error' in read) ? { ...read, record } : read;
            },
        },
        showLabelChange(item: Item, { label, action }: LabelChange) {
            tickets = tickets.map((ticket) => {
                if (ticket.repo !== item.repo || ticket.number !== item.number) return ticket;

                const labels = ticket.labels.filter((name) => !sameLabel(name, label));

                return { ...ticket, labels: action === 'add' ? [...labels, label] : labels };
            });
            reread();
        },
        showTicketType(item: Item, type: string) {
            tickets = tickets.map((ticket) =>
                ticket.repo === item.repo && ticket.number === item.number ? { ...ticket, issueType: type } : ticket,
            );
            reread();
        },
        readSoon: () => {
            void refresh().catch((error: unknown) => {
                board.update({ error: (error as Error).message });
                board.push();
            });
        },
        async changeRepositoryLabels(input: Record<string, unknown>) {
            if (!repos().some((repo) => repo.repo === input.repo))
                return { status: 403, error: 'Choose a fake sample Project.' };

            return changeRepositoryLabels(input, dir, {
                labels: tracker.labels(input.repo as string),
                capabilities: trackerCapabilities(input.repo as string),
            });
        },
        async changeRepositorySettings(input: Record<string, unknown>) {
            if (
                !repos().some((repo) => repo.repo === input.repo) ||
                !['vocabulary', 'discover-vocabulary'].includes(String(input.change))
            )
                return { status: 403, error: 'Sample mode changes only fake kind mappings.' };

            return changeRepositorySettings(
                input,
                dir,
                vocabulary,
                async (repo, name) => (await tracker.labels(repo).create({ name })).name,
            );
        },
        sampleControl: async (input: Record<string, unknown>) => {
            if (input.action === 'failed-outcome') {
                const workId = failedOutcome(repos()[0]!.repo);

                reread();

                return { status: 200, body: { workId, error: null } };
            }

            if (input.action === 'shaping-runtime') {
                const ids = shapingRuntime(repos()[0]!.repo);

                reread();

                return { status: 200, body: { ...ids, error: null } };
            }

            if (input.action === 'runtime-batch') {
                const ids = runtimeBatch.seed(repos()[0]!.repo);

                reread();

                return { status: 200, body: { ...ids, error: null } };
            }

            if (input.action === 'growing-concept') {
                const workId = growingConcept.seed(repos().map((repo) => repo.repo));

                reread();

                return { status: 200, body: { workId, error: null } };
            }

            if (input.action === 'review-controls') {
                const ids = reviewControls.seed(repos()[0]!.repo, repos()[1]?.repo);

                reread();

                return { status: 200, body: { ...ids, error: null } };
            }

            if (input.action === 'delivery') {
                const workId = delivery.seed(repos()[0]!.repo);

                // Only the delivery fixture's two recorded factory builds reserve these slots.
                board.update({ buildLimit: { limit: 2, automatic: 2 } });

                reread();

                const manualWorkId =
                    input.change === 'manual-override'
                        ? delivery.manualOverride(repos()[0]!.repo, {
                              limit: 2,
                          })
                        : undefined;

                if (manualWorkId) reread();

                return { status: 200, body: { workId, ...(manualWorkId && { manualWorkId }), error: null } };
            }

            if (input.action === 'brief-approval') {
                const { workId } = await verification.control({ change: 'seed' });

                if (input.change === 'doubt-ready') {
                    const review = records.doubtPackage(workId);

                    records.recordDoubt(workId, review.packageDigest, 'Sample Doubt', 'Fake code reviewed; clean.');
                } else await sampleBriefApproval(records, workId, { provider, dir }, input.change !== 'doubt-pending');

                await refresh();

                return { status: 200, body: { workId, error: null } };
            }

            if (input.action === 'tool-approval') {
                try {
                    const workId = approval.control(repos()[0]!.repo, input.change);

                    reread();

                    return { status: 200, body: { workId, error: null } };
                } catch (error) {
                    return { status: 400, body: { error: (error as Error).message } };
                }
            }

            if (input.action === 'pr-loop') {
                const workIds = delivery.reviewLoop(repos()[0]!.repo);

                reread();

                return { status: 200, body: { workIds, error: null } };
            }

            if (input.action === 'unlisted-azure-ticket') {
                const repo = repos().find((r) => onAzure(r.repo) && r.repo.startsWith('lar-factory-sample/'))?.repo;

                if (!repo) return { status: 400, body: { error: 'No fake Azure DevOps sample repository.' } };

                unlistedAzureId ??= records.create({
                    repository: repo,
                    title: 'Sync offline field notes when the tablet reconnects',
                    kind: 'improvement',
                    status: 'Queued',
                    ticket: `${repo}#7402`,
                    context:
                        'Queue offline field notes on the tablet and send them once the connection returns. This Azure DevOps work item sits outside the team backlog read so reviewers can check its fallback link.',
                }).workId;

                reread();

                return { status: 200, body: { workId: unlistedAzureId, error: null } };
            }

            if (input.action === 'retro') return sampleRetro(records, repos, reread, input);

            if (input.action !== 'verification') return sampleControls(tracker, refresh)(input);

            try {
                return { status: 200, body: { ...(await verification.control(input)), error: null } };
            } catch (error) {
                return { status: 400, body: { error: (error as Error).message } };
            }
        },
        close: () => records.close(),
    };
}
