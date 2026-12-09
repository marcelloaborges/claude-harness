#!/usr/bin/env node
/**
 * ad:pair session state and step measurement.
 *
 * Pairing keeps one invariant: the unstaged diff (tracked changes plus
 * untracked, non-ignored files) is exactly the work the owner has not yet
 * reviewed. Approving a step stages it. This script owns the on/off state, the
 * step limit and the measurement; the `pair-gate.mjs` PostToolUse hook imports
 * it to warn the model when the unreviewed diff passes the limit.
 *
 * State lives in `<git dir>/ad-pair.json`: per worktree, never in the working
 * tree, never committed. No state file means pairing is off.
 *
 * Usage (run from anywhere inside the repository):
 *   node pair-state.mjs start [--lines 40] [--files 3]   turn pairing on
 *   node pair-state.mjs status                           limit and unreviewed size
 *   node pair-state.mjs go <n>                           owner allows n steps before the next review
 *   node pair-state.mjs approve                          owner approved: stage the step
 *   node pair-state.mjs stop                             turn pairing off
 *
 * Exit codes: 0 done; 1 not a git repository, pairing off, or a git failure;
 * 2 bad arguments.
 *
 * Zero dependencies, Node-only.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const STATE_FILE = 'ad-pair.json';
export const DEFAULT_LIMITS = Object.freeze({ lines: 40, files: 3 });
const MAX_UNTRACKED_BYTES = 1_000_000;

/**
 * The repository containing `cwd`: its worktree root and git directory, or
 * null. Walks up for `.git` without spawning git, so callers that only need to
 * know whether pairing is on stay cheap. A `.git` file (worktree, submodule)
 * is followed through its `gitdir:` line.
 */
export function findRepo(cwd) {
  try {
    let dir = resolve(cwd);
    for (;;) {
      const dotGit = join(dir, '.git');
      if (existsSync(dotGit)) {
        if (statSync(dotGit).isDirectory()) return { root: dir, gitDir: dotGit };
        const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
        if (!match) return null;
        const gitDir = match[1].trim();
        return { root: dir, gitDir: isAbsolute(gitDir) ? gitDir : resolve(dir, gitDir) };
      }
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    return null;
  }
}

export function statePath(repo) {
  return join(repo.gitDir, STATE_FILE);
}

/** The pairing state, or null when pairing is off or the file is unreadable. */
export function readState(repo) {
  try {
    const state = JSON.parse(readFileSync(statePath(repo), 'utf8'));
    return state !== null && typeof state === 'object' && !Array.isArray(state) ? state : null;
  } catch {
    return null;
  }
}

/**
 * Write the state atomically (temp file, then rename), so a hook running in
 * parallel never reads a half-written file.
 */
export function writeState(repo, state) {
  const path = statePath(repo);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temp, path);
}

/**
 * Re-read the state and merge `patch` into it, so a writer holding an older
 * snapshot (the gate) cannot revert a concurrent `go` or `approve`. No-op when
 * pairing was turned off meanwhile.
 */
export function updateState(repo, patch) {
  const current = readState(repo);
  if (current) writeState(repo, { ...current, ...patch });
}

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Lines in a file, 0 for binary or unreadable; counts at most the first MB. */
export function countLines(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(Math.min(statSync(path).size, MAX_UNTRACKED_BYTES));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, read);
    if (bytes.subarray(0, 8000).includes(0)) return 0;
    let lines = 0;
    for (const byte of bytes) if (byte === 10) lines += 1;
    if (read > 0 && bytes[read - 1] !== 10) lines += 1;
    return lines;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Parse `git diff --numstat -z --no-renames` output into
 * `{ path, lines }` records; binary files count as 0 lines.
 */
export function parseNumstat(text) {
  const records = [];
  for (const record of String(text).split('\0')) {
    if (!record) continue;
    const [added, deleted, ...rest] = record.split('\t');
    const count = (value) => (value === '-' ? 0 : Number(value) || 0);
    records.push({ path: rest.join('\t'), lines: count(added) + count(deleted) });
  }
  return records;
}

/**
 * The unreviewed diff: unstaged changes to tracked files plus untracked,
 * non-ignored files. Throws when git fails.
 */
export function measure(root) {
  const paths = parseNumstat(git(root, ['diff', '--numstat', '-z', '--no-renames']));
  for (const path of git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0')) {
    if (path) paths.push({ path, lines: countLines(join(root, path)), untracked: true });
  }
  return { files: paths.length, lines: paths.reduce((sum, entry) => sum + entry.lines, 0), paths };
}

/** The limit for the current review: per-step limits times the steps allowed. */
export function budgetOf(state) {
  const limits = { ...DEFAULT_LIMITS, ...(state?.limits ?? {}) };
  const allowance = Number.isInteger(state?.allowance) && state.allowance > 0 ? state.allowance : 1;
  return { lines: limits.lines * allowance, files: limits.files * allowance, allowance };
}

/** Identity of an unreviewed diff: every path with its line count, hashed. */
export function fingerprintOf(size) {
  const listing = size.paths.map((entry) => `${entry.path}\t${entry.lines}`).join('\n');
  return createHash('sha1').update(listing).digest('hex').slice(0, 16);
}

export function isOver(size, budget) {
  return size.lines > budget.lines || size.files > budget.files;
}

export function describeBudget(budget) {
  const steps = budget.allowance > 1 ? ` for the ${budget.allowance} steps the owner allowed` : ' for this step';
  return `limit ${budget.lines} lines / ${budget.files} files${steps}`;
}

function describeSize(size) {
  const list = size.paths.map((entry) => `  ${entry.path}  ${entry.lines} line(s)${entry.untracked ? ' (new)' : ''}`);
  return [`unreviewed: ${size.lines} lines in ${size.files} file(s)`, ...list].join('\n');
}

function parseLimits(args) {
  const limits = { ...DEFAULT_LIMITS };
  for (let i = 0; i < args.length; i += 2) {
    const key = { '--lines': 'lines', '--files': 'files' }[args[i]];
    const value = Number(args[i + 1]);
    if (!key || !Number.isInteger(value) || value < 1) return null;
    limits[key] = value;
  }
  return limits;
}

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exitCode = code;
}

export function run(argv, cwd = process.cwd()) {
  const [command, ...args] = argv;
  const repo = findRepo(cwd);
  if (!repo) return fail('pair: not inside a git repository; /ad:pair tracks reviewed steps with git staging.');
  const state = readState(repo);

  if (command === 'start') {
    const limits = parseLimits(args);
    if (!limits) return fail('pair: usage: start [--lines <n>] [--files <n>]', 2);
    const size = measure(repo.root);
    writeState(repo, { version: 1, startedAt: new Date().toISOString(), limits, allowance: 1, step: 1, lastWarned: null });
    const lines = [`pair: ${state ? 'restarted' : 'on'} · step limit ${limits.lines} lines / ${limits.files} files`];
    if (size.files > 0) {
      lines.push(
        describeSize(size),
        'These changes predate pairing. Ask the owner whether they count as approved (run approve) or should be set aside (the owner stashes or commits them) before step 1.'
      );
    }
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }

  if (!state) return fail('pair: pairing is off; run start first.');

  if (command === 'status') {
    const size = measure(repo.root);
    const budget = budgetOf(state);
    const verdict = isOver(size, budget) ? 'OVER the limit' : 'within the limit';
    process.stdout.write(`pair: on · step ${state.step ?? 1} · ${describeBudget(budget)}\n${describeSize(size)}\n(${verdict})\n`);
    return;
  }

  if (command === 'go') {
    const steps = Number(args[0]);
    if (!Number.isInteger(steps) || steps < 1) return fail('pair: usage: go <n>  (n >= 1)', 2);
    writeState(repo, { ...state, allowance: steps, lastWarned: null });
    process.stdout.write(`pair: ${steps} step(s) before the next review · ${describeBudget(budgetOf({ ...state, allowance: steps }))}\n`);
    return;
  }

  if (command === 'approve') {
    const size = measure(repo.root);
    if (size.files === 0) {
      updateState(repo, { allowance: 1, lastWarned: null });
      process.stdout.write('pair: nothing unreviewed to approve.\n');
      return;
    }
    git(repo.root, ['add', '-A', '--', '.']);
    const budget = budgetOf(state);
    const step = (state.step ?? 1) + budget.allowance;
    writeState(repo, { ...state, step, allowance: 1, lastWarned: null });
    process.stdout.write(`pair: approved and staged ${size.lines} lines in ${size.files} file(s) · next is step ${step}\n`);
    return;
  }

  if (command === 'stop') {
    rmSync(statePath(repo), { force: true });
    const staged = git(repo.root, ['diff', '--cached', '--stat']).trimEnd();
    const size = measure(repo.root);
    const lines = ['pair: off'];
    lines.push(staged ? `approved (staged), ready for /ad:commit:\n${staged}` : 'nothing staged.');
    if (size.files > 0) lines.push(`not approved, left unstaged: ${size.lines} lines in ${size.files} file(s)`);
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }

  return fail('pair: usage: start [--lines n] [--files n] | status | go <n> | approve | stop', 2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    fail(`pair: git failed: ${String(error?.stderr || error?.message || error).trim()}`);
  }
}
