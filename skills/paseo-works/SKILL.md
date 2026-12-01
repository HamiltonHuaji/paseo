---
name: paseo-works
description: >-
  Track work, link sessions, and organize outputs in Paseo proactively across
  both short single-session tasks and long multi-session runs. Trigger when
  developing or maintaining software, running training or evaluations,
  processing data, producing reports/charts/pages/assets, organizing collected
  or analyzed materials for user reference (even one-off deliveries or
  user-specified paths), or finding and continuing prior work. Do not trigger
  for pure Q&A, advice, chat-based drafting, or routine file edits that do not
  produce a tracked deliverable.
---

# Paseo works

Keep work, execution history, and curated results findable from Paseo without
making the user maintain tickets or remember file paths.

Paseo organizes work into two levels:

- **Card** (`experiment` or `topic`): the unit the user reads on Canvas—a
  coherent experiment group or round (e.g., a baseline, an LR sweep, a model
  variant), a software module, or a deliverable report. Link derived Cards with
  `basedOn`.
- **Item** (`attempt` or `issue`): the execution ledger inside one Card. An
  `attempt` logs one concrete run (a sweep point, retry, or preemption resume);
  an `issue` tracks one software problem or change.

## Cardinal rules

1. **Search before creating.** Query existing Cards with `list_cards` and read
   a record before updating it. When asked for a prior result, return its
   existing record and Viewer URI instead of regenerating it.
2. **Keep Canvas clean; keep history in Items.** Put a sweep's runs, retries,
   and preemption resumes as `attempt` Items inside one Card. Branch a new Card
   (`basedOn`) when moving to a distinct direction, next experimental stage, or
   downstream deliverable. Keep a software fix's diagnosis, edits, and tests in
   one `issue` while its intended outcome stays the same.
3. **Present curated comparisons at the Card level.** Save outputs in returned
   `storage` (or register user-specified paths) outside disposable worktrees.
   Give the user a Card-level Viewer to compare the Card's clean results
   together—ideally a reusable viewer in project source driven by a per-Card
   manifest—instead of scattering raw logs or one viewer per run.
4. **Keep execution state honest.** Record real commits, inputs, output paths,
   and outcomes (including failed or abandoned runs). Configure `progress`
   observation for long-running jobs; never claim ongoing supervision unless
   configured.
5. **Stay within tool and user authority.** If Works MCP tools are unavailable,
   finish the task with available tools and state what was not recorded; never
   fabricate records, edit DB files, or write v2 work into v1. Recording work
   or linking `sessions` never authorizes spawning agents, interrupting other
   sessions, pushing, merging, or deploying.

## The workflow

1. **Orient** — Call `list_cards` (filtered by query, label, or session) to
   find existing Cards and Items. Choose reuse vs. new Card (`basedOn`) using
   `references/graph-and-records.md`.
2. **Create or update the record** — Call `create_card` / `update_card` /
   `create_item` / `update_item` and request `storage` in `returning`. Write a
   short scannable title and a 2–3 sentence body stating the goal, key changes
   or scope, and code base. Put structured metadata (job IDs, paths, W&B IDs,
   hyperparams) in `config`.
3. **Isolate code and run** — Put outputs in returned `storage` (outside
   worktrees). For concurrent edits or live training/eval runs, isolate changes
   in a dedicated Git worktree so running code cannot mutate mid-run
   (`references/worktrees-and-storage.md`). For long-running jobs, attach a
   supported `progress` source (`references/viewers-and-metrics.md`).
4. **Record outcomes and update the view** — Update each Item's `result`
   (`text` + `completed`) when it finishes, fails, or is abandoned; update the
   Card's `result` and viewer manifest so the user sees curated conclusions and
   clean comparisons without retry noise. Attach `metrics` on the Card when
   Canvas curves help.
5. **Verify and clean up** — Confirm any published Viewer entry opens the right
   content, and link it in chat by copying `viewerEntries.entries[].href`
   verbatim (`[title](paseo://h/<host>/view/...)`). Release finished or paused
   worktrees once outputs and recoverable commits/refs are preserved
   (`references/worktrees-and-storage.md`).

Close the turn by stating what finished, the outcome, where to find the work
record and deliverables, and any remaining work.

## Read when

- [references/graph-and-records.md](references/graph-and-records.md) — deciding
  Card vs. Item vs. `basedOn` lineage, naming sweep runs and retries, writing
  `body` and `result`, or linking `sessions`.
- [references/viewers-and-metrics.md](references/viewers-and-metrics.md) —
  setting up reusable Card-level viewers with manifests, `mounts`/`sources`/
  `entries`, local W&B curves, `metrics`, `progress`, or chat Viewer links.
- [references/worktrees-and-storage.md](references/worktrees-and-storage.md) —
  creating or releasing Git worktrees, running training/eval alongside active
  edits, or pausing work with uncommitted changes.
- [references/tools.md](references/tools.md) — exact MCP tool arguments,
  `select`/`returning` fields, patch semantics, and `paseo work` CLI syntax.
