import { contractDeclarations, names, noOrdering, unordered } from './contract-declarations.ts';
import { cites } from './review-dependencies.ts';
import { recordWaits } from './waits.ts';
import type { WorkRecord, WorkRecords } from './work-records.ts';

/** Only delivery sections and declared references participate; history and incidental prose do not. */
function deliveryText(brief: string): string {
    let include = false;

    return brief
        .split('\n')
        .filter((line) => {
            if (/^##\s/.test(line))
                include = /^##\s+(What|Done when|Scope|Notes(?: for the builder)?|Contracts)\s*$/i.test(line);

            return include && !/^\s*(?:-\s*)?(Blocked by|No ordering needed):/i.test(line);
        })
        .join('\n');
}

type Candidate = { workId: string; title: string; brief: string };
/** A Consumes or Parent contract declaration stands whatever the direction; a shared contract or citation doesn't. */
type ContractMatch = { workId: string; title: string; explicit: boolean; causes: string[] };

/** Each candidate the brief depends on as a contract producer, with what in the brief says so. */
function contractMatches(brief: string, candidates: Candidate[], ordering = true): ContractMatch[] {
    const text = deliveryText(brief);
    const consumed = (['Consumes', 'Parent contract'] as const).flatMap((field) =>
        contractDeclarations(brief, field).map((ref) => ({ field, ref })),
    );
    const contracts = contractDeclarations(brief, 'Contracts').filter(
        (name) => !contractDeclarations(brief, 'Produces').includes(name) && (!ordering || !noOrdering(brief, name)),
    );

    return candidates
        .filter((candidate) => !ordering || !unordered(brief, candidate))
        .flatMap((candidate) => {
            const outputs = contractDeclarations(candidate.brief, 'Produces');
            const declarations = consumed
                .filter(({ ref }) => names(ref, candidate))
                .map(({ field }) => `its ${field} line`);
            const causes = [
                ...declarations,
                ...contracts.filter((name) => outputs.includes(name)).map((name) => `contract ${name}`),
            ];

            if (!causes.length && cites(text, candidate.workId, candidate.title))
                causes.push('a reference in its brief');

            return causes.length
                ? [{ workId: candidate.workId, title: candidate.title, explicit: declarations.length > 0, causes }]
                : [];
        });
}

export function contractReferences(brief: string, candidates: Candidate[], ordering = true): string[] {
    return [...new Set(contractMatches(brief, candidates, ordering).map((match) => match.workId))].sort();
}

/** The references left once a match with work that waits on `workId` is dropped, unless declared explicitly. */
export function upstreamReferences(
    workId: string,
    brief: string,
    candidates: Candidate[],
    waits: (from: string, to: string) => boolean,
): string[] {
    return contractMatches(brief, candidates, false)
        .filter((match) => match.explicit || !waits(match.workId, workId))
        .map((match) => match.workId);
}

export function groupContractReferences(records: WorkRecords, members: WorkRecord[]) {
    const candidates = records
        .list({})
        .filter((r) => !r.setAside && r.kind === 'build')
        .map((r) => ({ workId: r.workId, title: r.title, brief: records.body(r.workId, 'brief') ?? '' }));
    const waits = recordWaits(records);
    const references = new Map<string, string[]>();
    const matches = new Map<string, ContractMatch[]>();
    const unresolved: { workId: string; reference: string; candidates: string[] }[] = [];
    const mapped = mapContractReferences(records, records.mapHistory(members[0]!.workId).at(-1)?.text ?? '');

    for (const r of members.filter((r) => r.kind === 'build' && !r.setAside)) {
        const brief = records.body(r.workId, 'brief') ?? '';
        const others = candidates.filter((c) => c.workId !== r.workId);
        const found = contractMatches(brief, others);

        for (const ref of mapped.get(r.workId) ?? [])
            if (!found.some((match) => match.workId === ref))
                found.push({
                    workId: ref,
                    title: candidates.find((c) => c.workId === ref)!.title,
                    explicit: false,
                    causes: ["a reference in the map's Parts entry"],
                });

        const kept = found.filter((match) => match.explicit || !waits(match.workId, r.workId));

        matches.set(r.workId, kept);
        references.set(r.workId, kept.map((match) => match.workId).sort());
        for (const ref of contractDeclarations(brief, 'Consumes')) {
            if (noOrdering(brief, ref)) continue;

            const named = others.filter((c) => names(ref, c));

            if (named.length !== 1)
                unresolved.push({ workId: r.workId, reference: ref, candidates: named.map((c) => c.workId) });
        }
    }

    return { references, matches, unresolved, waits };
}

/** What keeps `work`'s contracts from starting it, with the change that clears each; null when they allow it. `members` starts with the group's root. */
export function contractRefusal(records: WorkRecords, work: WorkRecord, members: WorkRecord[]): string | null {
    const { matches, unresolved, waits } = groupContractReferences(records, members);
    const missing = (matches.get(work.workId) ?? []).filter(
        (match) => !blockerPath(records, work.workId, match.workId),
    );
    const waiting = (match: ContractMatch) => match.explicit && waits(match.workId, work.workId);
    const listed = (found: ContractMatch[]) =>
        found.map(({ workId, title, causes }) => `"${title}" (${workId}) for ${causes.join(' and ')}`).join('; ');
    const unsynced = missing.filter((match) => !waiting(match));
    const circular = missing.filter(waiting);
    const reasons = [
        ...unresolved
            .filter((ref) => ref.workId === work.workId)
            .map(({ reference, candidates }) =>
                candidates.length
                    ? `consumes "${reference}", which names more than one active build (${candidates.join(', ')}). Put the producer's work ID in that Consumes line, in backticks.`
                    : `consumes "${reference}", which names no active build. Put the producer's work ID in that Consumes line, in backticks, or add a "No ordering needed:" line to this item's brief with that reference in backticks, then a colon and a reason.`,
            ),
        ...(unsynced.length
            ? [
                  `needs ${listed(unsynced)}, with no blocker between them. Run lar-work sync-blockers ${members[0]!.workId} --file F, where F is a JSON file of the group's revisions, or add a "No ordering needed:" line to this item's brief for each producer, with its work ID in backticks, then a colon and a reason.`,
              ]
            : []),
        ...(circular.length
            ? [
                  `needs ${listed(circular)}, but the producer waits on this item. Remove that Consumes or Parent contract line from this item's brief, or remove the producer's wait.`,
              ]
            : []),
    ];

    return reasons.length
        ? reasons.map((reason, index) => `${index ? 'It also' : `"${work.title}"`} ${reason}`).join(' ')
        : null;
}

/** Parts entries identify the consuming record, never a global free-prose relationship guess. */
export function mapContractReferences(records: WorkRecords, map: string): Map<string, string[]> {
    const references = new Map<string, string[]>();
    const candidates = records.list({}).filter((r) => !r.setAside && r.kind === 'build');
    const section = /^##\s+Parts\s*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/im.exec(map)?.[1] ?? '';

    for (const entry of section.split(/\n(?=\s*[-*]\s)/)) {
        const owner = /^\s*[-*]\s+\[build:\s*([^\]]+)\]/.exec(entry)?.[1];

        if (!owner || !candidates.some((c) => c.workId === owner)) continue;

        const brief = records.body(owner, 'brief') ?? '';

        references.set(
            owner,
            candidates
                .filter(
                    (candidate) =>
                        candidate.workId !== owner &&
                        cites(entry, candidate.workId, candidate.title) &&
                        !noOrdering(brief, candidate.workId) &&
                        !noOrdering(brief, candidate.title),
                )
                .map((c) => c.workId)
                .sort(),
        );
    }

    return references;
}

export function blockerPath(records: WorkRecords, from: string, to: string): boolean {
    const queue = [from],
        seen = new Set<string>();

    for (const id of queue) {
        if (seen.has(id)) continue;

        seen.add(id);
        for (const b of records.blockers(id)) {
            if (b.workId === to) return true;

            queue.push(b.workId);
        }
    }

    return false;
}

/**
 * Whether Approve as is may accept the work's changed brief: Ready or Queued with no build phase, branch or PR, still
 * within its confirmed scope and cited as a contract producer by no build that isn't set aside, which keeps ADR 0001's
 * fresh Doubt. The board offers it and its save checks it again.
 */
export function approvableAsIs(records: WorkRecords, workId: string): boolean {
    const work = records.read(workId);

    return (
        ['Ready', 'Queued'].includes(work.status) &&
        !work.buildBranch &&
        !work.buildPhase &&
        !work.pullRequest &&
        (!records.confirmedScope(workId) || records.briefScopeCheck(workId).ok) &&
        !citedAsProducer(records, workId)
    );
}

/** Whether a build that isn't set aside cites `workId` as a contract producer, so a change to it needs fresh Doubt. */
function citedAsProducer(records: WorkRecords, workId: string): boolean {
    const producer = [{ workId, title: records.read(workId).title, brief: records.body(workId, 'brief') ?? '' }];

    return records
        .list({})
        .some(
            (r) =>
                !r.setAside &&
                r.kind === 'build' &&
                r.workId !== workId &&
                contractReferences(records.body(r.workId, 'brief') ?? '', producer).length > 0,
        );
}
