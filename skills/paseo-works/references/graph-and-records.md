# Structuring Cards, Items, and lineage

Users read **Canvas** at the Card level for clean experiment groupings,
conclusions, and lineage, and open a Card's **Items** when they need the full
execution ledger (individual sweep runs, retries, preemption resumes, or dev
tasks).

## Shape the Canvas graph

```text
WRONG: Flat dump (unrelated rounds crammed into one Card)
[Exp: All Training]
  ├── Attempt: baseline
  ├── Attempt: lr=3e-5
  ├── Attempt: wider MLP + lr=3e-5
  └── Attempt: new loss + wider MLP   <-- Canvas loses stages & lineage

WRONG: Card explosion (new Card for every retry or sweep point)
[Exp: LR 1e-5]  [Exp: LR 3e-5]  [Exp: LR 3e-5 OOM fix]  [Exp: LR 3e-5 resume]
                                      <-- Canvas crowded with noise; hard to compare

RIGHT: Clean groups on Canvas + complete execution ledger in Items
[Exp: Baseline]
  ├── Attempt #1: initial run (OOM at step 120)
  └── Attempt #2: grad_accum=2 (val_loss 1.42)
        │
        └──(basedOn)──> [Exp: LR Sweep]  (Card viewer compares clean runs)
                          ├── Attempt #1: lr=1e-5 (val_loss 1.39)
                          ├── Attempt #2: lr=3e-5 (preempted at step 1200)
                          ├── Attempt #3: lr=3e-5 resume (val_loss 1.31)
                          └── Attempt #4: lr=1e-4 (diverged)
                                │
                                └──(basedOn)──> [Exp: Wider MLP]  (builds on lr=3e-5)
                                                  └── Attempt #1: hidden 2048 (val_loss 1.19)

RIGHT: Cross-type lineage (Report -> Implementation)
[Topic: Eval bottleneck report]  (Items: v1 profile, v2 post-fix check)
  └──(basedOn)──> [Topic: Batch loader rewrite]  (Issues: #1 fix stalls, #2 tests)
```

## Decision rules

### Reuse the Card vs. branch a new Card (`basedOn`)

| Situation                                                                        | Action                                                                                      |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Running another point in the same sweep or ablation group                        | **Reuse the Card** (new `attempt`)                                                          |
| Retrying after a bug/OOM or resuming a preempted job                             | **Reuse the Card** (new `attempt`)                                                          |
| Revising an existing report or adding a fix to the same module/feature           | **Reuse the Card**                                                                          |
| Moving to the next experimental round or distinct architectural/method direction | **New Card** (`experiment`) with `basedOn` = prior Card; note the winning setting in `body` |
| Comparing two major standalone tracks that will each evolve over multiple rounds | **Separate Cards** sharing `basedOn` = common baseline                                      |
| Starting software implementation derived from a research report                  | **New Card** (`topic`) with `basedOn` = report Card                                         |

Multiple Cards can share a `goal` and depend on each other. Pick the label
(`experiment` or `topic`) users recognize on Canvas.

### Experiment `attempt` vs. software `issue`

- **`attempt` (one execution):** Create a new `attempt` for every concrete run
  launched under the Card—whether a new sweep configuration, a bug-fix retry,
  or a preemption resume (even if it continues the same W&B run). Earlier
  inputs, commits, timestamps, and failure outcomes stay intact for audit and
  resume, while the Card-level viewer filters out noisy retries.
- **`issue` (one deliverable):** Keep diagnosis, edits, build fixes, tests, and
  integration inside one `issue` while the intended outcome stays the same. Do
  not add an `attempt` layer beneath an `issue`. Create a second `issue` only
  when a distinct dev variant needs its own retained result or comparison.

## Writing readable titles, bodies, and results

Write enough to understand the conclusion or resume work—never copy raw chat
logs or full plans, and never add extra probes or runs solely to fill records.

- **Card title:** Short and scannable; name the group, decision, or module.
  - Good: `LR Sweep`, `Wider MLP`, `CSV export module`, `Q4 latency report`
  - Weak: `Experiments trying a few different learning rates after baseline`
- **Card body (2–4 sentences):** State the question or scope, what varies, and
  the base commit/setting inherited from `basedOn`.
  - Example:
    > Sweep LR (`1e-5`, `3e-5`, `1e-4`) on top of Baseline (`abc1234`) to fix
    > the step-800 loss spike. Only `lr` in `configs/train.yaml` changes;
    > dataset and schedule stay fixed.
- **Item title:** Put the varying setting first, and mark retries/resumes
  plainly so the Item ledger is easy to scan.
  - Examples: `lr=3e-5`, `lr=3e-5 (resume #2)`, `Preserve Unicode in CSV`
- **Card & Item `result.text` (1–3 sentences):** State the concrete outcome and
  what it means for the next step.
  - Card result: `lr=3e-5 reached 1.31 val loss (vs. 1.42 baseline) with stable training; 1e-4 diverged. Next round builds on lr=3e-5.`
  - Item result (completed): `Finished 5k steps on commit def5678 (job 48219); val loss 1.31, no spikes.`
  - Item result (preempted/failed): `Preempted at step 1200 (ckpt saved at outputs/lr3e-5/ckpt-1200). Resumed in attempt #3.`
- **`result.completed`:** Set `true` once an execution or task has ended,
  including failed, preempted, or abandoned attempts. Ending an Item does not
  archive it or complete its parent Card. Omit `result` when a record does not
  need a completion state—never attach it just for checkboxes.
- **Structured metadata (`config`):** Put job IDs, output paths, W&B run IDs,
  branch/commit refs, and hyperparameters in `config`. Updating `config`
  replaces the entire object, so read it first before changing a single key.
- **Timestamps:** Supply explicit `startedAt`/`endedAt` when recording
  historical executions.

## Linking `sessions`

- Automatic `touches` record which agents edited a record (`linkCaller`
  defaults to `true`).
- Explicit `sessions` marks conversations worth returning to later. A record
  can have zero, one, or several linked sessions.
- Reuse an existing familiar session when appropriate and authorized; a session
  link never authorizes spawning agents, delegating work, or interrupting
  another session.
