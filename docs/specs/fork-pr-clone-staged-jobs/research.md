# Research & Design Decisions: fork-pr-clone-staged-jobs

## Summary
- **Feature**: `fork-pr-clone-staged-jobs`
- **Discovery Scope**: Extension — splits the existing single `clone` job in `clone_fork_pr.yaml` into six observable jobs; `fork-pr-clone-deploy` eligibility rules reused verbatim.
- **Key Findings**:
  - Skipped-job semantics: a job whose `if` is false, and jobs downstream of a skipped `needs:` job, both conclude `skipped`; a partially-skipped run still concludes `success`. This makes `approved=false` visible as skipped nodes, which is exactly the observability the issue wants.
  - Job outputs are not transitive: `needs.<id>.outputs.<name>` is readable only for jobs listed in that job's own `needs:`. `create_clone_pr` must list every id whose outputs it reads.
  - `git merge-tree --write-tree` exists since git 2.38 (ubuntu-latest ships 2.56.1); exit codes 0 clean / 1 conflict / ≥2 error; it does not touch the working tree or index; `--name-only -z` yields conflict paths. Both `merge-base` and `merge-tree` die on shallow clones.
  - Workflow-level `concurrency` cancels the whole run, not one job. With six jobs a new `synchronize` can cancel mid-push; the issue specifies preserving it verbatim, so this is an accepted risk documented in the brief.
  - GitHub's default Actions event policy blocks `pull_request_target` in public repos (enforced 2026-12-02); `ansidev/awesome-nuxt` is public and shows no applicable event policy — pre-existing platform risk, recorded in the brief's Constraints as out of scope for ASN-3.

## Research Log

### Job-skip and output semantics
- **Context**: Decide how downstream jobs behave when `check_approval` reports `approved=false` or fails.
- **Sources Consulted**: GitHub docs `jobs.<job_id>.needs`, `jobs.<job_id>.if`, `jobs.<job_id>.outputs`; verified behavior by reasoning over documented skip propagation.
- **Findings**: `if: false` → skipped; skipped `needs:` propagates skip to all downstream jobs; outputs of skipped jobs are unset (reads yield empty string, `== 'true'` fails safe). Non-transitive: a job reads only its direct `needs:` ids' outputs.
- **Implications**: `create_clone_pr` lists `setup`, `check_approval`, `sync_branch` in `needs:` if it needs their outputs; explicit `!cancelled() && ...` gates distinguish "not approved" from "policy check crashed".

### `merge-tree --write-tree` viability
- **Context**: `check_sync_status` must detect sync/behind/conflict without mutating the working tree.
- **Sources Consulted**: git docs (`git merge-tree --write-tree`, introduced in git 2.38); local reproduction on git 2.56.0.
- **Findings**: exit 0 clean (tree OID printed), 1 conflict, ≥2 error; does not read/write working tree or index; `--name-only -z` lists conflict paths; shallow clones die.
- **Implications**: keep `fetch-depth: 0` (or explicit tip fetches) in jobs running merge-base/merge-tree; use exit codes 0/1/≥2 distinctly.

### Artifact plumbing within one run
- **Context**: How `context.json` travels from `setup` to later jobs.
- **Sources Consulted**: GitHub docs on sharing data between jobs; `actions/upload-artifact` v3→v4 breaking changes.
- **Findings**: upload in `setup`, download later is supported; artifacts immutable since v4 (same name from two jobs fails); pin explicit versions; retention default 90 days → set `retention-days: 1`.
- **Implications**: `context.json` uploaded only by `setup`; pinned artifact action versions; 1-day retention.

### Public-repo `pull_request_target` enforcement
- **Context**: The clone workflow depends on `pull_request_target`; GitHub began blocking it by default in public repos without an applicable Actions event policy on Dec 2, 2026.
- **Sources Consulted**: GitHub docs "About Actions policies"; GitHub changelog "pull_request_target blocked by default December 2" (2026-11-02 and 2026-12-02).
- **Findings**: `ansidev/awesome-nuxt` is public; `repos/ansidev/awesome-nuxt/actions/permissions` shows no applicable event policy; workflows are locally `active`.
- **Implications**: pre-existing risk. If enforcement has landed on this repo, the clone workflow's `pull_request_target` paths won't fire and none of the six jobs will run on sync/closed/labeled. ASN-3 introduces no new dependency on it; recorded as a constraint, no task.

## Architecture Pattern Evaluation

| Option | Description | Strengths | Risks / Limitations | Notes |
|--------|-------------|-----------|---------------------|-------|
| Artifact-driven context + one stage CLI (Approach A) | `setup` writes `context.json`; every later job runs `clone-fork-pr.cjs <stage>` | One dispatch surface; artifact carries only identifiers; matches issue's suggested entrypoint shape | Upload/download round-trip per job; `needs:` gate + artifact output both needed | Selected |
| Job outputs only | Run context via `GITHUB_OUTPUT` only | No artifact plumbing; visible in UI | Multi-line JSON heredoc escaping is fragile; contradicts the issue's versioned-artifact requirement | Rejected |
| One script per stage | Six scripts over shared context/policy modules | Strongest per-stage isolation | Six boilerplate entrypoints + six test files; abandons existing single-script layout and `<stage>` suggestion | Rejected |

## Design Decisions

### Decision: Six-job graph with `main()` retained
- **Context**: The issue demands six observable jobs and gives two options for `main()`: keep for backward compatibility or remove with its tests.
- **Alternatives Considered**: (1) remove `main()` and rewrite all tests per stage; (2) keep `main()` as thin orchestrator over stage functions.
- **Selected Approach**: Keep `main()`; add per-stage entrypoints invoked as `clone-fork-pr.cjs <stage>`.
- **Rationale**: Lowest-risk path; existing `require.main` entrypoint and its tests keep working while the workflow moves to stages.
- **Trade-offs**: Two dispatch paths to maintain; accepted by the user.
- **Follow-up**: per-stage unit tests plus the gating guard test.

### Decision: `close_pr` runs alone on `closed`; `setup` skipped there
- **Context**: The issue says `setup` runs "every trigger" but also that on clone merge "the other five jobs are skipped".
- **Alternatives Considered**: (1) `setup` + `close_pr` both run; (2) `close_pr` alone.
- **Selected Approach**: `close_pr` runs alone on `closed`, resolving the original number from its own `pull_request` payload.
- **Rationale**: Matches the acceptance criterion literally; `closed` carries its own PR number in the payload.
- **Trade-offs**: `context.json` has no producer on the `closed` event, so `close_pr` must not download the artifact (documented in Constraints).
- **Follow-up**: verify `head.repo` null handling and `merged` gating during implementation.

### Decision: Workflow-level `concurrency` preserved verbatim
- **Context**: With six jobs, workflow-level concurrency cancels the whole run, widening the interruption window to include `sync_branch`'s force-push.
- **Alternatives Considered**: (1) as-is; (2) `cancel-in-progress: false`; (3) job-level groups.
- **Selected Approach**: Keep exactly as the issue specifies.
- **Rationale**: The issue explicitly requires preserving the group and cancellation behavior; the user confirmed "as-is".
- **Trade-offs**: A new `synchronize` can cancel a run mid-push or between push and comment; `--force-with-lease` prevents corruption; a later approved run reconciles state. Accepted risk.
- **Follow-up**: record in brief Constraints as accepted risk (done).

### Decision: Artifact schema location
- **Context**: Task 2 requires the `context.json` schema versioned and documented.
- **Alternatives Considered**: (1) `CONTEXT_SCHEMA_VERSION` + doc block in `run-context.cjs`, table in design.md; (2) dedicated `run-context.md`; (3) inline only.
- **Selected Approach**: `CONTEXT_SCHEMA_VERSION` plus doc block in `clone-fork-pr-run-context.cjs`; contract table in design.md.
- **Rationale**: Schema and version sit next to the validator that enforces them; design.md carries the human-readable table for maintainers.
- **Trade-offs**: code and prose can drift; mitigated by review during implementation.
- **Follow-up**: keep both in sync when the schema changes.

## Risks & Mitigations

- `pull_request_target` blocked by default in public repos (pre-existing enforcement from 2026-12-02) — mitigation: none in code; verify trigger still fires during verification; unblocking requires an Actions event policy at repo/org level.
- Workflow-level `concurrency` cancellation now lands mid-push with six jobs — mitigation: `--force-with-lease` prevents corruption; later approved runs reconcile; accepted risk.
- Cross-path group races (`run_id` vs PR-keyed groups) — mitigation: `--force-with-lease`; intermittent run failure accepted.
- Artifact name collision if `context.json` uploaded twice in one run — mitigation: upload only from `setup`.
- `merge-tree`/`merge-base` fail on shallow clones — mitigation: `fetch-depth: 0` where these run.

## References

- [About Actions policies](https://docs.github.com/en/actions/concepts/about-actions-policies)
- [Securely using pull_request_target](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)
- [Passing data between jobs in a workflow](https://docs.github.com/en/actions/using-workflows/sharing-data-between-jobs)
- `docs/specs/fork-pr-clone-deploy/requirements.md`, `design.md`, `tasks.md` — existing clone lifecycle contract, reused verbatim
