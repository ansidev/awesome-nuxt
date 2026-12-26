# Implementation Plan

Tasks run in listed order; no `(P)` markers because every core task modifies the same two files (`clone-fork-pr.cjs`, `clone-fork-pr.test.cjs`) and the validation tasks share the executor surface, so concurrent edits would conflict.

## Foundation

- [ ] 1. Publish the versioned run-context contract (schema version, write/read/validate) as a shared module
  - `CONTEXT_SCHEMA_VERSION` constant plus doc block describing context.json fields and versions
  - writer refuses/omits secret-bearing values so no token-shaped value reaches the artifact or any job output
  - validation rejects unknown schema versions instead of guessing
  - _Requirements: R4, R6_

## Core

- [ ] 2. Implement stage dispatch: `clone-fork-pr.cjs <stage>` with `main()` retained as thin orchestrator
  - parses the stage argument; unknown stage fails non-zero; existing `require.main` path and test suite stay green
  - stage functions: setup, check_approval, check_sync_status, sync_branch, create_clone_pr, close_pr
  - _Boundary: StageExecutor_
  - _Requirements: R1, R4_

- [ ] 3. Implement setup: resolve the event, write context.json, publish scalar identifiers
  - emits job outputs: mode, PR number, base ref, head SHA, head repo, clone branch
  - _Requirements: R1, R4_

- [ ] 4. Implement check_approval: re-read reviews, permissions, write-credential probe via API; emit approved/reason
  - never trusts the artifact for authorization; reports failure before branch work
  - emits the one-line decision summary to the step summary / run annotation
  - _Boundary: StageExecutor_
  - _Requirements: R2, R6_

- [ ] 5. Implement check_sync_status: synced/behind/conflict via merge-base + merge-tree without worktree mutation; emit status + count
  - fetches sufficient history (fork head, base tip, merge base) so merge-base and merge-tree do not fail on shallow clones
  - exit 0 clean / 1 conflict / ≥2 error handled distinctly
  - _Boundary: StageExecutor_
  - _Requirements: R3_

- [ ] 6. Implement sync_branch: refresh clone branch with --force-with-lease only when approved and not conflicting
  - reuses the deterministic pre-fetch of the current clone branch
  - _Boundary: StageExecutor_
  - _Requirements: R5_

- [ ] 7. Implement create_clone_pr: reuse existing clone PR or open one; comment on original exactly once
  - _Boundary: StageExecutor_
  - _Requirements: R1, R5_

- [ ] 8. Implement close_pr: close original fork PR after clone merge, comment once; handle deleted fork and unmerged close
  - tolerates null head.repo and gates on merged
  - _Boundary: StageExecutor_
  - _Requirements: R1, R5_

## Integration

- [ ] 9. Wire the six-job graph in clone_fork_pr.yaml: needs chain, if gates, artifact plumbing, fetch depth
  - setup → check_approval → check_sync_status → sync_branch → create_clone_pr; close_pr standalone on closed
  - `needs` lists every job whose outputs are read; `if: !cancelled() && ...` gates are the single source of truth — stage functions assume pre-gated inputs
  - `deploy-preview` label gate on the labeled path so non-matching labels show as skipped
  - `context.json` uploaded by setup with pinned action versions and retention-days: 1; later jobs download it
  - setup runs with sufficient history depth (fork head, base tip, merge base)
  - workflow-level permissions and concurrency group preserved verbatim
  - _Boundary: CloneWorkflow_
  - _Requirements: R1, R4, R5_

## Validation

- [ ] 10. Unit-test per-stage decision summaries and exit codes against event fixtures
  - every stage's observable output covered; run-context write→read round-trip and version-mismatch failure tested
  - published outputs and context.json contain no token-shaped value
  - _Boundary: StageExecutor_
  - _Requirements: R2, R3, R4, R6_
- [ ] 11. Test gating guards: approved=false blocks sync_branch/create_clone_pr paths; conflict blocks push
  - _Boundary: StageExecutor_
  - _Requirements: R5_
- [ ] 12. Scratch-repo test synced/behind/count/conflict via merge-tree; assert no worktree mutation
  - _Boundary: StageExecutor_
  - _Requirements: R3_
- [ ] 13. Verify the full job graph end-to-end: six named nodes per trigger; skipped-not-missing; succeeded/failed distinguishable
  - concurrency group unchanged
  - _Boundary: CloneWorkflow_
  - _Requirements: R1_
