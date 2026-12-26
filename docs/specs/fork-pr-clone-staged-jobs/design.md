# Design Document: fork-pr-clone-staged-jobs

**Feature**: six-observable-job clone workflow (`fork-pr-clone-staged-jobs`)
**Extends**: `fork-pr-clone-deploy` (unchanged — its eligibility rules, comments, and trigger set are reused verbatim)

## Overview

This feature splits `.github/workflows/clone_fork_pr.yaml`'s single opaque `clone` job into six named jobs — `setup`, `check_approval`, `check_sync_status`, `sync_branch`, `create_clone_pr`, `close_pr` — so a maintainer looking at the Actions run graph can see which stage failed instead of reading logs. A run context (`context.json`) carries only run identifiers between jobs, and `check_approval` re-reads approval and credential state from the API so the artifact can never authorize a secret-bearing clone.

**Users**: maintainers reviewing fork PRs; implementers of the stage jobs.
**Impact**: changes the job graph of the clone workflow; no change to clone eligibility rules, the trigger set, or `deploy_to_netlify.yaml`.

## Goals

- Run graph shows all six jobs as named nodes; non-applicable stages show `skipped`.
- `check_approval` is the single approval and credential authority, re-verified through the API every run.
- `check_sync_status` reports `synced` / `behind` (count) / `conflict` before any branch work.
- Run context travels as a versioned `context.json` artifact carrying only identifiers.
- The write token never reaches job outputs or the artifact.
- `main()` in `clone-fork-pr.cjs` is retained as a thin orchestrator over stage functions.

## Non-Goals

- Changing clone eligibility rules (fork detection, approval qualification, comment text, markers) — owned by `fork-pr-clone-deploy`.
- Changing the trigger set (`workflow_run` / `pull_request_target`).
- Modifying `deploy_to_netlify.yaml` or Netlify deployment mechanics.
- Cleaning up clone branches and environments after merge — `delete_resources` in `deploy_to_netlify.yaml`.
- Retrying or checkpointing per stage; GitHub re-runs the whole job graph.

## Boundary Commitments

### This Spec Owns
- Job graph shape, naming, `needs:` chain, and per-job `if:` gates in `clone_fork_pr.yaml`.
- Jobs that do not apply appearing as `skipped` rather than missing.
- The `check_approval` output contract (`approved`/`reason`) and its API re-verification.
- The `check_sync_status` output contract (`synced`/`behind`/`conflict` + behind count).
- The versioned `context.json` artifact contract: schema, `CONTEXT_SCHEMA_VERSION`, writer/reader/validator.
- The stage-dispatch entrypoint `clone-fork-pr.cjs <stage>` plus the retained `main()`.
- Exclusion of secret-bearing values from job outputs and the artifact.

### Out of Boundary
- Clone eligibility: `isFork`, `headApproved`, `shouldClone`, marker-deduped comments (`clone-fork-pr-policy.cjs`).
- Trigger definitions and event filters in the workflow `on:` block.
- `deploy_to_netlify.yaml` and the Netlify deployment pipeline.
- Clone branch/environment cleanup (`delete_resources`).
- Repository settings, branch protections, and secrets.

### Allowed Dependencies
- `fork_pr_review_signal.yaml` workflow (secretless wake-up, must be on the default branch).
- Repository secret `GH_TOKEN` (contents + pull-requests write).
- `gh` and `git` CLIs; Node 26 runtime.
- Existing modules from `fork-pr-clone-deploy`: `clone-fork-pr-policy.cjs` (pure), `clone-fork-pr.cjs` (executor helpers reused).

### Revalidation Triggers
- Contract shape changes to `context.json` (version bump required).
- Changes to clone eligibility rules in `fork-pr-clone-deploy` that alter stage inputs/outputs.
- Dependency direction changes between the six jobs.
- Startup/runtime prerequisite changes (e.g., Node version, git version below 2.38).

## Architecture

### Existing Architecture Analysis

`.github/workflows/clone_fork_pr.yaml` currently has one `clone` job on `ubuntu-latest` that checks out the base branch (`fetch-depth: 0`), installs Node 26, runs `node --test ".github/scripts/*.test.cjs"`, then invokes `node .github/scripts/clone-fork-pr.cjs`. The executor parses `GITHUB_EVENT_PATH` and dispatches `review` / `sync` / `label` / `closed` modes inside one process. `clone-fork-pr-policy.cjs` holds every pure decision; `fork_pr_review_signal.yaml` emits the `workflow_run` that wakes the privileged workflow.

### Architecture Pattern & Boundary Map

```mermaid
flowchart TD
    Event[PR review / sync / label / closed event]
    Setup[setup]:::owned
    Approval[check_approval]:::owned
    Sync[check_sync_status]:::owned
    Branch[sync_branch]:::owned
    PR[create_clone_pr]:::owned
    Close[close_pr]:::owned
    Policy[(clone-fork-pr-policy.cjs)]:::reuse
    Context["context.json (versioned artifact)"]:::owned
    API[GitHub API via gh]:::external

    Event --> Setup
    Setup -->|run context| Approval
    Approval -->|approved output| Sync
    Sync -->|status output| Branch
    Branch -->|pushed branch| PR
    Policy -.->|eligibility| Approval
    Policy -.->|eligibility| Sync
    Context -.->|identifiers| Setup
    Context -.->|identifiers| Approval
    Context -.->|identifiers| Sync
    Context -.->|identifiers| Branch
    Context -.->|identifiers| PR
    API -.->|reviews + permissions + credential probe| Approval
    Close -.->|closed pull_request payload| Close

    classDef owned fill:#e3f2fd,stroke:#0d47a1;
    classDef reuse fill:#fff9c4,stroke:#fbc02d;
    classDef external fill:#ffebee,stroke:#b71c1c;
```

- **Selected pattern**: stage-dispatch CLI over shared pure policy; versioned artifact as the inter-job contract. One entrypoint (`clone-fork-pr.cjs <stage>`) avoids duplicating event resolution.
- **Domain/feature boundaries**: the stage jobs own observability and gating; `fork-pr-clone-deploy` owns eligibility and lifecycle behavior.
- **Existing patterns preserved**: pure policy module, `CLONE_MARKER`/`CLOSED_MARKER` comment dedup, `main()` entrypoint, workflow-level `permissions` and `concurrency` group preserved verbatim.
- **New components rationale**: `clone-fork-pr-run-context.cjs` owns schema/version/validate so the artifact contract has exactly one owner; stage dispatch keeps six jobs from re-parsing events six ways.
- **Steering compliance**: no steering documents exist (`docs/steering/` is empty); design follows the repository's existing CI-orchestration conventions.

### Technology Stack

| Layer | Choice / Version | Role in Feature | Notes |
|-------|------------------|-----------------|-------|
| Workflow runner | GitHub Actions `ubuntu-latest` | Hosts the six jobs | `ubuntu-latest` ships git ≥ 2.38 (`merge-tree --write-tree` available) |
| Script runtime | Node 26 | Runs `clone-fork-pr.cjs <stage>` | Matches existing setup step |
| Side effects | `gh` CLI, `git` CLI | API calls, branch push, PR create/comment | Reused from existing executor |
| Shared module | `clone-fork-pr-policy.cjs` | Pure eligibility decisions | Unchanged, from `fork-pr-clone-deploy` |
| Context contract | `clone-fork-pr-run-context.cjs` | `context.json` schema, version, validate | New file |

## File Structure Plan

### Directory Structure

```
.github/
├── workflows/
│   └── clone_fork_pr.yaml          # Modified: six jobs, needs chain, if gates, artifact plumbing
└── scripts/
    ├── clone-fork-pr.cjs           # Modified: stage dispatcher <stage>; main() retained
    ├── clone-fork-pr-run-context.cjs # New: CONTEXT_SCHEMA_VERSION, write/read/validate context.json
    ├── clone-fork-pr-policy.cjs    # Unchanged: pure eligibility (fork-pr-clone-deploy)
    ├── clone-fork-pr.test.cjs      # Modified: per-stage + gating tests
    └── clone-fork-pr-policy.test.cjs # Unchanged
```

### Modified Files

- `.github/workflows/clone_fork_pr.yaml` — single `clone` job becomes six jobs with `needs:` chain, per-job `if:` gates, artifact upload/download, `retention-days: 1` on `context.json`; workflow-level `permissions` and `concurrency` preserved verbatim.
- `.github/scripts/clone-fork-pr.cjs` — exports `main()` plus per-stage functions invoked via `clone-fork-pr.cjs <stage>`; `setup` publishes `context.json`; later jobs download, validate version, and read scalar identifiers.
- `.github/scripts/clone-fork-pr.test.cjs` — per-stage unit tests plus guards: `approved=false` blocks `sync_branch`/`create_clone_pr`; `conflict` blocks push.
- `.github/scripts/clone-fork-pr-policy.cjs` — unchanged; reused as-is.
- `docs/specs/fork-pr-clone-staged-jobs/design.md` + `research.md` — new spec documents.

## System Flows

### Approved fork PR: clone path

```mermaid
sequenceDiagram
    participant R as Reviewer
    participant SIG as Fork PR review signal
    participant SETUP as setup
    participant APP as check_approval
    participant SYNC as check_sync_status
    participant BR as sync_branch
    participant CP as create_clone_pr
    R->>SIG: submit approved review
    SIG->>SETUP: workflow_run completed
    SETUP->>SETUP: resolve event, write context.json (v1), upload artifact
    APP->>APP: re-read reviews + permissions via gh api
    APP->>APP: write-credential probe
    APP->>APP: emit approved=true/false + reason
    SYNC->>SYNC: merge-base --is-ancestor, merge-tree --write-tree
    SYNC->>SYNC: emit synced/behind/conflict + behind count
    BR->>BR: refresh owner-pr-<n> with --force-with-lease
    CP->>CP: reuse or open clone PR; comment once on original
```

### Fork push without re-approval

```mermaid
sequenceDiagram
    participant PR as Fork PR push
    participant SIG as Fork PR review signal
    participant SETUP as setup
    participant APP as check_approval
    PR->>SIG: submit (no new approval)
    SIG->>SETUP: workflow_run completed
    APP->>APP: re-read approvals → approved=false
    APP->>APP: skip downstream jobs
    note over SETUP,CP: check_sync_status / sync_branch / create_clone_pr conclude skipped
```

### Closed trigger: merge of a clone PR

```mermaid
sequenceDiagram
    participant EVENT as pull_request closed (merged)
    participant CLOSE as close_pr
    CLOSE->>CLOSE: read head.ref from own pull_request payload
    CLOSE->>CLOSE: close original PR via gh api
    CLOSE->>CLOSE: post closed comment on original once
```

## Requirements Traceability

| Requirement | Summary | Components | Interfaces | Flows |
|-------------|---------|------------|------------|-------|
| R1 | Observable six-stage run graph | CloneWorkflow | `needs:` chain, `if:` gates | Review path |
| R2 | Approval authority | StageExecutor + RunContext | `approved`/`reason` outputs | Review path |
| R3 | Sync status pre-check | StageExecutor | `synced`/`behind`/`conflict` outputs | Review path |
| R4 | Versioned run context | RunContext | `context.json` artifact + outputs | All paths |
| R5 | Stage ordering safety | CloneWorkflow | `needs:` chain | Review path |
| R6 | Credential boundary | StageExecutor | excluded from outputs/artifact | All paths |

## Components and Interfaces

| Component | Domain/Layer | Intent | Req Coverage | Key Dependencies (P0/P1) | Contracts |
|-----------|--------------|--------|--------------|--------------------------|-----------|
| Fork PR review signal | CI orchestration (existing) | Secretless wake-up on review submission | R1 | `pull_request_review` (P0) | Event |
| CloneWorkflow | CI orchestration (modified) | Six-job graph, gating, artifact plumbing | R1, R4, R5 | Review signal (P0), `GH_TOKEN` (P0) | Event, Batch/Job |
| ClonePolicy | Domain, pure (existing, reused) | Eligibility decisions | R2 | None (pure) | Service |
| StageExecutor | Integration (modified) | Per-stage dispatch; context read/write | R2, R3, R4, R6 | Git CLI (P0), `gh` CLI (P0), Node 26 (P0) | Service, Batch |
| RunContext | Integration (new) | Versioned `context.json` schema + validate | R4 | None | Service |

### CloneWorkflow (`.github/workflows/clone_fork_pr.yaml`, modified)

| Field | Detail |
|-------|--------|
| Intent | Six-job observable graph gating clone create/refresh/close |
| Requirements | R1, R4, R5 |
| Triggers | Unchanged: `workflow_run` (`Fork PR review signal`, completed) and `pull_request_target` (`synchronize`, `closed`, `labeled`) on `main`/`develop` |
| Jobs | `setup` → `check_approval` → `check_sync_status` → `sync_branch` → `create_clone_pr`; `close_pr` standalone on `closed` |
| `needs:` | `check_sync_status` needs `check_approval`; `sync_branch` needs `check_approval`, `check_sync_status`; `create_clone_pr` needs `setup`, `check_approval`, `sync_branch` (outputs are not transitive) |
| `if:` gates | `!cancelled() && needs.<id>.outputs.approved == 'true'` downstream of approval; equivalent explicit gates downstream of sync status |
| Artifact | `context.json` uploaded by `setup`, downloaded by later jobs, `retention-days: 1` |
| Concurrency | Preserved verbatim: group `clone-fork-pr-<pr\|run_id>`, cancel-in-progress for `synchronize`/`labeled` (accepted wider cancellation window with six jobs) |

### StageExecutor (`.github/scripts/clone-fork-pr.cjs`, modified)

| Field | Detail |
|-------|--------|
| Intent | One CLI, six stage functions; `main()` retained as thin orchestrator |
| Requirements | R2, R3, R4, R6 |
| Stage functions | `setup`, `check_approval`, `check_sync_status`, `sync_branch`, `create_clone_pr`, `close_pr` |
| `setup` | Resolves the event, writes `context.json` (v1), uploads artifact, publishes scalar identifiers as job outputs |
| `check_approval` | Downloads context; re-reads reviews + permissions via `gh api`; write-credential probe; emits `approved`/`reason` plus the one-line decision summary to the step summary / run annotation |
| `check_sync_status` | `git merge-base --is-ancestor` + `git merge-tree --write-tree --name-only -z`; no worktree mutation; emits status + count |
| `sync_branch` | Reuses `refreshCloneBranch` (`--force-with-lease`, deterministic pre-fetch); `if` on `approved` output |
| `create_clone_pr` | Reuses or opens clone PR; comments exactly once |
| `close_pr` | Runs only on `closed`; resolves original number from its own `pull_request` payload; tolerates `head.repo` null |
| Contracts | Batch/Job: reads context artifact, writes `approved`/`reason`/`status`/`count` outputs |

### RunContext (`.github/scripts/clone-fork-pr-run-context.cjs`, new)

| Field | Detail |
|-------|--------|
| Intent | Single owner of the `context.json` schema, version, and validation |
| Requirements | R4 |
| Contents | `CONTEXT_SCHEMA_VERSION` constant + doc block describing schema fields and versions; write/read/validate helpers |
| Contracts | Service: functions return `{ ok, context }` or typed `ApiError`; version mismatch is a hard failure |

### Error Handling

- Skipped jobs conclude `skipped`, never fail the run; a job downstream of a skipped `needs:` job is also skipped (GitHub semantics), so `approved=false` yields three skipped nodes.
- `check_approval` failure (not skip) reduces downstream `if:` evaluations — explicit `!cancelled() && ...` gates make this deterministic.
- `merge-tree` exit ≥ 2 is treated as an error, not a conflict; exit 1 is `conflict`; exit 0 is clean.
- Missing `GH_TOKEN` produces the actionable credential comment on the original PR before any branch work (existing behavior preserved).
- `head.repo` null (deleted fork) is tolerated in `close_pr` (requirement 7.3 of `fork-pr-clone-deploy`).
- Artifact version mismatch fails the job rather than guessing the schema.
- Concurrency race: two runs racing the same `owner-pr-<n>` are reconciled by `--force-with-lease`; one run fails intermittently (accepted risk).

## Testing Strategy

- Unit: per-stage functions of `clone-fork-pr.cjs` against saved event fixtures; each stage's decision summary line and exit code.
- Unit: `clone-fork-pr-run-context.cjs` — schema write, read, validate, version-mismatch failure.
- Unit: gating tests — `approved=false` prevents `sync_branch`/`create_clone_pr` execution paths; `conflict` prevents push.
- Integration: scratch-repo test of `synced`/`behind`/`conflict` with `merge-tree --write-tree` conflict pre-detection; no worktree mutation.
- Gate: `node --test ".github/scripts/*.test.cjs"` passes as a workflow step before any branch work.

## Supporting References

- [About Actions policies](https://docs.github.com/en/actions/concepts/about-actions-policies) — default policy blocks `pull_request_target` in public repos (enforced 2026-12-02); pre-existing platform risk for `ansidev/awesome-nuxt`, recorded in the brief's Constraints.
- [Securely using pull_request_target](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target) — `pull_request_target` runs in base-repo context with secrets; `head.repo` can be null when the fork is deleted.
- [Passing data between jobs in a workflow](https://docs.github.com/en/actions/using-workflows/sharing-data-between-jobs) — upload/download-artifact within one run; artifacts immutable since v4; retention default 90 days.
- `docs/specs/fork-pr-clone-deploy/design.md` — existing clone architecture and lifecycle contract, reused verbatim.
