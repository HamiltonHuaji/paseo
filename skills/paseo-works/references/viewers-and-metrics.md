# Viewers, metrics, and progress observation

A Viewer should show the user curated, comparable results without forcing them
to sift through raw files or failed retries. Using `paseo-works` never requires
a Viewer entry or an HTML page—a code fix or diagnostic check can be delivered
purely via `result` and recorded paths.

## 1. Default pattern: reusable Card viewer + per-Card manifest

For experiments, sweeps, evaluations, and recurring reports, put **one unified
Viewer on the Card** so the user can compare all clean results under that Card
in a single place:

1. **Keep reusable viewer code in project source** (e.g.,
   `${project.root}/viewers/exp-compare/`), rather than generating a fresh copy
   of HTML/JS inside every Card's storage.
2. **Mount the shared frontend and the Card's data together** on the Card,
   alongside a per-Card `manifest.json` in `${storage.path}` that selects which
   runs, metrics, and artifacts belong in the view—filtering out crashed
   attempts, preemption retries, and scratch outputs.
3. **Load the manifest over relative HTTP paths** (e.g.,
   `fetch('../data/manifest.json')` or `fetch('./data/manifest.json')`) so the
   page works across direct, relay, and forwarded viewer hosts without
   hardcoding origins or ports.
4. **Reuse across Cards via inheritance:** Configure the mounts and entry once
   on a template or parent Card using `${project.root}` and `${storage.path}`.
   Child Cards inherit `viewers` (via `viewerSource` or `basedOn`) and only
   write their own data and `manifest.json` under their own `${storage.path}`.

```json
{
  "cardId": "card_1234abcd",
  "viewers": {
    "mounts": {
      "viewer": "${project.root}/viewers/exp-compare",
      "data": "${storage.path}/outputs"
    },
    "entries": {
      "Comparison": "viewer/index.html"
    }
  },
  "returning": ["viewerEntries"]
}
```

In this layout, `viewer/index.html` fetches `../data/manifest.json` and the
data files listed in it. When a sweep adds a run or replaces a failed run with
a clean retry, update `manifest.json` in place—the Card's Viewer entry stays
stable and retry noise stays out of sight.

## 2. Card vs. Item viewer placement

- **Card-level entry (default):** Comparison dashboards, sweep views, shared
  overviews, library indexes, and evolving reports that synthesize the Card's
  work. Update the existing entry as work progresses instead of appending one
  per check; remove obsolete keys with `null`
  (`{"viewers":{"entries":{"Old check":null}}}`).
- **Item-level entry:** Add on an Item when that single execution produced a
  standalone artifact worth opening on its own (e.g., a dedicated sample
  gallery, trace/flamegraph, or single-run diagnostic page). Keep Card entries
  focused on overviews and templates rather than mirroring every Item's links.

## 3. Separate `mounts`, `sources`, and `entries`

| Field     | Role                                                                          | When to configure                                                                     |
| --------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `mounts`  | Serves directory trees over HTTP for pages, data, and linked assets           | Once per directory tree needed by a viewer or deliverable                             |
| `sources` | Structured data providers (`wandb-local`) for Metrics, Progress, or frontends | When plotting Canvas curves, tracking W&B progress, or querying metrics from a viewer |
| `entries` | Named clickable destinations in the user's Viewer list                        | Only for destinations the user will deliberately open                                 |

Keep raw JSON, configs, logs, and intermediate check outputs in `storage` (and
link them from a report or record paths in `config`); only add a raw file as an
`entry` when the user specifically wants to open it. Never generate an HTML
wrapper solely to justify an entry. A Metrics or Progress source needs no
entries at all.

## 4. Local W&B and Canvas `metrics`

- Mount the actual local run directory **and** any artifact/content cache
  directory needed (`wandb-local`); do not assume a single `.wandb` file holds
  every artifact. No Python or W&B sync service is needed (cloud W&B is not
  implemented).
- Attach `metrics` directly to the **Card** so curves appear on Canvas
  (`progress` is optional).
- Multiple runs in one mount require `runId` (from `apiPath/meta`). A run and
  its resume reference the same shared source
  (`{"objectId":"card_...","source":"training"}`).

See [tools.md](tools.md#viewers-and-local-metrics) for the exact payload schema
and `apiPath` query endpoints.

## 5. Progress observation for long-running work

For long-running jobs, record the process/job ID in `config` and attach a
supported `progress` source so the user can inspect status directly:

| Source type     | Best for                                      | Key detail                                                                                                           |
| --------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `log`           | Training/eval scripts writing logs            | Set both `progressRegex` (`current`/`total`) and `endRegex`; reaching `total` is separate from end evidence          |
| `command`       | Custom status scripts (`slurm`, queue checks) | Returns JSON `{current, total?, ended, phase?, message?}` or regex capturing `ended`                                 |
| `viewer-source` | Local W&B runs                                | Reads `step` or metric key from a `sources` entry; shared run completion does not auto-complete every consuming Item |

Accuracy boundaries:

- Visible Paseo clients refresh configured sources and stop when hidden or
  disconnected. This is observation, not background job supervision—do not
  claim ongoing monitoring unless configured.
- `updatedAt` tracks observed record edits; repeatedly reading unchanged logs
  is not evidence that the underlying job is still progressing.

## 6. Verify and link in chat

1. Request `returning: ["viewerEntries"]` when configuring Viewers.
2. Verify any newly published `entry` resolves to the intended content and its
   manifest/data paths load cleanly. Do not create an entry just to finish this
   step.
3. In chat, copy `viewerEntries.entries[].href` **verbatim** into
   `[Title](paseo://h/<host>/view/...)`. Never publish `path` or `apiPath` as
   chat links, and never prepend `localhost`, a daemon hostname, or a port.
