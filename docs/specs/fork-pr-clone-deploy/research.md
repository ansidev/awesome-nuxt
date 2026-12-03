# Research & Design Decisions: fork-pr-clone-deploy

## Summary
- **Feature**: `fork-pr-clone-deploy`
- **Discovery Scope**: Extension of an existing workflow set (GitHub Actions), with a small
  privileged automation script. Light discovery plus targeted external verification.
- **Key Findings**:
  1. `pull_request_review` runs on fork PRs **do not receive repository secrets and get a read-only
     `GITHUB_TOKEN`**, so a review-triggered job cannot push branches or open PRs with a write
     credential. A `workflow_run` follow-up (the escalation pattern ASN-1 already used for its
     review signal) is the supported way to reach a privileged run from a review event.
  2. `pull_request_target` runs in the base repository context with secrets and a writable
     `GITHUB_TOKEN`, and it fires for `synchronize` on fork PRs — usable for guarded clone refreshes
     without ever checking out or executing fork code.
  3. PRs created with the default `GITHUB_TOKEN` do not trigger `pull_request` workflows, so the
     clone PR must be opened and pushed with a PAT/App token; the repo already stores `GH_TOKEN`
     and uses it for write-scoped cleanup.
  4. The ASN-1 revert applies cleanly: `git show 82b7bc2 | git apply -R --check` succeeds, and
     `deploy_to_netlify.yaml` has no changes between `82b7bc2` and the current `ASN-2` worktree HEAD,
     so no drift resolution is expected.
  5. `delete_resources` in `deploy_to_netlify.yaml` derives the branch from `github.head_ref` and the
     environment from the PR number, so a merged clone PR already gets its `owner-pr-<n>` branch and
     `pr-<n>` environment cleaned up without modifications.

## Research Log

### Trigger capabilities for fork PR automation
- **Context**: Requirement 2 needs a write-scoped, secret-bearing run triggered by a maintainer's
  approval of a fork PR. The naive `pull_request_review` trigger is a fork-context event.
- **Sources Consulted**:
  - GitHub Docs, "Events that trigger workflows" (`pull_request`, `pull_request_review`,
    `pull_request_target`, `workflow_run`).
  - GitHub Docs, "Securely using `pull_request_target`".
  - Community discussion 55940, "`pull_request_review` event doesn't allow setting token
    permissions"; aws-actions/configure-aws-credentials#416.
- **Findings**:
  - For fork PRs, GitHub sends `pull_request`, `issue_comment`, `pull_request_review`,
    `pull_request_review_comment`, and `pull_request_target` to the base repository; all but the
    `_target` variant run without secrets and with a read-only `GITHUB_TOKEN`.
  - `workflow_run` executes in the base repository's default-branch context with the full token and
    secrets, and is the documented escalation path for reacting to an untrusted-trigger run.
  - `pull_request_target` supports `synchronize`/`closed` and provides a writable token plus
    secrets; its risk is checking out untrusted code, which this design avoids entirely.
  - A run started by a `GITHUB_TOKEN`-authored PR does not produce `pull_request` workflow runs
    (except `workflow_dispatch`/`repository_dispatch`), which is why the clone must be created with
    a PAT.
- **Implications**: Two-workflow split (unprivileged signal + privileged `workflow_run` consumer),
  and `pull_request_target` for push-triggered refreshes and post-merge closure.

### Workflow-file origin for review events
- **Context**: Could a fork author craft the review-triggered run?
- **Sources Consulted**: GitHub Docs on `pull_request_review` (no default-branch restriction note)
  and "Securely using `pull_request_target`".
- **Findings**: The review event run may use the PR merge ref's workflow file. Its token is
  read-only and secretless, so the run itself is harmless, but its identity must not be trusted.
- **Implications**: The privileged job must re-verify everything through the REST API (PR state,
  fork relationship, review state, reviewed commit, reviewer permission) and treat the workflow run
  only as a wake-up signal.

### Revert feasibility
- **Context**: Requirement 1 requires reverting ASN-1 without rewriting history.
- **Sources Consulted**: Local git: `git show 82b7bc2 --stat`, `git diff 82b7bc2 HEAD --
  .github/workflows/deploy_to_netlify.yaml`, `git show 82b7bc2 | git apply -R --check`.
- **Findings**: Reverse patch applies cleanly with exit 0 across all seven ASN-1 files; no drift in
  `deploy_to_netlify.yaml` since the ASN-1 commit (release commits touched other files).
- **Implications**: A plain `git revert --no-edit 82b7bc2` should land without manual conflict
  resolution; still verify at implementation time and keep the checklist item.

### Existing cleanup coverage
- **Context**: Requirement 7.2 asks whether `delete_resources` cleans clone branches.
- **Sources Consulted**: `.github/workflows/deploy_to_netlify.yaml` `delete_resources` job.
- **Findings**: Branch deletion uses `/git/refs/heads/${github.head_ref}` (for a clone PR this is
  `owner-pr-<n>`) and environment deletion uses the PR number from the event (the clone PR number,
  i.e. `pr-<clone-n>` — not the original fork PR number). Missing refs are tolerated.
- **Implications**: No code change needed; the requirement must state that the environment is keyed
  by the clone PR number, and the original fork branch simply does not exist in the base repo.

### Test harness available for `.github/scripts`
- **Context**: Need unit tests without adding dependencies.
- **Sources Consulted**: ASN-1 files (`netlify-*.test.cjs`), repo `package.json`/`Taskfile.yaml`.
- **Findings**: ASN-1 used `node:test` + `node:assert` on `.cjs` modules; the repo has no test
  runner dependency and no workflow-script build step.
- **Implications**: Keep the same style: pure policy module + `node --test` suite, executed from a
  workflow step and locally.

## Architecture Pattern Evaluation

| Option | Description | Strengths | Risks / Limitations | Notes |
|--------|-------------|-----------|---------------------|-------|
| A. Review signal + `workflow_run` | Unprivileged review workflow records the event; privileged `workflow_run` job re-verifies via API and clones | Works with fork review events; reuses a pattern already proven in this repo; no fork code in privileged context | Two workflows to maintain; `workflow_run` adds run-to-run indirection | Selected |
| B. Comment command (`issue_comment`) | Maintainer comments `/publish`, bot clones | Single workflow, secrets available, simple UX | Requires a manual comment in addition to approval; diverges from the issue's approval-triggered requirement | Rejected (out of scope) |
| C. Deploy directly from `pull_request_target` | Build/deploy fork code in a secret-bearing run after approval | No clone PRs | ASN-1's failure mode: checkout of untrusted code next to secrets; build isolation was unproven; still broke fork deploys | Rejected |
| D. `pull_request_review` only | Trigger clone directly on approval | Simplest workflow graph | Review runs from forks have no secrets and a read-only token — cannot push or open PRs | Rejected (not viable) |

## Design Decisions

### Decision: Escalate from the review event through `workflow_run`
- **Context**: Requirements 2, 3, and 9 need a privileged run gated on a human approval of a fork PR.
- **Alternatives Considered**: (1) Direct `pull_request_review` job with `GH_TOKEN`; (2) `workflow_run`
  consumer of a minimal signal workflow; (3) manual maintainer comment.
- **Selected Approach**: A `.github/workflows/fork_pr_review_signal.yaml` workflow with
  `permissions: {}` runs on `pull_request_review: [submitted]` and only echoes. It exists so the
  base repository records a run; `.github/workflows/clone_fork_pr.yaml` listens for that workflow's
  completion and performs verification and cloning with `secrets.GH_TOKEN`.
- **Rationale**: Fork review runs cannot access secrets; `workflow_run` is the supported escalation and
  matches the repository's prior art. The signal workflow holds no logic, so even a fork-modified
  copy of it cannot do anything with credentials.
- **Trade-offs**: One extra workflow file and a run-to-run indirection; approval-to-clone latency
  grows by one workflow dispatch. In exchange, no privileged job ever executes code from the fork.
- **Follow-up**: Verify the signal workflow is picked up by `workflow_run` after it lands on the
  default branch (both files must exist on the default branch for the event to fire).

### Decision: Reuse `GH_TOKEN` instead of a new credential
- **Context**: Requirement 2.6 needs a token whose PR events are not suppressed.
- **Alternatives Considered**: (1) New PAT secret; (2) GitHub App installation token; (3) existing
  `GH_TOKEN` secret already used by `delete_resources`.
- **Selected Approach**: Use `secrets.GH_TOKEN` for git push and REST writes.
- **Rationale**: The secret exists and already has write scope in this repository; no new secret
  management, and the token owner is the maintainer who reviews contributions.
- **Trade-offs**: A long-lived PAT with repo write scope; rotation and least-privilege are weaker
  than a GitHub App. Recorded as follow-up work, not part of this spec.
- **Follow-up**: Confirm `GH_TOKEN` has `contents:write` + `pull-requests:write` (and `issues:write`
  for comments) at implementation time; if it lacks `issues:write`, comment posting fails with the
  documented actionable error.

### Decision: Gate clone refreshes on the approved head commit
- **Context**: Discovery added push-triggered refreshes; requirement 9 forbids deploying unapproved
  fork code with secrets.
- **Alternatives Considered**: (1) Refresh the clone on every fork push; (2) refresh only on
  approval; (3) refresh on push only when the new head carries a qualifying approval.
- **Selected Approach**: Option 3. `pull_request_target` `synchronize` runs the same verification
  used for approvals; it refreshes only when a write-access reviewer's approval targets the current
  head SHA.
- **Rationale**: Prevents a contributor from converting an approved PR into an unapproved deploy by
  pushing afterwards, while still keeping clones current without extra human steps.
- **Trade-offs**: A push that fixes a nit requires a fresh approval before the clone updates —
  intentional; the original PR gets a comment telling the reviewer what to do.
- **Follow-up**: Confirm at end-to-end verification that a post-approval push does not update the
  clone branch until re-approval.

### Decision: Close the original PR from a `pull_request_target` `closed` run
- **Context**: Requirement 7.1 closes the fork PR after the clone merges.
- **Alternatives Considered**: (1) Extend `deploy_to_netlify.yaml`'s `delete_resources`; (2) separate
  `pull_request_target: [closed]` trigger inside the clone workflow.
- **Selected Approach**: Option 2, scoped to merged PRs whose head branch matches `owner-pr-<n>`.
- **Rationale**: Requirement 1.4/1.5 keep `deploy_to_netlify.yaml` at its pre-ASN-1 state, and the
  clone workflow already owns clone lifecycle.
- **Trade-offs**: A second trigger in the same workflow file; job-level conditions keep them from
  interfering.
- **Follow-up**: Verify that closing a fork PR from the base repository via `PATCH /pulls/{n}` works
  with `GH_TOKEN` and that a fork-branch deletion `404` cannot fail the run (it is not attempted).

## Risks & Mitigations
- **Fork author pushes after approval** → clone refresh requires an approval of the exact head SHA;
  otherwise the clone stays put and a comment asks for re-approval.
- **Signal workflow copied/modified by a fork** → the privileged job re-verifies PR, approval, and
  reviewer permission through the REST API and never trusts run metadata beyond the wake-up call.
- **`GH_TOKEN` too narrow (no `issues:write`)** → verification step performs a cheap permission
  probe and posts an actionable comment; the workflow fails loudly instead of silently no-oping.
- **Duplicate clones from concurrent runs** → a `concurrency` group keyed on the original PR number,
  plus an existing-clone lookup before creating branches/PRs.
- **Cherry-pick conflicts after base drift** → conflict path comments the failing SHAs, leaves any
  existing clone untouched, and stops.
- **Branch protection blocks pushing `owner-pr-*`** → documented in the PR description alongside the
  ASN-1 settings list, because it is a repository setting rather than code.
- **Clone PR triggers the review signal recursively** → same-repo PRs and `owner-pr-*` heads are
  skipped before any cloning work.
