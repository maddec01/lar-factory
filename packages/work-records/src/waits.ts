import { explicitReferences } from './contract-declarations.ts';
import { WorkRecordError } from './database.ts';
import type { WorkRecord, WorkRecords } from './work-records.ts';

export type WaitNode = Pick<WorkRecord, 'workId' | 'title' | 'kind' | 'parentId' | 'setAside'>;

/** What the direction of a wait is read from, read only as far as a question reaches. */
export interface WaitSource {
    nodes(): WaitNode[];
    /** The saved text. */
    body(workId: string, body: 'brief' | 'decision' | 'map'): string;
    blockerIds(workId: string): string[];
}

const invalid = (message: string): never => {
    throw new WorkRecordError('invalid', message);
};

/** Legacy free prose must first be normalized by its owner; never guess edges from semantic prose. */
export function declaredBlockers(brief: string): string[] | null {
    const lines = [...brief.matchAll(/^\s*(?:-\s*)?Blocked by:\s*(.*)$/gim)];

    if (!lines.length) return null;

    if (lines.length !== 1) invalid('Use one Blocked by declaration per brief.');

    const value = lines[0]![1]!.trim();

    if (/^none\.?$/i.test(value)) return [];

    const ids = [...value.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);

    if (!ids.length || value.replace(/`[^`]+`/g, '').replace(/[,\s]/g, ''))
        invalid('Blocked by must list backtick work IDs or none.');

    if (new Set(ids).size !== ids.length) invalid('Duplicate declared blocker.');

    return ids.sort();
}

/** The map's Blocker: lines; one that isn't in the declared form has no edge. */
export function mapBlockerLines(map: string): ({ workId: string; blockerId?: string | undefined } | null)[] {
    return map
        .split('\n')
        .filter((line) => /^\s*(?:-\s*)?Blocker:/i.test(line))
        .map((line) => {
            const match = /^\s*(?:-\s*)?Blocker:\s*`([^`]+)`\s*<-\s*(?:`([^`]+)`|(none))\s*$/i.exec(line);

            return match ? { workId: match[1]!, blockerId: match[2] } : null;
        });
}

/** Briefs in `workId`'s way that can't be parsed declare no wait; their own sync reports them. */
function declared(brief: string): string[] {
    try {
        return declaredBlockers(brief) ?? [];
    } catch {
        return [];
    }
}

/**
 * Answers whether `from` waits on `to`, directly or through other work: by a saved blocker, or by one only declared
 * through Blocked by, Consumes, Parent contract or the map's Blocker. Text citations and contract names, which this
 * direction qualifies, are no wait by themselves.
 */
export function waitDirection(source: WaitSource): (from: string, to: string) => boolean {
    let nodes: Map<string, WaitNode> | undefined;
    const mapLines = new Map<string, ReturnType<typeof mapBlockerLines>>();
    const known = new Map<string, string[]>();

    const next = (id: string): string[] => {
        const prior = known.get(id);

        if (prior) return prior;

        nodes ??= new Map(source.nodes().map((node) => [node.workId, node]));

        const all = [...nodes.values()];
        const node = nodes.get(id);
        const edges = new Set(source.blockerIds(id));

        if (node && !node.setAside) {
            const brief = source.body(id, node.kind === 'decision' ? 'decision' : 'brief');

            for (const ref of declared(brief)) {
                const matches = all.filter((candidate) => candidate.workId === ref || candidate.title === ref);

                if (matches.length === 1) edges.add(matches[0]!.workId);
            }

            if (node.kind === 'build')
                for (const ref of explicitReferences(
                    brief,
                    all.filter(
                        (candidate) => candidate.workId !== id && candidate.kind === 'build' && !candidate.setAside,
                    ),
                ))
                    edges.add(ref);

            let root = node;

            while (root.parentId && nodes.has(root.parentId)) root = nodes.get(root.parentId)!;

            let lines = mapLines.get(root.workId);

            if (!lines) {
                lines = mapBlockerLines(source.body(root.workId, 'map'));
                mapLines.set(root.workId, lines);
            }

            for (const line of lines) if (line?.workId === id && line.blockerId) edges.add(line.blockerId);
        }

        known.set(id, [...edges]);

        return [...edges];
    };

    return (from, to) => {
        const queue = [from],
            seen = new Set<string>();

        for (const id of queue) {
            if (seen.has(id)) continue;

            seen.add(id);
            for (const blocker of next(id)) {
                if (blocker === to) return true;

                queue.push(blocker);
            }
        }

        return false;
    };
}

export const recordWaits = (records: WorkRecords) =>
    waitDirection({
        nodes: () => records.list({}),
        // records.body would project the map's Parts, which reads every part's gate.
        body: (workId, body) =>
            (body === 'map' ? records.mapHistory(workId).at(-1)?.text : records.body(workId, body)) ?? '',
        blockerIds: (workId) => records.blockers(workId).map((blocker) => blocker.workId),
    });
