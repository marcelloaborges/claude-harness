---
name: pair
description: 'Pair-program in baby steps: announce each small step in a line or two, build it, stop for the owner to review, stage it on approval. Use on "pair with me", "baby steps", "small steps", "let me review as you go".'
summary: Pair-programming mode for work the owner cannot fully spec up front. Short rolling plan, one concern per step (about 40 lines, 3 files or fewer), a two-line announcement before each step, a stop for review after it, approval stages the step. A PostToolUse gate warns when the unreviewed diff passes the limit. Wraps `ad:tdd`; closes through `ad:review` and `ad:commit`.
allowed-tools: Read, Write, Edit, Glob, Grep, Bash
---

# /ad:pair

Process scaffold for building with the owner in the loop. The agent works in steps small enough to review in a minute: it says what it is about to do and why, does only that, and stops for review. The owner's reaction to real code supplies the detail a plan could not, so the spec grows step by step instead of being written up front.

One invariant holds while pairing is on: **the unstaged diff is exactly what the owner has not reviewed yet.** The owner's approval stages a step; nothing else stages anything. The `pair-gate` hook measures the unstaged diff after every edit and shell command, and tells the agent when a step passes the limit.

## Not for

- A routine, well-specified change the owner wants done in one go → just do it, or `/ad:tdd`.
- The ask is too fuzzy to name a first step → `/ad:grill-me` first. Pairing needs a direction, not a full spec.
- "This is broken" → `/ad:diagnose`; pair on the fix once the cause is known.
- Not a git repository → step tracking depends on git staging.

## When to start

- **Normal moment:** the direction is agreed and no file has been edited yet: a plan was approved (plan mode, `/ad:task`, the behavior list of `/ad:tdd` Step 1) and the owner wants to see the work as it grows.
- **As a brake:** mid-task, when a diff is growing and the owner says "let's pair from here". The work already done becomes the first review (Step 1).

## Step 1 — Turn it on

1. Run `node "${CLAUDE_PLUGIN_ROOT}/skills/pair/scripts/pair-state.mjs" start`. The default step limit is 40 changed lines and 3 files, tests included; the owner may choose others (`start --lines 60 --files 4`).
2. If the script reports changes that predate pairing, do not start step 1 on top of them. Normal moment: ask whether they count as approved (`approve`) or should be set aside (the owner stashes or commits them). Brake: present them as step 0 through Step 4, splitting the review by file when they are over the limit.
3. Read `CONTEXT.md` if it exists; name steps in its terms.

## Step 2 — Short plan

Show the next 3 to 5 steps, one line each, and at most one line for where the work heads after them. Do not detail later steps: each review can change them. Ask the owner to confirm the plan once; after that, announcements do not wait for approval, because the review after each step is the gate.

```
Plan:
1. Add retryCount to JobConfig and read it in the loader
2. Retry failed jobs up to retryCount in the scheduler
3. Log each retry with its attempt number
Later: backoff between retries, if you want it.
```

Re-plan after any review that changes the direction, and show the new list.

## Step 3 — Announce, then build one step

Before the first edit of a step, at most three lines:

```
Step 2 — Retry failed jobs up to retryCount in the scheduler
Why: the loader now provides the limit; retrying is what the task asks for
Touches: src/scheduler.ts, test/scheduler.test.ts
```

"Why" is one short clause tying the step to the goal, not an essay. Give more only when asked.

A step is:

- **One concern.** One behavior, one refactor, or one rename. Never a refactor mixed with a behavior change.
- **Within the limit.** Size the step before starting. If it will not fit, split it and announce the first part.
- **One TDD cycle where tests exist.** Red, green, optional refactor, as in `/ad:tdd`. TDD decides what a step contains; pairing decides when to stop.
- **Only itself.** A refactor spotted, an edge case, a nearby bug: one line on the **parking lot**, never in the diff.

The gate measures after each tool call, so it cannot stop one oversized edit: never write more than the limit in a single edit; a large new file is built across steps.

Everything unstaged and every untracked, non-ignored file counts toward the limit, including records other skills write mid-step (a handoff, a research record). Keep such files out of a pairing step, or tell the owner they are part of it.

When the gate reports the limit passed, stop editing. Show what exists; if it cannot be reviewed as it stands, say so and propose the split. Never stage files to get under the limit.

## Step 4 — Show and stop

```
Step 2 done — the scheduler retries failed jobs up to retryCount
Diff: src/scheduler.ts +18 −3, test/scheduler.test.ts +22 (git diff shows this step only)
Key change: <the hunk that matters most, or one line on it>
Checked: 14 tests pass   (or: not checked, because …)
Parked: backoff between retries
→ ok · change … · rethink · go N · stop
```

Show the real hunk, not a paraphrase of it. Then end the turn. One step per turn: never start the next step before the owner answers.

## Step 5 — Act on the review

| Owner says | Do |
| --- | --- |
| **ok**, in any words | `pair-state.mjs approve` stages everything unreviewed, which is this step by the invariant. Announce the next one (Step 3). |
| **change …** | Revise inside the same step and show it again (Step 4). |
| **rethink** | The direction is wrong. Propose to discard the step's unstaged changes, naming the files, and do it only on the owner's yes: `git restore` and deleting new files cannot be undone. Then re-plan (Step 2). |
| **go N** | `pair-state.mjs go N`. Run N steps, announcing each, without stopping; then one review of the combined diff, listing the steps. The gate's limit scales to N steps. |
| **stop** | Close (Step 6). |

When a review adds to the spec ("it should also skip paused jobs"), restate it in one line, update the plan, and when a task file exists, log it in the task's `Notes`.

## Step 6 — Close

When the plan is done or the owner says stop:

1. `pair-state.mjs stop`. It reports what is staged (approved) and what is left unstaged (not approved).
2. Show the parking lot; the owner decides what becomes the next step, a `/ad:task`, or nothing.
3. Each step was reviewed, the whole was not: offer `/ad:review` on the staged change.
4. Commit the staged work with `/ad:commit`, which drafts the message and commits once the owner confirms. Approved steps stay staged, not committed, until this point.

## Rules

- **Only the owner approves.** Never run `approve`, `git add` or `git commit` without the owner's yes in the current turn. Staging by the agent hides work from review.
- **Brief by default.** Announcements are three lines at most; the show-and-stop message fits on one screen.
- **Short owner replies are not new tasks.** During pairing, an "ok" or "change X" continues the session: no fresh summary or roadmap; the Step 2 plan is the roadmap.
- **Do not leave pairing on silently.** If the conversation turns to something else, ask whether to stop. `pair-state.mjs status` shows the state.
- The gate is off with `AD_PAIR_GATE=0`.

## Output contract

No file written by the skill. While pairing is on, its state lives in `<git dir>/ad-pair.json`, outside the working tree. Conversation shape:

1. Short plan (Step 2), confirmed once.
2. Per step: announcement, the edit, the show-and-stop message, the owner's answer.
3. Approved steps staged in the index; unapproved work unstaged.
4. At close: staged summary, parking lot, offer of review and commit.

## Next

- After close: `/ad:review` on the staged change, then `/ad:commit`.
- Parked items worth keeping: `/ad:task`.
- A review shows the direction itself is unclear: `/ad:grill-me`, then resume pairing.
- A step fails in unexpected ways: `/ad:diagnose`.
