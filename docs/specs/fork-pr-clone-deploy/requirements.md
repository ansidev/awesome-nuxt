# Requirements Document

## Introduction

This specification restores the pre-ASN-1 pull-request deployment behavior and adds an
owner-created clone-PR flow so that approved fork contributions can be deployed. GitHub withholds
repository secrets from `pull_request` runs whose head branch is a fork, so fork PRs cannot deploy.
Instead of deploying fork code from a secret-bearing context, a fork PR that is approved by a
reviewer with write access is copied into the base repository as `owner-pr-<number>` and re-opened
as a clone PR authored with a write-scoped token. The clone PR's own `pull_request` events receive
secrets, so the existing deployment pipeline works unchanged. Maintainers review the original fork
PR, then merge the clone.

## Boundary Context

- **In scope**: The revert of the ASN-1 change; the restore of same-repo pull-request deployment
  triggers; detection of qualifying approvals on fork PRs; creation, refresh, and lifecycle of the
  clone PR and its `owner-pr-<number>` branch; operator-visible failure reporting on the original
  PR; cleanup of clone branches and environments after merge; documenting ASN-1 repository settings
  created outside code.
- **Out of scope**: Netlify deployment mechanics, environment/alias naming, secret values, and
  repository settings changes; auto-approving or auto-merging PRs; replacement of the write-scoped
  token with a GitHub App; contributor-facing documentation updates.
- **Adjacent expectations**: The existing deployment pipeline is reused as-is and must be restored to
  its pre-ASN-1 trigger set; same-repo PR behavior must be indistinguishable from before ASN-1; the
  release, rebase, and publish workflows are untouched.

## Requirements

### Requirement 1: Restore same-repository PR deployment
**Objective:** As a maintainer, I want same-repository PRs to deploy previews again, so that
contributors are not blocked by an earlier failed experiment.

#### Acceptance Criteria
1. When a pull request from a branch in this repository targeting `develop` is opened or updated,
   the deployment pipeline shall run and deploy a `pr-<number>` preview using repository secrets.
2. When a pull request from a branch in this repository targeting `main` is opened or updated, the
   deployment pipeline shall run and deploy to `staging`.
3. When a pull request is closed after being merged, the deployment pipeline shall continue to
   deploy `preview` for `develop` and `production` for `main` as it did before ASN-1.
4. The system shall not schedule or execute any workflow or script introduced by ASN-1.
5. The system shall retain the historical record of the ASN-1 change instead of rewriting it.

### Requirement 2: Create exactly one clone PR for an approved fork PR
**Objective:** As a maintainer, I want an approved fork PR copied into this repository, so that its
deployment runs with secrets.

#### Acceptance Criteria
1. When a submitted review of a fork PR has state `approved` and the reviewer holds write access,
   the system shall create a branch named `owner-pr-<number>` in the base repository from the
   original PR's base branch and cherry-pick that PR's commits onto it.
2. When the clone branch is pushed, the system shall open a pull request from that branch whose base
   is the original PR's base branch.
3. When the clone PR is opened, its description shall contain a reference to the original PR number.
4. When the clone PR is opened, the system shall add a comment on the original PR linking the clone
   PR and stating that the clone supersedes it.
5. When the clone PR's deployment run executes, it shall receive repository secrets and the deploy
   job shall succeed for the target environment of the original base branch.
6. The system shall open the clone PR using a credential that is authorized to write contents and
   pull requests, so that its pull-request events are not suppressed.

### Requirement 3: Ignore approvals that are not qualifying
**Objective:** As a maintainer, I want only real maintainer approvals to trigger cloning, so that
contributors cannot self-authorize a secret-bearing deployment.

#### Acceptance Criteria
1. If the approving user is the author of the PR, the system shall not create or update a clone.
2. If the approving user has read-only access to the repository, the system shall not create or
   update a clone.
3. If a submitted review has state `commented`, `changes_requested`, or `dismissed`, the system
   shall not create or update a clone.
4. If the approval refers to a commit that is not the current head of the original PR, the system
   shall not create or update a clone.
5. When no qualifying approval exists, the system shall leave the original PR without a clone and
   without any deployment attempt.

### Requirement 4: Refresh existing clones instead of duplicating them
**Objective:** As a maintainer, I want later approved revisions to update the same clone, so that
reviews and deployment history stay in one place.

#### Acceptance Criteria
1. When a qualifying approval arrives for a fork PR that already has a clone, the system shall update
   the existing `owner-pr-<number>` branch with the PR's current commits instead of creating another
   branch or PR.
2. When the original PR receives new commits while a clone exists and the new head commit carries a
   qualifying approval, the system shall update the existing clone branch with those commits.
3. When the original PR receives new commits while a clone exists but the new head commit has no
   qualifying approval, the system shall leave the clone branch unchanged.
4. When a clone branch is updated, the update shall replace the previous clone state rather than
   accumulate conflicting history on the clone branch.
5. The system shall not create more than one clone PR for the same original PR.

### Requirement 5: Report failures actionably on the original PR
**Objective:** As a maintainer, I want clone failures explained where I am reviewing, so that I can
resolve them without reading workflow logs.

#### Acceptance Criteria
1. If cherry-picking the original PR's commits fails, the system shall stop without opening or
   updating a clone PR and shall comment on the original PR listing the commits that could not be
   applied.
2. If the write-scoped credential is missing, expired, or lacks the required permissions, the system
   shall stop and comment on the original PR with an actionable message describing the missing
   credential or permission.
3. If clone creation partially succeeds, the system shall not leave a clone PR that points at a
   base branch other than the original PR's base branch.
4. When a clone operation succeeds, the system shall report the clone PR on the original PR exactly
   once per clone PR.

### Requirement 6: Prevent clone loops and unsupported clones
**Objective:** As a maintainer, I want the clone flow limited to fork PRs, so that same-repository
and automated activity cannot cascade.

#### Acceptance Criteria
1. If a pull request's head repository is the same as its base repository, the system shall not
   create or update a clone for it.
2. If a pull request is itself a clone PR, the system shall not create or update a clone for it.
3. If the original pull request is closed or merged, the system shall not create or update a clone
   for it.
4. When the same approval event is processed more than once, the system shall not create additional
   clones or duplicate comments.

### Requirement 7: Close and clean up after the clone merges
**Objective:** As a maintainer, I want the original contribution closed when its clone lands, so that
the review queue does not show stale work.

#### Acceptance Criteria
1. When a clone PR is merged, the system shall close the original fork PR and reference the merged
   clone PR in a comment.
2. When a clone PR targeting `develop` is merged, the system shall remove the `owner-pr-<number>`
   branch and the associated `pr-<number>` environment through the existing cleanup behavior.
3. If the original PR's head branch no longer exists in its fork, the system shall treat branch
   deletion as already satisfied and shall not fail the run.

### Requirement 8: Document externally created settings
**Objective:** As the repo owner, I want a record of settings created for ASN-1, so that I can remove
them manually.

#### Acceptance Criteria
1. The change description shall list the repository settings created for ASN-1 that live outside
   code, including environments, secrets, and branch protections.
2. The change shall not delete or modify repository settings from code.

### Requirement 9: Keep fork code out of secret-bearing contexts before approval
**Objective:** As the repo owner, I want deployment credentials usable only for reviewed code, so
that community contributions cannot exfiltrate secrets.

#### Acceptance Criteria
1. The system shall not execute fork code in any context that holds repository secrets unless a
   qualifying approval exists for that exact head commit.
2. While no qualifying approval exists for the current head of a fork PR, the system shall not deploy
   any commit from that fork.
3. When the clone branch is updated, the deployed commits shall be the commits covered by the
   qualifying approval.
