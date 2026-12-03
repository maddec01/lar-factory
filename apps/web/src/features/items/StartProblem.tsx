import { useRef, type ReactNode } from 'react';

import { closeKeepingFocus, useFocusAfterRemoval } from '@/features/notices';
import { ActionError, StartLine } from '@/ui/board';

/** A start's message under its item. When it goes, dismissed or by itself, focus inside it moves to the first of `next` on the page. */
export function StartProblem({
    next,
    dismissLabel,
    onDismiss,
    tabIndex,
    children,
    ...data
}: {
    next: string[];
    dismissLabel: string;
    onDismiss: () => void;
    tabIndex?: number;
    children: ReactNode;
    [data: `data-${string}`]: string | undefined;
}) {
    const el = useRef<HTMLDivElement>(null);

    useFocusAfterRemoval(el, next);

    return (
        <StartLine {...data} ref={el} {...(tabIndex !== undefined && { tabIndex })}>
            <ActionError dismissLabel={dismissLabel} onDismiss={() => closeKeepingFocus(el.current, onDismiss, next)}>
                {children}
            </ActionError>
        </StartLine>
    );
}
