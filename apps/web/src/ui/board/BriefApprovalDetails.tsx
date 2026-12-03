import { Disclosure, Stack, Text } from '@lar-works/design-system';
import type { ReactNode } from 'react';

export function BriefApprovalDetails({
    briefs,
    digest,
}: {
    briefs: { workId: string; title: string; approvalDigest: string }[];
    digest: string;
}) {
    return (
        <Disclosure label="Approval details" presentation="section">
            <Stack space="tight">
                {briefs.map((brief) => (
                    <Stack key={brief.workId} space="tight">
                        <Text variant="caption">{brief.title}</Text>
                        <Text variant="caption" breaks>
                            Approval digest: {brief.approvalDigest}
                        </Text>
                    </Stack>
                ))}
                <Text variant="caption" breaks>
                    Batch digest: {digest}
                </Text>
            </Stack>
        </Disclosure>
    );
}

/** One of several briefs: its item's title over a divider, above the headings of its own text. */
export function BriefBlock({
    title,
    children,
}: {
    /** The item's title. */
    title: string;
    /** The brief. */
    children: ReactNode;
}) {
    return (
        <section aria-label={title} className="border-line grid min-w-0 gap-2 border-t pt-3">
            <h2 className="m-0 text-lg font-semibold">{title}</h2>
            {children}
        </section>
    );
}
