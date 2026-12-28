# Brief: fork-pr-clone-staged-jobs

## Problem
`.github/workflows/clone_fork_pr.yaml` runs the entire fork-PR clone lifecycle inside a single
`clone` job that calls `.github/scripts/clone-fork-pr.cjs`, which dispatches the `review`, `sync`,
`label`, and `closed` modes in one process. The Actions run graph therefore shows one box. A
maintainer looking at a stopped run cannot tell whether the fork PR stopped because:

- the head carries no qualifying approval,
- it is behind the base branch,
- the replay would conflict,
- the write credential is missing or insufficient,
- or clone-PR creation failed.

All five outcomes are indistinguishable in the UI and only separable by reading the step log. That
costs maintainer time on exactly the runs that need attention.

`docs/specs/fork-pr-clone-deploy/design.md` already documented a `resolve` → `clone` →
`close-original` job split, but only the single job ever shipped. This spec delivers an observable
job graph and the run-context contract that makes it possible.

## Current State
- `.github/workflows/clone_fork_pr.yaml` (1.7K): one `clone` job; triggers `workflow_run` (the
  `Fork PR review signal`) and `pull_request_target` (`synchronize`, `closed`, `labeled`) on
  `main`/`develop`; workflow-level `permissions` and `concurrency`; steps are checkout base
  (`fetch-depth: 0`), setup Node 26, `node --test ".github/scripts/*.test.cjs"`, then
  `node .github/scripts/clone-fork-pr.cjs`.
- `.github/scripts/clone-fork-pr.cjs` (14.2K): parses `GITHUB_EVENT_PATH`, resolves the review
  target from the signal run, then dispatches by mode. Exports `main`, `cloneApprovedForkPr`,
  `refreshCloneBranch`, `reviewTarget`, `createApi`, `existingClonePr`, `runGit`, `commentOnce`,
  `conflictShasFromOutput`, `normalizePr`, `normalizeReviews`, `permissionsFor`, `reviewsOf`,
  `originUrl`, `ApiError`, `SIGNAL_WORKFLOW_FILE`. All git and API side effects live here.
- `.github/scripts/clone-fork-pr-policy.cjs` (7.6K): pure decisions — `isFork`, `isCloneBranch`,
  `hasWriteAccess`, `headApproved`, `shouldClone`, `cloneBranchName`, `cloneBody`, `cloneComment`,
  `closedComment`, `conflictComment`, `reapprovalComment`, `tokenFailureComment`, `hasCommentMarker`,
  `latestDecidingReviews`, plus the `CLONE_MARKER`/`CLOSED_MARKER` markers.
- `.github/scripts/clone-fork-pr-policy.test.cjs` (5.9K) and `clone-fork-pr.test.cjs` (12.8K) pass
  under `node --test`.
- No run-context module exists; every mode re-parses the same event inside one process, so no state
  contract exists between stages.
- `docs/specs/fork-pr-clone-deploy/` is `phase: tasks-generated`, all three phases `approved: true`,
  and its implementation is shipped. That spec owns clone *behavior*; it does not own run
  observability, which is why this is a separate boundary.

## Desired Outcome
1. A fork-PR run shows the six stages as named nodes: `setup`, `check_approval`,
   `check_sync_status`, `sync_branch`, `create_clone_pr`, `close_pr`. A stage that does not apply is
   `skipped`, never missing and never hidden behind an unlabelled box.
2. `check_approval` reports `approved=true|false` with a stable policy reason in the job summary and
   run annotation, and any downstream branch work is gated on that value.
3. `check_sync_status` distinguishes `synced` / `behind` (with a count of base commits missing from
   the PR head) / `conflict` before any branch is touched.
4. The run context travels between jobs as a versioned artifact, not through the git working
   directory, because every stage runs on a separate runner.
5. Approval is re-read from the API inside `check_approval`; the artifact can only ever nominate a
   PR number, never authorize a secret-bearing clone.
6. A merged clone still closes the original in a single `close_pr` job without running the other
   five stages.

## Approach
Approach A — artifact-driven context plus one stage CLI.

- `setup` resolves the event once and writes `context.json` as an uploaded artifact, publishing only
  scalar identifiers as job outputs (`mode`, `pr_number`, `base_ref`, `head_sha`, `head_repo`,
  `clone_branch`).
- Every later job downloads the artifact and runs `node .github/scripts/clone-fork-pr.cjs <stage>`.
  One stage dispatcher, six named behaviours, no duplicated event parsing.
- A new `.github/scripts/clone-fork-pr-run-context.cjs` owns `CONTEXT_SCHEMA_VERSION`, the doc block
  describing the schema, and read/validate/write. Schema and version sit next to the validator that
  enforces them; `design.md` carries the human-readable contract table.
- `main()` stays, as a thin orchestrator over the same stage functions, so the current
  `require.main` entrypoint and its tests keep working while the workflow moves to stages.
- All eligibility decisions stay in the pure `clone-fork-pr-policy.cjs`; no new policy logic lands in
  a git- or API-facing module.

Rejected: job outputs only (multi-line JSON through `GITHUB_OUTPUT` is fragile, and the issue
requires a versioned artifact), and one script file per stage (six boilerplate entrypoints plus six
test files, abandoning the existing single-script + pure-policy layout).

## Scope
- **In**:
  - Six-job graph in `.github/workflows/clone_fork_pr.yaml`, with the stage names as job names.
  - Per-stage entrypoints via `clone-fork-pr.cjs <stage>`; `main()` retained.
  - The versioned `context.json` contract, its validator, and the design-phase contract table.
  - `check_approval` as the approval and write-credential authority, re-reading both from the API.
  - `check_sync_status` using `git merge-base --is-ancestor` and `git merge-tree --write-tree`, with
    no worktree mutation.
  - `sync_branch` = the existing `refreshCloneBranch` moved behind the stage boundary, keeping
    `--force-with-lease` and the deterministic pre-fetch of the current clone branch.
  - `close_pr` as the sole job on the `closed` trigger.
  - Preserving the `TEST_TOKEN` hook and the workflow-level `concurrency` group.
  - Tests: per-stage unit tests, a scratch-repo test for `synced`/`behind`/`conflict`, and a guard
    test that `approved=false` blocks every downstream stage.
- **Out**:
  - Any change to clone eligibility rules, comment text, branch naming, or the `Clones #<n>` body —
    those belong to `fork-pr-clone-deploy`.
  - `deploy_to_netlify.yaml`, the release/rebase/publish workflows, and Netlify mechanics.
  - Replacing `GH_TOKEN` with a GitHub App or OIDC credential.
  - Changing the trigger set itself (the three existing wake-up paths stay).

## Boundary Candidates
- **Workflow topology**: job names, `needs:` chain, per-job `if:` gates, artifact plumbing
  (`.github/workflows/clone_fork_pr.yaml`).
- **Run context**: the `context.json` schema, version constant, writer, validator, and the
  identifier-only outputs (`clone-fork-pr-run-context.cjs`).
- **Stage dispatch**: the `<stage>` entrypoint surface and the retained `main()` orchestrator
  (`clone-fork-pr.cjs`).
- **Sync status probing**: the `synced`/`behind`/`conflict` decision and the behind-count, kept free
  of branch mutation.
- **Approval and credential authority**: re-reading reviews, permissions, and the token probe so the
  artifact is never trusted for authorization.

## Out of Boundary
- Whether an approval *should* qualify (self-approval, read-only, stale SHA) — unchanged policy.
- Clone PR body, comment wording, markers, and duplicate-comment suppression.
- Environment and branch cleanup after merge (`delete_resources` in `deploy_to_netlify.yaml`).
- Branch protection, required status checks, and any repository settings.
- Making every stage independently retryable (GitHub re-runs the whole job graph).

## Upstream / Downstream
- **Upstream**: `fork_pr_review_signal.yaml` (the `workflow_run` source, must be on the default
  branch), `pull_request_target` events, `GH_TOKEN`, `gh` and `git` CLIs, Node 26, and
  `fork-pr-clone-deploy`'s shipped executor and policy modules.
- **Downstream**: maintainers reading the run graph; any future machine-readable run reporting; a
  possible later migration to GitHub App credentials or per-stage retry.

## Existing Spec Touchpoints
- **Extends**: `fork-pr-clone-deploy` — reuses its executor, policy, and trigger set; this spec
  changes the *job graph around* that behavior, not the behavior. Do not duplicate its requirements.
- **Adjacent**: `.github/workflows/deploy_to_netlify.yaml` (consumer of the clone PR's events),
  `.taskfiles/task_github.yaml`, and the release/rebase workflows must stay untouched.

## Constraints
- Node 26, built-in modules only, `node --test`; the repository has no workflow-script dependencies.
- **Job outputs are not transitive.** `needs.<id>.outputs.<name>` is readable only for jobs listed in
  that job's own `needs:`. `create_clone_pr` must list `setup` and `check_approval` explicitly, or
  have the values re-exported by `sync_branch`.
- **`if:` must be explicit.** A bare `needs.check_approval.outputs.approved == 'true'` also skips
  downstream when `check_approval` *failed*, collapsing "not approved" into "policy crashed". Use
  `!cancelled() && needs.check_approval.outputs.approved == 'true'`. `approved` must only ever be
  the literal `true` or `false`. Never interpolate `GH_TOKEN` into `$GITHUB_OUTPUT` — such outputs
  are silently dropped as secret-bearing.
- **Artifact hygiene.** Pin `upload-artifact`/`download-artifact` to explicit versions (artifacts
  are immutable since v4, and two jobs uploading one name fails), and set `retention-days: 1` so
  every `synchronize` and review signal does not retain `context.json` for 90 days.
- **`merge-tree` needs history.** `--write-tree` requires git ≥ 2.38 (ubuntu-latest is on 2.56.1) and
  exit codes are 0 clean / 1 conflict / ≥2 error — anything ≥2 is an error, not a conflict. Both
  `merge-base` and `merge-tree` die on a shallow clone, so the job that runs them needs enough depth
  for the fork head, the base tip, and their merge base. Read conflict paths with `--name-only -z`.
- **`closed` fires for unmerged PRs too**, so `close_pr` must branch on
  `github.event.pull_request.merged`, and must tolerate `github.event.pull_request.head.repo` being
  `null` when the fork has been deleted.
- **`labeled` fires for every label.** The `deploy-preview` filter belongs in the job `if:` so a
  non-matching label shows as a skipped node rather than a wasted run.
- **The write-credential probe must be boolean and payload-independent.** The probed repository is a
  constant, never derived from fork-controlled payload, and the probe's result is reduced to a
  boolean before it reaches any output or artifact.
- **Preserved as-is:** the `TEST_TOKEN` hook and the workflow-level `concurrency` group
  (`clone-fork-pr-<pr|run_id>`, cancellable for `synchronize`/`labeled`).
- **Accepted risk — cancelled runs.** Workflow-level `concurrency` cancels the whole run. With one
  job that window was short; with six jobs a new `synchronize` can cancel a run *inside* the
  `sync_branch` force-push or between the push and the linkage comment. This spec keeps the setting
  as the issue specifies and accepts the risk; a partially-cancelled run may leave the clone branch
  pushed without its comment, which a later approved run reconciles.
- **Accepted risk — cross-path races.** `workflow_run` runs carry no PR number, so the group falls
  back to `run_id`; the review path and the `pull_request_target` path therefore never share a
  group, and two runs can race the same `owner-pr-<n>`. `--force-with-lease` prevents corruption at
  the cost of one run failing intermittently.
- **Accepted cost.** Six runner startups per run (six cheapest-possible `ubuntu-latest` starts, plus
  up to six checkouts) make the workflow slower and more expensive than the single job. The trade is
  observability and was explicitly accepted by the issue.
- **Sync strategy: replay, not merge.** The clone branch stays a replay of the fork's commits onto
  the current base tip, refreshed with `--force-with-lease`. `check_sync_status` only decides whether
  a replay is needed and reports the gap; it never merges the base branch in. Consequence: clone
  commit SHAs differ from the fork commit SHAs — status quo, to be documented.
- **Platform risk (pre-existing, out of scope).** `ansidev/awesome-nuxt` is a public repository, and
  GitHub's default Actions event policy restricting `pull_request_target` in public repositories was
  scheduled for enforcement on 2026-12-02 — before this spec. The shipped clone workflow already
  depends on that trigger; this spec introduces no new dependency on it. Record here so a trigger
  failure is not misdiagnosed as a staging defect.

## Decisions Taken During Discovery
- **Path**: C — one new spec (`fork-pr-clone-staged-jobs`). `fork-pr-clone-deploy` stays complete and
  untouched.
- **Approach**: A — artifact-driven `context.json` plus one `<stage>` CLI, `main()` retained.
- **Closed run**: `close_pr` runs alone; `setup` is skipped on `closed`, matching the acceptance
  criterion that the other five jobs are skipped. `close_pr` resolves the original number from its
  own `pull_request` payload.
- **`main()`**: kept as a thin orchestrator over the stage functions so existing tests and the
  `require.main` entrypoint keep working.
- **Artifact documentation**: `CONTEXT_SCHEMA_VERSION` plus a doc block in
  `clone-fork-pr-run-context.cjs`, with the contract table in `design.md`.
- **Concurrency**: workflow-level group preserved verbatim; the widened cancellation window is an
  accepted risk.
- **Platform risk**: recorded in Constraints; no task, because ASN-3 does not introduce it.
