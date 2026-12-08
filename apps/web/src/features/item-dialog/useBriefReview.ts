// The item dialog's brief review: which briefs wait for approval, the approval request the dialog shows, and the
// feedback being written. The dialog holds it, so the body, the dock and the footer share one review and unsent feedback
// outlives a new review or a changed set of briefs.

import { isGroupParent } from '@lar-factory/shared';
import type { Item, RecordDetails } from '@lar-factory/shared';
import { useEffect, useEffectEvent, useRef, useState } from 'react';

import { postAction, receive } from '@/services/board/board.service';
import { forgetItemDetails } from '@/services/items/items.hooks';

/** The longest change request the server takes. */
const MAX_NOTE = 10_000;

export interface ShownBriefText {
    workId: string;
    title: string;
    brief: string;
    previousBrief?: string;
    approvalDigest: string;
}

interface Approval {
    requestId: string;
    digest: string;
    briefs: ShownBriefText[];
}

/** The briefs one approval covers: a group's parts, or the item's own. `asIs` approves an approved item's changed Spec
 *  with no new Doubt review; Reshape in the footer stands in for Request changes. */
interface BriefTarget {
    itemId: string;
    workIds?: string[];
    asIs: boolean;
}

/** A group's parts whose briefs wait: build work, not decisions, that hasn't passed and isn't sent back. */
export const pendingBriefs = (item: Item, items: readonly Item[]): Item[] =>
    isGroupParent(item)
        ? items.filter(
              (part) =>
                  part.parentId === item.id &&
                  !part.setAside &&
                  part.passingBrief === false &&
                  !part.briefChangesRequested &&
                  !['concept', 'decision', 'slice'].includes(part.kind) &&
                  part.status !== 'Done',
          )
        : [];

/** The item, or the waiting part, whose brief is still under review. */
export const briefUnderReview = (item: Item, items: readonly Item[]): Item | undefined =>
    item.status === 'Done'
        ? undefined
        : item.briefReviewing
          ? item
          : pendingBriefs(item, items).find((part) => part.briefReviewing);

/** What the dialog asks the user to approve, if anything. */
function briefTarget(item: Item, items: readonly Item[], record: RecordDetails | undefined): BriefTarget | null {
    if (!record || item.setAside) return null;

    if (item.approveAsIs) return { itemId: item.id, asIs: true };

    if (briefUnderReview(item, items)) return null;

    const parts = pendingBriefs(item, items)
        .map((part) => part.id)
        .toSorted();

    if (parts.length) return { itemId: parts[0]!, workIds: parts, asIs: false };

    return !isGroupParent(item) &&
        record.bodyKind === 'brief' &&
        record.body &&
        !item.briefChangesRequested &&
        item.passingBrief === false &&
        item.status !== 'Done'
        ? { itemId: item.id, asIs: false }
        : null;
}

/** The footer's approval button for what the dialog asks the user to approve. */
export const approvalAction = ({ asIs, workIds = [] }: BriefTarget): string =>
    asIs ? 'Approve as is' : workIds.length > 1 ? 'Approve briefs' : 'Approve brief';

export function useBriefReview(
    item: Item,
    items: readonly Item[],
    record: RecordDetails | undefined,
    refresh: () => Promise<unknown>,
) {
    const target = briefTarget(item, items, record);
    const ids = target && (target.workIds ?? [target.itemId]);
    const members = ids?.join(' ');
    // A new review of the same briefs needs a new approval request too.
    const key =
        target &&
        ids &&
        JSON.stringify([
            target.asIs,
            ids.map((id) => [id, (id === item.id ? item : items.find((i) => i.id === id))?.briefApproval?.digest]),
        ]);
    const [loaded, setLoaded] = useState<{ key: string; members: string; approval: Approval } | null>(null);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [composing, setComposing] = useState(false);
    const [note, setNote] = useState('');
    const [sending, setSending] = useState<'approval' | 'changes' | null>(null);
    const [reinspecting, setReinspecting] = useState<'approval' | 'changes' | null>(null);
    const [spent, setSpent] = useState<string | null>(null);
    const [error, setError] = useState<{ message: string; members?: string } | null>(null);
    // Only the latest request's response is shown, so a superseded one never replaces the request ID and digest.
    const latest = useRef(0);

    async function inspect() {
        const request = ++latest.current;

        setLoadError(null);

        setLoading(!!target);

        if (!target || !key || !members) {
            setReinspecting(null);
            setSpent(null);

            return setLoaded(null);
        }

        const result = await postAction<{ approval: Approval }>(
            target.asIs ? '/api/inspect-approve-as-is' : '/api/inspect-brief',
            { itemId: target.itemId, ...(target.workIds && { workIds: target.workIds }) },
        );

        if (request !== latest.current) return;

        receive(result);
        setLoading(false);
        setReinspecting(null);

        if (result.approval) setSpent(null);

        setLoadError(result.error);
        setLoaded(result.approval ? { key, members, approval: result.approval } : null);
    }

    // StrictMode starts an effect twice, and one request answers for both.
    const opened = useRef<string | null>(null);
    const inspectOpened = useEffectEvent(() => {
        if (opened.current === key) return;

        opened.current = key;
        // What failed for other briefs says nothing of these; unsent text keeps its error through a new review.
        setError((shown) =>
            shown?.members === undefined || shown.members === members || (!members && composing) ? shown : null,
        );
        void inspect();
    });

    useEffect(() => {
        // oxlint-disable-next-line react/set-state-in-effect -- another set of briefs clears the last approval as its request starts
        inspectOpened();
    }, [key]);

    /** A rejected request ID or digest is spent, so a rejection fetches a new approval request with the current brief. */
    const inspectCurrent = useEffectEvent(() => {
        // The rejection's own board may have changed the briefs; its error stays with those it left.
        setError((shown) => shown && { ...shown, members: members ?? '' });
        void inspect();
    });
    const [rejections, setRejections] = useState(0);

    useEffect(() => {
        // oxlint-disable-next-line react/set-state-in-effect -- a rejection reloads the brief as it is now
        if (rejections) inspectCurrent();
    }, [rejections]);

    const approval = loaded && loaded.members === members ? loaded.approval : undefined;
    const busy = sending ?? reinspecting;
    const held = Boolean(busy || spent !== null);
    const ready = !!approval && loaded?.key === key && !loading && !held;
    const text = note.trim();
    const over = text.length - MAX_NOTE;

    const send = async (kind: 'approval' | 'changes') => {
        if (!approval || !target || !ids || !ready) return;

        setSending(kind);
        setError(null);

        const result = await postAction(
            kind === 'changes'
                ? '/api/request-brief-changes'
                : target.asIs
                  ? '/api/approve-as-is'
                  : '/api/approve-brief',
            {
                itemId: target.itemId,
                requestId: approval.requestId,
                digest: approval.digest,
                ...(kind === 'changes' && { note: text }),
            },
        );

        // Spent either way: the actions stay held until a new request loads or the refresh replaces the record.
        setSpent(approval.requestId);
        setSending(null);
        setError(result.error ? { message: result.error } : null);

        if (result.error) {
            setReinspecting(kind);
            receive(result);

            return setRejections((n) => n + 1);
        }

        setComposing(false);
        setNote('');
        receive(result);
        for (const id of ids) forgetItemDetails(id);
        await refresh();
    };

    return {
        target,
        /** The work whose briefs the approval covers. */
        ids,
        approval,
        ready,
        loadError,
        error: error?.message ?? null,
        /** The editor is open; it stays open through a new review, with sending disabled. Approve as is takes no changes. */
        composing: composing && !target?.asIs,
        note,
        /** How far the text runs past the limit. */
        over,
        dirty: text !== '',
        sending,
        busy,
        held,
        sendable: ready && !target?.asIs && text !== '' && over <= 0,
        retry: () => void inspect(),
        compose: () => setComposing(true),
        cancel: () => {
            setComposing(false);
            setError(null);
        },
        setNote: (next: string) => {
            // The editor also reports its text as it opens; only an edit answers the last error.
            if (next !== note) setError(null);

            setNote(next);
        },
        approve: () => void send('approval'),
        requestChanges: () => void send('changes'),
    };
}

export type BriefReview = ReturnType<typeof useBriefReview>;
