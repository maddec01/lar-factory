// The item dialog's footer actions: the one action the item's state asks for, with Open thread beside it, and
// Abandon and Move to List at its left. Stopped work the board can't restart asks to be resumed in T3, as its primary action.

import {
    approvedUnbuilt,
    canMoveStoppedShaping,
    canResumeShaping,
    canRetryBuild,
    currentBuildThread,
    itemActivityThread,
    needsAnswer,
    nextAction,
    shapingOwner,
    releaseRecoveryAvailable,
    openQuestionThread,
} from '@lar-factory/shared';
import type { BoardData, Item } from '@lar-factory/shared';
import type { ReactNode } from 'react';

import { useMovesItem } from './useMovesItem';
import {
    AbandonButton,
    BackToListButton,
    BackToQueueButton,
    NeedsYouChoices,
    OpenThread,
    PrAction,
    QueueButton,
    ReshapeButton,
    StartBuild,
    StartOrAfter,
    hasLiveThread,
    offersChoices,
    ResumeRelease,
    useShownStatus,
} from '@/features/items';
import type { ItemState } from '@/features/items';

/** A status's action: a thread it opens, the latest when `opens` names none, or another control. */
type StatusAction = { opens: string | undefined; label?: string; primary?: boolean } | { control: ReactNode };

const LATEST_THREAD: StatusAction = { opens: undefined };

const latestThread = (item: Item) => (Array.isArray(item.threads) ? item.threads[0]?.id : undefined);

/** The one thing the item's status asks of you. A Start leaves the latest thread to the Open thread beside it. */
function statusAction(item: Item, data: BoardData, { working, resume }: ItemState): StatusAction {
    if (item.setAside) return LATEST_THREAD;

    const linkedBeside = latestThread(item);

    if (releaseRecoveryAvailable(item, data.items) && !working && !openQuestionThread(item))
        return { control: <ResumeRelease item={item} data={data} /> };

    if (item.conceptBuild && ['Ready', 'In progress', 'Review'].includes(item.status)) return { control: null };

    // A Needs you notice's own answer, such as Start again for work whose thread is gone, is the footer's Main action.
    if (offersChoices(item, 'main')) return { control: <NeedsYouChoices item={item} data={data} side="main" /> };

    if (resume) return { opens: itemActivityThread(item)?.id, label: 'Resume in T3', primary: true };

    if (working) return { opens: currentBuildThread(item)?.id };

    const action = nextAction(item);

    if (action?.kind === 'thread') return { opens: action.threadId, label: action.label };

    if (action?.kind === 'pr')
        return {
            control: (
                <PrAction
                    item={item}
                    label={item.status === 'Verify' && item.verification?.required ? 'Open PR to test' : action.label}
                    primary
                />
            ),
        };

    switch (item.status) {
        case 'List':
            return { control: <QueueButton item={item} data={data} /> };
        case 'Queued':
            if (hasLiveThread(item)) return LATEST_THREAD;

            return {
                control: <StartOrAfter item={item} data={data} linkedBeside={linkedBeside} />,
            };
        case 'Ready':
            return hasLiveThread(item)
                ? LATEST_THREAD
                : { control: <StartBuild item={item} data={data} linkedBeside={linkedBeside} captionReason /> };
        case 'Shaping':
            return canResumeShaping(item)
                ? {
                      control: <StartOrAfter item={item} data={data} linkedBeside={linkedBeside} />,
                  }
                : LATEST_THREAD;
        case 'In progress':
            return canRetryBuild(item)
                ? { control: <StartBuild item={item} data={data} linkedBeside={linkedBeside} captionReason /> }
                : LATEST_THREAD;
        case 'Review':
            return LATEST_THREAD;
        default:
            return { control: null };
    }
}

/** The status's action, with Open thread on the latest thread beside it unless the action already opens that thread.
 *  Beside a brief's own approval, a thread T3 asks to approve it in is named Answer in T3, so one control approves. */
export function StatusActions({ item, data, approving = false }: { item: Item; data: BoardData; approving?: boolean }) {
    const shown = useShownStatus(item);

    const action = statusAction(item, data, shown);
    const latest = latestThread(item);
    const inherited = shapingOwner(item, data.items);
    const opensThread = 'opens' in action;
    const beside =
        item.threads === 'unavailable'
            ? !opensThread
            : (latest !== undefined || inherited !== undefined) &&
              !(opensThread && (action.opens ?? latest) === latest);

    return (
        <>
            {item.kind !== 'concept' && beside && <OpenThread item={item} data={data} />}
            {opensThread
                ? item.kind !== 'concept' && (
                      <OpenThread
                          item={item}
                          data={data}
                          threadId={action.opens}
                          label={approving && action.label === 'Approve brief' ? 'Answer in T3' : action.label}
                          primary={needsAnswer(item) || Boolean(action.primary)}
                      />
                  )
                : action.control}
        </>
    );
}

/** Abandon, then Move to List and Reshape, so Abandon keeps the footer's first slot whichever shows; a Start in flight,
 *  uncertain or done, or a thread at work on the item, takes them away, though a finished shaping thread leaves approved
 *  work its moves. */
export function MoveActions({ item, data }: { item: Item; data: BoardData }) {
    const moves = useMovesItem(item, data);

    if (!moves) return null;

    return (
        <>
            <AbandonButton item={item} data={data} />
            {canMoveStoppedShaping(item) && <BackToQueueButton item={item} data={data} />}
            {item.status !== 'List' && <BackToListButton item={item} data={data} />}
            {approvedUnbuilt(item) && <ReshapeButton item={item} data={data} />}
        </>
    );
}
