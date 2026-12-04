# Implementation Plan

## 1. Restore the deployment pipeline (revert ASN-1)

- [x] 1.1 Revert the ASN-1 change as a single revert commit and confirm the pipeline is healthy
  - Revert commit `82b7bc27d34614df3819f913567d4b16bdc406f6` with `git revert` (no history rewrite), confirming the reverse patch applies without conflict.
  - `.github/workflows/deploy_to_netlify.yaml` again lists `opened`, `synchronize`, and `closed` under `pull_request.types`.
  - The six ASN-1 files (two workflows, four scripts) are gone from the working tree.
  - Diff against the commit before ASN-1 shows no unexplained changes in the restored workflow, and no other `.github` file changed outside the revert.
  - Observable completion: `git show --stat HEAD` contains only the revert and `git diff 82b7bc2^ HEAD -- .github/` is empty.
  - _Requirements: 1.3, 1.4, 1.5_

- [x] 1.2 Prove no dangling references to the removed ASN-1 artifacts remain
  - Search `.github`, `.taskfiles`, `Taskfile.yaml`, `docs`, and `package.json` for the removed workflow and script names.
  - The only hits allowed are inside git history and inside this spec's own documents.
  - Observable completion: a recorded search command returns no live references.
  - _Requirements: 1.4_

## 2. Clone eligibility policy (pure, unit-tested)

- [x] 2.1 Implement the pure policy module for fork detection, clone naming, and clone markers
  - Detect fork pull requests from differing head/base repository ids.
  - Produce the `owner-pr-<original-number>` branch name, the clone PR body containing `Clones #<n>`, and the comment texts for clone creation, re-approval requests, conflicts, and token failures.
  - Provide a marker-deduping helper so the same comment is never posted twice.
  - Reject same-repository PRs, `owner-pr-*` heads, and closed or merged originals.
  - Keep the module free of I/O, environment reads, and CLI calls.
  - Observable completion: every exported decision can be exercised in a unit test with plain objects.
  - _Requirements: 2.3, 4.5, 6.1, 6.2, 6.3, 6.4_

- [x] 2.2 Extend the policy module with the approval eligibility rules
  - Extend 2.1's module (same file); the clone decision delegates to the approval check so the two cannot diverge.
  - Accept only `APPROVED` reviews whose reviewed commit equals the current head commit.
  - Require the reviewer to hold write, maintain, or admin permission; treat unknown permissions as none.
  - Reject reviews authored by the PR author and reject `COMMENTED`, `CHANGES_REQUESTED`, and `DISMISSED` states.
  - Use the same verdict for the approval path and the push-refresh path.
  - Observable completion: each rejection has a stable reason string that the executor can log and comment.
  - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 4.3, 9.2_

- [x] 2.3 Unit-test the policy rules on Node.js 26
  - Cover acceptance of a valid approval and every rejection branch (self, read-only, non-approved, stale commit, same-repo, clone head, closed/merged).
  - Cover body/comment builders and duplicate-comment detection.
  - Observable completion: the policy test suite passes with `node --test` and fails if a rule is inverted.
  - _Requirements: 2.3, 3.1, 3.2, 3.3, 3.4, 4.5, 6.1, 6.2, 6.3, 6.4_

## 3. Clone executor (git and API side effects)

- [x] 3.1 Implement the API access wrapper and the mode entrypoint
  - Run `gh api` calls with the write token supplied through the environment, returning parsed JSON.
  - Tolerate 404 where the design requires it (missing branch, missing permission entry) and raise a typed error carrying status and body snippet otherwise.
  - Parse `GITHUB_EVENT_PATH` and dispatch the three modes (`review`, `sync`, `closed`), write a one-line decision summary to the step summary, and exit non-zero only for actionable failures.
  - Resolve the signal workflow by name before using a review run and fail with an explicit "signal workflow not on default branch" message when it is missing.
  - Observable completion: each mode runs against a saved event fixture and produces the expected summary line and exit code; a stubbed 403 surfaces as a typed failure the token path can consume; a missing signal workflow produces the default-branch message.
  - _Requirements: 5.2, 6.4_

- [x] 3.2 Implement branch creation and refresh
  - Build the clone branch from the original base branch, fetch `pull/<n>/head` into a remote ref, and cherry-pick the merge-base..head range without merges.
  - Push to `owner-pr-<n>` with `--force-with-lease` so refreshes replace the branch instead of layering history, fetching the current `owner-pr-<n>` remote ref first so the lease is deterministic on refresh runs.
  - Skip all branch work when the policy rejects the event.
  - Observable completion: a dry run against a scratch repository produces a branch whose tree matches the picked commits.
  - _Requirements: 2.1, 4.1, 4.2, 4.4_

- [x] 3.3 Implement clone PR creation and marker-deduped commenting
  - Reuse the existing clone PR when one exists for the original number; otherwise create it against the original base branch with the `Clones #<n>` body.
  - Link the clone from the original PR exactly once per clone PR.
  - Never create a second clone PR for the same original PR.
  - Observable completion: running the create step twice leaves one clone PR and one linkage comment.
  - _Requirements: 2.2, 2.3, 2.4, 4.5, 5.4, 6.4_

- [x] 3.4 Own the credential probe and the conflict and credential failure paths
  - Probe the write credential before destructive work (repository read plus push-capable permission check) and own the missing/insufficient-credential report posted on the original PR.
  - Parse cherry-pick output for unappliable commit SHAs and report them on the original PR while leaving any existing clone untouched.
  - Never leave a clone PR pointing at a base branch other than the original PR's base.
  - Observable completion: a simulated conflicting range comments the expected SHAs and exits non-zero without pushing, and a simulated insufficient credential comments the actionable message before any branch is created.
  - _Requirements: 5.1, 5.2, 5.3_

- [x] 3.5 Test the executor against a scratch repository
  - Build throwaway `base`/`feature` histories inside the test and exercise branch creation, refresh, and conflict parsing.
  - Stub the API layer for create-once and duplicate-comment behavior and cover each mode's entrypoint dispatch.
  - Observable completion: the executor suite passes with `node --test` and requires no network access.
  - _Requirements: 2.1, 2.2, 4.4, 5.1, 5.4_

## 4. Workflow wiring

- [x] 4.1 Add the credential-free review signal workflow
  - Trigger on submitted pull request reviews with no permissions and a single echoing job.
  - Name it exactly `Fork PR review signal` in `.github/workflows/fork_pr_review_signal.yaml`, because the consumer matches that literal name.
  - Keep it free of scripts, checkout, and outputs.
  - Observable completion: the workflow file exists with that exact `name`, an empty permissions block, and no steps that read repository content.
  - _Requirements: 2.1, 9.1_

- [x] 4.2 Add the privileged clone workflow skeleton
  - Declare the three triggers: completion of the review signal, fork PR synchronization, and clone PR closure.
  - Grant contents, pull-request, and actions permissions at workflow level; inject the write token from the repository secret (env only, no probing logic in the workflow); never rely on the default token for writes.
  - Check out the original base branch with the pinned checkout action at full depth so merge-base and cherry-pick work; fork changes may only arrive as fetched remote refs.
  - Configure per-original-PR concurrency using an expression group with a run-id fallback, cancelling in progress only for synchronization runs.
  - Install Node.js 26 with the pinned setup action before running scripts, and run the script test suite as a step before any branch work.
  - Observable completion: workflow linting or a dry parse shows the three triggers, the permissions block, the token env, the base-branch checkout, the concurrency expression, the Node setup, and the test step.
  - _Requirements: 2.6, 4.5, 9.1_

- [x] 4.3 Wire the review, sync, and closed modes to the executor
  - Review mode resolves the original PR from the signal run's head repository, branch, and commit, then re-verifies eligibility through the API before cloning.
  - Sync mode refreshes an existing clone only when the new head commit carries a qualifying approval, and otherwise leaves the clone unchanged.
  - Closed mode closes the original PR when a merged clone PR's head branch matches the clone naming pattern and records the merge on the original.
  - Observable completion: each mode processes its own event type and exits successfully without side effects on ineligible events.
  - _Requirements: 2.1, 4.2, 4.3, 7.1, 9.1, 9.3_

- [x] 4.4 Guard the flows against loops and unsupported events
  - Ignore same-repository PRs, clone heads, closed or merged originals, and unmatched review runs.
  - Own only the guard conditions and workflow-level event filters; the entrypoint from 3.1 emits the one-line decision summary for every skip.
  - Observable completion: repeated identical events produce no new branches, PRs, or comments.
  - _Requirements: 6.1, 6.2, 6.3, 6.4_

## 5. Validation

- [ ] 5.1 Confirm both automation workflows exist on the default branch
  - Merge or otherwise publish `fork_pr_review_signal.yaml` and `clone_fork_pr.yaml` to the default branch, because the review-signal consumer only fires when both files are there.
  - Confirm the signal workflow resolves by name from the default branch.
  - Observable completion: a submitted review on a fork PR produces a signal run and a downstream consumer run.
  - _Depends: 4.1, 4.2_
  - _Requirements: 2.1, 9.1_

- [ ] 5.2 (P) Smoke-test same-repository PR deployment
  - Open a same-repository PR against `develop` and confirm a `pr-<n>` preview deploy runs with secrets.
  - Confirm a same-repository PR against `main` deploys to `staging`, and that a merged PR still deploys preview or production.
  - Observable completion: run links for the three cases are recorded in the change description.
  - _Depends: 1.1_
  - _Requirements: 1.1, 1.2, 1.3_

- [ ] 5.3 Verify one clone PR for an approved fork PR
  - Approve a real fork PR with a write-access account and confirm exactly one clone PR appears with the same base branch and commits.
  - Confirm the clone PR's deploy run receives secrets and the deploy job succeeds.
  - Observable completion: clone PR link and successful deploy run attached to the change.
  - _Depends: 5.1_
  - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5_

- [ ] 5.4 Verify negative approvals and guarded refreshes
  - Confirm a read-only approval and an author self-approval create no clone.
  - Push a new commit to the approved fork PR and confirm the clone branch does not move until a fresh approval.
  - Observable completion: run logs show skip reasons and the clone branch sha is unchanged between approval and re-approval.
  - _Depends: 5.1_
  - _Requirements: 3.1, 3.2, 4.3, 9.2_

- [ ] 5.5 Verify label-triggered wake-up on develop
  - Apply the `deploy-preview` label to an approved fork PR targeting `develop` and confirm the clone PR is created/updated with the same base branch and commits.
  - Confirm the clone PR's deploy run receives secrets and the deploy job succeeds.
  - Confirm a non-`deploy-preview` label does not trigger the flow.
  - Observable completion: clone PR link and successful deploy run on develop attached to the change.
  - _Depends: 5.1_
  - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 9.2_

- [ ] 5.6 Verify clone refresh reuses the same PR
  - Re-approve after new commits and confirm the existing clone branch is force-updated and the clone PR count stays at one.
  - Observable completion: one clone PR, updated head sha, single linkage comment.
  - _Depends: 5.3_
  - _Requirements: 4.1, 4.2, 4.4, 4.5, 6.4_

- [ ] 5.7 Verify closure and cleanup after the clone merges
  - Merge the clone PR and confirm the original fork PR is closed with a reference to the merge.
  - Confirm the clone branch and the clone's PR environment are deleted, and that a missing fork branch does not fail the run.
  - Observable completion: original PR state and cleanup logs attached to the change.
  - _Depends: 5.6_
  - _Requirements: 7.1, 7.2, 7.3_

- [x] 5.8 (P) Record the ASN-1 repository settings in the change description
  - List the environments, secrets, and branch protections created for ASN-1 that must be removed manually.
  - Do not delete or modify any repository setting from code.
  - Observable completion: the change description contains the settings list.
  - _Requirements: 8.1, 8.2_
