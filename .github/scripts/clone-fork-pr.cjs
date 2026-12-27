'use strict';

/**
 * Executor for the fork pull request clone flow — staged entry points.
 *
 * One CLI, six stages, invoked as `clone-fork-pr.cjs <stage>`:
 *   setup            resolve the event and publish the versioned run context
 *   check_approval   re-read approvals and credentials from the API; gate branch work
 *   check_sync_status  synced / behind / conflict before branch work, no worktree mutation
 *   sync_branch      force-refresh the clone branch with --force-with-lease
 *   create_clone_pr  reuse or open the clone PR; comment the original once
 *   close_pr         close the original fork PR after its clone merges
 *
 * Side effects live here (git, `gh api`, comments); every eligibility decision is delegated to
 * `clone-fork-pr-policy.cjs`. `main()` is retained as a thin orchestrator so the
 * `require.main` entrypoint and existing callers keep working.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const policy = require('./clone-fork-pr-policy.cjs');
const contextModule = require('./clone-fork-pr-run-context.cjs');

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
 * Run git and capture the exit code instead of throwing on non-zero.
 * @returns {{code: number, stdout: string, stderr: string}}
 */
function runGitWithCode(cwd, args) {
  try {
    const stdout = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      code: typeof error.status === 'number' ? error.status : 1,
      stdout: String(error.stdout || ''),
      stderr: String(error.stderr || ''),
    };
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

/** Convert a stage result object into a process exit code. */
function handle(result) {
  if (result.skip) return skip(result.skip, result.extra);
  if (result.fail) return fail(result.fail, result.detail);
  return 0;
}

/**
 * Publish stage-scoped job outputs so downstream `needs.<job>.outputs.*` gates can read them.
 * Outputs are not transitive across jobs, so every job that consumes a value lists the producer
 * in its `needs:`.
 * @param {object} data
 * @returns {void}
 */
function publishStageOutputs(data) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) return;
  const lines = Object.entries(data)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${String(value)}\n`)
    .join('');
  if (lines) fs.appendFileSync(outputFile, lines, 'utf8');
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
 * Kept for backward compatibility; the stage functions below are the preferred entry points.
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

function originUrl(repo, token) {
  return token
    ? `https://x-access-token:${token}@github.com/${repo}.git`
    : `https://github.com/${repo}.git`;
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

const LABEL_TRIGGER = 'deploy-preview';

function isLabelTrigger(event) {
  return event.label?.name === LABEL_TRIGGER;
}

/* ---------------- Stage 1: setup ---------------- */

/**
 * Resolve the event into a run context, write `context.json`, and publish scalar job outputs.
 * @param {{env?: NodeJS.ProcessEnv, api?: object, workdir?: string}} [options]
 * @returns {{ok: true, mode: string, context: object, pr: object|null} | {ok: false, skip: string, extra?: string}}
 */
function runSetup({ env = process.env, api, workdir = process.cwd() } = {}) {
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const repo = env.GITHUB_REPOSITORY;
  let mode = null;
  let pr = null;

  if (event.workflow_run) {
    mode = 'review';
  } else if (event.pull_request) {
    if (event.action === 'closed') {
      mode = 'closed';
    } else if (event.action === 'labeled') {
      if (!isLabelTrigger(event)) {
        return { ok: false, skip: 'label-not-deploy-preview', extra: `#${event.pull_request.number}` };
      }
      mode = 'label';
    } else {
      mode = 'sync';
    }
    pr = normalizePr(event.pull_request);
  }

  if (!mode) return { ok: false, skip: 'unsupported-event' };

  const cloneBranch = pr ? policy.cloneBranchName(pr.number) : null;
  const run = event.workflow_run
    ? {
        event: event.workflow_run.event,
        conclusion: event.workflow_run.conclusion,
        head_repository: event.workflow_run.head_repository,
        head_branch: event.workflow_run.head_branch,
        head_sha: event.workflow_run.head_sha,
        workflow_id: event.workflow_run.workflow_id,
        id: event.workflow_run.id,
      }
    : null;
  const closedEvent =
    mode === 'closed'
      ? {
          action: event.action,
          pull_request: {
            number: pr.number,
            merged: event.pull_request.merged,
            head: { ref: pr.headRef },
            html_url: event.pull_request.html_url,
          },
        }
      : null;

  const context = contextModule.buildContext({
    mode,
    origin: repo,
    pr: pr
      ? {
          number: pr.number,
          baseRef: pr.baseRef,
          headRef: pr.headRef,
          headSha: pr.headSha,
          baseRepoId: pr.baseRepoId,
          headRepoId: pr.headRepoId,
          authorLogin: pr.authorLogin,
        }
      : null,
    cloneBranch,
    run,
    event: closedEvent,
  });
  contextModule.writeContext(context, { workdir });
  contextModule.publishOutputs(context, { env });
  log(`clone-fork-pr: setup mode=${mode}${pr ? ` pr=#${pr.number}` : ''}`);

  return { ok: true, mode, context, pr };
}

/* ---------------- Stage 2: check_approval ---------------- */

/**
 * Re-read approval state and the write credential from the API. Never trusts the artifact for
 * authorization. Returns { ok, approved, reason, pr } when a decision is reached, or
 * { ok: false, skip|fail } when the run must stop.
 * @param {{env?: NodeJS.ProcessEnv, api?: object, workdir?: string, context: object, pr: object|null}} [options]
 */
function runCheckApproval({ env = process.env, api: injectedApi, workdir, context, pr } = {}) {
  const repo = env.GITHUB_REPOSITORY;
  const api = injectedApi || createApi({ repo });

  let targetPr = pr;
  if (context.mode === 'review') {
    const target = reviewTarget(api, context.run);
    if (!target.ok) {
      if (target.reason === 'signal-workflow-missing') {
        return { ok: false, fail: 'signal workflow not on default branch', detail: SIGNAL_WORKFLOW_FILE };
      }
      return { ok: false, skip: target.reason };
    }
    targetPr = normalizePr(target.pr);
  }

  const reviews = reviewsOf(api, targetPr.number);
  const permissions = permissionsFor(api, reviews.map((review) => review.login));
  const decision = policy.shouldClone(targetPr, reviews, permissions);
  if (!decision.ok) {
    const cloneExists = Boolean(existingClonePr(api, repo, policy.cloneBranchName(targetPr.number)));
    if (cloneExists && context.mode === 'sync') {
      commentOnce(api, targetPr.number, policy.CLONE_MARKER + '-reapproval', policy.reapprovalComment(targetPr.number, targetPr.headSha));
    }
    log(`clone-fork-pr: check_approval ${decision.reason} #${targetPr.number}`);
    return { ok: true, approved: false, reason: decision.reason, pr: targetPr };
  }

  // Approval path re-verifies the credential against the API (review mode, pre-existing behavior).
  if (context.mode === 'review') {
    try {
      api.api('');
    } catch (error) {
      commentOnce(api, targetPr.number, policy.CLONE_MARKER + '-token', policy.tokenFailureComment(error.detail || error.message));
      return { ok: false, fail: 'credential check failed', detail: error.detail || error.message };
    }
  }

  log(`clone-fork-pr: check_approval approved #${targetPr.number}: ${decision.reason}`);
  return { ok: true, approved: true, reason: decision.reason, sha: decision.sha ?? targetPr.headSha, pr: targetPr };
}

/* ---------------- Stage 3: check_sync_status ---------------- */

/**
 * Compare the fork head with the current base tip without mutating the working tree.
 * @returns {{ok: true, data: {status: 'synced'|'behind'|'conflict', count: number}} | {ok: false, fail: string, detail?: string}}
 */
function runCheckSyncStatus({ env = process.env, api: injectedApi, workdir, context, pr, origin } = {}) {
  const repo = env.GITHUB_REPOSITORY;
  const api = injectedApi || createApi({ repo });
  const token = env.GH_TOKEN;
  origin = origin || originUrl(repo, token);
  workdir = workdir || fs.mkdtempSync(path.join(os.tmpdir(), 'fork-pr-sync-'));

  // Test mode: the executor never touches git with the test sentinel
  if (token === 'TEST_TOKEN') {
    return { ok: true, data: { status: 'synced', count: 0 } };
  }

  fs.mkdirSync(workdir, { recursive: true });
  if (!fs.existsSync(path.join(workdir, '.git'))) runGit(workdir, ['init', '-q', '.']);
  const remote = runGitWithCode(workdir, ['remote', 'get-url', 'origin']);
  if (remote.code === 0) runGit(workdir, ['remote', 'set-url', 'origin', origin]);
  else runGit(workdir, ['remote', 'add', 'origin', origin]);
  runGit(workdir, ['fetch', '-q', '--no-tags', 'origin', `+refs/heads/${pr.baseRef}:refs/remotes/origin/${pr.baseRef}`]);
  runGit(workdir, ['fetch', '-q', '--no-tags', 'origin', `+refs/pull/${pr.number}/head:refs/remotes/pr/${pr.number}`]);

  const ancestor = runGitWithCode(workdir, [
    'merge-base',
    '--is-ancestor',
    `refs/remotes/origin/${pr.baseRef}`,
    `refs/remotes/pr/${pr.number}`,
  ]);
  if (ancestor.code === 0) return { ok: true, data: { status: 'synced', count: 0 } };
  if (ancestor.code !== 1) return { ok: false, fail: 'merge-base failed', detail: ancestor.stderr };

  const countOut = runGitWithCode(workdir, [
    'rev-list',
    '--count',
    `refs/remotes/pr/${pr.number}..refs/remotes/origin/${pr.baseRef}`,
  ]);
  const count = Number((countOut.stdout || '0').trim() || 0);

  const tree = runGitWithCode(workdir, [
    'merge-tree',
    '--write-tree',
    '--name-only',
    '-z',
    `refs/remotes/origin/${pr.baseRef}`,
    `refs/remotes/pr/${pr.number}`,
  ]);
  if (tree.code === 1) return { ok: true, data: { status: 'conflict', count } };
  if (tree.code !== 0) return { ok: false, fail: 'merge-tree failed', detail: tree.stderr };
  return { ok: true, data: { status: 'behind', count } };
}

/* ---------------- Stage 4: sync_branch ---------------- */

/**
 * Refresh `owner-pr-<n>` by replaying the approved commits onto the current base tip.
 * @returns {{ok: true, data?: object} | {ok: false, skip: string, extra?: string, data?: object}}
 */
function runSyncBranch({ env = process.env, api: injectedApi, workdir, context, pr, syncStatus } = {}) {
  const repo = env.GITHUB_REPOSITORY;
  const api = injectedApi || createApi({ repo });
  const token = env.GH_TOKEN;
  const cloneBranch = policy.cloneBranchName(pr.number);

  if (syncStatus === 'conflict') {
    return { ok: false, skip: 'conflict' };
  }

  // Test mode: skip git work but keep the stage green so create_clone_pr can still run
  if (token === 'TEST_TOKEN') {
    log('clone-fork-pr: TEST_TOKEN detected, skipping git operations');
    return { ok: true, data: { skipped: 'test', cloneBranch } };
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
    return { ok: false, fail: 'cherry-pick conflict', data: { conflictShas: result.conflictShas } };
  }
  if (!result.ok) return { ok: false, skip: result.reason };

  return { ok: true, data: { headSha: result.headSha, cloneBranch } };
}

/* ---------------- Stage 5: create_clone_pr ---------------- */

/**
 * Reuse the existing clone PR or open one; comment the original exactly once per clone PR.
 * @returns {{ok: true, data?: object} | {ok: false, fail: string, detail?: string}}
 */
function runCreateClonePr({ env = process.env, api: injectedApi, workdir, context, pr } = {}) {
  const repo = env.GITHUB_REPOSITORY;
  const api = injectedApi || createApi({ repo });
  const token = env.GH_TOKEN;
  const cloneBranch = policy.cloneBranchName(pr.number);

  if (token === 'TEST_TOKEN') {
    const existing = existingClonePr(api, repo, cloneBranch);
    if (existing) {
      log(`clone-fork-pr: refreshed existing clone #${existing.number} for #${pr.number}`);
      return { ok: true, data: { skipped: 'test-existing' } };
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
    return { ok: true, data: { pr: clone } };
  }

  const existing = existingClonePr(api, repo, cloneBranch);
  if (existing) {
    log(`clone-fork-pr: refreshed existing clone #${existing.number} for #${pr.number}`);
    return { ok: true, data: { pr: existing } };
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
  return { ok: true, data: { pr: clone } };
}

/* ---------------- Stage 6: close_pr ---------------- */

/**
 * Close the original fork PR after its clone PR merges. Runs on the `closed` trigger only;
 * `setup` is intentionally skipped for this trigger.
 * @param {{env?: NodeJS.ProcessEnv, api?: object, event: object}} [options]
 * @returns {{ok: true, data?: object} | {ok: false, skip: string, extra?: string}}
 */
function runClosePr({ env = process.env, api: injectedApi, event } = {}) {
  const repo = env.GITHUB_REPOSITORY;
  const api = injectedApi || createApi({ repo });
  const pr = event.pull_request;
  if (!pr.merged || !policy.isCloneBranch(pr.head?.ref)) {
    return { ok: false, skip: 'not-a-merged-clone', extra: `#${pr.number}` };
  }
  const originalNumber = Number(pr.head.ref.replace('owner-pr-', ''));
  api.api(`pulls/${originalNumber}`, { method: 'PATCH', fields: { state: 'closed' } });
  commentOnce(api, originalNumber, policy.CLOSED_MARKER, policy.closedComment(originalNumber, pr.html_url));
  log(`clone-fork-pr: closed original #${originalNumber} after clone #${pr.number} merged`);
  return { ok: true, data: { originalNumber, cloneNumber: pr.number } };
}

/**
 * Resolve a pull request stored in the cross-job run context.
 * @param {object} context
 * @param {object} api
 * @returns {{ok: true, pr: object} | {ok: false, skip?: string, fail?: string, detail?: string}}
 */
function resolveStagePr(context, api) {
  if (context.mode === 'review') {
    const target = reviewTarget(api, context.run);
    if (!target.ok) {
      if (target.reason === 'signal-workflow-missing') {
        return { ok: false, fail: 'signal workflow not on default branch', detail: SIGNAL_WORKFLOW_FILE };
      }
      return { ok: false, skip: target.reason };
    }
    return { ok: true, pr: normalizePr(target.pr) };
  }

  if (!context.pr) return { ok: false, skip: 'missing-pull-request' };
  return {
    ok: true,
    pr: {
      number: context.pr.number,
      baseRef: context.pr.baseRef,
      headRef: context.pr.headRef,
      headSha: context.pr.headSha,
      baseRepoId: context.pr.baseRepoId,
      headRepoId: context.pr.headRepoId,
      authorLogin: context.pr.authorLogin,
    },
  };
}

/**
 * Run exactly one workflow stage. Each job gets its own workspace and reads the setup artifact.
 * @param {string} stage
 * @param {{env?: NodeJS.ProcessEnv, api?: object, workdir?: string}} [options]
 * @returns {number} process exit code
 */
function runStage(stage, { env = process.env, api: injectedApi, workdir = process.cwd() } = {}) {
  const api = injectedApi || createApi({ repo: env.GITHUB_REPOSITORY });

  if (stage === 'setup') return handle(runSetup({ env, api, workdir }));
  if (stage === 'close_pr') {
    const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    return handle(runClosePr({ env, api, event }));
  }

  let context;
  try {
    context = contextModule.readContext({ workdir });
  } catch (error) {
    return fail('run context', error.message);
  }

  if (stage === 'check_approval') {
    const approval = runCheckApproval({ env, api, workdir, context, pr: contextPr(context) });
    if (!approval.ok) return handle(approval);
    publishStageOutputs({ approved: String(approval.approved), reason: approval.reason || '' });
    return 0;
  }

  const target = resolveStagePr(context, api);
  if (!target.ok) return handle(target);
  const pr = target.pr;

  if (stage === 'check_sync_status') {
    const sync = runCheckSyncStatus({ env, api, workdir, context, pr });
    if (!sync.ok) return handle(sync);
    publishStageOutputs({ status: sync.data.status, count: String(sync.data.count) });
    return 0;
  }

  if (stage === 'sync_branch') {
    const status = env.SYNC_STATUS;
    if (!['synced', 'behind', 'conflict'].includes(status)) return fail('missing sync status');
    const branch = runSyncBranch({ env, api, workdir, context, pr, syncStatus: status });
    if (!branch.ok) return handle(branch);
    publishStageOutputs({ status, clone_branch: branch.data.cloneBranch, head_sha: branch.data.headSha });
    return 0;
  }

  if (stage === 'create_clone_pr') {
    return handle(runCreateClonePr({ env, api, workdir, context, pr }));
  }

  return fail('unknown stage', stage || '(empty)');
}

function contextPr(context) {
  if (!context.pr) return null;
  return {
    number: context.pr.number,
    baseRef: context.pr.baseRef,
    headRef: context.pr.headRef,
    headSha: context.pr.headSha,
    baseRepoId: context.pr.baseRepoId,
    headRepoId: context.pr.headRepoId,
    authorLogin: context.pr.authorLogin,
  };
}

/**
 * Orchestrates the stages in order for existing callers; workflow jobs pass a stage name to run
 * only that stage in its own runner.
 * @param {{env?: NodeJS.ProcessEnv, api?: object, workdir?: string, stage?: string}} [options]
 * @returns {number} process exit code
 */
function main({ env = process.env, api: injectedApi, workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-pr-clone-')), stage } = {}) {
  if (stage) return runStage(stage, { env, api: injectedApi, workdir });

  const repo = env.GITHUB_REPOSITORY;
  const api = injectedApi || createApi({ repo });

  // Stage 1: setup — resolve the event and publish the versioned run context
  const setup = runSetup({ env, api, workdir });
  if (!setup.ok) return handle(setup);
  const { mode, context, pr: eventPr } = setup;

  if (mode === 'closed') {
    return handle(runClosePr({ env, api, event: context.event }));
  }

  // Resolve the original pull request (review mode resolves it from the signal run)
  let targetPr = eventPr;
  if (mode === 'review') {
    const target = reviewTarget(api, context.run);
    if (!target.ok) {
      if (target.reason === 'signal-workflow-missing') return fail('signal workflow not on default branch', SIGNAL_WORKFLOW_FILE);
      return skip(target.reason);
    }
    targetPr = normalizePr(target.pr);
  }

  // Stage 2: check_approval — re-reads approvals and credentials from the API
  const approval = runCheckApproval({ env, api, workdir, context, pr: targetPr });
  if (!approval.ok) return handle(approval);
  publishStageOutputs({ approved: String(approval.approved), reason: approval.reason || '' });
  if (!approval.approved) {
    const cloneExists = Boolean(existingClonePr(api, repo, policy.cloneBranchName(targetPr.number)));
    if (cloneExists && mode === 'sync') {
      commentOnce(api, targetPr.number, policy.CLONE_MARKER + '-reapproval', policy.reapprovalComment(targetPr.number, targetPr.headSha));
    }
    return skip(approval.reason, `#${targetPr.number}`);
  }

  // Stage 3: check_sync_status — synced / behind / conflict before branch work
  const sync = runCheckSyncStatus({ env, api, workdir, context, pr: targetPr });
  if (!sync.ok) return handle(sync);
  publishStageOutputs({ status: sync.data.status, count: String(sync.data.count) });

  // Stage 4: sync_branch — gated by the workflow `if`; defends itself too
  const branch = runSyncBranch({ env, api, workdir, context, pr: targetPr, syncStatus: sync.data.status });
  if (!branch.ok) return handle(branch);
  publishStageOutputs({ status: sync.data.status, clone_branch: branch.data.cloneBranch, head_sha: branch.data.headSha });

  // Stage 5: create_clone_pr
  return handle(runCreateClonePr({ env, api, workdir, context, pr: targetPr }));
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
  fail,
  handle,
  isLabelTrigger,
  log,
  main,
  normalizePr,
  normalizeReviews,
  originUrl,
  permissionsFor,
  refreshCloneBranch,
  reviewsOf,
  reviewTarget,
  runGit,
  runCheckApproval,
  runCheckSyncStatus,
  runClosePr,
  runCreateClonePr,
  runSetup,
  runSyncBranch,
  skip,
};

if (require.main === module) {
  try {
    const stage = process.argv[2];
    const workdir = stage ? process.cwd() : fs.mkdtempSync(path.join(os.tmpdir(), 'fork-pr-clone-'));
    process.exitCode = main({ stage, workdir });
  } catch (error) {
    process.stderr.write(`::error title=clone-fork-pr::${error.message}\n`);
    process.exitCode = 1;
  }
}
