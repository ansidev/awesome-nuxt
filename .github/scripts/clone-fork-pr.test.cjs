'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const executor = require('./clone-fork-pr.cjs');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: 'pipe' });
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

/**
 * Run `fn` with no ambient git identity, mirroring a hosted runner that ships no global git config.
 * The executor shells out with `process.env`, so its commit identity has to survive this.
 */
function withoutGitIdentity(fn) {
  const emptyConfig = path.join(tempDir('no-git-identity'), 'gitconfig');
  fs.writeFileSync(emptyConfig, '');
  const keys = [
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_SYSTEM',
    'GIT_CONFIG_NOSYSTEM',
    'GIT_AUTHOR_NAME',
    'GIT_AUTHOR_EMAIL',
    'GIT_COMMITTER_NAME',
    'GIT_COMMITTER_EMAIL',
  ];
  const saved = keys.map((key) => [key, process.env[key]]);
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_SYSTEM = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  for (const key of keys.slice(3)) delete process.env[key];
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function writeFile(dir, name, content) {
  fs.writeFileSync(path.join(dir, name), content);
}

function commit(dir, name, content, message) {
  writeFile(dir, name, content);
  git(dir, ['add', name]);
  git(dir, ['commit', '-q', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}

/**
 * Build a bare "origin" repository with a base branch plus a fork working copy whose head is
 * published as refs/pull/<number>/head, mirroring how GitHub exposes pull request refs.
 */
function setupRepos({ number = 42, baseRef = 'develop' } = {}) {
  const root = tempDir('clone-flow');
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const fork = path.join(root, 'fork');

  git(root, ['init', '-q', '--bare', origin]);
  git(root, ['init', '-q', seed]);
  git(seed, ['checkout', '-q', '-b', baseRef]);
  commit(seed, 'content.md', 'base\n', 'base commit');
  git(seed, ['remote', 'add', 'origin', origin]);
  git(seed, ['push', '-q', 'origin', baseRef]);

  git(root, ['clone', '-q', origin, fork]);
  git(fork, ['checkout', '-q', baseRef]);
  commit(fork, 'content.md', 'base\nfeature\n', 'feature commit');
  git(fork, ['push', '-q', 'origin', `HEAD:refs/pull/${number}/head`]);

  return { root, origin, seed, fork, number, baseRef };
}

test('conflictShasFromOutput extracts the commits git could not apply', () => {
  const output = [
    'error: could not apply 1111111111111111111111111111111111111111... second',
    'hint: after resolving the conflicts, mark the corrected paths',
    'error: could not apply 2222222222222222222222222222222222222222... third',
  ].join('\n');
  assert.deepEqual(executor.conflictShasFromOutput(output), [
    '1111111111111111111111111111111111111111',
    '2222222222222222222222222222222222222222',
  ]);
});

test('refreshCloneBranch creates the clone branch from the pull request head', () => {
  const { root, origin, fork, number, baseRef } = setupRepos();
  const workdir = path.join(root, 'work');

  const result = withoutGitIdentity(() =>
    executor.refreshCloneBranch({
      workdir,
      origin,
      baseRef,
      number,
      cloneBranch: `owner-pr-${number}`,
    }),
  );

  assert.equal(result.ok, true);
  const expected = git(fork, ['rev-parse', 'HEAD']).trim();
  const branchSha = git(origin, ['rev-parse', `refs/heads/owner-pr-${number}`]).trim();
  assert.equal(branchSha !== expected, true, 'clone branch keeps its own history, not the fork ref');
  assert.equal(
    git(origin, ['cat-file', '-p', `refs/heads/owner-pr-${number}:content.md`]),
    'base\nfeature\n',
  );
});

test('refreshCloneBranch replaces an existing clone branch instead of layering history', () => {
  const { root, origin, fork, number, baseRef } = setupRepos();
  const workdir = path.join(root, 'work');

  withoutGitIdentity(() =>
    executor.refreshCloneBranch({ workdir, origin, baseRef, number, cloneBranch: `owner-pr-${number}` }),
  );

  const second = commit(fork, 'content.md', 'base\nfeature\nmore\n', 'follow-up commit');
  git(fork, ['push', '-q', '-f', 'origin', `HEAD:refs/pull/${number}/head`]);

  const result = withoutGitIdentity(() =>
    executor.refreshCloneBranch({
      workdir,
      origin,
      baseRef,
      number,
      cloneBranch: `owner-pr-${number}`,
    }),
  );

  assert.equal(result.ok, true);
  assert.equal(
    git(origin, ['cat-file', '-p', `refs/heads/owner-pr-${number}:content.md`]),
    'base\nfeature\nmore\n',
  );
  assert.equal(git(origin, ['rev-parse', `refs/heads/owner-pr-${number}`]).trim() !== second, true);
});

test('refreshCloneBranch reports conflicting commits and leaves the clone untouched', () => {
  const { root, origin, seed, fork, number, baseRef } = setupRepos();
  const workdir = path.join(root, 'work');

  const conflicting = commit(seed, 'content.md', 'base changed upstream\n', 'upstream change');
  git(seed, ['push', '-q', 'origin', baseRef]);

  const result = executor.refreshCloneBranch({
    workdir,
    origin,
    baseRef,
    number,
    cloneBranch: `owner-pr-${number}`,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'conflict');
  assert.equal(result.conflictShas.length > 0, true);
  assert.throws(() => git(origin, ['rev-parse', `refs/heads/owner-pr-${number}`]));
  assert.equal(conflicting.length, 40);
  assert.ok(git(fork, ['rev-parse', 'HEAD']).trim());
});

test('createApi tolerates 404 and raises a typed error on 403', () => {
  const calls = [];
  const exec = (args) => {
    calls.push(args);
    if (args.some((arg) => arg.includes('missing'))) {
      const error = new Error('gh: Not Found (HTTP 404)');
      error.status = 1;
      error.stderr = 'gh: Not Found (HTTP 404)';
      throw error;
    }
    if (args.some((arg) => arg.includes('forbidden'))) {
      const error = new Error('gh: Resource not accessible by personal access token (HTTP 403)');
      error.status = 1;
      error.stderr = 'gh: Resource not accessible by personal access token (HTTP 403)';
      throw error;
    }
    return '{"ok":true}';
  };

  const api = executor.createApi({ repo: 'owner/repo', exec });

  assert.deepEqual(api.api('ok'), { ok: true });
  assert.equal(api.apiOrNull('missing'), null);
  assert.throws(
    () => api.api('forbidden'),
    (error) => error.name === 'ApiError' && /403/.test(String(error.detail)),
  );
  assert.equal(calls.length, 3);
});

function writeEvent(dir, payload) {
  const file = path.join(dir, 'event.json');
  fs.writeFileSync(file, JSON.stringify(payload));
  return file;
}

function fakeApi(routes) {
  const calls = [];
  const api = {
    calls,
    api(pathname, options = {}) {
      calls.push({ pathname, options, kind: 'api' });
      const key = `${options.method || 'GET'} ${pathname}`;
      const route = Object.hasOwn(routes, key) ? key : pathname;
      if (!Object.hasOwn(routes, route)) throw new Error(`unexpected api call: ${key}`);
      const handler = routes[route];
      return typeof handler === 'function' ? handler(options) : handler;
    },
    apiOrNull(pathname, options = {}) {
      calls.push({ pathname, options, kind: 'apiOrNull' });
      const key = `${options.method || 'GET'} ${pathname}`;
      const route = Object.hasOwn(routes, key) ? key : pathname;
      if (!Object.hasOwn(routes, route)) throw new Error(`unexpected api call: ${key}`);
      const handler = routes[route];
      return typeof handler === 'function' ? handler(options) : handler;
    },
  };
  return api;
}

function baseEnv(dir, payload) {
  return {
    ...process.env,
    GITHUB_EVENT_PATH: writeEvent(dir, payload),
    GITHUB_REPOSITORY: 'owner/repo',
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md'),
  };
}

test('main setup stage writes context in its workdir and stops before approval', () => {
  const dir = tempDir('stage-setup');
  const output = path.join(dir, 'github-output');
  const api = fakeApi({});
  const env = { ...baseEnv(dir, labeledPayload()), GITHUB_OUTPUT: output };

  const code = executor.main({ env, api, workdir: dir, stage: 'setup' });

  assert.equal(code, 0);
  const context = JSON.parse(fs.readFileSync(path.join(dir, 'context.json'), 'utf8'));
  assert.equal(context.mode, 'label');
  assert.match(fs.readFileSync(output, 'utf8'), /^mode=label$/m);
  assert.match(fs.readFileSync(output, 'utf8'), /^base_ref=develop$/m);
  assert.deepEqual(api.calls, []);
});

test('main approval stage reloads the current pull request from context', () => {
  const dir = tempDir('stage-approval');
  const output = path.join(dir, 'github-output');
  const currentPr = labeledPayload().pull_request;
  const api = fakeApi({
    'GET pulls/7': currentPr,
    'GET pulls/7/reviews?per_page=100': [],
    'GET pulls?state=all&head=owner/repo:owner-pr-7&per_page=20': [],
  });
  const env = { ...baseEnv(dir, labeledPayload()), GITHUB_OUTPUT: output };

  assert.equal(executor.main({ env, api, workdir: dir, stage: 'setup' }), 0);
  assert.equal(executor.main({ env, api, workdir: dir, stage: 'check_approval' }), 0);

  assert.ok(api.calls.some((call) => call.pathname === 'pulls/7'));
  assert.ok(api.calls.some((call) => call.pathname === 'pulls/7/reviews?per_page=100'));
  assert.match(fs.readFileSync(output, 'utf8'), /^approved=false$/m);
  assert.match(fs.readFileSync(output, 'utf8'), /^reason=no-approval$/m);
});

test('reviewTarget resolves a fork PR from review signal metadata', () => {
  const api = fakeApi({
    'GET actions/workflows/fork_pr_review_signal.yaml': { id: 5 },
    'GET pulls?state=open&per_page=100': [{
      number: 7,
      head: { ref: 'feature/y', sha: 'gggg7777', repo: { id: 200, full_name: 'forker/repo' } },
      base: { ref: 'develop', repo: { id: 100, full_name: 'owner/repo' } },
    }],
  });
  const run = {
    event: 'pull_request_review',
    conclusion: 'success',
    head_repository: { id: 100, full_name: 'owner/repo' },
    head_branch: 'feature/y',
    head_sha: 'gggg7777',
    workflow_id: 5,
    id: 99,
  };

  const result = executor.reviewTarget(api, run, 'owner/repo');

  assert.equal(result.ok, true);
  assert.equal(result.pr.number, 7);
});

function clonePrPayload({ number = 43, original = 7, merged = true } = {}) {
  return {
    action: 'closed',
    number,
    pull_request: {
      number,
      merged,
      html_url: `https://github.com/owner/repo/pull/${number}`,
      head: { ref: `owner-pr-${original}`, sha: 'cccc3333', repo: { id: 100 } },
      base: { ref: 'develop', repo: { id: 100 } },
    },
  };
}

test('main closes the original pull request once its clone merges', () => {
  const dir = tempDir('main-closed');
  const api = fakeApi({
    'GET issues/7/comments?per_page=100': [],
    'POST issues/7/comments': { id: 1 },
    'PATCH pulls/7': { state: 'closed' },
  });

  const code = executor.main({ env: baseEnv(dir, clonePrPayload()), api, workdir: dir });

  assert.equal(code, 0);
  const patched = api.calls.find((call) => call.pathname === 'pulls/7' && call.options.method === 'PATCH');
  assert.deepEqual(patched.options.fields, { state: 'closed' });
  assert.ok(api.calls.some((call) => call.pathname === 'issues/7/comments' && call.options.method === 'POST'));
});

test('main ignores closed pull requests that were not merged', () => {
  const dir = tempDir('main-closed-unmerged');
  const api = fakeApi({});

  const code = executor.main({ env: baseEnv(dir, clonePrPayload({ merged: false })), api, workdir: dir });

  assert.equal(code, 0);
  assert.deepEqual(api.calls, []);
});

test('main does not refresh a clone when the new head has no qualifying approval', () => {
  const dir = tempDir('main-sync');
  const api = fakeApi({
    'GET pulls?state=all&head=owner/repo:owner-pr-7&per_page=20': [
      { number: 43, head: { ref: 'owner-pr-7' } },
    ],
    'GET pulls/7/reviews?per_page=100': [{ state: 'COMMENTED', commit_id: 'dddd4444', user: { login: 'maintainer' } }],
    'GET collaborators/maintainer/permission': { permission: 'write' },
    'GET issues/7/comments?per_page=100': [],
    'POST issues/7/comments': { id: 2 },
  });

  const payload = {
    action: 'synchronize',
    pull_request: {
      number: 7,
      state: 'open',
      merged: false,
      head: { ref: 'feature/x', sha: 'dddd4444', repo: { id: 200 } },
      base: { ref: 'develop', repo: { id: 100 } },
      user: { login: 'contributor' },
    },
  };

  const code = executor.main({ env: baseEnv(dir, payload), api, workdir: dir });

  assert.equal(code, 0);
  assert.ok(api.calls.some((call) => call.pathname === 'issues/7/comments' && call.options.method === 'POST'));
  assert.equal(api.calls.some((call) => call.pathname === 'pulls'), false);
});

test('main skips review runs that are not review events', () => {
  const dir = tempDir('main-review');
  const api = fakeApi({});

  const payload = { workflow_run: { id: 99, event: 'push', conclusion: 'success' } };
  const code = executor.main({ env: baseEnv(dir, payload), api, workdir: dir });

  assert.equal(code, 0);
  assert.deepEqual(api.calls, []);
});

test('main fails with an actionable message when the signal workflow is missing', () => {
  const dir = tempDir('main-signal-missing');
  const api = fakeApi({ 'GET actions/workflows/fork_pr_review_signal.yaml': null });

  const payload = {
    workflow_run: { id: 99, event: 'pull_request_review', conclusion: 'success', workflow_id: 5, head_sha: 'eeee5555' },
  };
  let stderr = '';
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => {
    stderr += chunk;
    return true;
  };

  let code;
  try {
    code = executor.main({ env: baseEnv(dir, payload), api, workdir: dir });
  } finally {
    process.stderr.write = originalWrite;
  }

  assert.equal(code, 1);
  assert.match(stderr, /signal workflow not on default branch: fork_pr_review_signal\.yaml/);
});

function labeledPayload({ number = 7, label = 'deploy-preview' } = {}) {
  return {
    action: 'labeled',
    label: { name: label },
    pull_request: {
      number,
      state: 'open',
      merged: false,
      head: { ref: 'feature/y', sha: 'gggg7777', repo: { id: 200 } },
      base: { ref: 'develop', repo: { id: 100 } },
      user: { login: 'contributor' },
    },
  };
}

test('main runs label mode when deploy-preview label is applied', () => {
  const dir = tempDir('main-label');
  const api = fakeApi({
    'GET pulls?state=all&head=owner/repo:owner-pr-7&per_page=20': [],
    'GET pulls/7/reviews?per_page=100': [{ state: 'APPROVED', commit_id: 'gggg7777', user: { login: 'maintainer' } }],
    'GET collaborators/maintainer/permission': { permission: 'write' },
    'GET pulls?state=all&head=owner/repo:owner-pr-7&per_page=20': [],
    'POST pulls': { number: 44, head: { ref: 'owner-pr-7' }, html_url: 'https://github.com/owner/repo/pull/44' },
    'GET issues/7/comments?per_page=100': [],
    'POST issues/7/comments': { id: 3 },
  });

  const code = executor.main({ env: { ...baseEnv(dir, labeledPayload()), GH_TOKEN: 'TEST_TOKEN' }, api, workdir: dir });

  assert.equal(code, 0);
  assert.ok(api.calls.some((call) => call.pathname === 'pulls' && call.options.method === 'POST'));
  assert.ok(api.calls.some((call) => call.pathname === 'issues/7/comments' && call.options.method === 'POST'));
});

test('main ignores label events for non-deploy-preview labels', () => {
  const dir = tempDir('main-label-ignore');
  const api = fakeApi({});

  const payload = labeledPayload({ label: 'documentation' });
  const code = executor.main({ env: baseEnv(dir, payload), api, workdir: dir });

  assert.equal(code, 0);
  assert.deepEqual(api.calls, []);
});

test('label mode still requires qualifying approval', () => {
  const dir = tempDir('main-label-no-approval');
  const api = fakeApi({
    'GET pulls?state=all&head=owner/repo:owner-pr-7&per_page=20': [],
    'GET pulls/7/reviews?per_page=100': [{ state: 'COMMENTED', commit_id: 'gggg7777', user: { login: 'maintainer' } }],
    'GET collaborators/maintainer/permission': { permission: 'write' },
  });

  const code = executor.main({ env: { ...baseEnv(dir, labeledPayload()), GH_TOKEN: 'TEST_TOKEN' }, api, workdir: dir });

  assert.equal(code, 0);
  assert.deepEqual(api.calls.filter((c) => c.pathname === 'pulls' && c.options.method === 'POST'), []);
});

test('runSetup writes the versioned run context and publishes scalar outputs', () => {
  const dir = tempDir('setup');
  const payload = {
    action: 'synchronize',
    pull_request: {
      number: 7,
      state: 'open',
      merged: false,
      head: { ref: 'feature/x', sha: 'gggg7777', repo: { id: 200 } },
      base: { ref: 'develop', repo: { id: 100 } },
      user: { login: 'contributor' },
    },
  };
  const outputsFile = path.join(dir, 'outputs.txt');
  fs.writeFileSync(outputsFile, '');
  const env = {
    ...baseEnv(dir, payload),
    GITHUB_OUTPUT: outputsFile,
  };

  const result = executor.runSetup({ env, workdir: dir });

  assert.equal(result.ok, true);
  assert.equal(result.mode, 'sync');
  assert.equal(result.pr.number, 7);

  const context = JSON.parse(fs.readFileSync(path.join(dir, 'context.json'), 'utf8'));
  assert.equal(context.version, 1);
  assert.equal(context.mode, 'sync');
  assert.equal(context.origin, 'owner/repo');
  assert.equal(context.cloneBranch, 'owner-pr-7');
  assert.equal(context.pr.number, 7);
  assert.equal(context.pr.baseRef, 'develop');
  assert.equal(context.pr.headRef, 'feature/x');
  assert.equal(context.pr.headSha, 'gggg7777');

  const outputs = fs.readFileSync(path.join(dir, 'outputs.txt'), 'utf8');
  assert.ok(outputs.includes('mode=sync'));
  assert.ok(outputs.includes('pr_number=7'));
  assert.ok(outputs.includes('base_ref=develop'));
  assert.ok(outputs.includes('head_ref=feature/x'));
  assert.ok(outputs.includes('head_sha=gggg7777'));
  assert.ok(outputs.includes('clone_branch=owner-pr-7'));
  assert.ok(!outputs.includes('GH_TOKEN'));
});

test('runSetup resolves a workflow_run review event', () => {
  const dir = tempDir('setup-review');
  const payload = {
    workflow_run: {
      id: 99,
      event: 'pull_request_review',
      conclusion: 'success',
      workflow_id: 5,
      head_sha: 'eeee5555',
      head_repository: { full_name: 'contributor/fork', id: 300 },
      head_branch: 'feature/x',
    },
  };
  const env = { ...baseEnv(dir, payload), GITHUB_OUTPUT: path.join(dir, 'outputs.txt') };
  const result = executor.runSetup({ env, workdir: dir });

  assert.equal(result.ok, true);
  assert.equal(result.mode, 'review');
  assert.equal(result.pr, null);
  const context = JSON.parse(fs.readFileSync(path.join(dir, 'context.json'), 'utf8'));
  assert.equal(context.mode, 'review');
  assert.equal(context.run.head_sha, 'eeee5555');
  assert.equal(context.run.head_repository.full_name, 'contributor/fork');
});

test('runSetup skips labels that are not deploy-preview', () => {
  const dir = tempDir('setup-label');
  const env = baseEnv(dir, labeledPayload({ label: 'documentation' }));
  const result = executor.runSetup({ env, workdir: dir });

  assert.equal(result.ok, false);
  assert.equal(result.skip, 'label-not-deploy-preview');
  assert.equal(fs.existsSync(path.join(dir, 'context.json')), false);
});

test('runSetup rejects unsupported events', () => {
  const dir = tempDir('setup-unsupported');
  const env = { ...baseEnv(dir, { ref: 'refs/heads/main' }), GITHUB_OUTPUT: path.join(dir, 'outputs.txt') };
  const result = executor.runSetup({ env, workdir: dir });

  assert.equal(result.ok, false);
  assert.equal(result.skip, 'unsupported-event');
});

const contextMod = require('./clone-fork-pr-run-context.cjs');

test('validateContext rejects an unknown schema version', () => {
  assert.throws(
    () => contextMod.validateContext({ version: 2, mode: 'sync', origin: 'owner/repo', pr: null, cloneBranch: null }),
    /unsupported schema version/,
  );
});

test('validateContext rejects an invalid mode', () => {
  assert.throws(
    () => contextMod.validateContext({ version: 1, mode: 'bogus', origin: 'owner/repo', pr: null, cloneBranch: null }),
    /invalid mode/,
  );
});

test('runCheckApproval approves a qualifying write-access approval', () => {
  const dir = tempDir('approve');
  const payload = {
    action: 'synchronize',
    pull_request: {
      number: 7,
      state: 'open',
      merged: false,
      head: { ref: 'feature/x', sha: 'gggg7777', repo: { id: 200 } },
      base: { ref: 'develop', repo: { id: 100 } },
      user: { login: 'contributor' },
    },
  };
  const env = { ...baseEnv(dir, payload), GH_TOKEN: 'x' };
  const pr = executor.normalizePr(payload.pull_request);
  const api = fakeApi({
    'GET pulls/7/reviews?per_page=100': [{ state: 'APPROVED', commit_id: 'gggg7777', user: { login: 'maintainer' } }],
    'GET collaborators/maintainer/permission': { permission: 'write' },
  });

  const result = executor.runCheckApproval({ env, api, context: { mode: 'sync' }, pr });

  assert.equal(result.ok, true);
  assert.equal(result.approved, true);
  assert.equal(result.sha, 'gggg7777');
  assert.equal(result.pr.number, 7);
});

test('runCheckApproval rejects a stale approval', () => {
  const dir = tempDir('approve-stale');
  const payload = {
    action: 'synchronize',
    pull_request: {
      number: 7,
      state: 'open',
      merged: false,
      head: { ref: 'feature/x', sha: 'gggg7777', repo: { id: 200 } },
      base: { ref: 'develop', repo: { id: 100 } },
      user: { login: 'contributor' },
    },
  };
  const env = { ...baseEnv(dir, payload), GH_TOKEN: 'x' };
  const pr = executor.normalizePr(payload.pull_request);
  const api = fakeApi({
    'GET pulls/7/reviews?per_page=100': [{ state: 'APPROVED', commit_id: 'old', user: { login: 'maintainer' } }],
    'GET collaborators/maintainer/permission': { permission: 'write' },
    'GET pulls?state=all&head=owner/repo:owner-pr-7&per_page=20': [],
  });

  const result = executor.runCheckApproval({ env, api, context: { mode: 'sync' }, pr });

  assert.equal(result.ok, true);
  assert.equal(result.approved, false);
  assert.equal(result.reason, 'stale-approval');
});

test('runCheckApproval fails on credential error', () => {
  const dir = tempDir('approve-cred');
  const payload = {
    action: 'synchronize',
    pull_request: {
      number: 7,
      state: 'open',
      merged: false,
      head: { ref: 'feature/x', sha: 'gggg7777', repo: { id: 200 } },
      base: { ref: 'develop', repo: { id: 100 } },
      user: { login: 'contributor' },
    },
  };
  const env = { ...baseEnv(dir, payload), GH_TOKEN: 'x' };
  const pr = executor.normalizePr(payload.pull_request);
  const run = {
    event: 'pull_request_review',
    conclusion: 'success',
    workflow_id: 5,
    head_sha: 'gggg7777',
    head_repository: { full_name: 'contributor/fork', id: 300 },
    head_branch: 'feature/x',
    id: 99,
  };
  const api = fakeApi({
    'GET pulls/7/reviews?per_page=100': [{ state: 'APPROVED', commit_id: 'gggg7777', user: { login: 'maintainer' } }],
    'GET collaborators/maintainer/permission': { permission: 'write' },
    'GET actions/workflows/fork_pr_review_signal.yaml': { id: 5 },
    'GET pulls?state=open&per_page=100': [
      { number: 7, state: 'open', head: { sha: 'gggg7777', repo: { id: 300, full_name: 'contributor/fork' }, ref: 'feature/x' }, base: { ref: 'develop', repo: { id: 100, full_name: 'owner/repo' } } },
    ],
    'GET issues/7/comments?per_page=100': [],
    'POST issues/7/comments': { id: 1 },
    'GET repos/owner/repo': () => {
      throw new Error('boom');
    },
  });

  const result = executor.runCheckApproval({ env, api, context: { mode: 'review', run }, pr });

  assert.equal(result.ok, false);
  assert.equal(result.fail, 'credential check failed');
});

test('runCheckSyncStatus reports synced when the base is an ancestor of the head', () => {
  const { root, origin, fork, number, baseRef } = setupRepos();
  const workdir = path.join(root, 'work');
  const env = { ...process.env, GH_TOKEN: 'x' };
  const head = git(fork, ['rev-parse', 'HEAD']).trim();
  const pr = { number, baseRef, headRef: 'feature/x', headSha: head, baseRepoId: 100, headRepoId: 200, authorLogin: 'contributor' };

  const result = executor.runCheckSyncStatus({ env, workdir, origin, pr });

  assert.equal(result.ok, true);
  assert.equal(result.data.status, 'synced');
  assert.equal(result.data.count, 0);
});

test('runCheckSyncStatus reuses an existing checkout origin', () => {
  const { origin, fork, number, baseRef } = setupRepos();
  const env = { ...process.env, GH_TOKEN: 'x' };
  const head = git(fork, ['rev-parse', 'HEAD']).trim();
  const pr = { number, baseRef, headRef: 'feature/x', headSha: head, baseRepoId: 100, headRepoId: 200, authorLogin: 'contributor' };

  const result = executor.runCheckSyncStatus({ env, workdir: fork, origin, pr });

  assert.equal(result.ok, true);
  assert.equal(result.data.status, 'synced');
  assert.equal(result.data.count, 0);
});

test('runCheckSyncStatus reports behind with the missing commit count', () => {
  const { root, origin, seed, fork, number, baseRef } = setupRepos();
  const workdir = path.join(root, 'work');
  const env = { ...process.env, GH_TOKEN: 'x' };
  commit(seed, 'upstream.md', 'upstream\n', 'upstream commit');
  git(seed, ['push', '-q', 'origin', baseRef]);
  const head = git(fork, ['rev-parse', 'HEAD']).trim();
  const pr = { number, baseRef, headRef: 'feature/x', headSha: head, baseRepoId: 100, headRepoId: 200, authorLogin: 'contributor' };

  const result = executor.runCheckSyncStatus({ env, workdir, origin, pr });

  assert.equal(result.ok, true);
  assert.equal(result.data.status, 'behind');
  assert.equal(result.data.count, 1);
});

test('runCheckSyncStatus reports conflict for diverged histories', () => {
  const { root, origin, seed, fork, number, baseRef } = setupRepos();
  const workdir = path.join(root, 'work');
  const env = { ...process.env, GH_TOKEN: 'x' };
  commit(seed, 'content.md', 'base changed upstream\n', 'upstream change');
  git(seed, ['push', '-q', 'origin', baseRef]);
  commit(fork, 'content.md', 'base\nfeature\nfork change\n', 'fork change');
  git(fork, ['push', '-q', 'origin', `HEAD:refs/pull/${number}/head`]);
  const head = git(fork, ['rev-parse', 'HEAD']).trim();
  const pr = { number, baseRef, headRef: 'feature/x', headSha: head, baseRepoId: 100, headRepoId: 200, authorLogin: 'contributor' };

  const result = executor.runCheckSyncStatus({ env, workdir, origin, pr });

  assert.equal(result.ok, true);
  assert.equal(result.data.status, 'conflict');
  assert.equal(result.data.count, 1);
});

test('runCheckSyncStatus does not move origin refs', () => {
  const { root, origin, fork, number, baseRef } = setupRepos();
  const workdir = path.join(root, 'work');
  const env = { ...process.env, GH_TOKEN: 'x' };
  const before = git(origin, ['rev-parse', 'HEAD']).trim();
  const head = git(fork, ['rev-parse', 'HEAD']).trim();
  const pr = { number, baseRef, headRef: 'feature/x', headSha: head, baseRepoId: 100, headRepoId: 200, authorLogin: 'contributor' };

  executor.runCheckSyncStatus({ env, workdir, origin, pr });

  assert.equal(git(origin, ['rev-parse', 'HEAD']).trim(), before);
});

test('runSyncBranch skips when sync status is conflict', () => {
  const dir = tempDir('sync-conflict');
  const env = { ...process.env, GH_TOKEN: 'x' };
  const pr = { number: 7, baseRef: 'develop', headRef: 'feature/x', headSha: 'hhhh', baseRepoId: 100, headRepoId: 200, authorLogin: 'contributor' };

  const result = executor.runSyncBranch({ env, workdir: dir, syncStatus: 'conflict', pr });

  assert.equal(result.ok, false);
  assert.equal(result.skip, 'conflict');
});

test('runSyncBranch skips git work under TEST_TOKEN', () => {
  const dir = tempDir('sync-test');
  const env = { ...process.env, GH_TOKEN: 'TEST_TOKEN' };
  const pr = { number: 7, baseRef: 'develop', headRef: 'feature/x', headSha: 'hhhh', baseRepoId: 100, headRepoId: 200, authorLogin: 'contributor' };

  const result = executor.runSyncBranch({ env, workdir: dir, context: {}, pr });

  assert.equal(result.ok, true);
  assert.equal(result.data.skipped, 'test');
});

test('runCreateClonePr opens a clone PR and comments once', () => {
  const dir = tempDir('create');
  const env = { ...baseEnv(dir, labeledPayload()), GH_TOKEN: 'x' };
  const pr = { number: 7, baseRef: 'develop', headRef: 'feature/x', headSha: 'gggg7777', baseRepoId: 100, headRepoId: 200, authorLogin: 'contributor' };
  const api = fakeApi({
    'GET pulls?state=all&head=owner/repo:owner-pr-7&per_page=20': [],
    'POST pulls': { number: 44, head: { ref: 'owner-pr-7' }, html_url: 'https://github.com/owner/repo/pull/44' },
    'GET issues/7/comments?per_page=100': [],
    'POST issues/7/comments': { id: 1 },
  });

  const result = executor.runCreateClonePr({ env, api, workdir: dir, pr });

  assert.equal(result.ok, true);
  assert.ok(api.calls.some((c) => c.pathname === 'pulls' && c.options.method === 'POST'));
  const comments = api.calls.filter((c) => c.pathname === 'issues/7/comments' && c.options.method === 'POST');
  assert.equal(comments.length, 1);
});

test('runCreateClonePr reuses an existing clone PR', () => {
  const dir = tempDir('create-reuse');
  const env = { ...baseEnv(dir, labeledPayload()), GH_TOKEN: 'x' };
  const pr = { number: 7, baseRef: 'develop', headRef: 'feature/x', headSha: 'gggg7777', baseRepoId: 100, headRepoId: 200, authorLogin: 'contributor' };
  const api = fakeApi({
    'GET pulls?state=all&head=owner/repo:owner-pr-7&per_page=20': [{ number: 43, head: { ref: 'owner-pr-7' } }],
  });

  const result = executor.runCreateClonePr({ env, api, workdir: dir, pr });

  assert.equal(result.ok, true);
  assert.equal(api.calls.filter((c) => c.pathname === 'pulls' && c.options.method === 'POST').length, 0);
  assert.equal(api.calls.filter((c) => c.pathname === 'issues/7/comments' && c.options.method === 'POST').length, 0);
});

test('runClosePr closes the original after a merged clone', () => {
  const dir = tempDir('close');
  const event = clonePrPayload();
  const env = { ...baseEnv(dir, event), GH_TOKEN: 'x' };
  const api = fakeApi({
    'GET issues/7/comments?per_page=100': [],
    'POST issues/7/comments': { id: 1 },
    'PATCH pulls/7': { state: 'closed' },
  });

  const result = executor.runClosePr({ env, api, event });

  assert.equal(result.ok, true);
  const patch = api.calls.find((c) => c.pathname === 'pulls/7' && c.options.method === 'PATCH');
  assert.equal(patch.options.fields.state, 'closed');
  assert.ok(api.calls.some((c) => c.pathname === 'issues/7/comments' && c.options.method === 'POST'));
});

test('runClosePr skips an unmerged close', () => {
  const dir = tempDir('close-unmerged');
  const event = clonePrPayload({ merged: false });
  const env = { ...baseEnv(dir, event), GH_TOKEN: 'x' };
  const api = fakeApi({});

  const result = executor.runClosePr({ env, api, event });

  assert.equal(result.ok, false);
  assert.equal(result.skip, 'not-a-merged-clone');
  assert.equal(api.calls.length, 0);
});
