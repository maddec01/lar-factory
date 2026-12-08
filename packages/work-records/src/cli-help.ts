import { workRecordsPath } from './work-records.ts';

interface HelpEntry {
    command: string;
    text: string;
}

interface HelpSection {
    heading: string;
    intro?: string;
    entries?: readonly HelpEntry[];
    outro?: string;
}

const HELP_HEADER = `Usage: lar-work <command> [options]

Reads and changes the factory's work records in the work-record database, which
it opens directly. It works from any folder, with or without the board app.`;

function helpSections(): readonly HelpSection[] {
    return [
        {
            heading: 'PR description',
            entries: [
                {
                    command: 'pr-agent-comment',
                    text: `  pr-agent-comment <work-id> --url URL
                                    Exclude an agent-authored PR reply from human evidence.`,
                },
                {
                    command: 'pr-body',
                    text: `  pr-body --file BODY --to OUTPUT [--test-steps STEPS]
                                    Generate the canonical Test steps section for create/update.`,
                },
            ],
        },
        {
            heading: 'Confirmed scope, local only',
            entries: [
                {
                    command: 'confirm-scope',
                    text: `  confirm-scope <work-id> --revision N --file F --identity person --evidence response
                                    Save scope from an explicit answer (source user-response).`,
                },
                {
                    command: 'confirm-scope',
                    text: `  confirm-scope <work-id> --revision N --file F --source submitted-request
                                    Save scope from the submitted title/context, without a reply;
                                    only for settled work following that request, including named repository roles.
                                    Choose linked structure for a requested cross-repository outcome;
                                    ask when other repositories' involvement is left open.
                                    Scope schema:
                                    {repositories:["owner/repo"],openDecisions:[],severalBuilds?:boolean,
                                     tests:[],behaviour:[],excluded:[],
                                     size:"Small"|"Larger"|null,
                                     verify:{required:boolean,visibleUi:string|null}}.
                                    Verify only for acceptance needing human judgment or access
                                    the agent lacks; ordinary UI changes alone do not require it.
                                    Set severalBuilds only when the person asks for several
                                    builds in one repository.
                                    Empty lists/null size mean unspecified; never invent scope.`,
                },
                {
                    command: 'confirmed-scope',
                    text: `  confirmed-scope <work-id> [--markdown]
                                    Read the scope and its source, or render the brief's authoritative
                                    Done when, Scope and Verify sections without re-deriving them.`,
                },
                {
                    command: 'choose-structure',
                    text: `  choose-structure <work-id>       Read confirmed repositories/openDecisions/severalBuilds; return single,
                                    linked or concept with its reason. Missing fields refuse.`,
                },
                {
                    command: 'brief-scope-check',
                    text: `  brief-scope-check <work-id>       Compare those sections; report missing/extra claims, exit 1
                                    on mismatch or absent scope. Other prose needs Doubt.`,
                },
            ],
        },
        {
            heading: 'Parent release records, local only',
            entries: [
                {
                    command: 'release-plan',
                    text: `  release-plan <work-id>           Read ordered release steps and the Outcome check.`,
                },
                {
                    command: 'set-release-plan',
                    text: `  set-release-plan <work-id> --revision N --file F
                                    Save {steps:[{id,who,what}],outcomeCheck:"observable check"}.
                                    A changed plan needs fresh evidence; old versions remain.`,
                },
                {
                    command: 'complete-release-step',
                    text: `  complete-release-step <work-id> --revision N --step ID --identity person --evidence proof
                                    Record done evidence after preceding steps are done.`,
                },
                {
                    command: 'record-outcome-check',
                    text: `  record-outcome-check <work-id> --revision N --result passed|failed --identity person --evidence proof [--input-digest digest]
                                    Record the final observable check after release steps.`,
                },
            ],
        },
        {
            heading: 'Retro, optional picks remain available after merge',
            entries: [
                {
                    command: 'retro',
                    text: `  retro <work-id>                  Read suggestions, the board choice and capture receipts.`,
                },
                {
                    command: 'propose-retro',
                    text: `  propose-retro <work-id> --revision N --file F
                                    At handback, before merge, save [{title,description,
                                    repository,kind}] (bug/feature/improvement), or [].
                                    Refused once the delivery PR is observed merged.
                                    Only board buttons choose and create follow-ups.`,
                },
            ],
        },
        {
            heading: 'Validation records, local only and requiring no revision',
            entries: [
                {
                    command: 'run-check',
                    text: `  run-check <work-id> --role R [--live] [--reason X] -- <command>
                                    Record a check, wait for a heavy command slot as
                                    heavy does, then run it and exit with its status.
                                    The tree and start time are recorded once the
                                    slot is held.`,
                },
                {
                    command: 'reuse-check',
                    text: `  reuse-check <work-id> --check ID --role R --reason X
                                    Reuse an eligible non-live pass on the current tree.`,
                },
                {
                    command: 'set-check-list',
                    text: `  set-check-list <work-id> --file F Save [{"command":["pnpm","test"],"folder":"."}].
                                    Commands and folders match exactly. Slices use their build.`,
                },
                {
                    command: 'checks',
                    text: `  checks <work-id>                 Print the list, runs, reuses and failure states as JSON.`,
                },
                {
                    command: 'describe-failure',
                    text: `  describe-failure <check-id> --file F
                                    Save {"tests":["test name"],"diagnosis":"cause"}.`,
                },
                {
                    command: 'resolve-failure',
                    text: `  resolve-failure <check-id> --reason X
                                    Close a failure with its cause or fix. A pass never closes it.`,
                },
            ],
        },
        {
            heading: 'Heavy commands, needing no work ID or board',
            entries: [
                {
                    command: 'heavy',
                    text: `  heavy [--data-dir D] -- <command>
                                    Wait for a free slot, then run the command and
                                    exit with its status. Slots live in the data
                                    folder and are shared by every build, project
                                    and worktree on this machine. The heavy command
                                    limit, set in the board's Settings, is the
                                    number of slots. The command's words run
                                    without a shell, so use sh -c for a compound
                                    command. It gets no stdin. A heavy command
                                    inside one holding a slot runs at once. If the
                                    slots can't be used, it runs anyway after a
                                    warning. A termination signal reaches only the
                                    command's process group, which is killed if it
                                    is still running a few seconds later. Exits 2
                                    with no command, 127 when the command isn't
                                    found, 126 when it can't start otherwise, and
                                    128 plus N when signal N kills it.
                                    The limit applies only to commands run by heavy
                                    or run-check. It doesn't cap a command's own workers,
                                    control other applications, or guarantee free
                                    CPU or memory.`,
                },
            ],
        },
        {
            heading: 'Identifiers',
            intro: `  A work ID names one work record for its whole life. create and import print it.
  A ticket is a published ticket reference, owner/name#12. A record holds at most
  one, and attaching it keeps the work ID.
  A repository is the repository's name on the board, owner/name.`,
        },
        {
            heading: 'Run settings, local only',
            entries: [
                {
                    command: 'role-launch',
                    text: `  role-launch <work-id> --run-id ID --role R --capabilities F --task F
                                    Record the attempt and print delegate_task arguments.
                                    F is T3 orchestrator_capabilities JSON (search omitted
                                    models first); task is the role's brief as text.
                                    Names the skill entries and CLI of the run's latest board
                                    launch, else of the LAR_FACTORY_{BIN,SHAPE_SKILL,BUILD_SKILL}
                                    environment. Optional --execution-id reuses an attempt;
                                    --isolation shared|worktree overrides the role default.`,
                },
                {
                    command: 'role-finish',
                    text: `  role-finish <work-id> --execution-id ID [--file F]
                                    Read T3's task result JSON (stdin by default), record
                                    and compare it. Failure sets Needs you and exits 1.`,
                },
                {
                    command: 'run-settings',
                    text: `  run-settings <work-id> [--run-id ID]
                                    Print immutable snapshots and role execution evidence.`,
                },
                {
                    command: 'snapshot-run',
                    text: `  snapshot-run <work-id> --revision N --file F
                                    Resolve saved Settings once for F's stable runId.`,
                },
                {
                    command: 'start-role-run',
                    text: `  start-role-run <work-id> --revision N --file F
                                    Record a role attempt and its frozen requested settings.`,
                },
                {
                    command: 'finish-role-run',
                    text: `  finish-role-run <work-id> --revision N --file F
                                    Record actual settings from a T3 report and the result.`,
                },
            ],
        },
        {
            heading: 'Group upkeep, local and deterministic (no tracker reads)',
            entries: [
                {
                    command: 'map-history',
                    text: `  map-history <group-id>            Print retained earlier map prose.`,
                },
                {
                    command: 'reconcile',
                    text: `  reconcile <group-id>              List changed sources and mechanical holds as a fingerprinted checklist.`,
                },
                {
                    command: 'resolve-reconcile',
                    text: `  resolve-reconcile <group-id> --item KEY --digest H --evidence TEXT
                                    Record a source-change review. Mechanical holds require their fix.`,
                },
                {
                    command: 'release-steps',
                    text: `  release-steps <group-id>           Read release steps and ships-with pairs.`,
                },
                {
                    command: 'set-release-plan',
                    text: `  set-release-plan <group-id> --revision N --file F
                                    Use canonical {steps:[{id,who,what,shipsWith?:[work IDs]}],outcomeCheck:text}.`,
                },
            ],
        },
        {
            heading: 'Reads',
            entries: [
                {
                    command: 'select-reviewers',
                    text: `  select-reviewers <work-id> --base SHA --head SHA [--run-id ID]
                   [--escalations F]
                                    Choose reviewers from saved settings and the exact
                                    committed diff in the current build checkout.
                                    Print run/skip reasons, evidence and trigger version.
                                    F is Code's JSON list of {"reviewer":ID,
                                    "requestedBy":"code","reason":text}. Only skipped,
                                    non-never reviewers gain an escalation; run each once.`,
                },
                {
                    command: 'concept-build-plan',
                    text: `  concept-build-plan <work-id>      Read all concept start holds and the saved run.`,
                },
                {
                    command: 'set-build-run',
                    text: `  set-build-run <work-id> --revision N --state running|paused
                                    Start only after every preflight hold clears, or pause.`,
                },
                {
                    command: 'work-order',
                    text: `  work-order <work-id> [--json]     Report group order, briefs, gates, blockers and waits.`,
                },
                {
                    command: 'read',
                    text: `  read <work-id>                    Print one record.`,
                },
                {
                    command: 'context',
                    text: `  context <work-id>                 Print the markdown the record began with.`,
                },
                {
                    command: 'list',
                    text: `  list [--repository R] [--status S] [--kind K]
                                    Print matching records, Queued ones in Queue order.`,
                },
                {
                    command: 'kind-disagreement',
                    text: `  kind-disagreement <work-id>       Read the ticket and print {disagreement}, null when
                                    the board would show none: ticketKind (null for none),
                                    changed, kept, the swap change-kind would make, its
                                    note, and accessProblem when this login can't make it.`,
                },
            ],
        },
        {
            heading: 'Changes',
            intro: `  Each change except create and import needs --revision, the revision you last
  read. Unrelated changes are reapplied automatically. Conflicting fields are
  named on stderr; reread the record and decide whether to reapply the write.`,
            entries: [
                {
                    command: 'create',
                    text: `  create --title X --repository R --kind K [--status S] [--ticket T] [--file F]
                                    Make a record titled X, a single line, with the
                                    markdown in F as its initial context. Status
                                    defaults to List. create alone stays local.
                                    --request-id ID reuses a capture on reruns.`,
                },
                {
                    command: 'create-parts',
                    text: `  create-parts <group-id> --revision N --file F
                                    Atomically save {map,parts:[{key,title,repository,kind,
                                    body,blockerIds,ticketRequestId?}]}. $key names a new
                                    blocker; \${key} in text inserts its work ID. Each build
                                    declares Blocked by: backtick IDs or none. Ticket UUID
                                    requests commit locally; provider writes retry safely.`,
                },
                {
                    command: 'sync-part-tickets',
                    text: `  sync-part-tickets <group-id>      Retry durable ticket requests after local growth commits.`,
                },
                {
                    command: 'sync-blockers',
                    text: `  sync-blockers <group-id> --file F Sync brief Blocked by declarations and map
                                    Blocker: consumer-ID <- prerequisite-ID lines. F is
                                    {revisions:{ID:N}} for group and edge endpoints.
                                    Cycles, retired and redundant blockers reject all writes.`,
                },
                {
                    command: 'refresh-projections',
                    text: `  refresh-projections <group-id> --file F
                                    Save reviewed current prose together: {revisions:{ID:N},
                                    answers:{ID:text},map?}. All group revisions required.
                                    Old answers remain history. Reconcile checks sources
                                    behind current answers and stage prose independently.`,
                },
                {
                    command: 'create-part',
                    text: `  create-part --parent ID --revision N --title X --repository R --kind build|decision
              --file F [--blocked-by ID]...
                                    Atomically create a Queued delivery part with its
                                    body, parent and blockers. N is the parent's revision.
                                    R may differ from the parent's repository.`,
                },
                {
                    command: 'import',
                    text: `  import --title X --repository R --kind K --ticket T [--status S] [--file F]
                                    Print the record holding T, making it first if
                                    none does. Repeating it never makes a second one
                                    and never changes the title or initial context.`,
                },
                {
                    command: 'update',
                    text: `  update <work-id> --revision N [--status S] [--kind K]
                                    [--decision-method grill|prototype|research|task|none]
                                    Changes the record alone. --kind writes nothing to
                                    the ticket; change-kind does.`,
                },
                {
                    command: 'change-kind',
                    text: `  change-kind <work-id> --revision N --kind bug|feature|improvement
                                    Give the record this kind and swap it on its ticket,
                                    as item details does: it removes the other kinds'
                                    mapped labels and the kind names, and adds the new
                                    kind's mapped labels and type. Without access for a
                                    write it needs, only the record changes. If a write
                                    fails, the record keeps its kind and the error says
                                    what changed; run it again to finish. Only change a
                                    ticket when the user said yes.`,
                },
                {
                    command: 'record-kind-answer',
                    text: `  record-kind-answer <work-id> --revision N --answer keep|update
                     --ticket-kind bug|feature|improvement|none
                                    Record the user's answer about the record's kind
                                    and the ticket's. Changing the record's kind drops it.`,
                },
                {
                    command: 'attach-ticket',
                    text: `  attach-ticket <work-id> --revision N --ticket T`,
                },
                {
                    command: 'create-ticket',
                    text: `  create-ticket <work-id> --revision N --request-id ID [--retro]
                                    Create and attach an issue, keeping the work ID.
                                    Sends the description, or a current passing Spec
                                    with Original when enabled. Uses kind mappings.
                                    --retro obeys the retro capture setting and sends
                                    the description. Reuse ID to recover a lost result.
                                    A failed create leaves the record local.`,
                },
                {
                    command: 'retitle',
                    text: `  retitle <work ID> --revision N --title X`,
                },
                {
                    command: 'title-history',
                    text: `  title-history <work ID>`,
                },
                {
                    command: 'decision-answer',
                    text: `  decision-answer <work-id>        Current answer or its replacing reference.`,
                },
                {
                    command: 'answer-history',
                    text: `  answer-history <work-id>          Explicit version history.`,
                },
                {
                    command: 'supersede-answer',
                    text: `  supersede-answer <work-id> --revision N --file F
                                    F: {answerRevision,by:{kind,workId,revision,answerRevision?|gateId?},affected:[{workId,revision}]}`,
                },
                {
                    command: 'merge-build',
                    text: `  merge-build <work-id> --revision N --file F
                                    F: {into,revisions:{ID:N},dependencyRevisions?:{ID:N}}
                                    Revisions cover survivor, edge endpoints and parent.`,
                },
                {
                    command: 'set-aside',
                    text: `  set-aside <work-id> --revision N [--file F] [--reason X]
                                    Resolve every dependent atomically. F is JSON:
                                    [{workId,revision,action,reason,blockerId?,blockerRevision?}]
                                    action: replace, remove or hold.
                                    --reason retains one line explaining a shaping close.`,
                },
                {
                    command: 'set-aside-history',
                    text: `  set-aside-history <work-id>        Read the retained dependent dispositions.`,
                },
                {
                    command: 'restore',
                    text: `  restore <work-id> --revision N    Bring a set-aside record back.`,
                },
                {
                    command: 'set-needs-you',
                    text: `  set-needs-you <work-id> --revision N --reason X
                                    Set Status to Needs you and save its reason atomically.`,
                },
                {
                    command: 'clear-needs-you',
                    text: `  clear-needs-you <work-id> --revision N --status S
                                    Clear the reason and restore the saved Status atomically.
                                    S cannot be Needs you or Done.`,
                },
                {
                    command: 'snapshot-skills',
                    text: `  snapshot-skills <work-id> --revision N [--skill S]...
                                    Record the project skills selected as the build
                                    starts; give none for an empty selection. A
                                    build snapshots once, so later selections
                                    change only future builds.`,
                },
            ],
        },
        {
            heading: 'Structure',
            intro: `  A concept owns decisions and builds. Buildable work owns slices, including
  bugs, features, improvements and issues. A record has at
  most one parent. A blocker is a record the work waits on; a record can't block
  itself or close a cycle. Each change bumps the revision of both records.`,
            entries: [
                {
                    command: 'sync-structure',
                    text: `  sync-structure <work-id>          Suspended; local legacy content is retained.
                                    No structural tracker writes run. Pending data
                                    and historical recovery material are retained.
                                    Queue order, Status, slices and progress stay local.
                                    Whole gated briefs use the separate Spec path.`,
                },
                {
                    command: 'set-parent',
                    text: `  set-parent <work-id> --revision N --parent P
                                    Put the record under P. Clear an old parent first.`,
                },
                {
                    command: 'clear-parent',
                    text: `  clear-parent <work-id> --revision N`,
                },
                {
                    command: 'add-blocker',
                    text: `  add-blocker <work-id> --revision N --blocker B
                                    Record that the work waits on B.`,
                },
                {
                    command: 'remove-blocker',
                    text: `  remove-blocker <work-id> --revision N --blocker B`,
                },
                {
                    command: 'children',
                    text: `  children <work-id>                Print the records it owns.`,
                },
                {
                    command: 'blockers',
                    text: `  blockers <work-id>                Print the records it waits on, then the unmet
                                    Dependencies holding it.`,
                },
                {
                    command: 'dependents',
                    text: `  dependents <work-id>              Print the records that wait on it.`,
                },
            ],
        },
        {
            heading: 'Completion',
            intro: `  Completion comes from the records alone; a Status, a ticket closing or a
  thread ending never completes work. A build, or any other record that becomes
  a PR, completes once its recorded PR is observed merged. A slice completes once
  it is finished. A decision completes once its answer and domain drafts are
  recorded and its concept's map is written after them. Concept refinement needs
  a nonempty map, Fog gone and every active decision incorporated into that map.
  Proposed builds need not be ready or merged for refinement. Concept delivery
  needs active builds, Fog gone and every active decision and build complete.
  An unfinished concept with no active builds has no delivery planned and stays
  incomplete. Previously finished history is preserved. Refinement alone neither
  starts retention nor releases blockers. An unmet Dependency holds its build.
  Work can start once each of its blockers is complete and no unmet Dependency
  holds it.`,
            entries: [
                {
                    command: 'refinement',
                    text: `  refinement <work-id>              Print concept refinement and incomplete reasons.`,
                },
                {
                    command: 'completion',
                    text: `  completion <work-id>              Print whether the record is complete and each
                                    reason it isn't.`,
                },
                {
                    command: 'waiting-on',
                    text: `  waiting-on <work-id>              Print its blockers that aren't complete, then
                                    the unmet Dependencies holding it, with the
                                    reasons. Work can start once this prints [].`,
                },
                {
                    command: 'set-fog',
                    text: `  set-fog <work-id> --revision N --fog gone|remaining
                                    Record whether a concept's Fog is gone.`,
                },
                {
                    command: 'finish',
                    text: `  finish <work-id> --revision N     Record that a slice merged into its build branch.`,
                },
            ],
        },
        {
            heading: 'Content',
            intro: `  A concept holds a map; a decision holds text, a confirmed answer and domain
  drafts; other records hold briefs. Domain docs OFF means no drafts and Domain
  docs says none; legacy private reads as OFF. With it ON, drafts go in the
  whole gated brief and build PR. A --file of - reads standard input.
  Onboarded repositories default issue creation for Add item and retro, and Spec
  writing, to ON. Verified Access and Azure read-only restrictions control writes.
  create-ticket sends a description, or a current passing brief as Spec with
  collapsed Original when enabled. Gating a ticket-backed ordinary brief queues
  the whole Spec automatically, including tickets authored by other people.
  Concepts, decisions, slices and Dependency tickets are excluded.
  Once synced, the ticket is the source of truth; the record keeps a copy for
  gates and builds. Before the first Spec or with the setting OFF, briefs stay
  local. Neither structure sync nor Spec sync writes factory progress.`,
            entries: [
                {
                    command: 'set-body',
                    text: `  set-body <work-id> --revision N --body brief|decision|map|answer|domain-drafts
           --file F
                                    Replace the body with the markdown in F.`,
                },
                {
                    command: 'body',
                    text: `  body <work-id> --body B           Print the body as markdown. Brief reads refresh
                                    active Specs; reread the revision after a refresh.`,
                },
                {
                    command: 'set-phase',
                    text: `  set-phase <work-id> --revision N --phase P
                                    P is one of plan, implement, domain-docs,
                                    full-checks, review, approve, checks, retro.`,
                },
                {
                    command: 'set-pr',
                    text: `  set-pr <work-id> --revision N --pr owner/name#12
                                    Record the PR the build delivers through. A
                                    record holds one current PR; setting another
                                    keeps the earlier one as history.`,
                },
                {
                    command: 'pr-history',
                    text: `  pr-history <work-id>              Print the PRs the record held before its current one.`,
                },
                {
                    command: 'record-review-round',
                    text: `  record-review-round <work-id> --revision N --file F
                                    Fills selection/escalation/skip reasons from saved
                                    select-reviewers output; empty unchecked notes are omitted.
                                    Record the build's next review round from the
                                    JSON in F: {"base": sha, "reviewers": [{"axis",
                                    "verdict", "notChecked"?, "escalation"?, "findings": [{"severity",
                                    "summary", "disposition", "reason"?}]}]}. Escalation is
                                    {"requestedBy":"code","reason":text}; never wins.
                                    Axes are built-in or saved custom reviewer IDs; verdicts
                                    approve, changes and skipped; severities blocker,
                                    should and nit; dispositions open, fixed and
                                    rejected. A skipped axis or a rejection needs a
                                    reason. A round with any bad part records nothing.`,
                },
                {
                    command: 'set-disposition',
                    text: `  set-disposition <work-id> --revision N --round R --axis A --finding K
                  --disposition D [--reason X]
                                    Change what became of the axis's Kth finding.`,
                },
                {
                    command: 'review-rounds',
                    text: `  review-rounds <work-id>           Print the build's review rounds.`,
                },
            ],
        },
        {
            heading: 'Verify evidence, local only',
            entries: [
                {
                    command: 'verification',
                    text: `  verification <work-id>            Print the current head, result and fix handoff.`,
                },
                {
                    command: 'verification-head',
                    text: `  verification-head <work-id> --pr owner/name#N --head SHA
                                    Record a fresh provider head; a push invalidates a pass.`,
                },
                {
                    command: 'record-verification',
                    text: `  record-verification <work-id> --revision N --file F
                                    Refused for agents: the user records Verify in the board.
                                    A board failure needs a note and resumes the same build
                                    through the board. Agents never invent the user's result.`,
                },
            ],
        },
        {
            heading: 'Frozen build test runtime',
            entries: [
                {
                    command: 'run-test',
                    text: `  run-test ID --role ROLE [--record] [--live] [--reason WHY] -- COMMAND
                                    All test runs use the frozen run runtime or hold; --record uses run-check.`,
                },
            ],
        },
        {
            heading: 'Brief gate',
            entries: [
                {
                    command: 'gate',
                    text: `  gate <work-id>                    Reread the ticket Spec, then print the brief digest,
                                    gate history and specSync warnings or held edits.
                                    Review the refreshed brief and revision before gating.`,
                },
                {
                    command: 'doubt-package',
                    text: `  doubt-package <work-id>           Print the exact brief and affected-work package for Doubt.`,
                },
                {
                    command: 'record-doubt',
                    text: `  record-doubt <work-id> --digest H --identity I --evidence E
                                    Bind Doubt to its package.`,
                },
                {
                    command: 'gate-batch',
                    text: `  gate-batch --file work-ids.json   Print complete briefs, Doubt results and the batch digest.`,
                },
                {
                    command: 'record-gate-batch',
                    text: `  record-gate-batch --file manifest.json --digest H --identity I --evidence E
                                    Refused for agents: ask the user to Approve briefs in the board.`,
                },
                {
                    command: 'begin-pr-amendment',
                    text: `  begin-pr-amendment <work-id> --feedback URL|verify:RESULT_ID [--affected work-ids.json]
                                    Verify and record the human decision before changing scope or brief.`,
                },
                {
                    command: 'pr-amendment',
                    text: `  pr-amendment <work-id>            Display all corrected linked content and gates as one digest.`,
                },
                {
                    command: 'approve-pr-amendment',
                    text: `  approve-pr-amendment <work-id> --file display.json --digest H --feedback URL|verify:RESULT_ID
                                    Approve the exact scope correction requested by a write-access human.`,
                },
                {
                    command: 'record-gate',
                    text: `  record-gate <work-id> --file display.json --digest H --identity I --evidence E
                                    Refused for agents: ask the user to Approve brief in the board.
                                    Use its board wait; never save a generic Needs you duplicate.`,
                },
            ],
            outro: `  Spec writes preserve prior text as Original. A digest on GitHub or revision on
  Azure identifies tracker edits; an unchanged ticket keeps an unsent brief.
  Concurrent tracker text wins, with the unsent text retained in gate history.
  GitHub rereads just before writing but has no conditional body update, leaving
  a small race. Azure tests the revision and uses Repro Steps for Bugs.
  GitHub edits without verified write provenance wait for Accept or Reject in
  details before use. Details saves approve the exact Spec and queue its write.
  Build starts reread the ticket, using the last copy with a warning on failure.
  Edits leave an already running build as it started. Removing Spec markers makes
  the whole description the Spec. Adding a marked ticket on another machine uses
  Original as context and restores no local brief or gate history.`,
        },
        {
            heading: 'Provider observations',
            intro: `  An observation is the last read of the record's ticket or current PR from its
  provider, kept with the time it was read. A newer read replaces it. A failed
  read keeps it and records when and why the read failed. Spec reads also sync
  trusted tracker title and main-text edits, retaining Status and initial context.
  A merged PR finishes the work; replacing the PR drops its observation.`,
            entries: [
                {
                    command: 'observe',
                    text: `  observe <work-id> --revision N --of ticket --state open|closed|not-found
          [--assignee A]`,
                },
                {
                    command: 'observe',
                    text: `  observe <work-id> --revision N --of pr --state open|merged|closed
                                    Record a successful read. A closed PR is
                                    closed unmerged.`,
                },
                {
                    command: 'observe-failure',
                    text: `  observe-failure <work-id> --revision N --of ticket|pr --failure F
                                    Record that a read failed with reason F.`,
                },
                {
                    command: 'observations',
                    text: `  observations <work-id>            Print the ticket's observation, then the PR's.`,
                },
            ],
        },
        {
            heading: 'Dependencies',
            intro: `  A Dependency is a change the work needs in a repository you don't work on,
  delivered by the team that owns it. It lives inside one work record, has its
  own ID and revision, and holds only the builds it blocks, each in the same
  work tree as its record. Each block change bumps the build's revision too.
  Only you decide it is met: observations of its ticket and PRs never set or
  clear the mark, and never delete it or its handover. An observation that
  changes after you marked it met flags it for review and leaves it met; marking
  it met again clears the flag. Retention keeps a record while it holds a
  Dependency or one blocks it. Dependency commands take a Dependency ID.`,
            entries: [
                {
                    command: 'add-dependency',
                    text: `  add-dependency <work-id> --file F Add a Dependency from the JSON in F: {"need",
                                    "owner", "contract"?, "evidence"?, "ticket"?,
                                    "pullRequests"?: [...], "handover"?, "proofState"?}. need says
                                    what is needed and why; owner names the owning
                                    repository or team. Prints its Dependency ID.`,
                },
                {
                    command: 'dependencies',
                    text: `  dependencies <work-id>            Print the Dependencies the record holds.`,
                },
                {
                    command: 'dependency',
                    text: `  dependency <dependency-id>        Print one Dependency.`,
                },
                {
                    command: 'update-dependency',
                    text: `  update-dependency <dependency-id> --revision N --file F
                                    Change the fields in the JSON in F; a null
                                    ticket removes it. Observations of a ticket or
                                    PR it no longer names are dropped. proofState is
                                    pending (default), submitted (evidence awaiting
                                    the user) or insufficient. Editing evidence resets
                                    it to pending unless explicitly submitted.`,
                },
                {
                    command: 'add-dependency-block',
                    text: `  add-dependency-block <dependency-id> --revision N --build B
                                    Record that the Dependency holds the build B.`,
                },
                {
                    command: 'remove-dependency-block',
                    text: `  remove-dependency-block <dependency-id> --revision N --build B`,
                },
                {
                    command: 'observe-dependency',
                    text: `  observe-dependency <dependency-id> --revision N --subject S --state K
                     [--detail X]
                                    Record the latest read of S, its ticket or one
                                    of its PRs. K is open, closed, merged, reopened,
                                    deleted, access-lost or read-failed; X is what
                                    the provider said, such as why a read failed.
                                    A failed read or lost access keeps the last
                                    read that answered beside it.`,
                },
                {
                    command: 'mark-met',
                    text: `  mark-met <dependency-id> --revision N --identity I
                                    Record that you, I, decided it is met.`,
                },
                {
                    command: 'clear-met',
                    text: `  clear-met <dependency-id> --revision N`,
                },
                {
                    command: 'replace-dependency',
                    text: `  replace-dependency <dependency-id> --revision N --build B
                                    Make every build it holds wait on the build B
                                    instead, all in one change. The Dependency and
                                    its met mark stay. Without this, onboarding its
                                    repository later leaves the Dependency as it is.`,
                },
            ],
        },
        {
            heading: 'Threads and launch intents',
            intro: `  A thread ID is T3's. A launch intent is recorded before the board or a factory thread asks T3 to
  start a thread, and resolved once T3 answers, so a restart finds the start
  instead of making a second one. lar-work never starts or checks a thread.
  A purpose is a lowercase word naming what the thread does, such as build.`,
            entries: [
                {
                    command: 'add-thread',
                    text: `  add-thread <work-id> --revision N --thread T --purpose P`,
                },
                {
                    command: 'confirm-thread-deleted',
                    text: `  confirm-thread-deleted <work-id> --revision N --thread T`,
                },
                {
                    command: 'set-build-branch',
                    text: `  set-build-branch <work-id> --revision N --branch B`,
                },
                {
                    command: 'invalidate-gate',
                    text: `  invalidate-gate <work-id> --revision N
                                    Require a new gate, retaining text and history.`,
                },
                {
                    command: 'reset-build',
                    text: `  reset-build <work-id> --revision N
                                    Delete owned slices and clear the build phase.`,
                },
                {
                    command: 'threads',
                    text: `  threads <work-id>                 Print the record's threads.`,
                },
                {
                    command: 'record-intent',
                    text: `  record-intent <work-id> --revision N --purpose P
                                    Print the record and the new intent.`,
                },
                {
                    command: 'intents',
                    text: `  intents [--repository R] [--unresolved]
                                    Print launch intents, oldest first.`,
                },
                {
                    command: 'resolve-intent',
                    text: `  resolve-intent <work-id> --revision N --intent I (--thread T | --failure F)
                                    Resolve the intent to T3's thread T, which joins
                                    the record's threads, or to failure F. An intent
                                    resolves once.`,
                },
            ],
        },
        {
            heading: 'Retention and export',
            intro: `  A record is finished once its delivery PR shows it, and the board finishes a
  decision or concept once it is complete; a Status or a closed ticket never
  finishes it. By default this machine keeps finished and set-aside
  records indefinitely and hides them 7 days after they were finished or set
  aside. Deleting them after a number of days is a separate choice.`,
            entries: [
                {
                    command: 'retention',
                    text: `  retention [--hide-after N] [--delete-after N|never]
                                    Print this machine's retention setting, after
                                    saving the given changes to it.`,
                },
                {
                    command: 'hidden',
                    text: `  hidden                            Print the records the setting hides now.`,
                },
                {
                    command: 'delete-expired',
                    text: `  delete-expired                    Delete the records the setting deletes now, with
                                    their bodies, review rounds, threads and intents.
                                    Prints the deleted work IDs, and each due record
                                    kept because a kept record it owns or that waits
                                    on it still needs it, or a Dependency it holds or
                                    that blocks it, with the reason.`,
                },
                {
                    command: 'export',
                    text: `  export <work-id> --to D           Write the record's brief, decision or map, its
                                    Dependencies, and a concept's decisions, as
                                    markdown files in the existing folder D, named
                                    from each one's first heading. Prints the paths. The files are a copy
                                    to read; changing them changes no record.`,
                },
            ],
        },
        {
            heading: 'Options',
            intro: `  --data-dir D   Use the work-record database in folder D instead of the
                 factory's data folder (${workRecordsPath()}), and the
                 retention setting there.
  --help         Print this help, or use lar-work <command> --help for one command.`,
        },
        {
            heading: 'Errors',
            intro: `  A failure prints "lar-work: <reason>" on stderr and exits with 1. The reason
  names the record, ticket or file involved, never a credential. Usage mistakes
  exit with 2. Failed local changes write nothing. A failed ticket create leaves
  its capture local; an uncertain create must reuse its request ID and never
  create another issue. A failed Spec write keeps the local brief pending and
  reports its error without undoing the gate or Ready.`,
        },
    ];
}

function renderSection(section: HelpSection, entries?: readonly HelpEntry[]): string {
    const selected = entries ?? section.entries ?? [];

    return [section.heading, section.intro, ...selected.map((entry) => entry.text), entries ? undefined : section.outro]
        .filter((part): part is string => Boolean(part))
        .join('\n');
}

/** Full usage text for `lar-work --help` and `lar-work` with no command. */
export function formatFullHelp(): string {
    return `${[HELP_HEADER, ...helpSections().map((section) => renderSection(section))].join('\n\n')}\n`;
}

/** Usage text scoped to one subcommand, derived from the same sections as `formatFullHelp`. */
export function formatSubcommandHelp(command: string): string | null {
    const sections: string[] = [];

    for (const section of helpSections()) {
        const matching = (section.entries ?? []).filter((entry) => entry.command === command);

        if (matching.length) sections.push(renderSection(section, matching));
    }

    return sections.length ? `${sections.join('\n\n')}\n` : null;
}
