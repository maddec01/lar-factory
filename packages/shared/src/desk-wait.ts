import { reconcileWaitItems } from './group-reconciliation.ts';
import type { Item } from './item-domain.ts';
import { nextAction } from './item-next-action.ts';
import { deliveryPrStatus } from './presentation.ts';
import { pendingBriefBatch, questionOwnerParent, questionThreadAction } from './question-thread.ts';
import { releaseContinuationReady, supersededReleaseQuestion } from './release-continuation.ts';
import { dueUserReleaseStep, outcomeNeedsUser } from './release-plan.ts';
import { retroWaits } from './retro.ts';
import {
    canResumeShaping,
    canRetryBuild,
    isLiveThread,
    openQuestionThread,
    stoppedRunThread,
} from './thread-domain.ts';

/** Closure alone is insufficient: evidence must be available for the user to inspect and accept. */
export const dependencyProofs = (item: Item) =>
    item.status === 'Done' || item.setAside
        ? []
        : (item.blockers ?? []).flatMap((blocker) => {
              const d = blocker.dependency;

              return d &&
                  !d.met &&
                  d.proofState === 'submitted' &&
                  d.evidence.trim() &&
                  ((!d.ticket && !d.named.length) || ['closed', 'merged'].includes(d.observation?.kind ?? ''))
                  ? [d]
                  : [];
          });

/** Saved group checklist items that need a thread, while no thread owns the group. */
export const reconcileGroupWaits = (item: Item, all: readonly Item[] = []): boolean =>
    !item.parentId &&
    !item.setAside &&
    reconcileWaitItems(item.reconciliation).length > 0 &&
    ![item, ...all.filter((part) => part.parentId === item.id)].some(
        (owner) =>
            Array.isArray(owner.threads) &&
            owner.threads.some((thread) => thread.observedAt || isLiveThread(thread) || thread.hasRunningChildren),
    );

/** Whether a wait or its action asks the user to approve the item's own brief. */
export const asksBriefApproval = (label: string | undefined): boolean =>
    label === 'Approve brief' || label === 'Approve as is';

/** The desk names the human wait independently of the recorded workflow stage. */
export function deskWait(item: Item, unavailable = false, all: readonly Item[] = []) {
    // A completed build can keep an optional pick, even if its last thread or gate still carries an old wait.
    if (item.status === 'Done' && retroWaits(item.retro))
        return { label: 'Choose follow-ups', action: { kind: 'details' as const, label: 'Choose follow-ups' } };

    if (item.ticketEditHeld)
        return { label: 'Ticket edit', action: { kind: 'details' as const, label: 'Review ticket edit' } };

    if (dependencyProofs(item).length)
        return {
            label: 'Accept dependency proof',
            action: { kind: 'details' as const, label: 'Accept dependency proof' },
        };

    if (outcomeNeedsUser(item, all) && item.releasePlan?.outcomeCheck.result === 'failed') {
        const fix = item.outcomeCheck?.run?.fixProposal;

        if (fix?.sent)
            return {
                label: `Outcome failed: ${item.releasePlan.outcomeCheck.what}`,
                action: { kind: 'thread' as const, threadId: fix.threadId, label: 'Resume fix proposal in T3' },
            };

        return {
            label: `Outcome failed: ${item.releasePlan.outcomeCheck.what}`,
            action: { kind: 'details' as const, label: 'Propose fix part' },
        };
    }

    if (outcomeNeedsUser(item, all))
        return { label: 'Outcome check', action: { kind: 'details' as const, label: 'Record Outcome' } };

    if (pendingBriefBatch(item, all).length)
        return { label: 'Approve briefs', action: { kind: 'details' as const, label: 'Approve briefs' } };

    const parent = all.find((candidate) => candidate.id === item.parentId);
    const inBatch = parent && pendingBriefBatch(parent, all).some((part) => part.id === item.id);

    if (item.briefApproval && !inBatch) {
        const label = item.approveAsIs ? 'Approve as is' : 'Approve brief';

        return { label, action: { kind: 'details' as const, label } };
    }

    if (dueUserReleaseStep(item, all))
        return { label: 'Release step', action: { kind: 'details' as const, label: 'Mark release step done' } };

    const concept = unavailable ? undefined : questionOwnerParent(item, all);
    const question = unavailable ? undefined : (openQuestionThread(item) ?? (concept && openQuestionThread(concept)));
    const request = question?.pendingRequest;
    const stopped = !unavailable && stoppedRunThread(item);

    if (question)
        return {
            label:
                request?.kind === 'brief-approval'
                    ? 'Approve brief'
                    : request?.kind === 'tool-approval'
                      ? 'Approval in T3'
                      : 'Question',
            action: questionThreadAction(question),
        };

    if (releaseContinuationReady(item, all))
        return { label: 'Release', action: { kind: 'details' as const, label: 'Resume release' } };

    if (stopped)
        return {
            label: 'Run stopped',
            action: canRetryBuild(item)
                ? { kind: 'retry-build' as const, label: 'Retry start' }
                : canResumeShaping(item)
                  ? { kind: 'resume-shaping' as const, label: 'Resume shaping' }
                  : { kind: 'thread' as const, label: 'Resume in T3', threadId: stopped.id },
        };

    if (item.needsYou?.offers.includes('start-again'))
        return {
            label: item.needsYou.deletedThread ? 'Thread deleted' : 'Start failed',
            action: { kind: 'start-again' as const, label: 'Start again' },
        };

    const pr = item.linkedPrs?.[0];

    if (item.needsYou)
        return { label: 'Decision needed', action: { kind: 'details' as const, label: 'Review notice' } };

    const delivery = deliveryPrStatus(item, unavailable);

    if (
        item.verification?.prReview &&
        pr?.state === 'open' &&
        (!delivery ||
            delivery.running ||
            (!delivery.feedback &&
                !delivery.handback &&
                (pr.mergeState === 'conflicts' || pr.review?.required !== 'green')))
    ) {
        return { label: delivery?.label ?? 'Working on PR', action: undefined };
    }

    if (delivery?.feedback)
        return {
            label: delivery.label,
            action: { kind: 'pr-feedback' as const, label: 'Address it' },
        };

    if (delivery)
        return {
            label: delivery.handback ? `Review PR #${pr!.number}` : delivery.label,
            action: { kind: 'pr' as const, label: 'Review PR' },
        };

    if (item.status === 'Verify' && (!pr || pr.state === 'open'))
        return { label: 'Review PR', action: { kind: 'pr' as const, label: 'Review PR' } };

    if (retroWaits(item.retro))
        return { label: 'Choose follow-ups', action: { kind: 'details' as const, label: 'Choose follow-ups' } };

    if (item.status === 'Ready to merge' && (!pr || pr.state === 'open'))
        return { label: 'Review PR', action: { kind: 'pr' as const, label: 'Review PR' } };

    return {
        label:
            item.status === 'Needs you' ||
            (Array.isArray(item.threads) && item.threads.some((thread) => thread.childNeedsYou && !thread.observedAt))
                ? 'Question'
                : 'Needs you',
        action: nextAction(item),
    };
}

/** The requests to approve an initial or continuing build's brief, which say nothing the approval action doesn't. */
export const BRIEF_APPROVAL_REASON = {
    initial: 'Review the complete brief before it becomes Ready.',
    build: 'Review and approve the current product content before Build continues.',
} as const;

/** Whether all the item's notice says is the generic request to approve its brief. */
export const asksOnlyBriefApproval = (item: Item): boolean =>
    !!item.briefApproval &&
    Object.values<string>(BRIEF_APPROVAL_REASON).includes(item.needsYou?.reason ?? item.briefApproval.reason);

/** A gate's full brief belongs in the Brief section and T3, not a flattened wait notice. */
export function questionWaitReason(item: Item): string {
    if (Array.isArray(item.threads) && item.threads.some((thread) => supersededReleaseQuestion(item, thread)))
        return 'The duplicate T3 approval question is superseded by the board release step. Continue through the board.';

    if (item.briefApproval) return item.briefApproval.reason;

    const thread = openQuestionThread(item);

    return thread?.pendingRequest?.kind === 'brief-approval'
        ? 'Review the brief below, then approve it or request changes in T3.'
        : thread?.questionSummary || 'Its thread is waiting for your answer or decision.';
}
