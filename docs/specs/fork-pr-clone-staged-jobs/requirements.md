# Requirements Document

## Project Description (Input)
Maintainers reviewing fork PRs on asindev/awesome-nuxt cannot tell why a clone run stopped: `.github/workflows/clone_fork_pr.yaml` runs the whole fork-PR clone lifecycle inside one opaque `clone` job. Current state: a single job parses `review`, `sync`, `label`, and `closed` modes inside `.github/scripts/clone-fork-pr.cjs`, so failures from missing approval, behind-base, replay conflict, credential problems, or clone-PR creation failure all look like the same run. Desired outcome: six named, observable jobs — `setup`, `check_approval`, `check_sync_status`, `sync_branch`, `create_clone_pr`, `close_pr` — each shown as a separate run-graph node, with stages that do not apply skipped rather than missing, approval re-read from the API, and a versioned `context.json` contract between jobs.

## Boundary Context (Optional)
- **In scope**: the six-job run graph and its naming; jobs that do not apply appearing as skipped rather than missing; distinguishable succeeded/skipped/failed outcomes; `check_approval` re-reading approval and credential state from the API; `check_sync_status` reporting synced / behind / conflict before branch work; the versioned `context.json` artifact carrying only run identifiers; stage gating so no branch work runs without approval; job outputs carrying scalar identifiers only.
- **Out of scope**: clone eligibility rules (fork detection, approval qualification, comment text, markers) — owned by `fork-pr-clone-deploy`; changing the trigger set or `deploy_to_netlify.yaml`; environment and branch cleanup after merge; repository settings changes.

## Requirements

### Requirement 1: Observable six-stage run graph
**Objective:** As a maintainer reviewing a fork PR, I want each clone stage to appear as its own run-graph node, so that I can tell which stage failed instead of reading logs.
#### Acceptance Criteria
1. When the clone workflow runs on any of its wake-up events, the run graph shall show six jobs named `setup`, `check_approval`, `check_sync_status`, `sync_branch`, `create_clone_pr`, and `close_pr`.
2. When a job does not apply to the triggering event, it shall appear as `skipped` rather than missing.
3. When a job runs and succeeds it shall conclude `succeeded`, and when it fails it shall conclude `failed`, so each outcome is distinguishable in the run graph.

### Requirement 2: Approval authority
**Objective:** As a repo owner, I want branch work to run only when a qualifying approval exists for the exact current head commit, re-read from the API each run.
#### Acceptance Criteria
1. When a qualifying approval exists for the current head commit of an approved fork PR, `check_approval` shall report `approved=true` together with a stable policy reason.
2. When no qualifying approval exists, `check_approval` shall report `approved=false` with the policy reason, and no downstream job shall create, refresh, or comment on a clone.
3. The run context shall not itself authorize branch work; `check_approval` shall re-read approval state from the API rather than trusting the artifact.

### Requirement 3: Sync status pre-check
**Objective:** As a maintainer, I want to know whether the fork head is synced, behind, or conflicting before any branch is touched.
#### Acceptance Criteria
1. When `check_approval` reports `approved=true`, `check_sync_status` shall report `synced`, `behind`, or `conflict` before any job touches a branch.
2. When behind, `check_sync_status` shall report the count of base commits missing from the PR head.
3. When a replay would not apply, `check_sync_status` shall report `conflict` without mutating the working tree.

### Requirement 4: Versioned run context
**Objective:** As an implementer of the stage jobs, I want the run context to travel between jobs as a versioned artifact, so no stage state depends on the git working directory.
#### Acceptance Criteria
1. When `setup` resolves the event, it shall publish the run context as a versioned artifact carrying only run identifiers: mode, original PR number, base ref, head SHA, head repo, and clone branch name.
2. When a later job reads the run context and its schema version differs from the job's expected version, it shall fail rather than guess the schema.
3. The run context artifact shall be retained only long enough for the run graph to complete, so run graphs do not accumulate artifacts indefinitely.
4. Job outputs shall carry scalar identifiers only, never secret-bearing values such as the write token.

### Requirement 5: Stage ordering safety
**Objective:** As a repo owner, I want branch writes to be impossible unless approval and sync status both permit them.
#### Acceptance Criteria
1. When `check_approval` reports `approved=false`, `sync_branch` and `create_clone_pr` shall not run.
2. When `check_sync_status` reports `conflict`, `sync_branch` shall not push anything.
3. When a clone run closes the original fork PR after its clone PR merges, it shall close it exactly once per merge.

### Requirement 6: Credential boundary
**Objective:** As a security reviewer, I want the write token to never flow through outputs or artifacts.
#### Acceptance Criteria
1. The write token shall never be written to job outputs or to the run context artifact.
2. When the write credential is missing or insufficient, `check_approval` shall report the failure before any branch work begins.
