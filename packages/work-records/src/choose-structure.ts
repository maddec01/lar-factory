import type { BriefScope } from './brief-scope.ts';
import { WorkRecordError } from './database.ts';

/** A repeatable choice from the user's confirmed repositories and unsettled product decisions. */
export function chooseStructure(scope: BriefScope) {
    if (!scope.repositories?.length || !scope.openDecisions)
        throw new WorkRecordError(
            'invalid',
            'Confirmed scope needs repositories and openDecisions. Confirm an explicit amendment before choosing structure.',
        );

    const settled = scope.openDecisions.length === 0;
    const choice = (structure: 'single' | 'linked' | 'concept', reason: string) => ({
        structure,
        reason,
        repositories: scope.repositories,
        openDecisions: scope.openDecisions,
    });

    if (scope.repositories.length > 1)
        return settled
            ? choice(
                  'linked',
                  'Scope is settled across several repositories: one parent, one build per repository, blockers by dependency.',
              )
            : choice('concept', 'Several repositories and open product decisions: record decisions as concept parts.');

    return scope.severalBuilds && settled
        ? choice(
              'linked',
              'Several builds requested in one repository: one parent, the requested builds, blockers by dependency.',
          )
        : choice('single', 'One repository: keep a single flow and settle its open questions during shaping.');
}
