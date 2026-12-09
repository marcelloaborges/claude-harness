#!/usr/bin/env node
/**
 * Session-lifecycle pair gate for ad:hooks. Wired as a Claude Code
 * `PostToolUse` hook on the tools that change files (Edit, Write,
 * NotebookEdit) and on the shells (Bash, PowerShell), since a shell can write
 * files too.
 *
 * While `/ad:pair` is on (a state file in the git directory, owned by
 * `skills/pair/scripts/pair-state.mjs`), the unstaged diff is the work the
 * owner has not yet reviewed. When that diff passes the step limit, the gate
 * tells the model to stop growing the step and show it to the owner. Like the
 * artifact gate it reports by exit 2 with the text on stderr, which Claude
 * Code shows to the model after the tool already ran: feedback, not
 * enforcement.
 *
 * It warns once per diff: a read-only command over an unchanged diff stays
 * silent, and any write that changes a path's line count, or adds or removes
 * a path, warns again. Back under the limit, the warning resets.
 *
 * It measures after the tool ran, so it cannot stop a single oversized edit;
 * the skill tells the model to size each edit within the limit beforehand.
 *
 * The measurement lives in `skills/pair/scripts/pair-state.mjs`, loaded with
 * a guarded dynamic import so a missing or broken module fails open.
 *
 * Contract:
 *   - Pairing off (no state file), no repository, empty or malformed stdin:
 *     silent, exit 0. Git is spawned only when pairing is on.
 *   - Within the limit: silent, exit 0.
 *   - Over the limit, diff changed since the last warning: exit 2, stderr.
 *   - A git failure, or a failure to load pair-state.mjs, fails open:
 *     silent, exit 0.
 *   - `AD_PAIR_GATE=0` silences the gate.
 *
 * Zero dependencies, Node-only.
 *
 * Manual smoke-test (stdin must be piped, or `readFileSync(0)` waits on a TTY):
 *   echo '{"cwd":"."}' | node pair-gate.mjs
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Kill switch: `AD_PAIR_GATE=0` (or `false`/`off`) silences the gate.
 * Any other value, including unset, keeps it on.
 */
export function isEnabled(env) {
  const raw = String(env.AD_PAIR_GATE ?? '')
    .trim()
    .toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'off');
}

/** The parsed event, or null for anything that is not a JSON object. */
export function parseEvent(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    const event = JSON.parse(text);
    return event !== null && typeof event === 'object' && !Array.isArray(event) ? event : null;
  } catch {
    return null;
  }
}

export function warning(size, limitText) {
  return [
    `ad:pair step limit passed: the unreviewed diff is ${size.lines} lines in ${size.files} file(s) (${limitText}).`,
    'Stop adding to this step. Show the owner what exists now and wait for their review; if the step cannot be reviewed as it stands, say so and propose how to split it.',
    "Never stage files yourself to get under the limit: only the owner's approval stages a step (pair-state.mjs approve).",
  ].join('\n');
}

/**
 * Decide for one event. Returns the warning text, or null for silence;
 * updates the state's `lastWarned` fingerprint as a side effect.
 */
export async function check(event) {
  const { budgetOf, describeBudget, findRepo, fingerprintOf, isOver, measure, readState, updateState } = await import(
    '../../pair/scripts/pair-state.mjs'
  );
  const cwd = typeof event.cwd === 'string' && event.cwd ? event.cwd : process.cwd();
  const repo = findRepo(cwd);
  if (!repo) return null;
  const state = readState(repo);
  if (!state) return null;
  let size;
  try {
    size = measure(repo.root);
  } catch {
    return null;
  }
  const budget = budgetOf(state);
  if (!isOver(size, budget)) {
    if (state.lastWarned) updateState(repo, { lastWarned: null });
    return null;
  }
  const fingerprint = fingerprintOf(size);
  if (state.lastWarned === fingerprint) return null;
  updateState(repo, { lastWarned: fingerprint });
  return warning(size, describeBudget(budget));
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

async function main() {
  if (!isEnabled(process.env)) return;
  const event = parseEvent(readStdin());
  if (!event) return;
  let text = null;
  try {
    text = await check(event);
  } catch {
    return;
  }
  if (!text) return;
  process.stderr.write(`${text}\n`);
  process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {});
}
