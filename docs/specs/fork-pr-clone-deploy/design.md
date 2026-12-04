# Design Document: fork-pr-clone-deploy

## Overview

**Purpose**: Restore same-repository PR preview deployments and make fork contributions deployable
by copying an approved fork PR into the base repository as a clone PR.
**Users**: Maintainers and reviewers with write access merge clone PRs; contributors keep working on
their forks; the deploy pipeline runs unchanged against clone branches.
**Impact**: Removes the ASN-1 deployment gate and triggers, and adds a two-stage privileged
automation (unprivileged review signal → `workflow_run` consumer) plus a guarded refresh path.

### Goals
- `deploy_to_netlify.yaml` behaves exactly as before ASN-1 (`opened`, `synchronize`, `closed`).
- One clone PR per approved fork PR, same base branch, same commits, linked both ways.
- Clone refreshes reuse the same branch and are gated on an approval of the exact head SHA.
- Failures (conflicts, token problems) are explained on the original PR.
- No fork code executes in a secret-bearing context before a qualifying approval.

### Non-Goals
- Replacing `GH_TOKEN` with a GitHub App or OIDC credential.
- Auto-merging or auto-approving anything.
- Changing Netlify environment naming, alias computation, or deployment mechanics.
- Contributor-facing documentation of the flow (candidate follow-up).

## Boundary Commitments

### This Spec Owns
- Revert of commit `82b7bc27d34614df3819f913567d4b16bdc406f6` and deletion of the six ASN-1 files.
- The clone workflow pair (`fork_pr_review_signal.yaml`, `clone_fork_pr.yaml`) and the scripts under
  `.github/scripts/clone-fork-pr*`.
- Clone identity: `owner-pr-<original-number>` branch naming, clone PR body/comment markers.
- Eligibility rules: fork detection, approving-reviewer permission, per-commit approval, self and
  read-only approval rejection.
- Clone lifecycle: create, refresh, conflict/token failure reporting, closing the original PR after
  the clone merges.

### Out of Boundary
- `deploy_to_netlify.yaml` internals beyond the restored trigger list; environment/alias semantics
  and `delete_resources` behavior stay as they are.
- Repository settings (environments, secrets, branch protections) — only documented, never mutated.
- Same-repo PR review policy, release/rebase/publish workflows, and Netlify site configuration.
- Credential provisioning: whether `GH_TOKEN` exists and carries scopes is an environment fact, not
  code; the workflow must fail actionably if it does not.

### Allowed Dependencies
- GitHub Actions events: `pull_request_review`, `workflow_run`, `pull_request_target`.
- GitHub REST API via the preinstalled `gh` CLI (`pulls`, `reviews`, `collaborators`,
  `issues/comments`, `git/refs`, `actions/runs`).
- Git CLI on `ubuntu-latest` for fetch/cherry-pick/push.
- Existing repository secret `GH_TOKEN`; pinned `actions/checkout` and `actions/setup-node`
  (`49933ea5288caeca8642d1e84afbd3f7d6820020`, v4.4.0) as already used in this repository.
- No Actions beyond those two pinned first-party actions; no npm dependencies.

### Revalidation Triggers
- Changing the clone branch naming (`owner-pr-<n>`), because `delete_resources` and the close job
  both pattern-match it.
- Changing the review-signal workflow name, because `workflow_run.workflows` matches it by name.
- Changing the clone PR body marker, because duplicate detection and original-PR linkage depend on it.
- Changing `GH_TOKEN` to a different secret or an App token.
- Any change to `deploy_to_netlify.yaml` triggers, because clone PRs depend on `opened`/`synchronize`.

## Architecture

### Existing Architecture Analysis
- The repository drives everything through GitHub Actions; `.github/workflows/deploy_to_netlify.yaml`
  is the only deployment entry point and is triggered purely by `pull_request` activity.
- ASN-1 added a parallel `pull_request_target` + `workflow_run` pipeline
  (`netlify_deployment.yaml`) with a shared `netlify-gate.cjs` / `netlify-policy.cjs` pair, plus a
  review signal workflow. All of it is being removed; the script/test split is the pattern worth
  keeping.
- `delete_resources` already handles post-merge cleanup by `github.head_ref` and PR number, so clone
  branches and environments clean themselves up.

### Architecture Pattern & Boundary Map

Pattern: **unprivileged signal → privileged escalation**, with pure policy separated from side
effects (testable core, thin executor). The label-triggered path adds a `pull_request_target`
`labeled` event (filtered to `deploy-preview`) that reuses the same executor/policy without
requiring the `workflow_run` default-branch dependency, making the approval→clone flow testable
on `develop` before the workflows reach `main`. The label is a wake-up call, not a bypass —
eligibility is re-verified via the REST API.

```mermaid
flowchart LR
  subgraph Fork
    F[Fork PR head branch]
  end
  subgraph Base[Base repository]
    RS[fork_pr_review_signal.yaml<br/>permissions: none]
    CW[clone_fork_pr.yaml<br/>GH_TOKEN + write perms]
    P[clone-fork-pr-policy.cjs<br/>pure decisions]
    X[clone-fork-pr.cjs<br/>git + gh executor]
    NB[owner-pr-N branch]
    CP[Clone PR]
    DP[deploy_to_netlify.yaml<br/>restored triggers]
    LB[Label deploy-preview<br/>pull_request_target labeled]
  end

  Maintainer -->|approve review| RS
  RS -->|workflow_run completed| CW
  ForkPush[Fork push] -->|pull_request_target synchronize| CW
  CloneMerge[Clone merged] -->|pull_request_target closed| CW
  Label[Maintainer applies
deploy-preview label] -->|pull_request_target labeled| CW
  CW --> P
  CW --> X
  P -->|eligible| X
  X -->|fetch pull/N/head, cherry-pick, push| NB
  X -->|create/update PR| CP
  CP -->|pull_request opened/synchronize| DP
  X -->|comments| F
```

**Architecture Integration**:
- Selected pattern: event-driven signal/escalation with a pure-policy core.
- Boundaries: the signal workflow contains no logic; the workflow file declares triggers, permissions,
  and concurrency; the policy module owns all eligibility decisions; the executor owns git and API
  side effects.
- Existing patterns preserved: pinned `actions/checkout` commits, `gh api` usage through
  `GH_TOKEN`, `node --test` for script tests, `::error::` annotations on failure.
- New components rationale: policy/executor split keeps the security-relevant rules unit-testable
  without mocking GitHub; the signal workflow is the only way to reach a privileged run from a fork
  review.
- Steering compliance: no steering documents exist in this repository yet; conventions were taken
  from the existing workflows and ASN-1 scripts.

### Technology Stack

| Layer | Choice / Version | Role in Feature | Notes |
|-------|------------------|-----------------|-------|
| CI orchestration | GitHub Actions (`ubuntu-latest`) | Event routing, permissions, concurrency | Two workflows; `workflow_run` requires both files on the default branch |
| Automation runtime | Node.js 26 (latest LTS) | Policy + executor scripts, tests | Matches `package.json` `engines.node: >=26`; installed with pinned `actions/setup-node` (`node-version: 26`) |
| SCM operations | `git` CLI | Fetch PR ref, cherry-pick, force-with-lease push | `--no-merges` pick range from merge-base |
| API access | `gh` CLI (preinstalled) | PRs, reviews, permissions, comments, refs | Authenticated with `secrets.GH_TOKEN` |
| Test runner | `node --test` | Unit tests for policy and executor helpers | Run locally and as a step in the clone workflow before any branch work |

## File Structure Plan

### Directory Structure
```
.github/
├── workflows/
│   ├── deploy_to_netlify.yaml          # restored triggers only (revert)
│   ├── fork_pr_review_signal.yaml      # new: secretless review signal, permissions: {}
│   └── clone_fork_pr.yaml              # new: privileged clone/refresh/close orchestration
└── scripts/
    ├── clone-fork-pr-policy.cjs        # new: pure eligibility + naming + marker helpers
    ├── clone-fork-pr.cjs               # new: entrypoint; git/gh side effects for each event
    ├── clone-fork-pr-policy.test.cjs   # new: node --test suite for policy rules
    └── clone-fork-pr.test.cjs          # new: executor tests over a throwaway local git repo
docs/specs/fork-pr-clone-deploy/        # spec artifacts (brief, requirements, research, design, tasks)
docs/settings/templates/specs/          # stock Kiro templates installed for reproducibility
```

### Modified Files
- `.github/workflows/deploy_to_netlify.yaml` — reverted: `types` regains `opened` and `synchronize`
  (produced by `git revert`, not hand-edited).
- Deleted by the same revert: `.github/workflows/netlify_deployment.yaml`,
  `.github/workflows/netlify_review_signal.yaml`, `.github/scripts/netlify-gate.cjs`,
  `.github/scripts/netlify-gate.test.cjs`, `.github/scripts/netlify-policy.cjs`,
  `.github/scripts/netlify-policy.test.cjs`.

## System Flows

### Approval → clone → deploy

```mermaid
sequenceDiagram
  participant M as Maintainer
  participant RS as ReviewSignal (no secrets)
  participant CW as CloneWorkflow (GH_TOKEN)
  participant API as GitHub REST
  participant Git as git CLI
  participant DP as deploy_to_netlify

  M->>RS: submits APPROVED review on fork PR
  RS-->>CW: workflow_run completed (run id)
  CW->>API: get run, resolve PR by head repo+branch+sha
  CW->>API: latest reviews + reviewer permission
  CW->>CW: policy.eligibleForkApproval(...)
  alt not eligible
    CW-->>CW: exit 0, no side effects
  else eligible
    CW->>Git: checkout base, fetch pull/N/head, cherry-pick merge-base..head
    alt cherry-pick conflict
      CW->>API: comment conflicting SHAs on original PR
      CW-->>CW: fail with ::error::
    else picked cleanly
      CW->>Git: push --force-with-lease origin owner-pr-N
      CW->>API: find or create clone PR (base of original, body "Clones #N")
      CW->>API: comment clone link on original PR (once)
      DP->>DP: pull_request opened/synchronize with secrets → deploy
    end
  end
```

Flow decisions: the review run is only a wake-up; every eligibility fact is re-read from the API.
Concurrency uses the expression group `clone-fork-pr-<original-number>` with a `github.run_id`
fallback (review-mode runs carry no PR number), and `cancel-in-progress` applies only to the
`synchronize` trigger so an approval run is never killed mid-push. Duplicate review runs are stopped
by the API existing-clone check.

### Refresh decision on a fork push

```mermaid
flowchart TD
  A[pull_request_target: synchronize] --> B{same repo?}
  B -->|yes| Z[skip]
  B -->|no| C{base in main,develop?}
  C -->|no| Z
  C -->|yes| D{clone exists for N?}
  D -->|no| E{head SHA has qualifying approval?}
  D -->|yes| E
  E -->|no| F[comment: re-approval needed, leave clone unchanged]
  E -->|yes| G[refresh owner-pr-N with force-with-lease]
  G --> H[no duplicate PR, no duplicate comment]
```

### Label-triggered wake-up (develop-testable)

```mermaid
flowchart TD
  A[pull_request_target: labeled deploy-preview] --> B{same repo?}
  B -->|yes| Z[skip]
  B -->|no| C{base in main,develop?}
  C -->|no| Z
  C -->|yes| D{clone exists for N?}
  D -->|no| E{head SHA has qualifying approval?}
  D -->|yes| E
  E -->|no| F[exit 0, no clone, no comment]
  E -->|yes| G[create/refresh owner-pr-N with force-with-lease]
  G --> H[clone PR created/updated, comment on original once]
```

The `deploy-preview` label is an opt-in wake-up that reuses the same `pull_request_target` context
and executor. It does not bypass approval — the executor re-queries reviews and permissions via
REST API and only clones when the current head SHA carries a qualifying approval. The label
trigger is cancellable like `synchronize` (same concurrency group), so a maintainer can apply and
remove the label to retry without leaving stale runs.

### Clone merge → close original

```mermaid
flowchart LR
  A[pull_request_target: closed] --> B{merged?}
  B -->|no| Z[skip]
  B -->|yes| C{head_ref matches owner-pr-N?}
  C -->|no| Z
  C -->|yes| D[PATCH original PR N state=closed]
  D --> E[comment on original PR linking merged clone]
```

## Requirements Traceability

| Requirement | Summary | Components | Interfaces | Flows |
|-------------|---------|------------|------------|-------|
| 1.1–1.3 | Same-repo PRs deploy `pr-<n>` / `staging` / post-merge again | Restored deploy pipeline | `deploy_to_netlify.yaml` triggers | Approval → clone → deploy (downstream) |
| 1.4 | No ASN-1 workflow/script runs | Revert surface | file deletion | — |
| 1.5 | History preserved | Revert surface | `git revert` | — |
| 2.1 | Create `owner-pr-<n>` from base, cherry-pick PR commits | CloneExecutor | `refreshCloneBranch` | Approval → clone |
| 2.2 | Open clone PR against the same base | CloneExecutor, GitHubApi | `ensureClonePullRequest` | Approval → clone |
| 2.3 | Body references original PR | ClonePolicy | `cloneBody` | Approval → clone |
| 2.4 | Comment on original, superseded | CloneExecutor | `commentOriginal` | Approval → clone |
| 2.5 | Clone PR run receives secrets, deploy succeeds | Restored deploy pipeline | `pull_request` `opened` | Approval → clone → deploy |
| 2.6 | Token not `GITHUB_TOKEN` | CloneWorkflow | `secrets.GH_TOKEN` | — |
| 3.1–3.5 | Reject self, read-only, non-approved, stale approvals | ClonePolicy | `eligibleForkApproval` | Refresh decision |
| 4.1–4.4 | Refresh same branch, no duplicates | CloneExecutor, ClonePolicy | `refreshCloneBranch`, `existingClone` | Refresh decision |
| 4.5 | Never a second clone PR | ClonePolicy, concurrency | `existingClone`, `concurrency` | Refresh decision |
| 5.1–5.4 | Conflict/token reporting, no partial clone, one comment | CloneExecutor | `reportConflict`, `reportTokenFailure`, `commentOriginal` | Approval → clone |
| 6.1–6.4 | No same-repo/clone/closed originals, idempotent repeats | ClonePolicy | `shouldClone`, `existingClone` | Refresh decision |
| 7.1 | Original closed after clone merge | CloseOriginalJob, CloneExecutor | `closeOriginal` | Clone merge → close |
| 7.2 | Clone branch + environment cleaned (environment keyed by the clone PR number, branch by `owner-pr-<n>`) | Existing `delete_resources` | `github.head_ref` | — |
| 7.3 | Missing fork branch tolerated | Existing `delete_resources` | branch-not-found branch | — |
| 8.1–8.2 | PR description lists ASN-1 settings, no code-side settings changes | PR description task | — | — |
| 9.1–9.3 | No fork code with secrets before qualifying approval; deployed commits match approval | ClonePolicy, CloneWorkflow | `eligibleForkApproval`, `headApproved` | Refresh decision |

## Components and Interfaces

| Component | Domain/Layer | Intent | Req Coverage | Key Dependencies (P0/P1) | Contracts |
|-----------|--------------|--------|--------------|--------------------------|-----------|
| ReviewSignalWorkflow | CI orchestration | Secretless wake-up run on fork review submission | 2.1, 9.1 | `pull_request_review` (P0) | Event |
| CloneWorkflow | CI orchestration | Triggers, permissions, concurrency, env plumbing | 1.4, 2.6, 4.5, 9.1 | Review signal (P0), `GH_TOKEN` (P0) | Event, Batch/Job |
| ClonePolicy | Domain (pure) | Eligibility, naming, markers, comment text | 2.3, 3.1–3.5, 4.1–4.5, 6.1–6.4, 9.3 | None (pure) | Service |
| CloneExecutor | Integration | git fetch/cherry-pick/push plus REST writes | 2.1, 2.2, 2.4, 4.1–4.4, 5.1–5.4, 7.1 | Git CLI (P0), `gh` CLI (P0) | Service, API |
| GitHubApi | Integration | Thin typed wrapper over `gh api` | 2.2, 3.2, 5.2 | `gh` CLI (P0) | Service |
| RestoredDeployPipeline | CI orchestration | Unchanged deployment for all same-repo PRs, including clones | 1.1–1.3, 2.5, 7.2, 7.3 | `GH_TOKEN`, Netlify secrets (P0) | Event |

### CI orchestration

#### ReviewSignalWorkflow (`.github/workflows/fork_pr_review_signal.yaml`)

| Field | Detail |
|-------|--------|
| Intent | Record that a review was submitted on a PR, without exposing credentials |
| Requirements | 2.1, 9.1 |

**Responsibilities & Constraints**
- `on: pull_request_review: types: [submitted]`; `permissions: {}`; single `ubuntu-latest` job that
  echoes a message. No checkout, no scripts, no outputs.
- Must be named exactly `Fork PR review signal` so `workflow_run.workflows` in the clone workflow
  matches.
- Must exist on the default branch, otherwise the event cannot fire.

**Dependencies**
- Inbound: GitHub `pull_request_review` event (Critical)
- Outbound: none
- External: none

**Contracts**: Event [x] / Service [ ] / API [ ] / State [ ]

##### Event Contract
- Subscribed events: `pull_request_review` `submitted` (fork or same-repo; the clone workflow filters).
- Published events: `workflow_run` `completed` consumed by the clone workflow.
- Ordering / guarantees: may be queued for first-time contributors until a maintainer approves the
  run; the clone must not depend on the signal for identity.

**Implementation Notes**
- Integration: keep the payload-free echo; the privileged side re-reads state.
- Validation: workflow name, event, and permissions are asserted during end-to-end verification.
- Risks: if a fork copies the workflow file, the run content is irrelevant — the clone workflow
  re-verifies through the API.

#### CloneWorkflow (`.github/workflows/clone_fork_pr.yaml`)

| Field | Detail |
|-------|--------|
| Intent | Privileged entry point that verifies events and drives clone create/refresh/close |
| Requirements | 1.4, 2.6, 4.5, 5.1, 5.2, 7.1, 9.1 |

**Responsibilities & Constraints**
- Triggers:
  - `workflow_run: { workflows: ["Fork PR review signal"], types: [completed] }`
  - `pull_request_target: { branches: [main, develop], types: [synchronize, closed, labeled] }`
    The `labeled` trigger is filtered to the `deploy-preview` label by the executor (see
    label-triggered flow above). This wake-up path works on `develop` without the `workflow_run`
    default-branch dependency.
- Workflow-level `permissions: contents: write, pull-requests: write, actions: read`; `GH_TOKEN:
  ${{ secrets.GH_TOKEN }}` for git push, PR creation, and comments.
- Every job installs Node.js 26 with pinned `actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020`
  (`node-version: 26`) before running the scripts.
- `concurrency: { group: clone-fork-pr-<original-number>, cancel-in-progress: <sync|labeled> }`. The
  group uses an expression (`github.event.pull_request.number || github.run_id`) because review-mode
  runs carry no PR number. Cancellation is enabled for `pull_request_target` `synchronize` and
  `labeled` actions, so a label application can be retried by removing/re-adding the label without
  leaving stale runs; duplicate review runs are prevented by the API existing-clone check rather
  than by concurrency.
- Jobs run on a pinned `actions/checkout` of the original base branch with `fetch-depth: 0` (needed
  for merge-base and cherry-pick); fork content only ever arrives as a fetched remote ref.
- Jobs: `resolve` (gate + eligibility) → `clone` (needs resolve, only when eligible) and, for the
  closed trigger, a `close-original` job.
- Never checks out the fork head into the workspace as the working tree; the only fork content is
  fetched into a remote ref and cherry-picked into a base-branch working tree.

**Dependencies**
- Inbound: ReviewSignalWorkflow, fork PR events (Critical)
- Outbound: ClonePolicy, CloneExecutor (Critical)
- External: `secrets.GH_TOKEN` (Critical), `gh` and `git` CLIs (Critical), Node.js 26 runtime (Critical)

**Contracts**: Event [x] / Batch [x]

##### Batch / Job Contract
- Trigger: signal completion, fork PR `synchronize`, fork PR `labeled` (with `deploy-preview`), clone PR `closed`.
- Input / validation: `GITHUB_EVENT_PATH` payload + REST re-reads; all decisions delegated to
  ClonePolicy; invalid or unsupported events exit 0 without side effects. The `labeled` trigger
  checks `event.label.name === 'deploy-preview'` before proceeding.
- Output / destination: `owner-pr-<n>` branch in the base repo, clone PR, comments on the original PR.
- Idempotency & recovery: existing clone detection before creation; `--force-with-lease` refreshes;
  comment markers prevent duplicates; failure paths comment and exit non-zero.

**Implementation Notes**
- Integration: `node .github/scripts/clone-fork-pr.cjs <mode>` where mode is `review`, `sync`, `label`, or
  `closed`.
- Validation: token probe (`GET /repos/{repo}` plus a no-op permission check) before branch work.
- Risks: run queueing on first-time contributors delays cloning; documented in the PR description.

### Domain (pure)

#### ClonePolicy (`.github/scripts/clone-fork-pr-policy.cjs`)

| Field | Detail |
|-------|--------|
| Intent | Decide eligibility, naming, markers, and message text without side effects |
| Requirements | 2.3, 3.1–3.5, 4.1–4.5, 5.3, 6.1–6.4, 9.1–9.3 |

**Responsibilities & Constraints**
- No I/O, no `gh`, no `git`, no environment reads; every exported function is deterministic and
  unit-tested.
- Owns the security-relevant rules: self-approval, read-only approval, stale-commit approval, fork
  detection, clone-branch detection, closed/merged originals, duplicate comments.

**Dependencies**
- Inbound: CloneWorkflow, CloneExecutor
- Outbound: none
- External: none

**Contracts**: Service [x]

##### Service Interface
```javascript
/**
 * @typedef {Object} PullRequest
 * @property {number} number
 * @property {string} state            // 'open' | 'closed'
 * @property {boolean} merged
 * @property {string} baseRef          // 'main' | 'develop'
 * @property {string} headRef
 * @property {string} headSha
 * @property {number} baseRepoId
 * @property {number} headRepoId
 * @property {string} authorLogin
 *
 * @typedef {Object} Review
 * @property {string} state            // 'APPROVED' | 'COMMENTED' | 'CHANGES_REQUESTED' | 'DISMISSED'
 * @property {string} commitId
 * @property {string} login
 *
 * @typedef {'write'|'maintain'|'admin'|'triage'|'read'|'none'} Permission
 */

/** @returns {{ok: false, reason: string} | {ok: true, cloneBranch: string}} */
function shouldClone(pr, reviews, permissionsByLogin) {}

/** @returns {{ok: false, reason: string} | {ok: true, sha: string}} */
function headApproved(pr, reviews, permissionsByLogin) {}

/** @returns {string} */ function cloneBranchName(originalNumber) {}          // owner-pr-<n>
/** @returns {string} */ function cloneBody(originalNumber, cloneMarker) {}
/** @returns {string} */ function cloneComment(originalNumber, cloneUrl) {}
/** @returns {string} */ function reapprovalComment(originalNumber, headSha) {}
/** @returns {string} */ function conflictComment(conflictShas, cloneBranch) {}
/** @returns {string} */ function tokenFailureComment(detail) {}
/** @returns {boolean} */ function isCloneBranch(headRef) {}
/** @returns {boolean} */ function isFork(pr) {}                              // baseRepoId !== headRepoId
/** @returns {boolean} */ function hasCommentMarker(comments, marker) {}
module.exports = { /* all of the above */ };
```
- Preconditions: callers pass data already fetched from the REST API (`state`, `merged`, repo ids).
- Postconditions: functions never mutate inputs; reason codes are stable strings used in logs and
  operator comments.
- Invariants: a positive decision requires an `APPROVED` review whose `commitId` equals `pr.headSha`,
  whose `login` differs from `pr.authorLogin`, and whose permission is `write`/`maintain`/`admin`.

**Implementation Notes**
- Integration: used by the executor for both the review path and the sync path, so approval logic is
  identical in both.
- Validation: unit tests cover every rejection branch plus positive controls.
- Risks: permission strings come from `GET /collaborators/{login}/permission`; missing entries are
  treated as `none`.

### Integration

#### CloneExecutor (`.github/scripts/clone-fork-pr.cjs`)

| Field | Detail |
|-------|--------|
| Intent | Perform the clone create/refresh/close flows and post operator-facing comments |
| Requirements | 2.1, 2.2, 2.4, 4.1–4.4, 5.1–5.4, 7.1 |

**Responsibilities & Constraints**
- Modes: `review` (workflow_run payload), `sync` (pull_request_target synchronize), `closed`
  (pull_request_target closed on `owner-pr-*` merge).
- `review` mode resolves the original PR by `GET /repos/{repo}/pulls?state=open&head=<fork_owner>:<branch>`
  using the run's `head_repository`/`head_branch`, then requires `pr.head.sha === run.head_sha`.
- Branch work: `git fetch origin +refs/pull/<n>/head:refs/remotes/pr/<n>`; compute
  `git merge-base origin/<base> refs/remotes/pr/<n>`; `git cherry-pick --no-merges <merge-base>..refs/remotes/pr/<n>`
  on a working tree created from `origin/<base>`; push `HEAD:refs/heads/owner-pr-<n>` with
  `--force-with-lease`.
- Conflict detection parses `could not apply <sha>` lines from cherry-pick output; the report lists
  those SHAs and leaves any existing clone untouched. Only a pick naming unapplied commits counts
  as a conflict — any other pick failure aborts the run instead of commenting a false conflict.
- The cherry-pick commit carries an explicit identity (`git -c user.name=... -c user.email=...`).
  Hosted runners ship without a global git config, and the default branch context has no identity
  either, so the pick must not depend on ambient configuration.
- Duplicate protection: `GET /pulls?head=<base_owner>:owner-pr-<n>&state=all` decides create vs
  update; comment markers decide whether a comment is posted.

**Dependencies**
- Inbound: CloneWorkflow (Critical)
- Outbound: ClonePolicy (Critical), GitHubApi (Critical), git CLI (Critical)
- External: `GH_TOKEN` (Critical)

**Contracts**: Service [x] / API [x]

##### API Contract

| Method | Endpoint | Request | Response | Errors |
|--------|----------|---------|----------|--------|
| GET | `/repos/{repo}/actions/runs/{id}` | — | run (`event`, `workflow_id`, `head_sha`, `head_repository`, `conclusion`, `pull_requests`) | 404 → actionable comment |
| GET | `/repos/{repo}/actions/workflows/fork_pr_review_signal.yaml` | — | workflow `id` | 404 → signal not on default branch |
| GET | `/repos/{repo}/pulls?state=open&head={forkOwner}:{branch}` | — | matching PRs | 0 or >1 → skip with log |
| GET | `/repos/{repo}/pulls/{n}` | — | PR (state, merged, base.ref, head.*) | 404 → skip |
| GET | `/repos/{repo}/pulls/{n}/reviews?per_page=100` | — | reviews | — |
| GET | `/repos/{repo}/collaborators/{login}/permission` | — | `permission` | 404 → `none` |
| GET | `/repos/{repo}/issues/{n}/comments?per_page=100` | — | comments | — |
| POST | `/repos/{repo}/issues/{n}/comments` | `{body}` | comment | 403 → token-failure path |
| POST | `/repos/{repo}/pulls` | `{head, base, title, body}` | clone PR | 422 → actionable comment |
| PATCH | `/repos/{repo}/pulls/{n}` | `{state:'closed'}` | closed PR | 403 → actionable comment |

##### Batch / Job Contract
- Trigger: see CloneWorkflow.
- Input / validation: event payload; all values re-derived from the API before use.
- Output / destination: branch, clone PR, comments; `GITHUB_STEP_SUMMARY` records the decision reason.
- Idempotency & recovery: single clone per original; refresh replaces branch state; comments are
  marker-deduped; a partial failure never leaves a PR pointing at another base.

**Implementation Notes**
- Integration: token is injected through the environment, not CLI flags, so it is not echoed.
  `git remote set-url` uses the token only for the push step.
- Validation: `--force-with-lease` guards against overwriting concurrent manual pushes.
- Risks: cherry-pick over drifted base can conflict — reported, not forced.

#### GitHubApi (helper inside `.github/scripts/clone-fork-pr.cjs`)

| Field | Detail |
|-------|--------|
| Intent | One thin wrapper for `gh api` calls with JSON parsing and annotated errors |
| Requirements | 2.2, 3.2, 5.2 |

**Responsibilities & Constraints**
- `api(path, {method, fields})` executes `gh api` and returns parsed JSON; non-2xx raises a typed
  error carrying status and body snippet for the token-failure comment.
- No retries beyond one attempt; rate limits surface as actionable errors.

**Contracts**: Service [x]

##### Service Interface
```javascript
/** @returns {any} */
function api(path, options = {}) {}          // throws ApiError{status, body}
function apiOrNull(path, options = {}) {}    // returns null on 404
```

## Error Handling

### Error Strategy
Fail loudly with `::error::` annotations and an operator-facing comment when the maintainer needs to
act; exit 0 with a summary line when the event is simply not eligible (not an error).

### Error Categories and Responses
- **Not eligible** (same-repo PR, clone PR, closed PR, no qualifying approval, stale approval):
  exit 0, no comment except the sync-path "re-approval needed" note when a clone already exists.
- **Cherry-pick conflict**: comment with conflicting SHAs and branch name; exit 1; existing clone
  left untouched (requirement 5.1).
- **Missing/insufficient token** (403/401 from push, PR create, or comment; permission probe failure):
  comment with the missing credential/permission, exit 1 (requirement 5.2).
- **PR create 422** (branch/base mismatch, duplicate): re-read existing clone; comment actionable
  detail; never create a second PR (requirements 4.5, 5.3).
- **Signal workflow missing on default branch**: fail with a message pointing at the workflow name
  (deployment prerequisite).

### Monitoring
Each run writes a one-line decision summary (mode, PR, decision, reason) to the step summary; failures
use `::error::` so the Actions UI surfaces them. No extra telemetry.

## Testing Strategy

### Unit Tests (`node --test .github/scripts/clone-fork-pr-policy.test.cjs`, Node.js 26)
1. `shouldClone` accepts an `APPROVED` review by a write-access non-author on the current head and
   returns `owner-pr-<n>`.
2. `shouldClone` rejects self-approval, read-only approval, `CHANGES_REQUESTED`, and approvals whose
   `commitId` differs from the head SHA (requirements 3.1–3.4).
3. `shouldClone` rejects same-repo PRs, `owner-pr-*` heads, and closed/merged originals
   (requirements 6.1–6.3).
4. `headApproved` is used by the sync path and returns the same verdicts, including a stale approval
   after a new push (requirement 4.3).
5. Comment/body builders include `Clones #<n>` and stable markers; `hasCommentMarker` prevents
   duplicates (requirements 2.3, 6.4, 5.4).

### Executor Tests (`node --test .github/scripts/clone-fork-pr.test.cjs`)
6. Against a throwaway local git repo with a `base`/`feature` pair, `refreshCloneBranch` produces a
   branch whose tree equals the cherry-picked commits and whose push uses `--force-with-lease`.
7. A conflicting commit range produces the `could not apply` parse and a conflict report listing the
   expected SHAs.
8. `ensureClonePullRequest` creates once and returns the existing PR on the second call.
9. `apiOrNull` returns `null` on 404 and raises `ApiError` with status on 403.

### End-to-End Verification (manual, per acceptance criteria)
10. Real fork PR approved by a write-access reviewer → exactly one clone PR, same base, same commits,
    linked in body and comment (requirements 2.1–2.4).
11. Clone PR `opened` run receives secrets and the deploy job succeeds for `pr-<n>` (requirements
    2.5, 1.1).
12. Same-repo PR opened/synchronized still deploys `pr-<n>`/`staging`, and a merged PR deploys
    `preview`/`production` (requirements 1.1–1.3).
13. Read-only approval and self-approval produce no clone (requirements 3.1, 3.2).
14. Push after approval does not update the clone until re-approval; re-approval updates the same
    branch with no duplicate PR (requirements 4.1–4.3, 9.3).
15. Merging the clone closes the original PR and `delete_resources` removes `owner-pr-<n>` and the
    clone's `pr-<clone-n>` environment (requirements 7.1, 7.2).

## Security Considerations

- The signal workflow runs with `permissions: {}` and no secrets; it carries no logic, so a
  fork-modified copy gains nothing.
- All privileged decisions are re-derived from the REST API in the privileged run; run metadata is a
  hint, never proof (requirement 9.1).
- The privileged jobs never check out or execute fork code: the fork head is fetched as a remote ref
  and cherry-picked into a base-branch tree; the `deploy_to_netlify.yaml` build then runs on a
  same-repo clone PR, which is the existing trust model for repository branches.
- Refresh requires an approval whose reviewed commit equals the current head SHA, so a post-approval
  push cannot deploy with secrets (requirement 9.2).
- `owner-pr-*` branches and clone PRs are excluded from cloning, preventing recursion.
- The token is passed via `env:` and `git remote set-url` without echoing; `set -x` is avoided in
  token-handling steps.

## Migration Strategy

1. Revert ASN-1 first (single `git revert` commit) so the deployment pipeline is healthy for
   same-repo PRs before new automation lands.
2. Add the signal workflow and the clone workflow in the same change; both must land on the default
   branch before the `workflow_run` trigger can fire, so the end-to-end check happens after merge to
   the default branch or on a branch that is temporarily the default in a fork/test repository.
3. Verification order: policy/executor tests → same-repo PR smoke test → real fork PR end-to-end.
4. Rollback: revert the clone workflow pair; `deploy_to_netlify.yaml` stays in its restored state, so
   reverting the automation cannot regress same-repo deploys.
