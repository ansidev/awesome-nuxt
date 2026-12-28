'use strict';

/**
 * Versioned run-context contract for the six-job clone workflow.
 *
 * `setup` writes `context.json` once and uploads it as a workflow artifact; every later job
 * downloads and reads it. The file carries run identifiers only — never secrets — so a forged or
 * stale artifact can never authorize a secret-bearing clone. Approval is always re-read from the
 * API inside `check_approval`.
 *
 * Schema v1:
 *   {
 *     "version": 1,                          // CONTEXT_SCHEMA_VERSION
 *     "mode": "review" | "sync" | "label" | "closed",
 *     "pr": {
 *       "number": number,                    // original pull request number
 *       "baseRef": string,                   // e.g. "develop" / "main"
 *       "headRef": string | null,            // fork head branch
 *       "headSha": string | null,            // fork head commit
 *       "baseRepoId": number | null,
 *       "headRepoId": number | null,
 *       "authorLogin": string | null
 *     },
 *     "origin": "owner/repo",                // base repository
 *     "cloneBranch": "owner-pr-<n>" | null,
 *     "createdAt": ISO-8601 string
 *   }
 *
 * A downstream job MUST treat `context.version !== CONTEXT_SCHEMA_VERSION` as a hard failure and
 * never guess at a schema it does not understand.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CONTEXT_SCHEMA_VERSION = 1;
const CONTEXT_FILE_NAME = 'context.json';

/** @typedef {{version: number, mode: string, pr: object|null, origin: string|null, cloneBranch: string|null, createdAt: string}} RunContext */

/** Token-shaped prefixes that must never be written to the artifact or job outputs. */
const SECRET_PREFIXES = ['ghp_', 'gho_', 'ghu_', 'ghs_', 'github_pat_'];

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function looksLikeSecret(value) {
  if (typeof value !== 'string') return false;
  if (value.length > 1000) return true;
  return SECRET_PREFIXES.some((prefix) => value.startsWith(prefix));
}

/**
 * @param {object} context
 * @returns {void}
 * @throws {Error} when the context contains a secret-bearing value
 */
function assertNoSecrets(context) {
  const walk = (node) => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node === 'object') { Object.values(node).forEach(walk); return; }
    if (looksLikeSecret(node)) {
      throw new Error('run-context: refusing to persist a secret-bearing value');
    }
  };
  walk(context);
}

/**
 * Build a v1 run context from resolved identifiers.
 * @param {{mode: string, origin: string|null, pr: object|null, cloneBranch: string|null, run?: object|null, event?: object|null}} options
 * @returns {RunContext}
 */
function buildContext({ mode, origin, pr, cloneBranch, run = null, event = null }) {
  const context = {
    version: CONTEXT_SCHEMA_VERSION,
    mode,
    origin,
    ...(event ? { event } : {}),
    pr: pr
      ? {
          number: pr.number,
          baseRef: pr.baseRef ?? null,
          headRef: pr.headRef ?? null,
          headSha: pr.headSha ?? null,
          baseRepoId: pr.baseRepoId ?? null,
          headRepoId: pr.headRepoId ?? null,
          authorLogin: pr.authorLogin ?? null,
        }
      : null,
    cloneBranch,
    createdAt: new Date().toISOString(),
    ...(run ? { run } : {}),
  };
  assertNoSecrets(context);
  return context;
}

/**
 * Validate an in-memory context against the current schema version.
 * @param {unknown} context
 * @returns {RunContext}
 * @throws {Error} with message describing the first problem found
 */
function validateContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    throw new Error('run-context: context is not an object');
  }
  if (context.version !== CONTEXT_SCHEMA_VERSION) {
    throw new Error(`run-context: unsupported schema version ${context.version}; expected ${CONTEXT_SCHEMA_VERSION}`);
  }
  const validModes = ['review', 'sync', 'label', 'closed'];
  if (!validModes.includes(context.mode)) {
    throw new Error(`run-context: invalid mode ${JSON.stringify(context.mode)}`);
  }
  if (context.origin !== null && typeof context.origin !== 'string') {
    throw new Error('run-context: origin must be a string or null');
  }
  if (context.cloneBranch !== null && typeof context.cloneBranch !== 'string') {
    throw new Error('run-context: cloneBranch must be a string or null');
  }
  if (context.pr !== null) {
    const pr = context.pr;
    if (typeof pr.number !== 'number' || !Number.isInteger(pr.number)) {
      throw new Error('run-context: pr.number must be an integer');
    }
    for (const field of ['baseRef', 'headRef', 'headSha', 'baseRepoId', 'headRepoId', 'authorLogin']) {
      if (pr[field] !== null && typeof pr[field] !== 'string' && typeof pr[field] !== 'number') {
        throw new Error(`run-context: pr.${field} must be a string, number, or null`);
      }
    }
  }
  assertNoSecrets(context);
  return context;
}

/**
 * Read and validate `context.json` from a directory.
 * @param {{workdir?: string}} options
 * @returns {RunContext}
 * @throws {Error} when the file is missing, unparseable, or version-mismatched
 */
function readContext({ workdir = process.cwd() } = {}) {
  const file = path.join(workdir, CONTEXT_FILE_NAME);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`run-context: ${file} not found (did setup run first?)`);
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`run-context: ${file} is not valid JSON: ${error.message}`);
  }
  return validateContext(parsed);
}

/**
 * Write a validated context as `context.json` into a directory.
 * @param {RunContext} context
 * @param {{workdir?: string}} options
 * @returns {string} absolute path of the written file
 */
function writeContext(context, { workdir = process.cwd() } = {}) {
  validateContext(context);
  fs.mkdirSync(workdir, { recursive: true });
  const file = path.join(workdir, CONTEXT_FILE_NAME);
  fs.writeFileSync(file, JSON.stringify(context, null, 2) + '\n', 'utf8');
  return path.resolve(workdir, CONTEXT_FILE_NAME);
}

/**
 * Publish scalar context identifiers as GitHub Actions job outputs.
 * Skips `undefined` values; never writes secret-bearing values.
 * @param {RunContext} context
 * @param {{env?: NodeJS.ProcessEnv}} options
 * @returns {void}
 */
function publishOutputs(context, { env = process.env } = {}) {
  const outputFile = env.GITHUB_OUTPUT;
  if (!outputFile) return; // not running inside Actions; outputs are a no-op locally

  const values = {
    mode: context.mode,
    pr_number: context.pr ? context.pr.number : undefined,
    base_ref: context.pr ? context.pr.baseRef : undefined,
    head_ref: context.pr ? context.pr.headRef : undefined,
    head_sha: context.pr ? context.pr.headSha : undefined,
    base_repo_id: context.pr ? context.pr.baseRepoId : undefined,
    head_repo_id: context.pr ? context.pr.headRepoId : undefined,
    author_login: context.pr ? context.pr.authorLogin : undefined,
    origin: context.origin,
    clone_branch: context.cloneBranch,
  };

  const lines = [];
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === null) continue;
    if (looksLikeSecret(value)) continue;
    lines.push(`${key}=${value}\n`);
  }
  if (lines.length) {
    fs.appendFileSync(outputFile, lines.join(''), 'utf8');
  }
}

module.exports = {
  CONTEXT_SCHEMA_VERSION,
  CONTEXT_FILE_NAME,
  buildContext,
  validateContext,
  readContext,
  writeContext,
  publishOutputs,
};
