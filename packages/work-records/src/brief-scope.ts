import { isRepo } from '@lar-factory/shared/repository-settings';
import { createHash } from 'node:crypto';

import { WorkRecordError } from './database.ts';

/** Only stated constraints; empty lists and null size mean unspecified. */
export interface BriefScope {
    /** Absent on legacy confirmations; structure choice requires both fields. */
    repositories?: string[];
    openDecisions?: string[];
    /** The person asked for several builds in one repository; absent otherwise. */
    severalBuilds?: true;
    tests: string[];
    behaviour: string[];
    excluded: string[];
    size: 'Small' | 'Larger' | null;
    /** Human judgment or access the agent lacks; an ordinary UI change alone does not require Verify. */
    verify: { required: boolean; visibleUi: string | null };
}
interface ScopeDifference {
    field: string;
    value: string;
}
export interface ScopeCheck {
    ok: boolean;
    briefDigest: string | null;
    missing: ScopeDifference[];
    extra: ScopeDifference[];
}

const invalid = (): never => {
    throw new WorkRecordError(
        'invalid',
        'Scope needs {tests:[],behaviour:[],excluded:[],size:"Small"|"Larger"|null,verify:{required:boolean,visibleUi:string|null}}; Verify is only for acceptance needing human judgment or access the agent lacks. An ordinary UI change alone does not require it.',
    );
};
const object = (value: unknown, keys: string[]): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();

    const result = value as Record<string, unknown>;

    if (Object.keys(result).length !== keys.length || keys.some((key) => !Object.hasOwn(result, key))) invalid();

    return result;
};
const line = (value: unknown): string => {
    if (typeof value !== 'string' || !value.trim() || value.length > 4000 || /[\r\n\0]/.test(value)) invalid();

    return (value as string).trim();
};

export function parseBriefScope(value: unknown): BriefScope {
    const hasStructure =
        !!value &&
        typeof value === 'object' &&
        ('repositories' in value || 'openDecisions' in value || 'severalBuilds' in value);
    // Shaping no longer records files; an older confirmation's files list is ignored.
    const input = object(value, [
        ...(value && typeof value === 'object' && 'files' in value ? ['files'] : []),
        ...(value && typeof value === 'object' && 'severalBuilds' in value ? ['severalBuilds'] : []),
        'tests',
        'behaviour',
        'excluded',
        'size',
        'verify',
        ...(hasStructure ? ['repositories', 'openDecisions'] : []),
    ]);
    const list = (key: string): string[] => {
        const entries = input[key];

        if (!Array.isArray(entries) || entries.length > 100) return invalid();

        const result = entries.map(line);

        if (new Set(result).size !== result.length) invalid();

        return result;
    };
    const verify = object(input.verify, ['required', 'visibleUi']);

    if (typeof verify.required !== 'boolean') invalid();

    const visibleUi = verify.visibleUi === null ? null : line(verify.visibleUi);

    if (verify.required !== (visibleUi !== null)) invalid();

    if (input.size !== null && input.size !== 'Small' && input.size !== 'Larger') invalid();

    const scope: BriefScope = {
        tests: list('tests'),
        behaviour: list('behaviour'),
        excluded: list('excluded'),
        size: input.size as BriefScope['size'],
        verify: { required: verify.required as boolean, visibleUi },
    };

    if (hasStructure) {
        scope.repositories = list('repositories');
        scope.openDecisions = list('openDecisions');

        if (input.severalBuilds !== undefined && typeof input.severalBuilds !== 'boolean') invalid();

        if (input.severalBuilds) scope.severalBuilds = true;

        if (
            !scope.repositories.length ||
            !scope.repositories.every(isRepo) ||
            new Set(scope.repositories.map((repo) => repo.toLowerCase())).size !== scope.repositories.length
        )
            invalid();
    }

    if (!scope.behaviour.length) invalid();

    return scope;
}

/** These sections are the brief's authoritative scope, rendered from the confirmation once. */
export function scopeMarkdown(scope: BriefScope): string {
    const bullets = (values: string[]) => values.map((value) => `- ${value}`).join('\n');

    const boundaries = [
        ...(scope.size ? [`### Size\n${scope.size}`] : []),
        ...(scope.excluded.length ? [`### Excluded\n${bullets(scope.excluded)}`] : []),
    ];

    return [
        `## Done when\n### Behaviour\n${bullets(scope.behaviour)}`,
        ...(scope.tests.length ? [`### Tests\n${bullets(scope.tests)}`] : []),
        ...(boundaries.length ? [`\n## Scope\n${boundaries.join('\n')}`] : []),
        ...(scope.verify.required ? [`\n## Verify\nyes: ${scope.verify.visibleUi}`] : []),
        '',
    ].join('\n');
}

export function briefScopeClaims(text: string): Map<string, string[]> {
    const result = new Map<string, string[]>();
    let section = '';
    let field = '';
    let fenced = false;

    for (const raw of text.split('\n')) {
        const value = raw.trim();

        if (/^(```|~~~)/.test(value)) fenced = !fenced;

        // Files claims stay readable for rebinding older reviews; checkBriefScope ignores them.
        const files = !fenced && /^(?:-\s*)?Files:\s*(.+)$/i.exec(value);

        if (files) {
            const declared = [...files[1]!.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);

            result.set('scope.files', [...(result.get('scope.files') ?? []), ...declared]);
            continue;
        }

        if (!fenced && value.startsWith('## ')) {
            section = value.slice(3).toLowerCase();
            field = section;
        } else if (['done when', 'scope', 'verify'].includes(section)) {
            if (!fenced && value.startsWith('### ')) {
                field = `${section}.${value.slice(4).toLowerCase()}`;
            } else if (value) {
                result.set(field, [...(result.get(field) ?? []), value.replace(/^[-*] /, '')]);
            }
        }
    }

    return result;
}

/** Compare claims, not keywords: a negated extra requirement is still a changed claim. Files are not compared. */
export function checkBriefScope(scope: BriefScope, brief: string | null): ScopeCheck {
    const expected = briefScopeClaims(scopeMarkdown(scope));
    const actual = briefScopeClaims(brief ?? '');

    // Confirmed scope has no files, so older briefs naming Files still pass.
    actual.delete('scope.files');

    // Older briefs spell out the negative decision; new briefs keep it in the scope record.
    if (!scope.verify.required && actual.get('verify')?.length === 1 && actual.get('verify')?.[0] === 'no')
        actual.delete('verify');

    // No stated boundary is different from a confirmed empty delivery.
    for (const [field, open] of [
        ['done when.tests', !scope.tests.length],
        ['scope.excluded', !scope.excluded.length],
        ['scope.size', scope.size === null],
    ] as const) {
        if (open) actual.delete(field);
    }

    const difference = (a: Map<string, string[]>, b: Map<string, string[]>): ScopeDifference[] =>
        [...a].flatMap(([field, values]) => {
            const remaining = [...(b.get(field) ?? [])];

            return values.flatMap((value) => {
                const index = remaining.indexOf(value);

                if (index < 0) return [{ field, value }];

                remaining.splice(index, 1);

                return [];
            });
        });
    const missing = difference(expected, actual);
    const extra = difference(actual, expected);

    return {
        ok: !missing.length && !extra.length,
        briefDigest: brief?.trim() ? createHash('sha256').update(JSON.stringify(brief)).digest('hex') : null,
        missing,
        extra,
    };
}
