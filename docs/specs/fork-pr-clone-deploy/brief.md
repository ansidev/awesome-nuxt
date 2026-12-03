# Brief: fork-pr-clone-deploy

## Problem
Community contributors open PRs from forks, and those PRs never get a Netlify preview or a
successful deployment. GitHub does not expose repository secrets to `pull_request` runs whose
head branch lives in a fork, so the `deploy` job in `.github/workflows/deploy_to_netlify.yaml`
cannot authenticate to Netlify for fork contributions. The ASN-1 attempt (commit
`82b7bc27d34614df3819f913567d4b16bdc406f6`, PR #415) tried to fix this with a
`pull_request_target` + review-signal gate; it does not work — fork PRs still fail the deployment
step — and it removed the `opened`/`synchronize` triggers that same-repo PRs depend on.

## Current State
- `.github/workflows/deploy_to_netlify.yaml` is triggered only by `closed`. Same-repo PRs therefore
  no longer deploy `pr-<n>` previews on `opened`/`synchronize`; only the post-merge
  `preview`/`production` deploys run.
- ASN-1 artifacts exist and only reference each other:
  - `.github/workflows/netlify_deployment.yaml` (155 lines, `pull_request_target` + `workflow_run`)
  - `.github/workflows/netlify_review_signal.yaml` (13 lines, `pull_request_review` no-op signal)
  - `.github/scripts/netlify-gate.cjs`, `netlify-policy.cjs` and their `.test.cjs` siblings
- `grep` over `.github`, `Taskfile.yaml`/`.taskfiles`, and `docs/` finds no references to those
  files outside the ASN-1 set itself.
- `GH_TOKEN` is an existing repository secret already used by `delete_resources` in
  `deploy_to_netlify.yaml` for branch/environment deletion (write scope).

## Desired Outcome
1. The ASN-1 change is reverted in history (no rewrite) and `deploy_to_netlify.yaml` behaves as it
   did before ASN-1: `opened`, `synchronize`, `closed` triggers on PRs targeting `main`/`develop`.
2. When the owner (or any reviewer with write access) approves a **fork** PR, automation creates a
   same-repo branch `owner-pr-<number>` containing the PR's cherry-picked commits and opens a clone
   PR against the same base branch, linked back to the original PR.
3. The clone PR is created with a token that has `contents:write` + `pull-requests:write`, so its
   `pull_request` `opened`/`synchronize` runs receive secrets and `deploy_to_netlify.yaml` deploys
   `pr-<n>` / `staging` successfully.
4. Read-only approvals, self-approvals, unapproved reviews, closed/merged PRs, and same-repo PRs
   (including clones) never produce a clone.
5. Later updates reuse the existing clone branch (`--force-with-lease`) instead of creating a
   second clone PR, and the clone branch is refreshed only when the new head commit itself carries
   a qualifying approval.
6. The original fork PR is closed once its clone PR merges.

## Approach
Revert + rebuild on the mechanism the repository already trusts.

- **Part 1**: `git revert` the ASN-1 commit, delete the ASN-1 files, and let the revert restore the
  `opened`/`synchronize` trigger types. No Netlify pipeline changes are kept from ASN-1.
- **Part 2**: A new `.github/workflows/clone_fork_pr.yaml` plus a Node script under
  `.github/scripts/` implements the clone flow, authenticated with the existing `GH_TOKEN` secret:
  - `pull_request_review` (`submitted`) → create or refresh the clone for an approved fork PR.
  - `pull_request_target` (`synchronize`) → refresh only when the new head SHA is approved by a
    write-access reviewer (guarded, so a fork author cannot push unreviewed code into a branch
    that deploys with repository secrets).
  - `pull_request` (`closed`) scoped to `owner-pr-*` branch merges → close the original fork PR.
  - Branch work uses `git fetch origin pull/<n>/head` + `git cherry-pick` on `owner-pr-<n>` cut
    from the original base branch; clone PRs are created through the REST API with `head`, `base`,
    title/body, and an explicit token.

Rejected: keeping ASN-1's `pull_request_target` build-and-deploy gate (it does not deliver secrets
to the deploy step reliably, and it broke same-repo deploy triggers), and deploying directly from
`pull_request_target` (would require checking out and building untrusted fork code in a
secret-bearing context).

## Scope
- **In**:
  - Revert of `82b7bc2` inclusive of drift resolution.
  - Deletion of the six ASN-1 files and verification that no references dangle.
  - New clone-PR workflow + script + policy module + unit tests.
  - Clone lifecycle: create, refresh on approved head, idempotency, loop safety, conflict and
    token-failure reporting on the original PR, original PR closure after clone merge.
  - Verification that `delete_resources` already covers clone branch/environment cleanup.
  - PR description listing the repository settings created for ASN-1 (environments, secrets,
    branch protections) so they can be cleaned up manually.
- **Out**:
  - Deleting or editing repository settings, environments, secrets, or protections from code.
  - Changing `deploy_to_netlify.yaml` beyond restoring its pre-ASN-1 `types` list.
  - Auto-merging clone PRs, auto-approving, or any bot merge behavior.
  - Replacing `GH_TOKEN` with a GitHub App or OIDC-based credential (documented as a follow-up).
  - Deploying directly from fork PR workflows.

## Boundary Candidates
- **Revert surface**: `.github/workflows/deploy_to_netlify.yaml` trigger types + deletion of the
  ASN-1 workflow/script files.
- **Clone orchestration**: workflow triggers and job graph (`.github/workflows/clone_fork_pr.yaml`).
- **Clone policy**: pure decision functions — is this a fork PR, is this approval qualifying, does
  a clone already exist (`.github/scripts/clone-fork-pr-policy.cjs` + tests).
- **Clone execution**: API/branch operations — branch creation, cherry-pick, push, PR create/update,
  comments (`.github/scripts/clone-fork-pr.cjs`).
- **Lifecycle follow-up**: closing the original PR after clone merge.

## Out of Boundary
- Netlify deployment mechanics, environment naming, alias computation, and secret storage.
- Review policy for same-repo PRs and release/rebase workflows.
- Contributor-facing documentation of the new flow (may be added later in
  `.github/CONTRIBUTING.md` or `docs/`).

## Upstream / Downstream
- **Upstream**: `deploy_to_netlify.yaml` (consumer of the clone PR's `pull_request` event),
  repository secrets (`NETLIFY_AUTH_TOKEN`, `NETLIFY_SITE_ID`, `GH_TOKEN`, `DOCSEARCH_*`, `GA_ID`),
  `ghacts/*` actions, GitHub REST API (`pulls`, `reviews`, `collaborators`), and the ASN-1 commit
  being reverted.
- **Downstream**: maintainers merging clone PRs instead of fork PRs; `delete_resources` cleanup of
  `owner-pr-*` branches and `pr-<n>` environments; potential future migration to a GitHub App token.

## Existing Spec Touchpoints
- **Extends**: none (no specs exist in `docs/specs/`).
- **Adjacent**: `.taskfiles/task_release.yaml`, `.taskfiles/task_github.yaml`, and the
  release/rebase workflows must stay untouched.

## Constraints
- Node 20+ with only built-in modules (`node:child_process`, `node:fs`) — the repository has no
  workflow-script dependencies, and ASN-1's scripts used the same style with `node --test`.
- Reactivation of the deploy step requires exactly one clone PR per original fork PR; the clone must
  be pushed by a user/token whose `pull_request` events are not suppressed (the default
  `GITHUB_TOKEN` is suppressed).
- The revert must not rewrite history and must keep the release commits landed since ASN-1 working
  (`deploy_to_netlify.yaml` is unchanged apart from the `types` list, so no drift is expected; the
  revert is still expected to apply cleanly and must be verified).
- Security guard: no clone branch update, and therefore no secret-bearing deploy, from unapproved
  head commits.
- Repository conventions: `main` is the default branch, `develop` is the staging branch; PR
  previews are `pr-<n>` for `develop` and `staging` for `main`.

## Decisions Taken During Discovery
- **Path**: C — one new spec (`fork-pr-clone-deploy`).
- **Credential**: reuse the existing `GH_TOKEN` secret instead of adding a new PAT or GitHub App.
- **Original PR lifecycle**: auto-close the original fork PR once its clone PR merges.
- **Update trigger**: re-approval *and* pushes to the original PR, both gated on a qualifying
  approval of the exact head SHA.
- **Spec scaffolding**: `docs/settings/templates/specs/*` was absent in this repository, so the
  stock Kiro spec templates were installed to make the spec phases reproducible. No steering
  documents exist yet; discovery relies on the issue, this brief, and the codebase.
