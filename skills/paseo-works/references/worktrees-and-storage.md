# Storage layout and Git worktree lifecycle

Retained outputs belong to the work record, never to a disposable checkout.
Paseo provides durable `storage` directories per object, while you manage Git
worktrees with standard `git` commands.

## 1. Place outputs in durable storage

Before writing files, request `storage` from Paseo (`returning: ["storage"]` or
`select: ["storage"]`). Never guess paths from the v1 layout.

```text
<storage.path>/
├── outputs/          # retained logs, checkpoints, figures, reports, manifests
└── worktrees/        # disposable Git checkouts (never store retained outputs here)
```

- Respect existing or user-specified output locations and record those paths in
  `config` or `result`.
- Keep one-off experiment scripts and ad-hoc configs out of reusable source
  directories; place them in storage or on an isolated experiment branch.

## 2. Isolate code with Git worktrees

| Task shape                                        | Worktree rule                                                         |
| ------------------------------------------------- | --------------------------------------------------------------------- |
| Queued work or read-only lookup                   | No worktree needed                                                    |
| Sequential edits & tests for one active execution | Reuse the current execution's worktree                                |
| Concurrent code edits across tasks/alternatives   | Create a separate worktree + branch under `<storage.path>/worktrees/` |
| Active training or evaluation run                 | Run from a dedicated worktree/commit that no other work edits         |

A recorded commit hash does not protect a mutable working directory: if another
task edits files in the same directory while training runs, the run's code and
results diverge.

When creating a worktree:

1. Record the base commit/branch, worktree path, and intended integration target
   in `body` or `config`.
2. Create the branch and worktree from a known base:
   ```sh
   git worktree add -b work/<slug> "<storage.path>/worktrees/<slug>" <base-ref>
   ```

## 3. Release worktrees on completion or pause

Do not retain a worktree merely because a session is idle or might revisit the
work later. One session can span multiple checkouts across its lifetime.

### Pre-removal checklist

1. **No active process:** Confirm no training job, build, or server still uses
   the worktree. Never kill a running job just to clean up.
2. **Outputs safe:** Confirm retained logs, checkpoints, manifests, and reports
   live outside the worktree directory.
3. **Code recoverable:** Preserve every needed commit or candidate change
   before removing the directory—never discard unsaved work.

### Handling each exit state

- **Completed (selected change):** Integrate into the target branch only within
  the user's authorization, then verify the integration before removing the
  worktree. (Tracking work never authorizes `git push`, merge, or deployment.)
- **Completed (abandoned alternative):** Keep the evidence in `result` and ensure
  the final commit is reachable via a retained ref if recovery might be needed,
  then remove the worktree.
- **Paused or awaiting approval:** Snapshot all needed code—including
  uncommitted and untracked files—to a commit on a retained Git ref (or
  supported snapshot), record the ref, commit SHA, and resume context in the
  work record, then remove the worktree. Recreate it from that ref when work
  resumes.
- **Background job still running:** Schedule or arrange cleanup after the job
  completes instead of leaving it for the user to remember. Report any concrete
  blocker if cleanup cannot complete.
