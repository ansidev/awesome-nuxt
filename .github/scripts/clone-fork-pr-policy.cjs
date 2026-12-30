'use strict';

/**
 * Pure eligibility and message-building rules for the fork pull request clone flow.
 *
 * This module performs no I/O: callers pass data already fetched from the GitHub REST API, so every
 * security-relevant decision can be unit-tested without mocking git or the API.
 */

const ALLOWED_BASES = ['main', 'develop'];
const WRITE_PERMISSIONS = ['write', 'maintain', 'admin'];
const DECIDING_REVIEW_STATES = ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'];

const CLONE_MARKER = '<!-- fork-pr-clone -->';
const CLOSED_MARKER = '<!-- fork-pr-clone-closed -->';

/** @param {number|string} originalNumber @returns {string} */
function cloneBranchName(originalNumber) {
  return `owner-pr-${originalNumber}`;
}

/** @param {string} headRef @returns {boolean} */
function isCloneBranch(headRef) {
  return typeof headRef === 'string' && /^owner-pr-\d+$/.test(headRef);
}

/** @param {object} pr @returns {boolean} */
function isFork(pr) {
  return pr.baseRepoId !== pr.headRepoId;
}

/** @param {string|undefined} permission @returns {boolean} */
function hasWriteAccess(permission) {
  return WRITE_PERMISSIONS.includes(permission);
}

/**
 * Reduce a review list to the latest deciding review per reviewer, mirroring how GitHub resolves the
 * current review state of a pull request.
 * @param {Array<{state: string, commitId: string, login: string}>} reviews
 * @returns {Map<string, object>}
 */
function latestDecidingReviews(reviews) {
  const latest = new Map();
  for (const review of reviews || []) {
    if (!review || !review.login || !DECIDING_REVIEW_STATES.includes(review.state)) continue;
    latest.set(review.login, review);
  }
  return latest;
}

/**
 * Decide whether the current head of a pull request carries a qualifying approval.
 * @param {object} pr
 * @param {Array<object>} reviews
 * @param {Record<string, string>} permissionsByLogin
 * @returns {{ok: true, sha: string} | {ok: false, reason: string}}
 */
function headApproved(pr, reviews, permissionsByLogin) {
  if (pr.merged) return { ok: false, reason: 'pr-merged' };
  if (pr.state !== 'open') return { ok: false, reason: 'pr-not-open' };

  const permissions = permissionsByLogin || {};
  const candidates = [...latestDecidingReviews(reviews)].filter(([, review]) => review.state === 'APPROVED');

  if (candidates.length === 0) return { ok: false, reason: 'no-approval' };

  const byAuthor = candidates.some(([login]) => login === pr.authorLogin);
  const withWrite = candidates.filter(([login, review]) => {
    return review.commitId === pr.headSha && hasWriteAccess(permissions[login]) && login !== pr.authorLogin;
  });

  if (withWrite.length > 0) return { ok: true, sha: pr.headSha };
  if (byAuthor && candidates.every(([login]) => login === pr.authorLogin)) {
    return { ok: false, reason: 'approval-by-author' };
  }

  const approvalsByWriters = candidates.filter(([login]) => {
    return login !== pr.authorLogin && hasWriteAccess(permissions[login]);
  });
  if (approvalsByWriters.length === 0) return { ok: false, reason: 'approver-without-write' };
  if (approvalsByWriters.some(([, review]) => review.commitId !== pr.headSha)) {
    return { ok: false, reason: 'stale-approval' };
  }
  if (byAuthor) return { ok: false, reason: 'approval-by-author' };
  return { ok: false, reason: 'no-approval' };
}

/**
 * Decide whether a fork pull request should produce (or refresh) a clone pull request.
 * @param {object} pr
 * @param {Array<object>} reviews
 * @param {Record<string, string>} permissionsByLogin
 * @returns {{ok: true, cloneBranch: string} | {ok: false, reason: string}}
 */
function shouldClone(pr, reviews, permissionsByLogin) {
  if (!isFork(pr) && pr.authorLogin !== 'dependabot[bot]') return { ok: false, reason: 'same-repository' };
  if (isCloneBranch(pr.headRef)) return { ok: false, reason: 'clone-pr' };
  if (pr.merged) return { ok: false, reason: 'pr-merged' };
  if (pr.state !== 'open') return { ok: false, reason: 'pr-not-open' };
  if (!ALLOWED_BASES.includes(pr.baseRef)) return { ok: false, reason: 'unsupported-base' };

  const approval = headApproved(pr, reviews, permissionsByLogin);
  if (!approval.ok) return approval;

  return { ok: true, cloneBranch: cloneBranchName(pr.number) };
}

/** @param {number} originalNumber @returns {string} */
function cloneBody(originalNumber) {
  return [
    `Clones #${originalNumber}`,
    '',
    'This pull request re-creates the approved contribution inside the base repository so the',
    'deployment pipeline can run with repository secrets. Review and merge this pull request instead',
    `of #${originalNumber}; the original is closed automatically once this one merges.`,
    '',
    CLONE_MARKER,
    `<!-- clone-of:${originalNumber} -->`,
  ].join('\n');
}

/** @param {number} originalNumber @param {string} cloneUrl @returns {string} */
function cloneComment(originalNumber, cloneUrl) {
  return [
    `Superseded by ${cloneUrl} (\`Clones #${originalNumber}\`).`,
    '',
    'The clone pull request re-creates these approved commits inside this repository so the deployment',
    'pipeline runs with repository secrets. Please review and merge the clone instead of this pull',
    'request; it is closed automatically once the clone merges.',
    '',
    CLONE_MARKER,
  ].join('\n');
}

/** @param {number} originalNumber @param {string} headSha @returns {string} */
function reapprovalComment(originalNumber, headSha) {
  return [
    `New commits were pushed to this pull request (\`${headSha}\`), but the clone branch was not`,
    'updated because no reviewer with write access has approved this exact commit.',
    '',
    'Approve the current head to refresh the clone pull request.',
    '',
    CLONE_MARKER,
  ].join('\n');
}

/** @param {string[]} conflictShas @param {string} cloneBranch @returns {string} */
function conflictComment(conflictShas, cloneBranch) {
  const shas = (conflictShas || []).map((sha) => `- \`${sha}\``).join('\n') || '- (unknown commits)';
  return [
    `Could not create \`${cloneBranch}\`: cherry-picking these commits onto the base branch failed.`,
    '',
    shas,
    '',
    'Rebase this pull request onto the latest base branch (or resolve the conflicts) and re-approve',
    'to retry. No clone pull request was created or updated.',
    '',
    CLONE_MARKER,
  ].join('\n');
}

/** @param {string} detail @returns {string} */
function tokenFailureComment(detail) {
  return [
    'Could not create the clone pull request: the automation credential is missing or lacks the',
    'required permissions.',
    '',
    `\`${String(detail).replace(/`/g, "'")}\``,
    '',
    'Required: a repository secret named `GH_TOKEN` for an account with `contents:write` and',
    '`pull-requests:write` (and `issues:write` for comments). A pull request created with the default',
    '`GITHUB_TOKEN` does not trigger `pull_request` workflows and therefore cannot deploy.',
    '',
    CLONE_MARKER,
  ].join('\n');
}

/** @param {number} originalNumber @param {string} cloneUrl @returns {string} */
function closedComment(originalNumber, cloneUrl) {
  return [
    `Closed because its clone ${cloneUrl} was merged (\`Clones #${originalNumber}\`).`,
    '',
    CLOSED_MARKER,
  ].join('\n');
}

/**
 * @param {Array<{body?: string}>} comments
 * @param {string} marker
 * @returns {boolean}
 */
function hasCommentMarker(comments, marker) {
  return (comments || []).some((comment) => typeof comment?.body === 'string' && comment.body.includes(marker));
}

module.exports = {
  ALLOWED_BASES,
  CLONE_MARKER,
  CLOSED_MARKER,
  WRITE_PERMISSIONS,
  cloneBody,
  cloneBranchName,
  cloneComment,
  closedComment,
  conflictComment,
  hasCommentMarker,
  hasWriteAccess,
  headApproved,
  isCloneBranch,
  isFork,
  latestDecidingReviews,
  reapprovalComment,
  shouldClone,
  tokenFailureComment,
};
