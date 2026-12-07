// User-facing words derived from the shared domain.

import {
    type DependencyObservationKind,
    type Item,
    type Blocker,
    openBlockers,
    type DependencyHold,
    type ModelSelection,
    type BoardData,
    isOnboarding,
    repositoryProjectHint,
    decisionType,
    type Checks,
    type RepoConfig,
    repoKey,
    decodePart,
    sameRepo,
    type StartProgress,
    workingAgain,
    currentBuildThread,
    delegatedWorkRunning,
    isLiveThread,
    openQuestionThread,
    stoppedRunThread,
} from './domain.ts';
import { reasoningEffortOption } from './execution-target.ts';
import { type OperationAccess } from './model-settings.ts';

/** Each kind of read as the board says it. */
export const DEPENDENCY_OBSERVATION_WORDS: Record<DependencyObservationKind, string> = {
    open: 'open',
    closed: 'closed',
    merged: 'merged',
    reopened: 'reopened',
    deleted: 'deleted',
    'access-lost': 'access lost',
    'read-failed': 'read failed',
};

/**
 * A blocker as `#n`, or as `owner/repo#n` when another repository's; `short` drops the owner, to fit on a button. A
 * Dependency goes by its owner.
 */
export const blockerRef = (
    item: Pick<Item, 'repo'>,
    b: Pick<Blocker, 'number' | 'repo' | 'title' | 'dependency'>,
    short = false,
): string =>
    b.dependency
        ? short
            ? b.dependency.owner
            : `Dependency on ${b.dependency.owner}`
        : !b.number
          ? (b.title ?? 'untracked work')
          : b.repo === item.repo
            ? `#${b.number}`
            : `${short ? b.repo.slice(b.repo.indexOf('/') + 1) : b.repo}#${b.number}`;

/** The item's open blockers, each as blockerRef gives it. */
export const openBlockerRefs = (item: Pick<Item, 'blockers' | 'repo'>, short = false): string[] =>
    openBlockers(item).map((b) => blockerRef(item, b, short));

/**
 * The blockers in the two groups the board names, `blockers` defaulting to the item's open ones: the work that must
 * complete, as `#12, #13`, and the Dependencies the user must mark met, as `the Dependency on acme/auth`. Each says
 * whether it names more than one; a group with none is null.
 */
export function blockerGroups(item: Pick<Item, 'blockers' | 'repo'>, blockers = openBlockers(item)) {
    const work = blockers.filter((b) => !b.dependency).map((b) => blockerRef(item, b));
    const owners = blockers.flatMap((b) => (b.dependency ? [b.dependency.owner] : []));

    return {
        work: work.length ? { names: work.join(', '), many: work.length > 1 } : null,
        dependencies: owners.length
            ? {
                  names: `the ${owners.length > 1 ? 'Dependencies' : 'Dependency'} on ${owners.join(', ')}`,
                  many: owners.length > 1,
              }
            : null,
    };
}

/** Why the item can't start while a blocker's work isn't complete or a Dependency isn't met, naming each; null once none is left. */
export function blockedText(item: Pick<Item, 'blockers' | 'repo'>): string | null {
    const { work, dependencies } = blockerGroups(item);
    const parts = [
        ...(work ? [`${work.names} until ${work.many ? 'they complete' : 'it completes'}`] : []),
        ...(dependencies ? [`${dependencies.names} until you mark ${dependencies.many ? 'them' : 'it'} met`] : []),
    ];

    return parts.length ? `Blocked by ${parts.join(', and by ')}` : null;
}

/**
 * What the board asks the user about a Dependency: to review a met mark whose observation changed since, or to mark an
 * unmet one met when its ticket closed or a PR merged. Null when nothing asks. The board never changes the mark itself.
 */
export function dependencyNotice(d: DependencyHold): string | null {
    const seen = d.observation;

    if (!seen) return null;

    const subject = `Its ${seen.subject === d.ticket ? 'ticket' : 'PR'} ${seen.subject}`;

    if (d.met)
        return d.needsReview
            ? `${subject} changed to ${DEPENDENCY_OBSERVATION_WORDS[seen.kind]} after you marked it met. Review the mark.`
            : null;

    return seen.kind === 'closed' || seen.kind === 'merged'
        ? `${subject} is ${seen.kind}. Mark it met once the change is delivered.`
        : null;
}

type NamedModels = Pick<BoardData, 'modelChoices' | 'modelNames'>;

/**
 * The model's short name on its instance, or on any when the instance isn't known, with a context variant's suffix; a
 * readable form of the slug when T3 reports no such model.
 */
export function modelDisplayName(
    { modelChoices, modelNames = [] }: NamedModels,
    slug: string,
    instanceId?: string,
): string {
    const named = [...modelChoices, ...modelNames]
        .filter((group) => instanceId === undefined || group.instanceId === instanceId)
        .flatMap((group) => group.models);
    const label = (wanted: string) => named.find((model) => model.slug === wanted)?.label;
    const [, base, context] = /^(.+)\[(\d+[mk])\]$/i.exec(slug) ?? [];
    const variant = base && label(base);

    return (
        label(slug) ??
        (variant ? `${variant} · ${context!.toUpperCase()} context` : undefined) ??
        slug
            .replace(/[-_]/g, ' ')
            .replace(/\b\w/g, (c) => c.toUpperCase())
            .replace(/^Gpt\b/, 'GPT')
            .replace(/(\d) (\d)/g, '$1.$2')
    );
}

/**
 * The Project default in T3 entry's second line: the model and effort T3 will use, or nothing when that can't be read. T3 stores no
 * option for a value equal to the model's default, so T3 then uses that default, such as medium on Opus 5.5. The board
 * can't read it, so the line names the model alone. No effort here never means low.
 */
export function t3DefaultDetail(data: NamedModels, selection: ModelSelection | undefined): string | undefined {
    if (!selection) return undefined;

    const group = data.modelChoices.find((g) => g.instanceId === selection.instanceId);
    const model = modelDisplayName(data, selection.model, selection.instanceId);
    const effort = reasoningEffortOption(selection.options)?.value;
    const name = `${group?.name ?? selection.instanceId} ${model}`;

    return typeof effort === 'string' ? `${name}, ${effort}` : name;
}

/** Why Start build and Start refining are held for a repository still onboarding. */
export const WAITS_FOR_ONBOARDING = 'Waits for onboarding to finish';

/**
 * Why a start in the repository is held, whatever the case: its onboarding's PR hasn't merged, or T3 has no project
 * for it; null when nothing holds it.
 */
export function startHold(
    data: Pick<BoardData, 'onboarding' | 'repositoryProjects'>,
    repo: string | null,
): string | null {
    if (isOnboarding(data, repo)) return WAITS_FOR_ONBOARDING;

    return repositoryProjectHint(data, repo);
}

/** How the board names a decision's method: Grill, Prototype, Research or Task, or No method for anything else. */
export function methodName(method: string | null): string {
    if (method === 'grill') return 'Clarification';

    return method && ['grill', 'prototype', 'research', 'task'].includes(method)
        ? `${method.charAt(0).toUpperCase()}${method.slice(1)}`
        : 'No method';
}

/** A decision's method as `methodName` gives it; null for any other kind of item. */
export const decisionMethodName = (item: Item): string | null =>
    item.kind === 'decision' ? methodName(decisionType(item)) : null;

/** Current PR evidence takes precedence over a recorded merge stage. No evidence cannot promise a merge. */
export function prReadiness(
    item: Pick<Item, 'status' | 'linkedPrs'>,
): { word: string; action: string; state: 'ready' | 'active' | 'waiting' | 'failed' | 'off' } | null {
    if (item.status !== 'Ready to merge' && item.status !== 'Verify') return null;

    const pr = item.linkedPrs[0];
    // The wait has one name everywhere, its button's too: verifying the build at Verify, which happens in its PR; before a
    // ready build's PR can merge, reviewing it.
    const review = item.status === 'Verify' ? 'Verify build' : 'Review PR';

    // Until the PR's evidence is read it is still your turn to review it, so it waits on you rather than reads as idle.
    if (!pr || pr.pipelineUnread) return { word: review, action: review, state: 'waiting' };

    if (pr.state === 'merged') return { word: 'Merged', action: 'Open PR', state: 'ready' };

    if (pr.state === 'closed') return { word: 'Closed', action: 'Open PR', state: 'off' };

    if (pr.checkProgress && pr.checkProgress.state !== 'current')
        return { word: review, action: review, state: 'waiting' };

    if (pr.checks?.failed) return { word: 'Checks failed', action: 'Review failed checks', state: 'failed' };

    if (pr.mergeState === 'behind') return { word: 'Behind main · needs rebase', state: 'waiting', action: 'Open PR' };

    if (pr.state !== 'open' || pr.isDraft || pr.mergeState === 'blocked' || pr.mergeState === 'conflicts')
        return {
            word: pr.mergeState === 'conflicts' ? 'Resolve conflicts' : review,
            action: review,
            state: 'waiting',
        };

    if (pr.checks?.running || pr.mergeState === 'checking')
        return {
            word: pr.checks?.running ? 'Checks running' : 'Checking mergeability',
            action: 'Review PR',
            state: 'active',
        };

    if (pr.checks && pr.checks.total > pr.checks.passed + pr.checks.failed + pr.checks.running)
        return { word: 'Checks unknown', action: 'Review PR', state: 'off' };

    return null;
}

/** The same checks phrase in cards, PR rows and dialogs; failure takes precedence while other checks run. */
export function checksPhrase(checks: Checks | null): string {
    return !checks
        ? 'Checks not reported'
        : checks.failed
          ? 'Checks failed'
          : checks.running
            ? 'Checks running'
            : checks.passed === checks.total
              ? 'Checks passed'
              : 'Checks unknown';
}

/** The name of the item's repository as the board shows it. */
export const itemRepoNames = (item: Pick<Item, 'repo'>, repos: readonly RepoConfig[]): string =>
    repoName(repoKey(item), repos);

/**
 * A repository's key as the board shows it, each part decoded: `contoso/Fabrikam%20Fiber/api` shows as
 * `contoso/Fabrikam Fiber/api`. The key itself stays encoded, for matching and URLs.
 */
export const shownRepo = (repo: string): string => repo.split('/').map(decodePart).join('/');

/**
 * A repository's shown name: the part after the last `/` of `owner/name` or `organization/project/repository`, or all
 * of it when another of `repos` has the same name; decoded, as `shownRepo` shows it.
 */
export function repoName(key: string, repos: readonly RepoConfig[]): string {
    if (!key.includes('/')) return key;

    const nameOf = (repo: string) => repo.split('/').at(-1);
    const name = nameOf(key)!;

    return shownRepo(repos.some((r) => !sameRepo(r.repo, key) && nameOf(r.repo) === name) ? key : name);
}

/** The item's shortest name: its ticket's number, `#12`, or its title while it has no ticket. */
export function ref(item: Pick<Item, 'number' | 'title'>): string {
    return item.number ? `#${item.number}` : item.title;
}

/** The item's name in a sentence: `#12 Title`, or the title alone while it has no ticket. */
export function itemName(item: Pick<Item, 'number' | 'title'>): string {
    return item.number ? `#${item.number} ${item.title}` : item.title;
}

/** Delivery needs both permissions; reading and shaping remain independent. */
export function buildAccessProblem(
    access: Partial<Record<'push-branch' | 'open-pr', OperationAccess>> = {},
): string | null {
    const missing = (
        [
            ['push-branch', 'push branches'],
            ['open-pr', 'open pull requests'],
        ] as const
    )
        .filter(([operation]) => access[operation] !== 'allowed')
        .map(([, name]) => name);

    return missing.length
        ? `Builds need verified access to ${missing.join(' and ')}. Recheck Project access in Settings.`
        : null;
}

/** An approved brief is still being published before its build can start. */
export const publishingSpec = (item: Item): boolean =>
    ['Shaping', 'Ready'].includes(item.status) &&
    !!item.passingBrief &&
    !item.needsYou &&
    !item.briefApproval &&
    !openQuestionThread(item) &&
    !stoppedRunThread(item) &&
    !item.buildStarted &&
    (item.status === 'Shaping' ||
        !!item.specSync?.pending ||
        (Array.isArray(item.threads) && item.threads.some(isLiveThread))) &&
    !item.specSync?.error &&
    !item.specSync?.warning;

/** One PR decision drives the row, desk selection and handback copy, including optional Retro cards. */
export function deliveryPrStatus(item: Item, stale = false) {
    const pr = item.linkedPrs?.[0];

    if (
        !item.verification?.prReview ||
        item.status === 'Done' ||
        pr?.state !== 'open' ||
        pr.isDraft ||
        stale ||
        item.paused ||
        item.archived ||
        item.needsYou
    )
        return null;

    const owner = currentBuildThread(item);
    const busy =
        owner?.currentRunning ||
        owner?.queued ||
        owner?.hasLiveChildren ||
        item.slices?.some((slice) => slice.progress === 'active');

    if (pr.review?.handlingFeedback || (busy && (item.verification.prReviewHandedBack || pr.review?.comments?.length)))
        return { label: 'Fixing review feedback', running: true, handback: false, feedback: false };

    if (busy) return null;

    let label: string;

    if (pr.review?.required === 'failed') label = 'Required checks failed';
    else if (pr.mergeState === 'conflicts') label = 'Resolve conflicts';
    else if (pr.review?.required !== 'green')
        label = pr.review?.required === 'pending' ? 'Waiting for required checks' : 'Required checks unknown';
    else if (pr.mergeState === 'behind') label = 'Behind main · needs rebase';
    else if (pr.mergeState === 'checking') label = 'Checking mergeability';
    else if (pr.mergeState === 'blocked')
        label = pr.review.unresolvedThreads
            ? `${pr.review.unresolvedThreads} review thread${pr.review.unresolvedThreads === 1 ? '' : 's'} unresolved`
            : pr.review.reviewDecision === 'REVIEW_REQUIRED'
              ? 'Needs approval'
              : pr.review.reviewDecision === 'CHANGES_REQUESTED'
                ? 'Changes requested'
                : 'Ready for review · Merge blocked';
    else label = 'Ready to merge';

    const feedback = !!pr.review?.comments?.length;

    return {
        label: feedback ? `New comment on PR #${pr.number}` : label,
        reason: label,
        running: false,
        handback: label === 'Ready to merge',
        feedback,
    };
}

export function buildActivity(item: Item, stale = false, start?: StartProgress): { label: string; running: boolean } {
    if (item.briefReviewing) {
        const running =
            !stale &&
            Array.isArray(item.threads) &&
            item.threads.some((thread) => !thread.observedAt && thread.doubtRunning);

        return {
            label: running
                ? 'Doubt reviewing'
                : item.briefDoubtHold
                  ? `Doubt held: ${item.briefDoubtHold}`
                  : "Brief changed; Doubt hasn't run",
            running,
        };
    }

    if (start?.phase === 'may-have-started') return { label: 'May have started', running: false };

    if (publishingSpec(item)) return { label: 'Publishing Spec…', running: false };

    if (start?.phase === 'starting')
        return {
            label:
                item.status === 'Shaping' &&
                Array.isArray(item.threads) &&
                item.threads.some((thread) => thread.purpose === 'shape')
                    ? 'Resuming'
                    : 'Starting',
            running: false,
        };

    const delivery = deliveryPrStatus(item, stale);

    if (delivery) return { label: delivery.label, running: delivery.running };

    if (workingAgain(item, stale)) return { label: 'Working', running: true };

    if (!['In progress', 'Review', 'Ready'].includes(item.status)) return { label: item.status, running: false };

    const current = currentBuildThread(item);

    if (stale || item.paused || item.archived || item.needsYou)
        return { label: 'Activity unavailable', running: false };

    const running = !!current?.currentRunning || delegatedWorkRunning(item);

    if (!current && !running) return { label: 'Activity unavailable', running: false };

    if (!running)
        return {
            label:
                current?.state === 'stopped'
                    ? 'Stopped'
                    : current?.state === 'needs you'
                      ? 'Needs you'
                      : 'Activity unavailable',
            running: false,
        };

    // A builder can still be integrating or checking after its last slice finishes, before it records the next phase.
    if (
        item.buildPhase === 'implement' &&
        item.slices?.length > 0 &&
        item.slices.every((slice) => slice.progress === 'done')
    ) {
        return { label: 'Finishing build', running };
    }

    return { label: BUILD_PHASE_WORDS[item.buildPhase ?? ''] ?? 'Working', running };
}

const BUILD_PHASE_WORDS: Record<string, string> = {
    plan: 'Planning',
    implement: 'Implementing',
    review: 'Review',
    checks: 'Checks',
    'full-checks': 'Checks',
    'domain-docs': 'Updating docs',
    approve: 'Final check',
    retro: 'Retro',
};

/** The recorded build phase in the same words as current activity. */
export const buildPhaseLabel = (phase: string | null | undefined): string | undefined =>
    phase ? (BUILD_PHASE_WORDS[phase] ?? phase) : undefined;
