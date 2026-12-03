// Approving a brief in the item dialog: the briefs in the body, the feedback editor above the footer, and the review's
// actions in the footer.

import { briefProse } from '@lar-factory/shared';
import { Alert, Button, Inline, MarkdownEditor, RichText, Stack, Text } from '@lar-works/design-system';
import { memo, useEffect, useRef, type ReactNode } from 'react';

import { BriefRevision } from './BriefRevision';
import type { BriefReview, ShownBriefText } from './useBriefReview';
import { MarkdownDiagrams } from '@/shared/diagrams/MarkdownDiagrams';
import { BriefApprovalDetails, BriefBlock, buttonKind, EditorDock, ItemDialogNotices, SectionHeader } from '@/ui/board';

/** One displayed brief, memoized so writing feedback never parses its Markdown again. */
const ShownBrief = memo(function ShownBrief({ brief, titled }: { brief: ShownBriefText; titled: boolean }) {
    const text = briefProse(brief.brief);
    const changes = brief.previousBrief && (
        <>
            <BriefRevision before={brief.previousBrief} after={brief.brief} />
            <Text>Complete proposed brief</Text>
        </>
    );

    if (!titled)
        return (
            <Stack space="tight">
                {changes}
                <MarkdownDiagrams text={text} />
            </Stack>
        );

    return (
        <BriefBlock title={brief.title}>
            {changes}
            <RichText text={text} format="markdown" />
        </BriefBlock>
    );
});

/**
 * The briefs the approval request returned, which its request ID and digest cover, so one click approves the displayed
 * text. A group shows each part's brief under its title; a single item shows its brief in place of the record body,
 * given as `body` for while the request loads or after it fails.
 */
export function BriefsToApprove({ review, body }: { review: BriefReview; body?: ReactNode }) {
    const { approval, loadError, target } = review;

    return (
        <Stack space={target?.workIds ? 'section' : 'tight'}>
            {target?.asIs && (
                <Text variant="caption" tone="muted">
                    The Spec changed after approval. Approve as is accepts it without a new Doubt review.
                </Text>
            )}
            {approval
                ? approval.briefs.map((brief) => (
                      <ShownBrief key={brief.workId} brief={brief} titled={!!target?.workIds} />
                  ))
                : body}
            {approval ? (
                <BriefApprovalDetails briefs={approval.briefs} digest={approval.digest} />
            ) : (
                !loadError && (
                    <Text variant="caption" tone="muted" role="status">
                        Fetching the brief to approve.
                    </Text>
                )
            )}
        </Stack>
    );
}

/** What went wrong with the review, just above the footer's actions. */
export function BriefProblems({ review }: { review: BriefReview }) {
    const { error, loadError } = review;

    if (!error && !loadError) return null;

    return (
        <ItemDialogNotices>
            {error && <Alert tone="danger">{error}</Alert>}
            {loadError && (
                <Alert tone="danger">
                    <Stack space="tight">
                        <Text>{loadError}</Text>
                        <Inline wrap>
                            <Button {...buttonKind('other')} onClick={review.retry}>
                                Retry
                            </Button>
                        </Inline>
                    </Stack>
                </Alert>
            )}
        </ItemDialogNotices>
    );
}

/** The shared Markdown editor on the feedback: docked above the footer, or at the body's end in a short window. */
export function BriefChangesEditor({ review, docked }: { review: BriefReview; docked: boolean }) {
    const { note, over, sending, setNote, target } = review;

    return (
        <EditorDock docked={docked} tight={!!(review.error || review.loadError)} data-brief-changes>
            <SectionHeader heading="Request changes" />
            <MarkdownEditor
                label="Changes requested"
                placeholder={
                    (target?.workIds?.length ?? 0) > 1
                        ? 'What should change, and in which brief?'
                        : 'What should change?'
                }
                value={note}
                onChange={setNote}
                disabled={sending === 'changes'}
                autoFocus
                fill={docked}
            />
            {over > 0 ? (
                <Text variant="caption" tone="danger" role="status">
                    {`${over.toLocaleString('en')} ${over === 1 ? 'character' : 'characters'} too long to send.`}
                </Text>
            ) : (
                <Text variant="caption" tone="muted">
                    Returns the displayed items to Shaping and sends your note to their shaping owners.
                </Text>
            )}
        </EditorDock>
    );
}

/** The review's actions, the footer's last and its one filled button. */
export function BriefActions({ review }: { review: BriefReview }) {
    const { target, composing, ready, sending } = review;
    const request = useRef<HTMLButtonElement>(null);
    const wasComposing = useRef(composing);

    // Cancel goes away with the editor, so the focus goes back to the button that opened it.
    useEffect(() => {
        if (wasComposing.current && !composing) request.current?.focus();

        wasComposing.current = composing;
    }, [composing]);

    if (composing)
        return (
            <>
                <Button
                    {...buttonKind('other', { size: 'md' })}
                    disabled={sending === 'changes'}
                    onClick={review.cancel}
                >
                    Cancel
                </Button>
                <Button
                    {...buttonKind('main', { size: 'md' })}
                    disabled={!review.sendable}
                    loading={sending === 'changes'}
                    onClick={review.requestChanges}
                >
                    Send change request
                </Button>
            </>
        );

    if (!target) return null;

    return (
        <>
            {!target.asIs && (
                <Button
                    ref={request}
                    {...buttonKind('other', { size: 'md' })}
                    disabled={!ready}
                    onClick={review.compose}
                >
                    Request changes
                </Button>
            )}
            <Button
                {...buttonKind('main', { size: 'md' })}
                disabled={!ready}
                loading={sending === 'approval'}
                onClick={review.approve}
            >
                {target.asIs ? 'Approve as is' : (target.workIds?.length ?? 0) > 1 ? 'Approve briefs' : 'Approve brief'}
            </Button>
        </>
    );
}
