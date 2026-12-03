/** Contract ownership is explicit. A shared label alone cannot identify which build produces it. */
export function contractDeclarations(brief: string, field: string): string[] {
    return [...brief.matchAll(new RegExp(`^\\s*(?:-\\s*)?${field}:\\s*(.+)$`, 'gmi'))].flatMap((match) =>
        [...match[1]!.matchAll(/`([^`]+)`/g)].map((token) => token[1]!),
    );
}

export function noOrdering(brief: string, reference: string): boolean {
    return [...brief.matchAll(/^\s*(?:-\s*)?No ordering needed:\s*`([^`]+)`:\s*(\S.*)$/gim)].some(
        (match) => match[1] === reference && !!match[2]!.trim(),
    );
}

export const names = (reference: string, candidate: { workId: string; title: string }) =>
    reference === candidate.workId || reference === candidate.title;

export const unordered = (brief: string, candidate: { workId: string; title: string }) =>
    noOrdering(brief, candidate.workId) || noOrdering(brief, candidate.title);

/** The builds a brief declares through Consumes or Parent contract. */
export function explicitReferences(brief: string, candidates: { workId: string; title: string }[]): string[] {
    const consumed = [...contractDeclarations(brief, 'Consumes'), ...contractDeclarations(brief, 'Parent contract')];

    return consumed.length
        ? candidates.filter((c) => consumed.some((ref) => names(ref, c)) && !unordered(brief, c)).map((c) => c.workId)
        : [];
}
