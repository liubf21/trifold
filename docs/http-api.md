# Appendix: internal HTTP and SSE reference

Use the [CLI playbook](agent-playbook.md) for normal operations. The Web UI, CLI and MCP share the [router](../server/src/api/router.ts), [domain types](../shared/types.ts) and [input contracts](../shared/interfaces.ts). The tables describe that protocol, not a second workflow. **HTTP writes do not implement the CLI's preview or `--yes` confirmation check.** A request can launch paid work or delete data immediately.

Default control-plane base URL: `http://127.0.0.1:4319` (`TRIFOLD_HOST` / `TRIFOLD_PORT`).
`/api` returns `403` when `Origin` is present and does not exactly match the server (scheme, host and port), or when `Host` is not loopback, an IP address or the `TRIFOLD_HOST` name. CLI/MCP clients send no `Origin`; the Vite dev proxy removes it for its own pages only.
Request bodies are JSON (max 4 MB). Error shape: `{ "error": "<message>" }`.
Resource IDs have a prefix and eight hexadecimal digits: `g_` (Goal), `t_` (Task), `p_` (Point), `e_` (Edge), `r_` (Run), `cr_` (CrossRead). Treat `questionId` as an opaque token.

## Server and event stream

| Method & Path | Query / Body | Response & Semantics |
| --- | --- | --- |
| `GET /api/health` | `?refresh=true` to bypass cached probes | `200 { ok: true, harnesses: HarnessStatus[], settings: TrifoldSettings, dataDir, activeRunCount: number, activeRunGoalIds: string[] }` — live binary detection (`claude`, `codex`, `agy`, `dsh`, `cursor`), discovered local models, and persisted settings (`defaultHarness` defaults to `'codex'`, `defaultEffort` defaults to `'high'`, `permissionMode` defaults to `'workspace-write'`). The count includes all live runs across Goals, even if a Run record is missing. The list contains sorted, distinct Goal IDs from available records. |
| `GET /api/settings` | — | `200 { settings: TrifoldSettings }` (`maxAutoSpawns: number`, `defaultHarness: HarnessKind`, `defaultEffort: "low"\|"medium"\|"high"\|"xhigh"\|"max"`, `permissionMode: "workspace-write"\|"full-access"`, `defaultModels: { claude?, codex?, agy?, dsh?, cursor? }`). |
| `PATCH /api/settings` | `{ maxAutoSpawns?, defaultHarness?, defaultEffort?, permissionMode?, defaultModels?: { claude?: string\|null, codex?: string\|null, agy?: string\|null, dsh?: string\|null, cursor?: string\|null } }` | `200 { settings, harnesses }`. Persists runtime defaults in SQLite (`null` clears a harness default model back to CLI auto-default). Leave `dsh` unset: the headless profile selects the model. |
| `GET /api/events` | `?goalId=<id>` (optional) | `text/event-stream` SSE. Immediate `heartbeat` frame, then 15s keepalive. Event `type`: `goals.changed`, `graph.changed`, `run.started`, `run.event`, `run.delta`, `run.completed`, `session.cross_read`, `heartbeat`. `goals.changed` is always broadcast globally to every subscriber (even when `?goalId=<id>` is set) when Goals are created, updated, deleted, or batch-created. `run.delta` carries a chunk of live answer text (Claude Code and AGY) and is not stored; the next `run.event` replaces it. |
| `GET /api/native-sessions` | `?harness=all\|claude\|codex\|agy\|dsh\|cursor&limit=50` (defaults: `all`, `50`; limit clamped to `1..1000`) | `200 { sessions: NativeSessionSummary[] }` with import eligibility, top-level Claude Code, [Cursor](agent-playbook.md#cursor-agent) and [DSH](agent-playbook.md#deepseek-harness-dsh) transcripts, Codex `.jsonl`/`.jsonl.zst` and `state_*.sqlite` metadata, Antigravity `conversation_summaries.db` workspace metadata, and existing Goal bindings (skips internal subagents and Trifold internal planner runs). |
| `POST /api/native-sessions/organize` | `{ sessions: OrganizeSessionItem[], mode?, harness?, model? }` | `200 { plan: OrganizeSessionsPlan, digests: NativeSessionSummary[] }` — preview only. |
| `POST /api/native-sessions/commit-goals` | `{ goals: OrganizedGoalDraft[], sessions: OrganizeSessionItem[] }` | `201 CommitOrganizedGoalsResult` — one transaction for the entire batch. |
| `POST /api/system/pick-directory` | `{ initialPath? }` | `200 { path, cancelled }` via native OS folder picker (`501` if unavailable in headless/unsupported environment). |
| `GET /api/system/ssh-hosts` | — | `200 { hosts: Array<{ alias, hostName?, user? }> }` parsed read-only from `~/.ssh/config` and `Include` files (skips wildcard patterns; never reads keys). |
| `POST /api/system/ssh-directories` | `{ sshTarget, remoteCwd }` | `200 { path, directories, truncated }`: absolute path and up to 100 immediate, non-hidden child directory names. Invalid inputs return `400`; SSH, directory access or response errors return `502`. |
| `POST /api/system/test-ssh` | `{ sshTarget, remoteCwd }` | `200 SshTestResult` (`ok`, `sshTarget`, `remoteCwd`, `resolvedRemoteCwd?`, `error?`, `latencyMs`, `reuse?`). Validates target/path (`400` on invalid input) and runs non-interactive `ssh -o BatchMode=yes -o ConnectTimeout=5 -- <sshTarget> "cd ... && pwd"`. |

**Readiness and drain.** Use `harnesses[].available` and `detail`, not a binary path or model count. Health uses persisted permissions; doctor checks local sandbox prerequisites. Neither verifies credentials. Before a live swap require `ok: true` and **`activeRunCount: 0`**. An empty Goal ID list alone is insufficient. On older servers without the count, check `liveRunIds` in every graph including archived Goals.

Treat SSE as a notification, not a durable log. Frames are `data:` lines containing [TrifoldSseEvent](../shared/types.ts) JSON. After reconnecting refresh the Goal list, graph and selected session. Use `liveRunIds` for live processes, not persisted Run status or time since the last event.

## Goal status and accounting

| Method & path | Query | Result |
| --- | --- | --- |
| `GET /api/goals/:goalId/status` | `includeStale=true`, `inventory=true`, `usage=true` independently opt in | `200` with `goalId`, `title`, `cwd`, `remote`, `autoAdvance`, `archived`, `state`, `questions`, `failed`, `running`, `launching` and `candidates`. Inventory adds compact `tasks` and `points`; usage adds a Goal summary. |
| `GET /api/goals/:goalId/usage` | `summary=true` omits both breakdowns | `200 { goalId, title, usage, byTask, byPoint }`. Breakdowns map current IDs to `UsageSummary`, including archived Tasks. |

`candidates` is the manual wave selection, not a promise of automatic dispatch. `includeStale` affects selection, not the graph. `running` entries carry `runId`; `launching` reports pending SSH checks. `questions` carry the Point `id`, text, options and opaque `questionId`. See [state priority and waiting](agent-playbook.md#monitor-and-recover) and [usage interpretation](agent-playbook.md#read-the-ledger).

## Goals, Tasks, Points & Edges

| Method & Path | Body / Params | Response & Side Effects |
| --- | --- | --- |
| `GET /api/goals` | — | `200 { goals: Goal[] }` includes archived Goals. Order: `archived ASC, pinned DESC, updatedAt DESC, rowid DESC`. |
| `POST /api/goals` | `{ title, description?, cwd?, remote?: { sshTarget, remoteCwd }\|null, maxAutoSpawns?: number }` | `201 { goal }`. Creates one default Task. `cwd` defaults to server `process.cwd()` for local Goals, or an isolated empty scratch directory under `<dataDir>/remote-workspaces/<goalId>` when `remote` is set and `cwd` is omitted. New Goals start with `autoAdvance`, `pinned` and `archived` all `false`. Migration defaults missing flags to `false` and `remote` to `null`. |
| `PATCH /api/goals/:goalId` | `{ title?, description?, cwd?, remote?: { sshTarget, remoteCwd }\|null, autoAdvance?: boolean, maxAutoSpawns?: number, pinned?: boolean, archived?: boolean }` | `200 { goal, staledPointIds }`. Invalid flags, quotas, malformed `remote` or conflicting requests return 400 (see below). Sending `autoAdvance: true` triggers a readiness check ([dispatch](agent-playbook.md#13-operator-execution-pattern-parallel-waves--gates)). Changing `description`, `cwd` or `remote` invalidates completed work goal-wide (subject to the archive and gate rules below) and bumps active running Points so in-flight runs finish `stale` instead of advancing downstream. |
| `DELETE /api/goals/:goalId` | — | `200 { ok: true }`. Stops workers, then cascades tasks, points, edges, runs and cross-reads. |
| `GET /api/goals/:goalId/graph` | — | `200 GoalGraphSnapshot` (`goal`, `tasks`, `points`, `edges`, `runsByPoint`, `crossReads`, `liveRunIds`). |
| `POST /api/goals/:goalId/tasks` | `{ title, description? }` | `201 { task }`. |
| `PATCH /api/tasks/:taskId` | `{ title?, description?, archived? }` | `200 { task, staledPointIds }`. Changing `description` invalidates completed Points in the Task and their descendants, and bumps running Points in the Task so in-flight runs finish `stale`. |
| `DELETE /api/tasks/:taskId` | — | `200 { ok: true }`. Stops workers, then cascades points in task. |
| `POST /api/goals/:goalId/points` | `{ title?, prompt?, taskId?, harness?, model?, effort?, lockedByHuman?, dependsOn?, insertBefore?, callerPointId?, runId? }` | `201 { point, edges }`. Supply a nonblank title or prompt. Missing title uses the first prompt line; `prompt` defaults to `title`; `harness` defaults to `settings.defaultHarness` (invalid explicit values return `400`); `lockedByHuman` defaults to `false` (must be boolean if sent). Adds incoming and outgoing edges atomically. |
| `PATCH /api/points/:pointId` | `UpdatePointInput` (`title?`, `prompt?`, `lockedByHuman?`, `harness?`, `model?`, `effort?`, `status?`, `conclusion?`, `pendingQuestion?`, `staleReason?`, `taskId?`) | `200 { point, staledPointIds }`. Changing `prompt` auto-sets `lockedByHuman: true` (unless explicitly passed), marks `done` self `stale` (if conclusion/status not also changed), bumps `version`, and propagates `stale` downstream. Changing `conclusion` also bumps `version` and propagates `stale`. |
| `POST /api/points/:pointId/move` | `{ targetGoalId?: string, targetTaskId?: string }` | `200 { point, sourceGoalId, targetGoalId, removedEdgeCount, staledPointIds }`. Supply at least one destination ID. See move rules below. |
| `DELETE /api/points/:pointId` | — | Stops any active run first, then deletes point (`200 { ok: true }`). |
| `POST /api/goals/:goalId/edges` | `{ fromPointId, toPointId, callerPointId?, runId? }` | `201 { edge, staledPointIds }` ("`toPoint` builds on `fromPoint`"). Returns `409` on cycle, self-edge, or duplicate pair. |
| `DELETE /api/edges/:edgeId` | — | `200 { ok: true }`. |

**Guarded deletion.** On Goal, Task and Point DELETE, `?refuseLive=true` checks affected Points in the write transaction and returns `409` for an active Run, running Point or pending launch instead of stopping it. This is the CLI path. Without the guard, the cascade stops workers first.

**Task archive.** `archived: true` removes the Task from planning and ready waves, not from the graph or history. Its inputs still constrain other Tasks. A Goal description change alone preserves inactive completed work in archived Tasks; explicit input or workspace changes can invalidate it. Omitted Task destinations use the first active Task or create one.

**Deletion and retention.** Deleting a Point, directly or through its Task or Goal, removes its Run records. After SQLite commits and before responding, Trifold attempts to remove each local event log and lock under `<dataDir>/runs/<uuid>/` unless another Run still references the log. Rollback preserves logs. Task and Goal deletion return `409` if a new worker is still active after stopping the original workers.

This is not a secure erase. A crash or filesystem error can leave files behind; unexpected cleanup errors are logged, not reported as failed database deletes. Trifold does not sweep old or unrecognized paths, edit surviving Runs, delete native sessions or undo workspace changes. A native session can appear as unimported once its last binding is gone.

**Bounded worker changes (V0.8).** New Goals copy the settings limit (initially 20) unless explicitly overridden. POST and PATCH accept only integers from 0 through 200; invalid values return `400` without partial writes. Upgrades preserve every stored limit (including 0); Goals predating the quota keep the historical migration default of 4. Changing the limit alone neither enables dispatch nor removes Points, and does not change the three-run auto-advance cap. The bottom-left Settings modal shows current usage / limit with a numeric stepper and wheel control.

- **Add only.** `dependsOn` and `insertBefore` are arrays of nonblank Point IDs in this Goal. Each dependency points to the new Point; the new Point points to each insertion target. Existing edges remain. A malformed list, missing endpoint or foreign endpoint returns `400`; a cycle or duplicate returns `409`. Either failure rolls back the Point and all its edges.
- **Identify the worker.** Supply a nonblank `runId` in the body or `X-Trifold-Run-Id` header (invalid value or `callerPointId` without `runId`: `400`). For both mutations the server checks, in the write transaction, that the Run belongs to this Goal, is `running`, matches the caller's `activeRunId` and agrees with `callerPointId` if supplied. Missing, stopped, ended, superseded or mismatched Runs return `409`. Stop rather than retrying as a manual caller.
- **Count current children, not attempts.** Worker spawns set `Point.spawnedByRunId` from the verified Run. Count all Points in this Goal with non-null lineage, including completed ones. At or above the limit, spawning returns `409 Auto-spawn limit reached`: call `ask-human` and stop. Zero blocks all new worker spawns. Links do not consume quota. Without a Run ID the endpoints handle manual edits, which do not consume quota or assign lineage.
- **Audit.** Successful worker spawns and links append a `graph_op` to the caller's timeline and publish `run.event`. Its `targetPointId` identifies the child or link destination. Resolve the parent by finding the spawning Run in `runsByPoint`; it may no longer be in this snapshot after a move or deletion. Legacy Points have null lineage.

**Pinning and archiving (V0.6).** Setting `Goal.archived` to `true` clears `Goal.pinned` and `Goal.autoAdvance` without stopping live workers. Setting `pinned: true` restores an archived Goal. Sending both `pinned: true` and `archived: true` returns 400. The server also rejects `autoAdvance: true` if the Goal is already archived or the request archives it. Restore first with `{"archived":false}` or `{"pinned":true}`, then explicitly enable auto-advance in a separate PATCH if authorized.

**Switching harnesses.** A Point PATCH or graph patch that changes the harness clears the native session ID, path and synchronization version, and resets the model and reasoning effort unless replacements are supplied. The same harness keeps its binding. A switch during an active Run returns 409, even after an early commit. Run history remains available via `read-session`; the old thread cannot be resumed or inherited by the new harness. On startup, Trifold checks the latest successful Run for the same Point and session ID, falling back to the latest matching Run if none succeeded. A different harness detaches the binding. A failed resume cannot override a successful Run’s session ownership.

**Moving a Point (V0.6).** Both IDs must be non-empty strings when supplied. Omitting `targetGoalId` means the current Goal, not the Goal of the supplied Task. Omitting `targetTaskId` selects the destination's first active Task or creates one if necessary. Missing or invalid input and a missing or mismatched Task return 400. A missing Point or destination Goal returns 404. A `running` Point or any Point with an `activeRunId` returns 409, even after an early commit.

- **Same Goal:** Only the Task and update time change. Edges, cross-reads and Runs remain intact. The response reports `removedEdgeCount: 0` and `staledPointIds: []`.
- **Different Goal:** One transaction marks completed source descendants stale under the usual gate rules, removes all incoming and outgoing edges and cross-reads involving the Point, moves the Point and its Runs to the destination, and clears the Point's inheritable `nativeSessionId`, `nativeSessionPath`, and `sessionVersion` while preserving `lastRunId` and full Run history for audit and `read-session`. The Point keeps its ID, status, version, and human lock. The response counts removed edges, not cross-reads. Check `staledPointIds` in the source Goal and recreate any needed dependencies in the destination.

Each affected Goal receives a `graph.changed` event after commit. Moving a Point does not start a run. Because inheritable session pointers are detached across Goals, default `auto` starts downstream Points `fresh` with the new Goal description, Task description, and `cwd`, while keeping the moved Point's L0 card and `read-session` access.

## Transactional patching, planning and native import

| Method & Path | Body | Response & Semantics |
| --- | --- | --- |
| `POST /api/goals/:goalId/apply-patch` | `{ ops: GraphPatchOp[], reason? }` | `200 { createdTaskIds, createdPointIds, staledPointIds, snapshot }`. Atomic SQLite transaction (`BEGIN IMMEDIATE`). Reference only earlier `tempId` declarations within `ops`. |
| `POST /api/goals/:goalId/plan` | `{ instruction, harness?, apply? }` | `200 PlanResult`. Runs read-only sandboxed planner (defaults to `settings.defaultHarness`, 180s timeout, all `TRIFOLD_*` env vars stripped). Applies patch only when `apply: true`. |
| `POST /api/goals/:goalId/import-native-session` | `{ harness, sessionId, path, taskId?, title? }` | `201 { point, run }`. Verifies `path` matches canonical session file; rejects `.db` metadata-only files. |

[GraphPatchOp](../shared/types.ts) and [field validation](../server/src/core/graph.ts) define `create_task`, `create_point`, `update_point` and `add_edge`. Point operations accept `effort` or `null`. On human-locked Points the planner silently ignores title and prompt updates. Harness and model changes still apply and invalidate completed work; effort alone is a preference for future runs.

## Execution, gates and sessions

| Method & Path | Query / Body | Response & Semantics |
| --- | --- | --- |
| `POST /api/goals/:goalId/run-ready` | `{ includeStale?: boolean, maxConcurrency?: number }` | `200 { startedRuns: Run[], skippedPointIds: string[] }`. Defaults: `includeStale: false`, `maxConcurrency: 3`. Starts ready Points in unarchived Tasks (`pending`, plus `stale` if `includeStale`) whose direct upstreams are ALL `done`, capped by `maxConcurrency - currentActiveInGoal`. |
| `POST /api/points/:pointId/fork` | `{ title?, prompt?, harness?, model?, effort? }` | `201 { point, edges }`. Copies `taskId`, incoming dependency edges, and `lockedByHuman`. Default title: `<title> (alternative)`. |
| `GET /api/points/:pointId/context` | `?mode=auto\|fresh\|resume&harness=claude\|codex\|agy\|dsh\|cursor&inheritFromPointId=<id>&inheritStrategy=auto\|append\|fork` | `200 PointContextPlan`. Dry-run preview of session inheritance strategy, cache attempt, sync deltas, upstream delivery modes, and exact `compiledPrompt`. Invalid `inheritStrategy` returns 400. |
| `POST /api/points/:pointId/run` | `{ force?: boolean, mode?: "auto"\|"fresh"\|"resume", harness?, model?, effort?, inheritFromPointId?, inheritStrategy?: "auto"\|"append"\|"fork", extraInstruction? }` | `200 { run, point }`. Invalid `inheritStrategy` returns 400 before dispatch. Returns 409 for a human gate, if a Run is active, the inherited upstream still has an active process (wait for exit or pass `mode: "fresh"`), or the Point or workspace changed during SSH pre-flight; refresh and retry. Fails if `mode: "resume"` has no matching `nativeSessionId` for the selected harness. Without a per-run override, resolve the matching Point preference or global default to a supported level. An AGY model whose name ends in an effort keeps that effort. An explicit `effort` is passed unchanged except for DSH and Cursor, which reject overrides. |
| `POST /api/points/:pointId/stop` | — | `200 { ok: true, point }`. Sends `SIGTERM` to detached process group (`-pid`), escalates to `SIGKILL` after 3s. Marks run `stopped`; reverts `running` point to prior `stale` or `pending`. |
| `POST /api/points/:pointId/answer` | `{ answer, questionId?, allowAutoAdvance?, rerunPoint?, force? }` | `200 { point, staledPointIds, run? }`. Appends decision to `prompt` and `conclusion` (`source: "human_edit"`), sets `lockedByHuman: true`, clears `pendingQuestion`/`staleReason`, bumps `version`, propagates `stale` downstream. If `rerunPoint: true`, immediately starts run (`resume` if `nativeSessionId` exists else `fresh`, delivered via updated `prompt` or `[SYNC DELTA]`); else sets status `done`. |
| `GET /api/points/:pointId/session` | `?level=card\|index\|slice&from=0&limit=60&query=...&kinds=...&runId=...&callerPointId=...&maxChars=N&previewChars=N&eventIndex=I&includeRaw=true` | `200 SessionView`. `limit` clamped `1..200`; invalid budgets or indices return 400. See [paging](agent-playbook.md#23-progressive-l0--l1--l2-session-zoom). When `callerPointId` is provided and differs from `pointId`, persists a `CrossReadRecord`, appends a `cross_read` event to caller's active run, and emits `session.cross_read` SSE. |
| `POST /api/points/:pointId/agent/commit` | `{ summary, artifacts?, highlights?, runId }` | `200 { point, staledPointIds }`. Requires `runId` (body or `X-Trifold-Run-Id`; `400` if omitted; `trifold commit` sends `TRIFOLD_RUN_ID` automatically) matching the currently `running` Point and active Run. Returns `409` for stopped, ended, already-committed, or superseded runs. Saves `conclusion` (`source: "agent_commit"`), clears the pending question, bumps the version, and propagates invalidation; returns `done` or `stale` as below. |
| `POST /api/points/:pointId/agent/ask-human` | `{ question, options?, runId }` | `200 { point }`. Requires `runId` (body or `X-Trifold-Run-Id`; `400` if omitted; `trifold ask-human` sends `TRIFOLD_RUN_ID` automatically) matching the currently `running` Point and active Run. Marks `needs_human`, sets `pendingQuestion`, and appends a `graph_op` event; returns `409` for stopped, ended, or superseded runs. |

**Session filters.** `kinds` takes a comma-separated list of [event kinds](../shared/types.ts). `previewChars` limits each row instead of applying a page budget. An exact `eventIndex` selects one event from the requested Run, ignoring filters, paging and preview limits; only an explicit `maxChars` bounds its text.

**Inheritance overrides.** In `mode=auto`, `inheritFromPointId` prefers a compatible direct input. Explicit `inheritStrategy` bypasses automatic topology and compaction decisions, not session conflicts. `append` mutates the source thread (`append_upstream`); `fork` isolates a branch (`fork_upstream`) on Claude Code and Codex only, otherwise starting fresh. See [automatic selection](agent-playbook.md#12-context-compilation-and-kv-cache-reuse).

**Breaking change from #32.** A direct `run` on any `needs_human` Point returns 409, even with `refuseNeedsHuman: false` or `force: true`. Use `answer` instead.

**Decision checks.** Answer only an active `needs_human` gate. Pass the exact `questionId` from the status response or graph Point to reject changes to the question, Task placement, Goal brief, cwd, remote target or direct input versions at write time. Without this optional field the server cannot compare the caller's view. Worker questions retain the asking `runId` and stay open across context changes. Finish-only checks drift against that Run, not an unrelated previous Run. Planned decisions require all direct inputs done. `allowAutoAdvance: false` rejects finish-only answers while the Goal has automatic dispatch enabled; it does not turn the setting off. Wait for the asking Run to exit before rerunning.

**Workspace conflict.** Manual local starts (including answer-and-rerun, not waves or auto-advance) can return `409 { code: "WORKSPACE_CONFLICT", error, cwd, conflicts }`. Entries identify a `live_run` by Goal, Point and Run IDs or a `git` marker. Only explicit `force: true` bypasses that check, not gate, session or Run conflicts. A failed SSH preflight leaves the decision unapplied.

**Completion and staleness (V0.4).** A run snapshots its point version and the ID → version map of its direct inputs at prompt compilation. Migration leaves unknown historical snapshots at `pointVersion: 0`, `upstreamVersions: {}` and untracked session versions at `null`. On stream extraction or explicit commit, the server checks the point version, dependency set, upstream versions and upstream `done` status in the same write transaction as the conclusion and downstream invalidation. Editing the Goal description/`cwd`, the Point's Task description, or the Point's own prompt while a run is active bumps the Point's version so the in-flight run finishes `stale` rather than `done`. Adding a new prerequisite edge into a completed Point (via `POST /api/goals/:goalId/edges`, `insertBefore`, or `add_edge`) immediately marks that Point and any completed descendants `stale`, blocking downstream readiness and `autoAdvance` until the new prerequisite and recomputed Point complete. If A changes while B runs in A → B → C, B keeps its result for audit but becomes `stale` with a reason. C stays blocked even with `includeStale: true`, and `autoAdvance` will not dispatch C. A successful process exit or HTTP 200 does **not** imply that B is ready for consumption. Inspect `point.status` and `staleReason`, resolve inputs and rerun B.

Invalidation traverses pending nodes. It marks completed descendants stale but preserves a `needs_human` gate if a worker question is open, any direct input is unfinished or if it has no active Run, last Run or conclusion. Check readiness before soliciting a decision.

## SSH directory selection

When creating or editing a Goal, select the SSH target first. The directory field suggests distinct paths from existing Goals with the same target, including archived Goals. These are saved values, not proof of connectivity. Typing sends no SSH requests.

Click the folder button to browse from the entered directory or `~` when blank. Each navigation runs one read-only BatchMode SSH command using a POSIX shell (8-second timeout). Selecting the directory fills the draft; it does not save the Goal. Type hidden or unlisted paths manually and use the connection test to verify them. Trifold stores no separate path history, directory listings or SSH credentials.

## SSH connection reuse

**Test connection** checks the directory first. Its latency includes the SSH command but excludes the following local diagnostics. On success Trifold checks effective settings with `ssh -G` and, when a control path exists, the master with `ssh -O check`. Run pre-flight skips both probes.

Successful checks taking at least 1,000 ms show a retest hint and a copyable configuration for comparison. A slow command alone does not mean reuse is disabled.

- `available`: a master answered **after** the directory check. The check may have created it; test again to measure a warm command.
- `configured`: automatic persistence is configured but no master was confirmed. Check the socket directory and permissions.
- `disabled`: no automatic persistent reuse detected. To opt in, use the sidebar’s copy button and put the options at the start of the matching host-specific block in `~/.ssh/config`. This affects other clients using that host too. The suggested master expires after five idle minutes.
- `unknown`: the effective configuration could not be read. This does not fail a successful workspace check.

Switching a local Goal to SSH without an explicit `cwd` allocates the same isolated scratch directory as creating an SSH Goal. Editing an existing SSH target preserves its scratch directory. On every inherited or resumed turn the worker receives the current SSH instructions or an explicit return to local execution, even after a failure, stop or human answer.

A manual start or ready wave checks its SSH workspace once before creating any Run. While waiting, the Point is reserved, not live. Stop cancels its launch. The runner rechecks the workspace and Point, and re-evaluates wave eligibility (including automatic gates and available slots) before dispatch. A duplicate, cancelled or conflicting manual start returns `409`; failed connectivity returns `502`. For `answer` with `rerunPoint: true`, an SSH pre-flight failure leaves the decision and gate unchanged.

Trifold does not edit SSH configuration or replay remote commands. Batch independent read-only checks in one SSH invocation when practical.

## SSH session browsing and snapshots

In an SSH Goal, open the SSH badge in the top bar or the SSH Sessions tab in the session import dialog. Use Preview for read-only browsing, or Import Snapshot to copy one transcript into the selected Task as a local Point. No background synchronization, agent launch, model call or remote service is involved. A snapshot can contain sensitive prompts, tool output and reasoning. Only import content you trust and may retain locally.

The SSH account needs `node` on its non-interactive PATH (use Node 24). Each request runs a one-shot reader via BatchMode SSH with a 30-second timeout. It scans Codex `$CODEX_HOME/sessions` (default `~/.codex/sessions`) and Antigravity `~/.gemini/antigravity/brain` JSONL transcripts only. A discoverable session must declare the **same resolved directory** as the current Goal's remote workspace in its first 256 KiB. Child directories, unknown workspaces, database-only metadata, and compressed archives are not included.

| Method & Path | Contract |
| --- | --- |
| `GET /api/goals/:goalId/remote-sessions` | `200 { sessions: RemoteSessionSummary[] }`. Up to 200 matches from the newest 1,000 candidates scanned, including title, harness, size, timestamp and opaque revision key. |
| `GET /api/goals/:goalId/remote-sessions/:key` | Latest 128 KiB or less, parsed into `{ session, events, before, skippedLongLine }`. Request earlier pages with `?before=N` until zero. Preview indices are page-local; very long JSONL records may be skipped. |
| `POST /api/goals/:goalId/remote-sessions/:key/import` | `{ taskId? }` → `201 { point, run }`. Defaults to the first active Task or creates one if absent (optional `newTaskTitle`). Maximum 32 MiB per transcript. Each import creates a separate snapshot; do not blindly retry. |

The server selects the host and workspace from the Goal, never from a browser-supplied path. Refresh the listing after a `409` (source changed or unavailable). Invalid targets return `400`, oversized imports `413`, and SSH or reader failures `502`. Browsing does not persist session data. Import stores normalized events, including a source marker, not a live thread. The Point is `done` with a `native_import` conclusion and no native session binding. Use its Point ID with `read-session` or add it as an upstream for `card_and_read`; it cannot be resumed, appended to or forked as a local CLI thread.

## Native session organization

**Select.** Local listing scans AGY, Claude Code, Codex, Cursor (`agent-transcripts`) and DSH transcripts. The listing may include `cwd` and `startedAt` when present in the transcript header or companion metadata. AGY `.db` entries are metadata only (`importable: false`). A session is `alreadyImported` if its native ID appears on a Point or a historical Run (including non-resumable imported Cursor and DSH transcripts tracked by `nativeSessionPath`). The parallel arrays `importedGoalIds` and `importedGoalTitles` contain one entry per matching Goal, including archived Goals. A binding in one Goal does not prevent import into another.

For both POST requests, send **1–50** items as `{ harness, sessionId, path, title?, cwd? }` using the exact harness, ID and path from the listing. Both endpoints recheck file identity and containment under the native session roots. Invalid selections, untrusted paths and metadata-only files return `400`. See the [shared contracts](../shared/types.ts) for the draft and result types.

**Preview.** Each digest reads at most the first 32 KiB and last 64 KiB of a transcript. Inspect `plan.goals` and `plan.warnings` before writing anything.

- `mode: "deterministic"` (default) uses no model. Each normalized directory becomes a Goal with one Task ordered by `startedAt` or, if unavailable, `updatedAt`. Unknown directories form a separate group using the server working directory. Chronology alone creates no edges.
- `mode: "ai"` invokes a read-only planner (potentially billable; choose `claude`, `codex`, `agy`, `dsh` or `cursor` for `harness`, or omit it to use `defaultHarness`; optional `model` except for DSH). Only L0 fields enter the prompt: `sessionId`, `harness`, `cwd`, `startedAt`, `updatedAt`, `title` (120 characters), `firstPrompt` (300) and `lastSummary` (400). These excerpts can contain sensitive text. The planner receives neither the transcript file path nor the full event log. It can suggest up to two follow-ups per Task but cannot select an existing target Goal. On planner failure, timeout (90 seconds) or invalid JSON, expect `502` and retry the preview in deterministic mode.

**Review.** A Goal draft contains `title`, `cwd`, optional `description` and `tasks`. Each Task has a `title`, optional `description`, and `sessionIds`. Optional `edges: [{ from, to }]` use session IDs: the destination builds on the source. Optional `followUps: [{ title, prompt, dependsOn? }]` require nonblank text; `dependsOn` lists session IDs in the same Goal. References may cross Tasks, never Goals.

The validator keeps the first placement of each selected ID, removes unknown IDs and empty groups, and recovers omissions in a matching directory or a new fallback Goal. **To exclude a session, remove it from the selection as well as the draft.** A proposed directory must match a member session or the validator uses the most common member directory, then the server working directory. Invalid, duplicate, self-referencing and cyclic edges are dropped.

When removing a session, also drop its incident edges and follow-ups that require it. Simply shortening `dependsOn` can make a suggestion runnable without its intended input. The web preview prunes these references without another planning call.

**Commit.** Send the reviewed nonempty `goals` array, not the enclosing plan, alongside `sessions`. The server validates the drafts again. Omit `targetGoalId` to create a Goal or set it to append Tasks to an existing Goal (`404` if missing, `400` if archived). Existing native IDs in that Goal are skipped and can still be referenced by dependencies. A conflict with the existing graph can return `409`.

The server parses each distinct transcript locally before the SQLite transaction and cleans up staged event files on rollback. Imports become `done` Points with `version: 1`, `sessionVersion: 0`, conclusion source `native_import` and Run `sessionStrategy: null`. Follow-ups become unlocked `pending` Points. After success, each affected Goal emits `graph.changed`, and creating any new Goal also broadcasts `goals.changed`. The response includes `totalImportedPoints`, `totalFollowUpPoints` and `goals: [{ goal, created, createdTaskIds, createdPointIds, skippedSessionIds, createdEdgeCount }]`. Do not blindly retry a commit: new Goals, Tasks and follow-ups are not deduplicated.
