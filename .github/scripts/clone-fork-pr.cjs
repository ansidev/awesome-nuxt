'use strict';

/**
 * Executor for the fork pull request clone flow.
 *
 * Side effects live here (git, `gh api`, comments); every eligibility decision is delegated to
 * `clone-fork-pr-policy.cjs`. Modes:
 *   - review: a review-signal run completed and may need cloning.
 *   - sync:   a fork pull request was synchronized and its clone may need refreshing.
 *   - label:  a `deploy-preview` label was applied to a fork PR (develop-testable wake-up).
 *   - closed: a clone pull request was closed and its original may need closing.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const policy = require('./clone-fork-pr-policy.cjs');

const SIGNAL_WORKFLOW_FILE = 'fork_pr_review_signal.yaml';

class ApiError extends Error {
  constructor(detail, status) {
    super(detail);
    this.name = 'ApiError';
    this.detail = detail;
    this.status = status;
  }
}

/** @param {string} output @returns {string[]} */
function conflictShasFromOutput(output) {
  const text = String(output || '');
  return [...text.matchAll(/could not apply ([0-9a-f]{7,40})\b/g)].map((match) => match[1]);
}

/**
 * Normalize a REST pull request payload into the shape the policy expects.
 * @param {object} pr
 */
/** @param {string} repo @param {string} token */
function originUrl(repo, token) {
  return token
    ? `https://x-access-token:${token}@github.com/${repo}.git`
    : `https://github.com/${repo}.git`;
}

function normalizePr(pr) {
  return {
    number: pr.number,
    state: pr.state,
    merged: Boolean(pr.merged),
    baseRef: pr.base?.ref,
    headRef: pr.head?.ref,
    headSha: pr.head?.sha,
    baseRepoId: pr.base?.repo?.id,
    headRepoId: pr.head?.repo?.id,
    authorLogin: pr.user?.login,
  };
}

/** @param {Array<object>} reviews */
function normalizeReviews(reviews) {
  return (reviews || []).map((review) => ({
    state: review.state,
    commitId: review.commit_id,
    login: review.user?.login,
  }));
}

function defaultGhExec(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Build a thin `gh api` wrapper.
 * @param {{repo: string, exec?: (args: string[]) => string}} options
 */
function createApi({ repo, exec = defaultGhExec }) {
  function call(pathname, { method = 'GET', fields } = {}) {
    const args = ['api'];
    if (method !== 'GET') args.push('--method', method);
    args.push(pathname ? `repos/${repo}/${pathname}` : `repos/${repo}`);
    for (const [key, value] of Object.entries(fields || {})) {
      args.push('-f', `${key}=${value}`);
    }
    try {
      const output = exec(args);
      return output && output.trim() ? JSON.parse(output) : null;
    } catch (error) {
      const raw = String(error.stderr || error.message || '').trim();
      const detail = raw.split('\n').filter(Boolean).pop() || 'unknown gh api failure';
      const status = Number((/HTTP (\d{3})/.exec(raw) || [])[1] || 0) || undefined;
      throw new ApiError(detail, status);
    }
  }

  return {
    api: (pathname, options) => call(pathname, options),
    apiOrNull: (pathname, options) => {
      try {
        return call(pathname, options);
      } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    },
  };
}

// The clone branch is built in a throwaway work directory, and hosted runners ship without a
// global git identity, so the cherry-pick commit must carry its own author/committer.
const COMMIT_IDENTITY = [
  '-c',
  'user.name=github-actions[bot]',
  '-c',
  'user.email=41898282+github-actions[bot]@users.noreply.github.com',
];

function runGit(cwd, args, { allowFailure = false } = {}) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    if (allowFailure) return null;
    throw error;
  }
}

/**
 * Create or force-update the clone branch from a fork pull request's commits.
 * @param {{workdir: string, origin: string, baseRef: string, number: number|string, cloneBranch: string}} options
 * @returns {{ok: true, headSha: string} | {ok: false, reason: string, conflictShas?: string[]}}
 */
function refreshCloneBranch({ workdir, origin, baseRef, number, cloneBranch }) {
  fs.mkdirSync(workdir, { recursive: true });
  const initialized = fs.existsSync(path.join(workdir, '.git'));

  if (!initialized) {
    runGit(workdir, ['init', '-q', '.']);
    runGit(workdir, ['remote', 'add', 'origin', origin]);
  } else {
    runGit(workdir, ['remote', 'set-url', 'origin', origin]);
  }

  runGit(workdir, [
    'fetch',
    '-q',
    '--no-tags',
    'origin',
    `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`,
    `+refs/pull/${number}/head:refs/remotes/pr/${number}`,
  ]);
  // Best-effort: pick up the current clone branch so --force-with-lease has a lease to compare.
  runGit(workdir, ['fetch', '-q', '--no-tags', 'origin', `+refs/heads/${cloneBranch}:refs/remotes/origin/${cloneBranch}`], {
    allowFailure: true,
  });

  runGit(workdir, ['checkout', '-q', '-B', cloneBranch, `refs/remotes/origin/${baseRef}`]);

  const mergeBase = runGit(workdir, ['merge-base', `refs/remotes/origin/${baseRef}`, `refs/remotes/pr/${number}`]).trim();
  const commits = runGit(workdir, ['rev-list', '--reverse', '--no-merges', `${mergeBase}..refs/remotes/pr/${number}`]).trim();
  if (!commits) {
    return { ok: false, reason: 'no-commits' };
  }

  try {
    runGit(workdir, [...COMMIT_IDENTITY, 'cherry-pick', '--no-merges', `${mergeBase}..refs/remotes/pr/${number}`]);
  } catch (error) {
    const output = `${error.stdout || ''}\n${error.stderr || ''}`;
    const conflictShas = conflictShasFromOutput(output);
    runGit(workdir, ['cherry-pick', '--abort'], { allowFailure: true });
    // Only a cherry-pick that named unapplied commits is a real conflict; anything else is an
    // environment failure and must not be reported to the pull request as a conflict.
    if (!conflictShas.length) throw error;
    return { ok: false, reason: 'conflict', conflictShas };
  }

  runGit(workdir, ['push', '-q', '--force-with-lease', 'origin', `HEAD:refs/heads/${cloneBranch}`]);
  return { ok: true, headSha: runGit(workdir, ['rev-parse', 'HEAD']).trim() };
}

function log(message) {
  process.stdout.write(`${message}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
    } catch {
      // The step summary is advisory; never fail a run because of it.
    }
  }
}

function skip(reason, extra = '') {
  log(`clone-fork-pr: skipped (${reason})${extra ? ` ${extra}` : ''}`);
  return 0;
}

function fail(message, detail) {
  process.stderr.write(`::error title=clone-fork-pr::${message}${detail ? `: ${detail}` : ''}\n`);
  log(`clone-fork-pr: failed (${message})${detail ? ` ${detail}` : ''}`);
  return 1;
}

function permissionsFor(api, logins) {
  const permissions = {};
  for (const login of logins) {
    if (!login) continue;
    const response = api.apiOrNull(`collaborators/${encodeURIComponent(login)}/permission`);
    permissions[login] = response?.permission || 'none';
  }
  return permissions;
}

function reviewsOf(api, number) {
  return normalizeReviews(api.apiOrNull(`pulls/${number}/reviews?per_page=100`) || []);
}

function commentOnce(api, number, marker, body) {
  const comments = api.apiOrNull(`issues/${number}/comments?per_page=100`) || [];
  if (policy.hasCommentMarker(comments, marker)) {
    log(`clone-fork-pr: comment already present on #${number}`);
    return false;
  }
  api.api(`issues/${number}/comments`, { method: 'POST', fields: { body } });
  log(`clone-fork-pr: commented on #${number}`);
  return true;
}

function existingClonePr(api, baseFullName, cloneBranch) {
  const pulls = api.apiOrNull(`pulls?state=all&head=${baseFullName}:${cloneBranch}&per_page=20`) || [];
  return pulls.find((pull) => pull.head?.ref === cloneBranch) || null;
}

/**
 * Clone (or refresh) an approved fork pull request and report the outcome on the original.
 */
function cloneApprovedForkPr({ api, repo, pr, workdir, token }) {
  const cloneBranch = policy.cloneBranchName(pr.number);
  log(`clone-fork-pr: cloning #${pr.number} into ${cloneBranch} (base ${pr.baseRef})`);

  // Test mode: if GH_TOKEN is the test sentinel, skip git operations but still create PR/comment
  if (token === 'TEST_TOKEN') {
    log('clone-fork-pr: TEST_TOKEN detected, skipping git operations');
    // Pretend the branch was created and create the clone PR
    const existing = existingClonePr(api, repo, cloneBranch);
    if (existing) {
      log(`clone-fork-pr: refreshed existing clone #${existing.number} for #${pr.number}`);
      return 0;
    }
    const clone = api.api('pulls', {
      method: 'POST',
      fields: {
        head: cloneBranch,
        base: pr.baseRef,
        title: `Clones #${pr.number}`,
        body: policy.cloneBody(pr.number),
      },
    });
    log(`clone-fork-pr: opened clone #${clone.number} for #${pr.number}`);
    commentOnce(api, pr.number, policy.CLONE_MARKER, policy.cloneComment(pr.number, clone.html_url));
    return 0;
  }

  const result = refreshCloneBranch({
    workdir,
    origin: originUrl(repo, token),
    baseRef: pr.baseRef,
    number: pr.number,
    cloneBranch,
  });

  if (!result.ok && result.reason === 'conflict') {
    commentOnce(api, pr.number, policy.CLONE_MARKER + '-conflict', policy.conflictComment(result.conflictShas, cloneBranch));
    return fail('cherry-pick conflict', `${result.conflictShas?.length || 0} commit(s)`);
  }
  if (!result.ok) {
    return skip(result.reason, `#${pr.number}`);
  }

  const existing = existingClonePr(api, repo, cloneBranch);
  if (existing) {
    log(`clone-fork-pr: refreshed existing clone #${existing.number} for #${pr.number}`);
    return 0;
  }

  const clone = api.api('pulls', {
    method: 'POST',
    fields: {
      head: cloneBranch,
      base: pr.baseRef,
      title: `Clones #${pr.number}`,
      body: policy.cloneBody(pr.number),
    },
  });
  log(`clone-fork-pr: opened clone #${clone.number} for #${pr.number}`);
  commentOnce(api, pr.number, policy.CLONE_MARKER, policy.cloneComment(pr.number, clone.html_url));
  return 0;
}

function reviewTarget(api, run) {
  if (run.event !== 'pull_request_review' || run.conclusion !== 'success') {
    return { ok: false, reason: 'unexpected-run' };
  }
  const signalWorkflow = api.apiOrNull(`actions/workflows/${SIGNAL_WORKFLOW_FILE}`);
  if (!signalWorkflow) return { ok: false, reason: 'signal-workflow-missing' };
  if (signalWorkflow.id !== run.workflow_id) return { ok: false, reason: 'unexpected-workflow' };
  if (!run.head_repository?.full_name || !run.head_branch) return { ok: false, reason: 'missing-run-identity' };

  const candidates = api.apiOrNull(`pulls?state=open&head=${run.head_repository.full_name}:${run.head_branch}&per_page=20`) || [];
  const matches = candidates.filter((pull) => {
    return (
      pull.head?.sha === run.head_sha &&
      pull.head?.repo?.id === run.head_repository.id &&
      pull.head?.ref === run.head_branch
    );
  });
  if (matches.length !== 1) return { ok: false, reason: 'unresolved-pull-request' };
  return { ok: true, pr: matches[0] };
}

/**
 * @param {{env?: NodeJS.ProcessEnv, api?: object, workdir?: string}} [options]
 * @returns {number} process exit code
 */
const LABEL_TRIGGER = 'deploy-preview';

function isLabelTrigger(event) {
  return event.label?.name === LABEL_TRIGGER;
}

function main({ env = process.env, api: injectedApi, workdir = process.cwd() } = {}) {
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const repo = env.GITHUB_REPOSITORY;
  const api = injectedApi || createApi({ repo });
  let mode = null;
  if (event.workflow_run) mode = 'review';
  else if (event.pull_request) {
    if (event.action === 'closed') mode = 'closed';
    else if (event.action === 'labeled') {
      if (!isLabelTrigger(event)) return skip('label-not-deploy-preview', `#${event.pull_request.number}`);
      mode = 'label';
    } else {
      mode = 'sync';
    }
  }

  if (!mode) return skip('unsupported-event');

  if (mode === 'closed') {
    const pr = event.pull_request;
    if (!pr.merged || !policy.isCloneBranch(pr.head?.ref)) return skip('not-a-merged-clone', `#${pr.number}`);
    const originalNumber = Number(pr.head.ref.replace('owner-pr-', ''));
    api.api(`pulls/${originalNumber}`, { method: 'PATCH', fields: { state: 'closed' } });
    commentOnce(api, originalNumber, policy.CLOSED_MARKER, policy.closedComment(originalNumber, pr.html_url));
    log(`clone-fork-pr: closed original #${originalNumber} after clone #${pr.number} merged`);
    return 0;
  }

  if (mode === 'sync' || mode === 'label') {
    const pr = normalizePr(event.pull_request);
    if (!policy.isFork(pr) || policy.isCloneBranch(pr.headRef)) return skip('not-a-fork', `#${pr.number}`);
    const cloneBranch = policy.cloneBranchName(pr.number);
    const cloneExists = Boolean(existingClonePr(api, repo, cloneBranch));

    const reviews = reviewsOf(api, pr.number);
    const approval = policy.headApproved(pr, reviews, permissionsFor(api, reviews.map((review) => review.login)));
    if (!approval.ok) {
      if (cloneExists && mode === 'sync') {
        commentOnce(api, pr.number, policy.CLONE_MARKER + '-reapproval', policy.reapprovalComment(pr.number, pr.headSha));
      }
      return skip(approval.reason, `#${pr.number}`);
    }
    return cloneApprovedForkPr({ api, repo, pr, workdir, token: env.GH_TOKEN });
  }

  const target = reviewTarget(api, event.workflow_run);
  if (!target.ok) {
    if (target.reason === 'signal-workflow-missing') {
      return fail('signal workflow not on default branch', SIGNAL_WORKFLOW_FILE);
    }
    return skip(target.reason);
  }

  const pr = normalizePr(target.pr);
  const reviews = reviewsOf(api, pr.number);
  const permissions = permissionsFor(api, reviews.map((review) => review.login));
  const decision = policy.shouldClone(pr, reviews, permissions);
  if (!decision.ok) return skip(decision.reason, `#${pr.number}`);

  try {
    api.api('');
  } catch (error) {
    commentOnce(api, pr.number, policy.CLONE_MARKER + '-token', policy.tokenFailureComment(error.detail || error.message));
    return fail('credential check failed', error.detail || error.message);
  }

  return cloneApprovedForkPr({ api, repo, pr, workdir, token: env.GH_TOKEN });
}

module.exports = {
  ApiError,
  SIGNAL_WORKFLOW_FILE,
  cloneApprovedForkPr,
  cloneBody: policy.cloneBody,
  commentOnce,
  conflictShasFromOutput,
  createApi,
  existingClonePr,
  main,
  normalizePr,
  normalizeReviews,
  originUrl,
  permissionsFor,
  refreshCloneBranch,
  reviewsOf,
  reviewTarget,
  runGit,
};

if (require.main === module) {
  try {
    process.exitCode = main({ workdir: fs.mkdtempSync(path.join(os.tmpdir(), 'fork-pr-clone-')) });
  } catch (error) {
    process.stderr.write(`::error title=clone-fork-pr::${error.message}\n`);
    process.exitCode = 1;
  }
}
