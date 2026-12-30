'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const policy = require('./clone-fork-pr-policy.cjs');

const BASE_REPO_ID = 100;
const FORK_REPO_ID = 200;

function forkPr(overrides = {}) {
  return {
    number: 42,
    state: 'open',
    merged: false,
    baseRef: 'develop',
    headRef: 'feature/thing',
    headSha: 'aaaa1111',
    baseRepoId: BASE_REPO_ID,
    headRepoId: FORK_REPO_ID,
    authorLogin: 'contributor',
    ...overrides,
  };
}

function review(overrides = {}) {
  return {
    state: 'APPROVED',
    commitId: 'aaaa1111',
    login: 'maintainer',
    ...overrides,
  };
}

const WRITE = { maintainer: 'write' };

test('cloneBranchName uses the owner-pr-<number> convention', () => {
  assert.equal(policy.cloneBranchName(7), 'owner-pr-7');
  assert.equal(policy.cloneBranchName('13'), 'owner-pr-13');
});

test('isCloneBranch only matches owner-pr-<number>', () => {
  assert.equal(policy.isCloneBranch('owner-pr-7'), true);
  assert.equal(policy.isCloneBranch('owner-pr-'), false);
  assert.equal(policy.isCloneBranch('feature/owner-pr-7'), false);
  assert.equal(policy.isCloneBranch('develop'), false);
});

test('isFork compares base and head repository ids', () => {
  assert.equal(policy.isFork(forkPr()), true);
  assert.equal(policy.isFork(forkPr({ headRepoId: BASE_REPO_ID })), false);
});

test('headApproved accepts an approval of the current head by a write-access non-author', () => {
  assert.deepEqual(policy.headApproved(forkPr(), [review()], WRITE), { ok: true, sha: 'aaaa1111' });
});

test('headApproved rejects an approval by the pull request author', () => {
  const result = policy.headApproved(forkPr(), [review({ login: 'contributor' })], { contributor: 'admin' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'approval-by-author');
});

test('headApproved rejects approvals from read-only users', () => {
  const result = policy.headApproved(forkPr(), [review()], { maintainer: 'read' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'approver-without-write');
});

test('headApproved rejects an approval that targets an older commit', () => {
  const result = policy.headApproved(forkPr(), [review({ commitId: 'bbbb2222' })], WRITE);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'stale-approval');
});

test('headApproved rejects non-approved review states and unknown permissions', () => {
  assert.equal(policy.headApproved(forkPr(), [review({ state: 'COMMENTED' })], WRITE).reason, 'no-approval');
  assert.equal(
    policy.headApproved(forkPr(), [review({ state: 'CHANGES_REQUESTED' })], WRITE).reason,
    'no-approval',
  );
  assert.equal(policy.headApproved(forkPr(), [review()], {}).reason, 'approver-without-write');
});

test('headApproved uses the latest review per reviewer', () => {
  const reviews = [review(), review({ state: 'CHANGES_REQUESTED' })];
  assert.equal(policy.headApproved(forkPr(), reviews, WRITE).reason, 'no-approval');
});

test('headApproved rejects closed and merged pull requests', () => {
  assert.equal(policy.headApproved(forkPr({ state: 'closed' }), [review()], WRITE).reason, 'pr-not-open');
  assert.equal(policy.headApproved(forkPr({ merged: true }), [review()], WRITE).reason, 'pr-merged');
});

test('shouldClone returns the clone branch for an eligible fork pull request', () => {
  assert.deepEqual(policy.shouldClone(forkPr(), [review()], WRITE), {
    ok: true,
    cloneBranch: 'owner-pr-42',
  });
});

test('shouldClone rejects same-repository pull requests', () => {
  const result = policy.shouldClone(forkPr({ headRepoId: BASE_REPO_ID }), [review()], WRITE);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'same-repository');
});

test('shouldClone allows an approved Dependabot pull request from the base repository', () => {
  assert.deepEqual(
    policy.shouldClone(
      forkPr({ headRepoId: BASE_REPO_ID, authorLogin: 'dependabot[bot]' }),
      [review()],
      WRITE,
    ),
    { ok: true, cloneBranch: 'owner-pr-42' },
  );
});

test('shouldClone rejects clone pull requests', () => {
  const result = policy.shouldClone(forkPr({ headRef: 'owner-pr-42' }), [review()], WRITE);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'clone-pr');
});

test('shouldClone rejects closed and merged originals', () => {
  assert.equal(policy.shouldClone(forkPr({ state: 'closed' }), [review()], WRITE).reason, 'pr-not-open');
  assert.equal(policy.shouldClone(forkPr({ merged: true }), [review()], WRITE).reason, 'pr-merged');
});

test('shouldClone rejects unsupported base branches', () => {
  const result = policy.shouldClone(forkPr({ baseRef: 'release/2' }), [review()], WRITE);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unsupported-base');
});

test('shouldClone propagates approval rejection reasons', () => {
  assert.equal(policy.shouldClone(forkPr(), [review({ login: 'contributor' })], { contributor: 'admin' }).reason, 'approval-by-author');
  assert.equal(policy.shouldClone(forkPr(), [review({ commitId: 'bbbb2222' })], WRITE).reason, 'stale-approval');
});

test('comment and body builders carry the linkage markers', () => {
  const body = policy.cloneBody(42);
  assert.match(body, /Clones #42/);
  assert.match(body, new RegExp(policy.CLONE_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const comment = policy.cloneComment(42, 'https://github.com/o/r/pull/43');
  assert.match(comment, /https:\/\/github\.com\/o\/r\/pull\/43/);
  assert.match(comment, new RegExp(policy.CLONE_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  assert.match(policy.reapprovalComment(42, 'aaaa1111'), /aaaa1111/);
  assert.match(policy.conflictComment(['bbbb2222'], 'owner-pr-42'), /bbbb2222/);
  assert.match(policy.conflictComment(['bbbb2222'], 'owner-pr-42'), /owner-pr-42/);
  assert.match(policy.tokenFailureComment('HTTP 403: Resource not accessible'), /HTTP 403/);
});

test('hasCommentMarker detects an already posted marker', () => {
  const comments = [{ body: 'hi' }, { body: `done ${policy.CLONE_MARKER}` }];
  assert.equal(policy.hasCommentMarker(comments, policy.CLONE_MARKER), true);
  assert.equal(policy.hasCommentMarker([{ body: 'hi' }], policy.CLONE_MARKER), false);
  assert.equal(policy.hasCommentMarker(undefined, policy.CLONE_MARKER), false);
});
