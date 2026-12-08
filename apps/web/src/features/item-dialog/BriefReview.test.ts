import type { Item } from '@lar-factory/shared';
import { $getRoot } from 'lexical';
import type { LexicalEditor } from 'lexical';
import { expect, test } from 'vite-plus/test';

import { selectEnd, typeInto } from '@/test/EditorTest';
import {
    $,
    $$,
    detailsRead,
    detailsReply,
    fetchMock,
    fresh,
    mountPage,
    posted,
    push,
    sample,
    settle,
    text,
} from '@/test/PageTest';

const item = {
    ...sample.items.find((work) => work.id === 'I_sample14')!,
    recorded: true,
    status: 'Needs you' as const,
    buildPhase: 'implement' as const,
    passingBrief: false,
    briefApproval: { reason: 'The brief changed during Build.' },
    threads: [],
};
const board = fresh({ ...sample, items: [item] });
const approval = {
    requestId: 'board-request',
    digest: 'batch-digest',
    briefs: [
        {
            workId: item.id,
            title: item.title,
            brief: 'Complete proposed D2 brief.',
            approvalDigest: 'exact-approval-digest',
        },
    ],
};

const ACTIONS = ['Approve brief', 'Approve briefs', 'Approve as is', 'Request changes', 'Send change request'];

/** The dialog's buttons and button links with that label, which for a review action sit in the footer alone. */
const buttons = (dialog: Element, label: string) => {
    for (const action of ACTIONS)
        expect(
            [...dialog.querySelectorAll('[data-item-body] button, [data-item-body] a')].filter(
                (node) => text(node) === action,
            ),
            `${action} stays out of the body`,
        ).toHaveLength(0);

    return [...dialog.querySelectorAll<HTMLButtonElement>('button, a[data-kind]')].filter(
        (node) => text(node) === label,
    );
};
const filled = (dialog: Element) =>
    [...dialog.querySelectorAll('[data-slot="modal-footer"] [data-kind="main"]')].map(text);
const headings = (dialog: Element) => [...dialog.querySelectorAll('[data-record] h2')].map(text);
const editor = () => $('[data-brief-changes] [contenteditable]')!;
const prompt = () => $$('[role="alertdialog"]').find((node) => text(node).includes('Discard changes?'));

async function openItem(id: string): Promise<Element> {
    const { useItemDialogStore } = await import('./ItemDialogStore');

    await settle(() => useItemDialogStore.getState().open(id));

    return $('[data-item-dialog]')!;
}

/** Puts `lines` in the feedback editor, one Enter between them, after what it holds. */
async function write(value: string) {
    await selectEnd(editor());
    await typeInto(editor(), value);
}

const inspections = () => posted().filter(([url]) => url === '/api/inspect-brief');

/** Answers board and details reads with `data` and the item's record holding `body` as its brief. */
function answerReads(
    data: typeof board,
    body: string,
    inspect: () => object,
    reject: () => string | null = () => null,
    record: object = {},
) {
    fetchMock.mockImplementation(async (url: string) => {
        if (url === '/api/inspect-brief' || url === '/api/inspect-approve-as-is')
            return new Response(JSON.stringify({ error: null, ...inspect() }));

        if (['/api/approve-brief', '/api/approve-as-is', '/api/request-brief-changes'].includes(url))
            return new Response(JSON.stringify({ error: reject() }));

        const id = detailsRead(url);

        if (!id) return new Response(JSON.stringify(data));

        const reply = await detailsReply(item.id).json();

        reply.details.record = { bodyKind: 'brief', body, context: '', buildPhase: null, reviewRounds: [], ...record };

        return new Response(JSON.stringify(reply));
    });
}

test('re-gating stays in Build, retains the approved Spec, and approves the brief the dialog requested as it opened', async () => {
    let issued = 0;

    fetchMock.mockImplementation(async (url: string) => {
        if (url === '/api/inspect-brief')
            return new Response(
                JSON.stringify({ approval: { ...approval, requestId: `board-request-${++issued}` }, error: null }),
            );

        if (url === '/api/approve-brief')
            return new Response(JSON.stringify({ error: 'The brief changed. Display it again.' }));

        const id = detailsRead(url);

        if (!id) return new Response(JSON.stringify(board));

        const reply = await detailsReply(id).json();

        reply.details.body = 'Approved D1 Spec.';
        reply.details.record = {
            bodyKind: 'brief',
            body: 'Complete proposed D2 brief.',
            context: '',
            buildPhase: 'implement',
            reviewRounds: [],
        };
        reply.details.spec = {
            outdated: true,
            generation: 1,
            pending: false,
            error: null,
            warning: null,
            original: 'Original.',
            originalFormat: 'markdown',
            held: null,
        };

        return new Response(JSON.stringify(reply));
    });
    await mountPage(board);
    expect(text($('.desk-row'))).toContain('Approve brief');
    expect(text($('.desk-row'))).toContain('The brief changed during Build.');
    expect(inspections()).toHaveLength(0);

    const { useItemDialogStore } = await import('./ItemDialogStore');

    await settle(() => useItemDialogStore.getState().open(item.id));

    const dialog = $('[data-item-dialog]')!;

    expect(dialog.querySelector('[data-steps]')?.getAttribute('data-steps')).not.toBeNull();
    expect(text(dialog.querySelector('[data-description]'))).toContain('Out-of-date Spec');
    expect(text(dialog.querySelector('[data-description]'))).toContain('Approved D1 Spec.');
    expect(text(dialog.querySelector('[data-description]'))).not.toContain('Complete proposed D2');
    expect(inspections()).toEqual([['/api/inspect-brief', { itemId: item.id }]]);
    expect(text(dialog).split('Complete proposed D2 brief.')).toHaveLength(2);
    expect(buttons(dialog, 'Approve brief')).toHaveLength(1);
    expect(buttons(dialog, 'Approve displayed brief')).toHaveLength(0);

    const details = [...dialog.querySelectorAll('details')].find(
        (node) => text(node.querySelector('summary')) === 'Approval details',
    )!;

    expect(details).toBeDefined();
    expect(details.open).toBe(false);
    expect(text(details)).toContain(`Approval digest: ${approval.briefs[0]!.approvalDigest}`);
    expect(text(details)).toContain(`Batch digest: ${approval.digest}`);
    expect(buttons(dialog, 'Request changes')[0]!.disabled).toBe(false);
    expect(posted().some(([url]) => url === '/api/approve-brief')).toBe(false);
    await settle(() => buttons(dialog, 'Approve brief')[0]!.click());
    expect(posted()).toContainEqual([
        '/api/approve-brief',
        { itemId: item.id, requestId: 'board-request-1', digest: approval.digest },
    ]);
    // The spent request is replaced by a new one, and the rejection stays until the next action.
    expect(inspections()).toHaveLength(2);
    expect(text(dialog)).toContain('Display it again.');
    expect(buttons(dialog, 'Approve brief')[0]!.disabled).toBe(false);
    await settle(() => buttons(dialog, 'Approve brief')[0]!.click());
    expect(posted()).toContainEqual([
        '/api/approve-brief',
        { itemId: item.id, requestId: 'board-request-2', digest: approval.digest },
    ]);
});

const unbuilt = {
    ...item,
    buildPhase: null,
    briefReviewing: undefined,
    briefDoubtHold: undefined,
    needsYou: undefined,
    threads: [],
} as Item;
/** A board of these items, each its own ticket, as a pushed board merges items by ticket. */
const boardOf = (...items: Item[]) =>
    fresh({ ...sample, items: items.map((one, index) => ({ ...one, number: 900 + index })) });

test('feedback is Markdown written above the footer, kept by Cancel and a rejected send, and cleared by a sent one', async () => {
    let reject: string | null = 'The request expired.';

    answerReads(
        boardOf(unbuilt),
        'Complete proposed D2 brief.',
        () => ({ approval: { ...approval, requestId: `request-${inspections().length}` } }),
        () => reject,
    );
    await mountPage(boardOf(unbuilt));

    const dialog = await openItem(unbuilt.id);

    expect(text(dialog).split('Complete proposed D2 brief.')).toHaveLength(2);
    expect(headings(dialog)).toEqual(['Brief']);
    expect(text(dialog)).not.toContain('Brief to approve');
    expect(filled(dialog)).toEqual(['Approve brief']);
    await settle(() => buttons(dialog, 'Request changes')[0]!.click());
    expect(filled(dialog)).toEqual(['Send change request']);
    expect(buttons(dialog, 'Approve brief')).toHaveLength(0);
    expect(buttons(dialog, 'Send change request')[0]!.disabled, 'nothing to send').toBe(true);
    expect(text(dialog.querySelector('[data-record]')), 'the brief stays').toContain('Complete proposed D2 brief.');

    const note = 'Name **both** states.\n\n- Loading\n- Failed';

    await write('Name **both** states.\n- Loading\nFailed');
    await settle(() => buttons(dialog, 'Cancel')[0]!.click());
    expect($('[data-brief-changes]')).toBeNull();
    expect(filled(dialog)).toEqual(['Approve brief']);
    await settle(() => buttons(dialog, 'Request changes')[0]!.click());
    expect(text(editor())).toContain('Name both states.');
    // Closing asks before the text goes.
    await settle(() =>
        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })),
    );
    expect(text(prompt())).toContain('Your change request hasn’t been sent.');
    await settle(() => buttons(prompt()!, 'Keep editing')[0]!.click());
    await settle(() => buttons(dialog, 'Send change request')[0]!.click());
    expect(posted()).toContainEqual([
        '/api/request-brief-changes',
        { itemId: unbuilt.id, requestId: 'request-1', digest: approval.digest, note },
    ]);
    expect(text(dialog)).toContain('The request expired.');
    expect(inspections()).toHaveLength(2);
    expect(text(editor())).toContain('Failed');
    reject = null;
    await settle(() => buttons(dialog, 'Send change request')[0]!.click());
    expect(posted()).toContainEqual([
        '/api/request-brief-changes',
        { itemId: unbuilt.id, requestId: 'request-2', digest: approval.digest, note },
    ]);
    expect($('[data-brief-changes]')).toBeNull();
    expect(buttons(dialog, 'Request changes')[0]!.disabled, 'the spent button stays focusable').toBe(false);
    expect(buttons(dialog, 'Request changes')[0]!.getAttribute('aria-disabled'), 'the request is spent').toBe('true');
    await settle(() =>
        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })),
    );
    expect(prompt()).toBeUndefined();
    expect($('[data-item-dialog]')).toBeNull();
});

test('text over the limit cannot be sent, and a successful approval clears the kept text', async () => {
    answerReads(boardOf(unbuilt), 'Complete proposed D2 brief.', () => ({ approval }));
    await mountPage(boardOf(unbuilt));

    const dialog = await openItem(unbuilt.id);

    await settle(() => buttons(dialog, 'Request changes')[0]!.click());
    await settle(() => {
        (editor() as unknown as { __lexicalEditor: LexicalEditor }).__lexicalEditor.update(
            () => {
                $getRoot().selectEnd().insertText('x'.repeat(10_001));
            },
            { discrete: true },
        );
    });
    expect(text(dialog)).toContain('1 character too long to send.');
    expect(buttons(dialog, 'Send change request')[0]!.disabled).toBe(true);
    await settle(() => buttons(dialog, 'Cancel')[0]!.click());
    await settle(() => buttons(dialog, 'Approve brief')[0]!.click());
    await settle(() =>
        dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })),
    );
    expect(prompt()).toBeUndefined();
    expect($('[data-item-dialog]')).toBeNull();
});

test('a changed set of waiting briefs keeps the text, with sending disabled until its approval request loads', async () => {
    const parent: Item = { ...unbuilt, id: 'group', kind: 'build', flow: 'linked', status: 'Shaping' };

    delete parent.briefApproval;

    const part = (id: string): Item => ({ ...unbuilt, id, title: id, kind: 'build', parentId: parent.id });
    const [one, two] = [part('part-one'), part('part-two')];
    let release = () => {};

    answerReads(boardOf(parent, one!, two!), 'The map.', () => ({ approval }));

    const answerAll = fetchMock.getMockImplementation()!;

    await mountPage(boardOf(parent, one!, two!));

    const dialog = await openItem(parent.id);

    await settle(() => buttons(dialog, 'Request changes')[0]!.click());
    await write('Split the parts.');
    expect(buttons(dialog, 'Send change request')[0]!.disabled).toBe(false);
    fetchMock.mockImplementation(async (url: string) => {
        if (url === '/api/inspect-brief') await new Promise<void>((resolve) => (release = resolve));

        return answerAll(url);
    });
    await push(boardOf(parent, one!, { ...two!, passingBrief: true }));
    expect(text(editor())).toBe('Split the parts.');
    expect(buttons(dialog, 'Send change request')[0]!.disabled).toBe(true);
    await settle(release);
    expect(buttons(dialog, 'Send change request')[0]!.disabled).toBe(false);
    // A refusal whose own board changes the waiting briefs still says what failed.
    fetchMock.mockImplementation(async (url: string) =>
        url === '/api/request-brief-changes'
            ? new Response(
                  JSON.stringify({
                      error: 'The briefs changed.',
                      board: boardOf(parent, { ...one!, passingBrief: true }, two!),
                  }),
              )
            : answerAll(url),
    );
    await settle(() => buttons(dialog, 'Send change request')[0]!.click());
    expect(text(dialog)).toContain('The briefs changed.');
    expect(text(editor())).toBe('Split the parts.');
    // A new review takes the approval away and still keeps the text.
    await push(boardOf(parent, { ...one!, briefReviewing: true }, { ...two!, passingBrief: true }));
    expect(text(editor())).toBe('Split the parts.');
    expect(buttons(dialog, 'Send change request')[0]!.disabled).toBe(true);
});

test('Approve as is is the one filled action and has no Request changes', async () => {
    const changed: Item = { ...unbuilt, status: 'Ready', approved: true, approveAsIs: true, staleGate: 'brief' };

    answerReads(boardOf(unbuilt), 'The changed brief.', () => ({ approval }));
    await mountPage(boardOf(unbuilt));

    const dialog = await openItem(unbuilt.id);

    // It also takes the place of an editor already open.
    await settle(() => buttons(dialog, 'Request changes')[0]!.click());
    await push(boardOf(changed));
    expect($('[data-brief-changes]')).toBeNull();

    expect(text(dialog.querySelector('[data-item-summary] [title="Recorded stage: Ready"]'))).toBe('Approve as is');
    expect(filled(dialog)).toEqual(['Approve as is']);
    expect(buttons(dialog, 'Approve as is')).toHaveLength(1);
    expect(buttons(dialog, 'Request changes')).toHaveLength(0);
    await settle(() => buttons(dialog, 'Approve as is')[0]!.click());
    expect(posted()).toContainEqual([
        '/api/approve-as-is',
        { itemId: changed.id, requestId: approval.requestId, digest: approval.digest },
    ]);
});

test.each([
    ['brief-approval', 'Approve this brief?'],
    ['question', 'Which colour?'],
] as const)('a T3 %s request stays an outlined Answer in T3 beside the approval', async (kind, questionSummary) => {
    const asking: Item = {
        ...unbuilt,
        threads: [
            {
                id: 'asking',
                purpose: 'shape',
                title: 'Shape',
                state: 'needs you',
                updated: item.updatedAt,
                questionSummary,
                pendingRequest: { kind, threadId: 'asking' },
            } as never,
        ],
    };
    const data = { ...boardOf(asking), t3EnvironmentId: 'environment' };

    answerReads(data, 'The brief.', () => ({ approval }));
    await mountPage(data);

    const dialog = await openItem(asking.id);

    expect(filled(dialog)).toEqual(['Approve brief']);
    expect(buttons(dialog, 'Approve brief')).toHaveLength(1);
    expect(buttons(dialog, 'Answer in T3')).toHaveLength(1);
});

test('a notice with its own main action keeps it, outlined, and only the generic approval request is hidden', async () => {
    const notice = (reason: string): Item['needsYou'] => ({ reason, offers: [], causes: [], ticketOpen: true });
    const generic = 'Review the complete brief before it becomes Ready.';
    const stale = 'Brief changed. Review and approve the current product content.';
    const mismatch = 'The current brief differs from confirmed scope. Its owner must update it before approval.';
    const items = [generic, stale, mismatch].map((reason, index): Item => ({
        ...unbuilt,
        id: `notice-${index}`,
        briefApproval: { reason },
        needsYou: notice(reason),
    }));
    const offers: Item = {
        ...unbuilt,
        id: 'offers',
        needsYou: { ...notice('The start failed.')!, offers: ['start-again'] },
    };
    const parent: Item = { ...unbuilt, id: 'group', kind: 'concept', status: 'Shaping' };
    const part = (id: string, reason: string): Item => ({
        ...unbuilt,
        id,
        title: id,
        kind: 'build',
        parentId: 'group',
        briefApproval: { reason },
        needsYou: notice(reason),
    });

    delete parent.briefApproval;

    const board = boardOf(...items, offers, parent, part('generic-part', generic), {
        ...part('asking-part', generic),
        needsYou: notice('Which colour?'),
    });

    answerReads(board, 'The brief.', () => ({ approval }));
    await mountPage(board);

    const shown = async (id: string) => text((await openItem(id)).querySelector('[data-needs-you-reason]'));

    expect(await shown('notice-0')).toBe('');
    expect(await shown('notice-1')).toContain(stale);
    expect(await shown('notice-2')).toContain(mismatch);
    expect(await shown('offers')).toContain('The start failed.');
    expect(filled($('[data-item-dialog]')!)).toEqual(['Approve brief']);
    expect(buttons($('[data-item-dialog]')!, 'Start again')).toHaveLength(1);
    expect(await shown('group'), 'a part that waits for more').toContain('asking-part waits on you');

    // A part T3 asks about never adds a second approving control.
    const asking = {
        ...part('t3-part', generic),
        threads: [
            {
                id: 'asking',
                purpose: 'shape',
                title: 'Shape',
                state: 'needs you',
                updated: item.updatedAt,
                pendingRequest: { kind: 'brief-approval', threadId: 'asking' },
            } as never,
        ],
    };

    delete asking.briefApproval;
    delete asking.needsYou;
    await push({ ...boardOf(parent, part('generic-part', generic), asking), t3EnvironmentId: 'environment' });
    expect(buttons($('[data-item-dialog]')!, 'Answer in T3').length).toBeGreaterThan(0);
    await push(boardOf(parent, part('generic-part', generic), part('second-part', generic)));
    expect($('[data-needs-you-reason]')).toBeNull();
});

test('a saved change request shows its Markdown formatted', async () => {
    const sent: Item = { ...unbuilt, status: 'Shaping', briefChangesRequested: true };

    delete sent.briefApproval;
    answerReads(boardOf(sent), 'The brief.', () => ({ approval }), undefined, {
        briefChangeRequests: [
            {
                requestId: 'sent',
                note: 'Name **both** states.\n\n- Loading\n- Failed',
                by: 'user',
                at: item.updatedAt,
                briefDigest: 'd',
                delivery: { sent: true, error: null },
            },
        ],
    });
    await mountPage(boardOf(sent));

    const record = (await openItem(sent.id)).querySelector('[data-record]')!;

    expect(text(record.querySelector('strong'))).toBe('both');
    expect([...record.querySelectorAll('li')].map(text)).toEqual(['Loading', 'Failed']);
});

test('a failed approval request keeps the record body, disables both actions and offers Retry', async () => {
    const unbuiltBoard = fresh({ ...sample, items: [unbuilt] });
    let fail = true;

    answerReads(unbuiltBoard, 'Complete proposed D2 brief.', () =>
        fail ? { approval: undefined, error: 'The item was set aside.' } : { approval },
    );
    await mountPage(unbuiltBoard);

    const { useItemDialogStore } = await import('./ItemDialogStore');

    await settle(() => useItemDialogStore.getState().open(unbuilt.id));

    const dialog = $('[data-item-dialog]')!;

    expect(text(dialog)).toContain('The item was set aside.');
    expect(text(dialog)).toContain('Complete proposed D2 brief.');
    expect(buttons(dialog, 'Approve brief')[0]!.disabled).toBe(true);
    expect(buttons(dialog, 'Request changes')[0]!.disabled).toBe(true);
    fail = false;
    await settle(() => buttons(dialog, 'Retry')[0]!.click());
    expect(inspections()).toHaveLength(2);
    expect(text(dialog)).not.toContain('The item was set aside.');
    expect(buttons(dialog, 'Approve brief')[0]!.disabled).toBe(false);
});

test('a single item with a Spec and no build phase offers Approve brief', async () => {
    // A current Doubt: no review running and no hold.
    const unbuiltBoard = fresh({ ...sample, items: [unbuilt] });

    fetchMock.mockImplementation(async (url: string) => {
        const id = detailsRead(url);

        if (!id) return new Response(JSON.stringify(unbuiltBoard));

        const reply = await detailsReply(id).json();

        reply.details.body = 'Approved D1 Spec.';
        reply.details.record = {
            bodyKind: 'brief',
            body: 'Complete proposed D2 brief.',
            context: '',
            buildPhase: null,
            reviewRounds: [],
        };
        reply.details.spec = {
            outdated: true,
            generation: 1,
            pending: false,
            error: null,
            warning: null,
            original: 'Original.',
            originalFormat: 'markdown',
            held: null,
        };

        return new Response(JSON.stringify(reply));
    });
    await mountPage(unbuiltBoard);

    const { useItemDialogStore } = await import('./ItemDialogStore');

    await settle(() => useItemDialogStore.getState().open(unbuilt.id));

    const dialog = $('[data-item-dialog]')!;

    expect(text(dialog.querySelector('[data-description]'))).toContain('Out-of-date Spec');
    expect(buttons(dialog, 'Approve brief')).toHaveLength(1);
});

test('a linked parent keeps batch digests folded and approves the batch it requested as it opened with one click', async () => {
    const parent = {
        ...item,
        id: 'linked-parent',
        kind: 'build' as const,
        flow: 'linked' as const,
        status: 'Shaping' as const,
        briefApproval: undefined,
        buildPhase: null,
    };
    const children = [0, 1].map((index) => ({
        ...item,
        id: `linked-child-${index}`,
        kind: 'build' as const,
        parentId: parent.id,
        status: 'Queued' as const,
        buildPhase: null,
        briefApproval: undefined,
    }));
    const linked = fresh({ ...sample, items: [parent, ...children] });

    fetchMock.mockImplementation(async (url: string) => {
        if (url === '/api/inspect-brief')
            return new Response(
                JSON.stringify({
                    approval: {
                        ...approval,
                        briefs: children.map((child) => ({
                            ...approval.briefs[0]!,
                            workId: child.id,
                            title: child.title,
                            approvalDigest: `approval-digest-${child.id}`,
                        })),
                    },
                    error: null,
                }),
            );

        const id = detailsRead(url);

        if (!id) return new Response(JSON.stringify(linked));

        const reply = await detailsReply(item.id).json();

        reply.details.record = {
            bodyKind: 'brief',
            body: 'Linked delivery context; the parent is not a delivery gate.',
            context: '',
            buildPhase: null,
            reviewRounds: [],
        };

        return new Response(JSON.stringify(reply));
    });
    await mountPage(linked);

    const { useItemDialogStore } = await import('./ItemDialogStore');

    await settle(() => useItemDialogStore.getState().open(parent.id));

    const dialog = $('[data-item-dialog]')!;

    expect(buttons(dialog, 'Approve brief')).toHaveLength(0);
    expect(inspections()).toEqual([
        ['/api/inspect-brief', { itemId: children[0]!.id, workIds: children.map((child) => child.id) }],
    ]);
    expect(buttons(dialog, 'Request changes')[0]!.disabled).toBe(false);
    expect(buttons(dialog, 'Approve displayed brief')).toHaveLength(0);

    const approve = buttons(dialog, 'Approve briefs')[0]!;

    expect(headings(dialog)).toEqual(['Briefs', children[0]!.title, children[1]!.title, 'Brief']);
    expect(filled(dialog)).toEqual(['Approve briefs']);

    const details = [...dialog.querySelectorAll('details')].find(
        (node) => text(node.querySelector('summary')) === 'Approval details',
    )!;

    expect(details).toBeDefined();
    expect(details.open).toBe(false);
    for (const child of children) expect(text(details)).toContain(`Approval digest: approval-digest-${child.id}`);
    expect(text(details)).toContain(`Batch digest: ${approval.digest}`);
    await settle(() => approve.click());
    expect(posted()).toContainEqual([
        '/api/approve-brief',
        { itemId: children[0]!.id, requestId: approval.requestId, digest: approval.digest },
    ]);
    // An accepted approval spends its request, so the dialog fetches no other one while the record refreshes.
    expect(inspections()).toHaveLength(1);
    expect(text(dialog)).not.toContain('Fetching the brief to approve.');
});

test('a renewed consumer approval shows the changed passage beside its complete brief', async () => {
    const unbuiltBoard = fresh({ ...sample, items: [unbuilt] });
    const brief = '## What\nUse the new label contract.\n## Verify\nno';
    const previousBrief = brief.replace('new label contract', 'original label contract');

    answerReads(unbuiltBoard, brief, () => ({
        approval: {
            ...approval,
            briefs: [{ ...approval.briefs[0]!, brief, previousBrief }],
        },
    }));
    await mountPage(unbuiltBoard);

    const { useItemDialogStore } = await import('./ItemDialogStore');

    await settle(() => useItemDialogStore.getState().open(item.id));

    const dialog = $('[data-item-dialog]')!;

    expect(text(dialog)).toContain('Changes since your approval');
    expect(text(dialog)).toContain('Previously');
    expect(text(dialog)).toContain('Use the original label contract.');
    expect(text(dialog)).toContain('Now');
    expect(text(dialog)).toContain('Use the new label contract.');
    expect(buttons(dialog, 'Approve brief')[0]!.disabled).toBe(false);
});

test('a part that offers Approve as is keeps it off the group dialog body', async () => {
    const parent: Item = { ...unbuilt, id: 'group', kind: 'concept', status: 'Shaping' };

    parent.conceptBuild = { run: null, holds: [{ workId: 'reviewing', reason: 'Brief under review' }], members: [] };

    const part: Item = {
        ...unbuilt,
        id: 'part',
        kind: 'build',
        status: 'Ready',
        parentId: 'group',
        approved: true,
        approveAsIs: true,
    };

    delete parent.briefApproval;

    // A part under review keeps the group's approvals apart.
    const reviewing: Item = { ...part, id: 'reviewing', title: 'Reviewing', status: 'Shaping', briefReviewing: true };

    delete reviewing.approveAsIs;
    delete reviewing.briefApproval;
    answerReads(boardOf(parent, part, reviewing), 'The brief.', () => ({ approval }));
    await mountPage(boardOf(parent, part, reviewing));

    const body = (await openItem('group')).querySelector('[data-item-body]')!;

    expect(text(body.querySelector('[data-item="part"]'))).toContain('Approve as is');
    expect(body.querySelector('[data-concept-build-held]')).not.toBeNull();
    expect([...body.querySelectorAll('button')].map(text)).not.toContain('Approve as is');
});

test.each([
    ['Use Approve brief in the footer.', {}],
    ['Use Approve as is in the footer.', { approved: true, approveAsIs: true }],
    ['Approval follows the brief review.', { briefReviewing: true, briefApproval: undefined }],
] as const)('a stale approval says where to approve it: %s', async (where, change) => {
    const parent: Item = { ...unbuilt, id: 'group', kind: 'build', flow: 'linked', status: 'Shaping' };
    const part = { ...unbuilt, flow: 'linked', parentId: parent.id, staleGate: 'sources', ...change } as Item;

    answerReads(boardOf(parent, part), 'The brief.', () => ({ approval }));
    await mountPage(boardOf(parent, part));

    const summary = text((await openItem(part.id)).querySelector('[data-item-summary]'));

    expect(summary).toContain('Approval out of date');
    expect(summary).toContain(where);
});

test.each(['List', 'Done'] as const)(
    'a build part whose tracker sub-issue is %s asks to approve its own brief and shows as a build',
    async (status) => {
        const concept: Item = { ...unbuilt, id: 'concept', kind: 'concept', flow: 'linked', status: 'Shaping' };

        delete concept.briefApproval;

        const part: Item = {
            ...unbuilt,
            kind: 'build',
            flow: 'linked',
            status: 'Shaping',
            parentId: concept.id,
            subIssues: { total: 0, completed: 0 },
            linkedPrs: [],
        };
        const subIssue: Item = {
            ...unbuilt,
            id: 'sub-issue',
            title: 'Sub-issue',
            kind: 'feature',
            flow: 'linked',
            status,
            state: status === 'Done' ? 'closed' : 'open',
            parentId: part.id,
            subIssues: { total: 0, completed: 0 },
        };

        delete subIssue.briefApproval;

        const data = boardOf(concept, part, subIssue);

        answerReads(data, 'Complete proposed D2 brief.', () => ({ approval }));

        const answerAll = fetchMock.getMockImplementation()!;

        fetchMock.mockImplementation(async (url: string) => {
            const response: Response = await answerAll(url);

            if (!detailsRead(url)) return response;

            const reply = await response.json();

            reply.details.subTickets = [
                {
                    number: 902,
                    title: 'Sub-issue',
                    url: 'https://example.com/902',
                    repo: part.repo,
                    state: subIssue.state,
                },
            ];

            return new Response(JSON.stringify(reply));
        });
        await mountPage(data);

        const dialog = await openItem(part.id);

        expect(inspections()).toEqual([['/api/inspect-brief', { itemId: part.id }]]);
        expect(text(dialog.querySelector('[data-record]'))).toContain('Complete proposed D2 brief.');
        expect(buttons(dialog, 'Approve brief')[0]!.disabled).toBe(false);
        expect(buttons(dialog, 'Request changes')[0]!.disabled).toBe(false);
        expect(dialog.querySelector('[data-steps]')).not.toBeNull();
        expect(text(dialog)).toContain('No pull request yet');
        expect(text(dialog)).toContain('Sub-tickets');
        expect(dialog.querySelector('[data-concept-parts]')).toBeNull();
        await settle(() => buttons(dialog, 'Approve brief')[0]!.click());
        expect(posted()).toContainEqual([
            '/api/approve-brief',
            { itemId: part.id, requestId: approval.requestId, digest: approval.digest },
        ]);
    },
);

test.each(['Approve brief', 'Approve briefs', 'Approve as is'] as const)(
    '%s keeps focus while sending, re-inspecting after failure, and after success removes the brief actions',
    async (label) => {
        const parent: Item = { ...unbuilt, id: 'group', kind: 'build', flow: 'linked', status: 'Shaping' };

        delete parent.briefApproval;

        const part = (id: string): Item => ({ ...unbuilt, id, title: id, kind: 'build', parentId: parent.id });
        const [one, two] = [part('part-one'), part('part-two')];
        const asIs: Item = { ...unbuilt, status: 'Ready', approved: true, approveAsIs: true, staleGate: 'brief' };
        const initial =
            label === 'Approve briefs'
                ? boardOf(parent, one!, two!)
                : label === 'Approve as is'
                  ? boardOf(asIs)
                  : boardOf(unbuilt);
        const approved =
            label === 'Approve briefs'
                ? boardOf(parent, { ...one!, passingBrief: true }, { ...two!, passingBrief: true })
                : label === 'Approve as is'
                  ? boardOf({ ...asIs, approveAsIs: undefined, staleGate: undefined })
                  : boardOf({ ...unbuilt, status: 'Ready', passingBrief: true, briefApproval: undefined });
        const openId = label === 'Approve briefs' ? parent.id : unbuilt.id;

        let current = initial;
        let issued = 0;
        let holdInspect: (() => void) | null = null;
        let releaseInspect = () => {};
        let holdSend = true;
        let releaseSend = () => {};
        let sendError: string | null = 'The brief changed.';

        fetchMock.mockImplementation(async (url: string) => {
            if (url === '/api/inspect-brief' || url === '/api/inspect-approve-as-is') {
                if (holdInspect) {
                    const release = holdInspect;

                    holdInspect = null;
                    await new Promise<void>((resolve) => {
                        releaseInspect = resolve;
                        release();
                    });
                }

                return new Response(
                    JSON.stringify({
                        error: null,
                        approval: { ...approval, requestId: `request-${++issued}` },
                    }),
                );
            }

            if (url === '/api/approve-brief' || url === '/api/approve-as-is') {
                if (holdSend) {
                    holdSend = false;
                    await new Promise<void>((resolve) => {
                        releaseSend = resolve;
                    });
                }

                if (sendError) return new Response(JSON.stringify({ error: sendError }));

                current = approved;

                return new Response(JSON.stringify({ error: null, board: approved }));
            }

            const id = detailsRead(url);

            if (!id) return new Response(JSON.stringify(current));

            const reply = await detailsReply(item.id).json();

            reply.details.record = {
                bodyKind: 'brief',
                body: 'Complete proposed D2 brief.',
                context: '',
                buildPhase: null,
                reviewRounds: [],
            };

            return new Response(JSON.stringify(reply));
        });

        await mountPage(initial);

        const dialog = await openItem(openId);
        const approve = buttons(dialog, label)[0]!;

        approve.focus();
        await settle(() => approve.click());
        expect(approve.disabled, 'pending button stays focusable').toBe(false);
        expect(approve.getAttribute('aria-disabled')).toBe('true');
        expect(approve.getAttribute('aria-busy')).toBe('true');
        expect(document.activeElement).toBe(approve);

        holdInspect = () => {};
        await settle(releaseSend);
        expect(approve.disabled, 're-inspecting button stays focusable').toBe(false);
        expect(approve.getAttribute('aria-disabled')).toBe('true');
        expect(approve.getAttribute('aria-busy')).toBe('true');
        expect(document.activeElement).toBe(approve);

        await settle(releaseInspect);
        expect(approve.disabled).toBe(false);
        expect(approve.getAttribute('aria-disabled')).toBeNull();
        expect(approve.getAttribute('aria-busy')).toBeNull();
        expect(document.activeElement).toBe(approve);

        sendError = null;
        await settle(() => approve.click());
        expect(buttons(dialog, label)).toHaveLength(0);
        expect(dialog.contains(document.activeElement), 'focus stays inside the dialog').toBe(true);
        expect(document.activeElement).not.toBe(dialog);
        expect(document.activeElement).not.toBe(document.body);
    },
);

test('Send change request keeps focus while sending, re-inspecting after failure, and after success removes the brief actions', async () => {
    const initial = boardOf(unbuilt);
    const requested = boardOf({
        ...unbuilt,
        status: 'Shaping',
        briefChangesRequested: true,
        briefApproval: undefined,
    });
    let current = initial;
    let issued = 0;
    let holdInspect = false;
    let releaseInspect = () => {};
    let holdSend = true;
    let releaseSend = () => {};
    let sendError: string | null = 'The brief changed.';

    fetchMock.mockImplementation(async (url: string) => {
        if (url === '/api/inspect-brief') {
            if (holdInspect) {
                holdInspect = false;
                await new Promise<void>((resolve) => {
                    releaseInspect = resolve;
                });
            }

            return new Response(
                JSON.stringify({
                    error: null,
                    approval: { ...approval, requestId: `request-${++issued}` },
                }),
            );
        }

        if (url === '/api/request-brief-changes') {
            if (holdSend) {
                holdSend = false;
                await new Promise<void>((resolve) => {
                    releaseSend = resolve;
                });
            }

            if (sendError) return new Response(JSON.stringify({ error: sendError }));

            current = requested;

            return new Response(JSON.stringify({ error: null, board: requested }));
        }

        const id = detailsRead(url);

        if (!id) return new Response(JSON.stringify(current));

        const reply = await detailsReply(item.id).json();

        reply.details.record = {
            bodyKind: 'brief',
            body: 'Complete proposed D2 brief.',
            context: '',
            buildPhase: null,
            reviewRounds: [],
        };

        return new Response(JSON.stringify(reply));
    });

    await mountPage(initial);

    const dialog = await openItem(unbuilt.id);

    await settle(() => buttons(dialog, 'Request changes')[0]!.click());
    await write('Clarify the error path.');

    const send = buttons(dialog, 'Send change request')[0]!;

    send.focus();
    await settle(() => send.click());
    expect(send.disabled, 'pending button stays focusable').toBe(false);
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(send.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(send);

    holdInspect = true;
    await settle(releaseSend);
    expect(send.disabled, 're-inspecting button stays focusable').toBe(false);
    expect(send.getAttribute('aria-disabled')).toBe('true');
    expect(send.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(send);

    await settle(releaseInspect);
    expect(send.disabled).toBe(false);
    expect(send.getAttribute('aria-disabled')).toBeNull();
    expect(send.getAttribute('aria-busy')).toBeNull();
    expect(document.activeElement).toBe(send);

    sendError = null;
    await settle(() => send.click());
    expect(buttons(dialog, 'Send change request')).toHaveLength(0);
    expect(buttons(dialog, 'Request changes')).toHaveLength(0);
    expect(dialog.contains(document.activeElement), 'focus stays inside the dialog').toBe(true);
    expect(document.activeElement).not.toBe(dialog);
    expect(document.activeElement).not.toBe(document.body);
});

test('Cancelling the change-request composer returns focus to Request changes', async () => {
    answerReads(boardOf(unbuilt), 'Complete proposed D2 brief.', () => ({ approval }));
    await mountPage(boardOf(unbuilt));

    const dialog = await openItem(unbuilt.id);

    await settle(() => buttons(dialog, 'Request changes')[0]!.click());

    const cancel = buttons(dialog, 'Cancel')[0]!;

    cancel.focus();
    await settle(() => cancel.click());
    expect(document.activeElement).toBe(buttons(dialog, 'Request changes')[0]);
});
