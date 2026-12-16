# Trifold Agent Playbook — Operator, Worker & RSI Protocol

Operational specification for AI agents controlling Trifold as a Steward/Operator, executing inside a Point as a Worker, and performing Recursive Self-Improvement (RSI) on the Trifold repository itself.
Root architecture & invariants: `AGENTS.md`.

## Cold start and handoff

**Already running a Point?** Use the [injected worker environment](#21-worker-skill-and-injected-environment-variables). Do not start another server, install files or replace the caller IDs.

**Setting up as an operator?** Run from the intended local workspace with the server's environment. Use Node 22.18+ on the 22.x line or Node 24+. On older runtimes, `npx -p node@24 npx trifold doctor --json` runs the npm release under a temporary Node 24. For the npm release, prefix commands with `npx` (for example, `npx trifold doctor --json`) or install once with `npm install -g trifold`. For an unreleased checkout, use `node bin/trifold.mjs` instead of `trifold`; build the UI with `npm ci` and `npm run build:web` before serving.

```bash
trifold doctor                         # human-readable
trifold doctor --json                  # one report on stdout, even if prerequisites fail
trifold doctor --json --ssh "$target" --remote-cwd "$directory"  # authorized SSH only
```

The default check needs no running server. It does not open the Trifold store, install anything, list models or start a worker. It executes local binaries, so use trusted PATH entries and overrides.

- **Exit status:** `0` / `ok: true` requires a supported Node version, at least one `eligible` harness for the default `workspace-write` mode, and a successful SSH directory check if requested. Otherwise expect `1`. On an unsupported Node version only `ok`, `node` and `detail` are returned. Invalid arguments produce a CLI error on stderr, not a report.
- **Choose a harness:** inspect `harnesses[]` by `kind`. Check `version` and `sandbox`: `eligible` means the local prerequisites passed, `blocked` means a prerequisite failed, and `unknown` means CLI help did not confirm sandbox support. Follow `detail` rather than automatically relaxing permissions. Probes check `--version`, Claude Code platform and version, sandbox flags in Codex, AGY and Cursor help, Cursor local approval mode, and the DSH version gate. They do **not** verify login, credits, profiles, Claude Code's merged write grants or actual sandbox execution. The [runner](#12-context-compilation--kv-cache-reuse-get-apipointsidcontext) makes the final launch checks.
- **Optional integrations:** `skillInstalled` uses the [compiler's lookup](#21-worker-skill-and-injected-environment-variables) for each harness, not proof of loading. `mcp.ok` verifies local stdio initialization and tool discovery, not client registration or API access. To use MCP, configure the client to launch `trifold mcp` with the right environment (see [MCP contract](#24-mcp-stdio-server-contract)). Doctor is CLI-only.
- **SSH:** `ssh` is `null` unless `--ssh` names a trusted host. This makes a real BatchMode connection, checks the directory (default `~`) and reports `ok`, `latencyMs` and, on success, [reuse](#ssh-connection-reuse). The check can create a master. Disabled or unknown reuse does not fail connectivity. Claude Code, AGY and Cursor are blocked for SSH under `workspace-write`.

**Take over read-only first.** Check `GET /api/health` on the intended server and compare its harnesses and permission mode with the local report. If no server is running, start `trifold serve` only when authorized. Select the Goal by ID from `GET /api/goals`, then run `trifold graph --goal <goalId>` against the same `TRIFOLD_API_URL`. Verify the workspace, human gates, `autoAdvance` and `liveRunIds` before changing anything. [Preview context](#12-context-compilation--kv-cache-reuse-get-apipointsidcontext) and obtain authorization before launching billable work.

### Starting the app

`npx trifold` (or the installed `trifold` with no arguments) starts the server, prints the URL and requests a browser window after binding. If the opener fails, open the printed URL manually. Use `trifold serve` or `trifold --no-open` for automation. Both accept the same options:

```bash
trifold serve --host 127.0.0.1 --port 0 --data-dir ./demo-data
```

Flags override `TRIFOLD_HOST`, `TRIFOLD_PORT` (then `PORT`) and `TRIFOLD_DATA_DIR`. Defaults are `127.0.0.1`, `4319` and `~/.trifold`. Port 0 requests an OS-assigned port; set `TRIFOLD_API_URL` to the printed URL for external CLI/MCP clients. Workers receive it automatically. Keep this unauthenticated control plane on loopback. Use a distinct store per server. On first launch the example uses the `starter` directory inside the store, not the npm cache. Stop with Ctrl+C.

---

## 1. Steward / Operator Protocol (HTTP API)

Default control-plane base URL: `http://127.0.0.1:4319` (`TRIFOLD_HOST` / `TRIFOLD_PORT`).
`/api` returns `403` when `Origin` is present and does not exactly match the server (scheme, host and port), or when `Host` is not loopback, an IP address or the `TRIFOLD_HOST` name. CLI/MCP clients send no `Origin`; the Vite dev proxy removes it for its own pages only.
Request bodies are JSON (max 4 MB). Error shape: `{ "error": "<message>" }`.
All IDs use prefixed 8-hex-char tokens: `g_` (Goal), `t_` (Task), `p_` (Point), `e_` (Edge), `r_` (Run), `cr_` (CrossRead).

### 1.1 Complete HTTP Endpoint Contract

#### Health, Events & Native Sessions
| Method & Path | Query / Body | Response & Semantics |
| --- | --- | --- |
| `GET /api/health` | — | `200 { ok: true, harnesses: HarnessStatus[], settings: TrifoldSettings, dataDir, activeRunCount: number, activeRunGoalIds: string[] }` — live binary detection (`claude`, `codex`, `agy`, `dsh`, `cursor`), discovered local models, and persisted settings (`defaultEffort` defaults to `'high'`, `permissionMode` defaults to `'workspace-write'`). The count includes all live runs across Goals, even if a Run record is missing. The list contains sorted, distinct Goal IDs from available records. |
| `GET /api/settings` | — | `200 { settings: TrifoldSettings }` (`defaultEffort: "low"\|"medium"\|"high"\|"xhigh"\|"max"`, `permissionMode: "workspace-write"\|"full-access"`, `defaultModels: { claude?, codex?, agy?, dsh?, cursor? }`). |
| `PATCH /api/settings` | `{ defaultEffort?, permissionMode?, defaultModels?: { claude?: string\|null, codex?: string\|null, agy?: string\|null, dsh?: string\|null, cursor?: string\|null } }` | `200 { settings, harnesses }`. Persists runtime defaults in SQLite (`null` clears a harness default model back to CLI auto-default). Leave `dsh` unset: the headless profile selects the model. |
| `GET /api/events` | `?goalId=<id>` (optional) | `text/event-stream` SSE. Immediate `heartbeat` frame, then 15s keepalive. Event `type`: `graph.changed`, `run.started`, `run.event`, `run.delta`, `run.completed`, `session.cross_read`, `heartbeat`. `run.delta` carries a chunk of live answer text (Claude Code and AGY) and is not stored; the next `run.event` replaces it. |
| `GET /api/native-sessions` | `?harness=all\|claude\|codex\|agy\|dsh\|cursor&limit=50` (defaults: `all`, `50`; limit clamped to `1..1000`) | `200 { sessions: NativeSessionSummary[] }` with import eligibility, top-level Claude Code, [Cursor](#cursor-agent) and [DSH](#deepseek-harness-dsh) transcripts, Codex `.jsonl`/`.jsonl.zst` and `state_*.sqlite` metadata, Antigravity `conversation_summaries.db` workspace metadata, and existing Goal bindings (skips internal subagents and Trifold internal planner runs). |
| `POST /api/native-sessions/organize` | `{ sessions: OrganizeSessionItem[], mode?, harness?, model? }` | `200 { plan: OrganizeSessionsPlan, digests: NativeSessionSummary[] }` — preview only. |
| `POST /api/native-sessions/commit-goals` | `{ goals: OrganizedGoalDraft[], sessions: OrganizeSessionItem[] }` | `201 CommitOrganizedGoalsResult` — one transaction for the entire batch. |
| `POST /api/system/pick-directory` | `{ initialPath? }` | `200 { path, cancelled }` via native OS folder picker (`501` if unavailable in headless/unsupported environment). |
| `GET /api/system/ssh-hosts` | — | `200 { hosts: Array<{ alias, hostName?, user? }> }` parsed read-only from `~/.ssh/config` and `Include` files (skips wildcard patterns; never reads keys). |
| `POST /api/system/ssh-directories` | `{ sshTarget, remoteCwd }` | `200 { path, directories, truncated }`: absolute path and up to 100 immediate, non-hidden child directory names. Invalid inputs return `400`; SSH, directory access or response errors return `502`. |
| `POST /api/system/test-ssh` | `{ sshTarget, remoteCwd }` | `200 SshTestResult` (`ok`, `sshTarget`, `remoteCwd`, `resolvedRemoteCwd?`, `error?`, `latencyMs`, `reuse?`). Validates target/path (`400` on invalid input) and runs non-interactive `ssh -o BatchMode=yes -o ConnectTimeout=5 -- <sshTarget> "cd ... && pwd"`. |

**Worker readiness.** Health applies the current permission mode to cached local CLI probes. Use `GET /api/health?refresh=true` to recheck installed tools and models. Under `workspace-write`, an unsupported Claude Code platform or version and a blocked Cursor approval mode make the corresponding tool unavailable. Switching permissions recomputes availability without launching a model. Inspect `detail` in Settings. This is not a login, credit, workspace or launch guarantee; the runner still checks the actual invocation.

Use `harnesses[].available` for worker selection, not a nonempty `binaryPath` or model list. A blocked tool can still report models; a ready Cursor CLI can have none. DSH uses its headless profile and a configured model override blocks readiness. Doctor evaluates the default sandbox, not the server's saved permission mode.

New and continuation dialogs list only ready tools. If a selection disappears, choose again before running. With no confirmed tools you can still create a Point bound to Codex without starting a run. This does not turn off Goal auto-advance or change existing bindings. The starter selects the first executable before asynchronous health checks; verify its bindings separately.

#### SSH directory selection

When creating or editing a Goal, select the SSH target first. The directory field suggests distinct paths from existing Goals with the same target, including archived Goals. These are saved values, not proof of connectivity. Typing sends no SSH requests.

Click the folder button to browse from the entered directory or `~` when blank. Each navigation runs one read-only BatchMode SSH command using a POSIX shell (8-second timeout). Selecting the directory fills the draft; it does not save the Goal. Type hidden or unlisted paths manually and use the connection test to verify them. Trifold stores no separate path history, directory listings or SSH credentials.

#### SSH connection reuse

**Test connection** checks the directory first. Its latency includes the SSH command but excludes the following local diagnostics. On success Trifold checks effective settings with `ssh -G` and, when a control path exists, the master with `ssh -O check`. Run pre-flight skips both probes.

Successful checks taking at least 1,000 ms show a retest hint and a copyable configuration for comparison. A slow command alone does not mean reuse is disabled.

- `available`: a master answered **after** the directory check. The check may have created it; test again to measure a warm command.
- `configured`: automatic persistence is configured but no master was confirmed. Check the socket directory and permissions.
- `disabled`: no automatic persistent reuse detected. To opt in, use the sidebar’s copy button and put the options at the start of the matching host-specific block in `~/.ssh/config`. This affects other clients using that host too. The suggested master expires after five idle minutes.
- `unknown`: the effective configuration could not be read. This does not fail a successful workspace check.

Switching a local Goal to SSH without an explicit `cwd` allocates the same isolated scratch directory as creating an SSH Goal. Editing an existing SSH target preserves its scratch directory. On every inherited or resumed turn the worker receives the current SSH instructions or an explicit return to local execution, even after a failure, stop or human answer.

A manual start or ready wave checks its SSH workspace once before creating any Run. While waiting, the Point is reserved, not live. Stop cancels its launch. The runner rechecks the workspace and Point, and re-evaluates wave eligibility (including automatic gates and available slots) before dispatch. A duplicate, cancelled or conflicting manual start returns `409`; failed connectivity returns `502`. For `answer` with `rerunPoint: true`, an SSH pre-flight failure leaves the decision and gate unchanged.

Trifold does not edit SSH configuration or replay remote commands. Batch independent read-only checks in one SSH invocation when practical.

#### SSH session browsing and snapshots

In an SSH Goal, open the SSH badge in the top bar or the SSH Sessions tab in the session import dialog. Use Preview for read-only browsing, or Import Snapshot to copy one transcript into the selected Task as a local Point. No background synchronization, agent launch, model call or remote service is involved. A snapshot can contain sensitive prompts, tool output and reasoning. Only import content you trust and may retain locally.

The SSH account needs `node` on its non-interactive PATH (use Node 24). Each request runs a one-shot reader via BatchMode SSH with a 30-second timeout. It scans Codex `$CODEX_HOME/sessions` (default `~/.codex/sessions`) and Antigravity `~/.gemini/antigravity/brain` JSONL transcripts only. A discoverable session must declare the **same resolved directory** as the current Goal's remote workspace in its first 256 KiB. Child directories, unknown workspaces, database-only metadata, and compressed archives are not included.

| Method & Path | Contract |
| --- | --- |
| `GET /api/goals/:goalId/remote-sessions` | `200 { sessions: RemoteSessionSummary[] }`. Up to 200 matches from the newest 1,000 candidates scanned, including title, harness, size, timestamp and opaque revision key. |
| `GET /api/goals/:goalId/remote-sessions/:key` | Latest 128 KiB or less, parsed into `{ session, events, before, skippedLongLine }`. Request earlier pages with `?before=N` until zero. Preview indices are page-local; very long JSONL records may be skipped. |
| `POST /api/goals/:goalId/remote-sessions/:key/import` | `{ taskId? }` → `201 { point, run }`. Defaults to the first Task or creates one if absent (optional `newTaskTitle`). Maximum 32 MiB per transcript. Each import creates a separate snapshot; do not blindly retry. |

The server selects the host and workspace from the Goal, never from a browser-supplied path. Refresh the listing after a `409` (source changed or unavailable). Invalid targets return `400`, oversized imports `413`, and SSH or reader failures `502`. Browsing does not persist session data. Import stores normalized events, including a source marker, not a live thread. The Point is `done` with a `native_import` conclusion and no native session binding. Use its Point ID with `read-session` or add it as an upstream for `card_and_read`; it cannot be resumed, appended to or forked as a local CLI thread.

#### Native session organization

**Select.** Local listing scans AGY, Claude Code, Codex, Cursor (`agent-transcripts`) and DSH transcripts. The listing may include `cwd` and `startedAt` when present in the transcript header or companion metadata. AGY `.db` entries are metadata only (`importable: false`). A session is `alreadyImported` if its native ID appears on a Point or a historical Run (including non-resumable imported Cursor and DSH transcripts tracked by `nativeSessionPath`). The parallel arrays `importedGoalIds` and `importedGoalTitles` contain one entry per matching Goal, including archived Goals. A binding in one Goal does not prevent import into another.

For both POST requests, send **1–50** items as `{ harness, sessionId, path, title?, cwd? }` using the exact harness, ID and path from the listing. Both endpoints recheck file identity and containment under the native session roots. Invalid selections, untrusted paths and metadata-only files return `400`. See the [shared contracts](../shared/types.ts) for the draft and result types.

**Preview.** Each digest reads at most the first 32 KiB and last 64 KiB of a transcript. Inspect `plan.goals` and `plan.warnings` before writing anything.

- `mode: "deterministic"` (default) uses no model. Each normalized directory becomes a Goal with one Task ordered by `startedAt` or, if unavailable, `updatedAt`. Unknown directories form a separate group using the server working directory. Chronology alone creates no edges.
- `mode: "ai"` invokes a read-only planner (potentially billable; choose `claude`, `codex` (default), `agy`, `dsh` or `cursor` for `harness`; optional `model` except for DSH). Only L0 fields enter the prompt: `sessionId`, `harness`, `cwd`, `startedAt`, `updatedAt`, `title` (120 characters), `firstPrompt` (300) and `lastSummary` (400). These excerpts can contain sensitive text. The planner receives neither the transcript file path nor the full event log. It can suggest up to two follow-ups per Task but cannot select an existing target Goal. On planner failure, timeout (90 seconds) or invalid JSON, expect `502` and retry the preview in deterministic mode.

**Review.** A Goal draft contains `title`, `cwd`, optional `description` and `tasks`. Each Task has a `title`, optional `description`, and `sessionIds`. Optional `edges: [{ from, to }]` use session IDs: the destination builds on the source. Optional `followUps: [{ title, prompt, dependsOn? }]` require nonblank text; `dependsOn` lists session IDs in the same Goal. References may cross Tasks, never Goals.

The validator keeps the first placement of each selected ID, removes unknown IDs and empty groups, and recovers omissions in a matching directory or a new fallback Goal. **To exclude a session, remove it from the selection as well as the draft.** A proposed directory must match a member session or the validator uses the most common member directory, then the server working directory. Invalid, duplicate, self-referencing and cyclic edges are dropped.

When removing a session, also drop its incident edges and follow-ups that require it. Simply shortening `dependsOn` can make a suggestion runnable without its intended input. The web preview prunes these references without another planning call.

**Commit.** Send the reviewed nonempty `goals` array, not the enclosing plan, alongside `sessions`. The server validates the drafts again. Omit `targetGoalId` to create a Goal or set it to append Tasks to an existing Goal (`404` if missing, `400` if archived). Existing native IDs in that Goal are skipped and can still be referenced by dependencies. A conflict with the existing graph can return `409`.

The server parses each distinct transcript locally before the SQLite transaction and cleans up staged event files on rollback. Imports become `done` Points with `version: 1`, `sessionVersion: 0`, conclusion source `native_import` and Run `sessionStrategy: null`. Follow-ups become unlocked `pending` Points. After success, each affected Goal emits `graph.changed`. The response includes `totalImportedPoints`, `totalFollowUpPoints` and `goals: [{ goal, created, createdTaskIds, createdPointIds, skippedSessionIds, createdEdgeCount }]`. Do not blindly retry a commit: new Goals, Tasks and follow-ups are not deduplicated.

#### Goals, Tasks, Points & Edges
| Method & Path | Body / Params | Response & Side Effects |
| --- | --- | --- |
| `GET /api/goals` | — | `200 { goals: Goal[] }` includes archived Goals. Order: `archived ASC, pinned DESC, updatedAt DESC, rowid DESC`. |
| `POST /api/goals` | `{ title, description?, cwd?, remote?: { sshTarget, remoteCwd }\|null, maxAutoSpawns?: number }` | `201 { goal }`. Creates one default Task. `cwd` defaults to server `process.cwd()` for local Goals, or an isolated empty scratch directory under `<dataDir>/remote-workspaces/<goalId>` when `remote` is set and `cwd` is omitted. New Goals start with `autoAdvance`, `pinned` and `archived` all `false`. Migration defaults missing flags to `false` and `remote` to `null`. |
| `PATCH /api/goals/:goalId` | `{ title?, description?, cwd?, remote?: { sshTarget, remoteCwd }\|null, autoAdvance?: boolean, maxAutoSpawns?: number, pinned?: boolean, archived?: boolean }` | `200 { goal, staledPointIds }`. Invalid flags, quotas, malformed `remote` or conflicting requests return 400 (see below). Sending `autoAdvance: true` triggers a readiness check (§1.3). Changing `description`, `cwd` or `remote` invalidates completed work goal-wide (subject to the gate rules below) and bumps active running Points so in-flight runs finish `stale` instead of advancing downstream. |
| `DELETE /api/goals/:goalId` | — | `200 { ok: true }`. Stops workers, then cascades tasks, points, edges, runs and cross-reads. `?refuseLive=true` on this and the two deletes below returns `409` before stopping anything if a run is live. |
| `GET /api/goals/:goalId/graph` | — | `200 GoalGraphSnapshot` (`goal`, `tasks`, `points`, `edges`, `runsByPoint`, `crossReads`, `liveRunIds`, `resumingPointIds`). |
| `POST /api/goals/:goalId/tasks` | `{ title, description? }` | `201 { task }`. |
| `PATCH /api/tasks/:taskId` | `{ title?, description? }` | `200 { task, staledPointIds }`. Changing `description` invalidates completed Points in the Task and their descendants, and bumps running Points in the Task so in-flight runs finish `stale`. |
| `DELETE /api/tasks/:taskId` | — | `200 { ok: true }`. Stops workers, then cascades points in task. |
| `POST /api/goals/:goalId/points` | `{ title, prompt?, taskId?, harness?, model?, effort?, lockedByHuman?, dependsOn?, insertBefore?, callerPointId?, runId? }` | `201 { point, edges }`. `prompt` defaults to `title`; `harness` defaults to `'codex'`; `lockedByHuman` defaults to `false` (must be boolean if sent). Adds incoming and outgoing edges atomically. |
| `PATCH /api/points/:pointId` | `UpdatePointInput` (`title?`, `prompt?`, `lockedByHuman?`, `harness?`, `model?`, `effort?`, `status?`, `conclusion?`, `pendingQuestion?`, `staleReason?`, `taskId?`) | `200 { point, staledPointIds }`. Changing `prompt` auto-sets `lockedByHuman: true` (unless explicitly passed), marks `done` self `stale` (if conclusion/status not also changed), bumps `version`, and propagates `stale` downstream. Changing `conclusion` also bumps `version` and propagates `stale`. |
| `POST /api/points/:pointId/move` | `{ targetGoalId?: string, targetTaskId?: string }` | `200 { point, sourceGoalId, targetGoalId, removedEdgeCount, staledPointIds }`. Supply at least one destination ID. See move rules below. |
| `DELETE /api/points/:pointId` | — | Stops any active run first, then deletes point (`200 { ok: true }`). |
| `POST /api/goals/:goalId/edges` | `{ fromPointId, toPointId, callerPointId?, runId? }` | `201 { edge }` ("`toPoint` builds on `fromPoint`"). Returns `409` on cycle, self-edge, or duplicate pair. |
| `DELETE /api/edges/:edgeId` | — | `200 { ok: true }`. |

**Deletion and retention.** Deleting a Point, directly or through its Task or Goal, removes its Run records. After SQLite commits and before responding, Trifold attempts to remove each local event log and lock under `<dataDir>/runs/<uuid>/` unless another Run still references the log. Rollback preserves logs. Task and Goal deletion return `409` if a new worker is still active after stopping the original workers.

This is not a secure erase. A crash or filesystem error can leave files behind; unexpected cleanup errors are logged, not reported as failed database deletes. Trifold does not sweep old or unrecognized paths, edit surviving Runs, delete native sessions or undo workspace changes. A native session can appear as unimported once its last binding is gone.

**Bounded worker changes (V0.8).** `Goal.maxAutoSpawns` defaults to 20 for new Goals. POST and PATCH accept only integers from 0 through 200; invalid values return `400` without partial writes. Upgrades preserve every stored limit (including 0); Goals predating the quota keep the historical migration default of 4. Changing the limit alone neither enables dispatch nor removes Points, and does not change the three-run auto-advance cap. The bottom-left Settings modal shows current usage / limit with a numeric stepper and wheel control.

- **Add only.** `dependsOn` and `insertBefore` are arrays of nonblank Point IDs in this Goal. Each dependency points to the new Point; the new Point points to each insertion target. Existing edges remain. A malformed list, missing endpoint or foreign endpoint returns `400`; a cycle or duplicate returns `409`. Either failure rolls back the Point and all its edges.
- **Identify the worker.** Supply a nonblank `runId` in the body or `X-Trifold-Run-Id` header (invalid value or `callerPointId` without `runId`: `400`). For both mutations the server checks, in the write transaction, that the Run belongs to this Goal, is `running`, matches the caller's `activeRunId` and agrees with `callerPointId` if supplied. Missing, stopped, ended, superseded or mismatched Runs return `409`. Stop rather than retrying as a manual caller.
- **Count current children, not attempts.** Worker spawns set `Point.spawnedByRunId` from the verified Run. Count all Points in this Goal with non-null lineage, including completed ones. At or above the limit, spawning returns `409 Auto-spawn limit reached`: call `ask-human` and stop. Zero blocks all new worker spawns. Links do not consume quota. Without a Run ID the endpoints handle manual edits, which do not consume quota or assign lineage.
- **Audit.** Successful worker spawns and links append a `graph_op` to the caller's timeline and publish `run.event`. Its `targetPointId` identifies the child or link destination. Resolve the parent by finding the spawning Run in `runsByPoint`; it may no longer be in this snapshot after a move or deletion. Legacy Points have null lineage.

**Pinning and archiving (V0.6).** Setting `Goal.archived` to `true` clears `Goal.pinned` and `Goal.autoAdvance` without stopping live workers. Setting `pinned: true` restores an archived Goal. Sending both `pinned: true` and `archived: true` returns 400. The server also rejects `autoAdvance: true` if the Goal is already archived or the request archives it. Restore first with `{"archived":false}` or `{"pinned":true}`, then explicitly enable auto-advance in a separate PATCH if authorized.

**Switching harnesses.** A Point PATCH or graph patch that changes the harness clears the native session ID, path and synchronization version, and resets the model unless a replacement is supplied. The same harness keeps its binding. A switch during an active Run returns 409, even after an early commit. Run history remains available via `read-session`; the old thread cannot be resumed or inherited by the new harness. On startup, Trifold checks the latest successful Run for the same Point and session ID, falling back to the latest matching Run if none succeeded. A different harness detaches the binding. A failed resume cannot override a successful Run’s session ownership.

**Moving a Point (V0.6).** Both IDs must be non-empty strings when supplied. Omitting `targetGoalId` means the current Goal, not the Goal of the supplied Task. Omitting `targetTaskId` selects the destination's first Task or creates a default Task if none exists. Missing or invalid input and a missing or mismatched Task return 400. A missing Point or destination Goal returns 404. A `running` Point or any Point with an `activeRunId` returns 409, even after an early commit.

- **Same Goal:** Only the Task and update time change. Edges, cross-reads and Runs remain intact. The response reports `removedEdgeCount: 0` and `staledPointIds: []`.
- **Different Goal:** One transaction marks completed source descendants stale under the usual gate rules, removes all incoming and outgoing edges and cross-reads involving the Point, moves the Point and its Runs to the destination, and clears the Point's inheritable `nativeSessionId`, `nativeSessionPath`, and `sessionVersion` while preserving `lastRunId` and full Run history for audit and `read-session`. The Point keeps its ID, status, version, and human lock. The response counts removed edges, not cross-reads. Check `staledPointIds` in the source Goal and recreate any needed dependencies in the destination.

Each affected Goal receives a `graph.changed` event after commit. Moving a Point does not start a run. Because inheritable session pointers are detached across Goals, default `auto` starts downstream Points `fresh` with the new Goal description, Task description, and `cwd`, while keeping the moved Point's L0 card and `read-session` access (§1.2).

#### Transactional Patching, Planning & Native Import
| Method & Path | Body | Response & Semantics |
| --- | --- | --- |
| `POST /api/goals/:goalId/apply-patch` | `{ ops: GraphPatchOp[], reason? }` | `200 { createdTaskIds, createdPointIds, staledPointIds, snapshot }`. Atomic SQLite transaction (`BEGIN IMMEDIATE`). Supports `tempId` forward-references within `ops`. |
| `POST /api/goals/:goalId/plan` | `{ instruction, harness?, apply? }` | `200 PlanResult`. Runs read-only sandboxed planner (default `codex`, 180s timeout, all `TRIFOLD_*` env vars stripped). Applies patch only when `apply: true`. |
| `POST /api/goals/:goalId/import-native-session` | `{ harness, sessionId, path, taskId?, title? }` | `201 { point, run }`. Verifies `path` matches canonical session file; rejects `.db` metadata-only files. |

Allowed `GraphPatchOp` union (`server/src/core/graph.ts`):
- `{ op: "create_task", title, tempId?, description? }`
- `{ op: "create_point", taskId, title, prompt, tempId?, harness?: "claude"|"codex"|"agy"|"dsh"|"cursor", model?, effort?, dependsOn?: string[] }`
- `{ op: "update_point", pointId, title?, prompt?, harness?, model?, effort? }` — **human lock rule**: if `point.lockedByHuman === true`, `title` and `prompt` are silently ignored; `harness`/`model` updates still apply and trigger version bump + stale propagation; `effort` alone does neither, and `null` follows the default.
- `{ op: "add_edge", fromPointId, toPointId }`

#### Execution, Context Inspection, Gates & Session Reading
| Method & Path | Query / Body | Response & Semantics |
| --- | --- | --- |
| `POST /api/goals/:goalId/run-ready` | `{ includeStale?: boolean, maxConcurrency?: number }` | `200 { startedRuns: Run[], skippedPointIds: string[] }`. Defaults: `includeStale: false`, `maxConcurrency: 3`. Starts ready points (`pending`, plus `stale` if `includeStale`) whose whole chain of upstreams is `done`, capped by `maxConcurrency - currentActiveInGoal`. |
| `POST /api/points/:pointId/fork` | `{ title?, prompt?, harness?, model? }` | `201 { point, edges }`. Copies `taskId`, incoming dependency edges, and `lockedByHuman`. Default title: `<title> (alternative)`. |
| `GET /api/points/:pointId/context` | `?mode=auto\|fresh\|resume&harness=claude\|codex\|agy\|dsh\|cursor&inheritFromPointId=<id>&inheritStrategy=auto\|append\|fork` | `200 PointContextPlan`. Dry-run preview of session inheritance strategy, cache attempt, sync deltas, upstream delivery modes, and exact `compiledPrompt`. Invalid `inheritStrategy` returns 400. |
| `POST /api/points/:pointId/run` | `{ mode?: "auto"\|"fresh"\|"resume", harness?, model?, effort?, inheritFromPointId?, inheritStrategy?: "auto"\|"append"\|"fork", extraInstruction?, refuseNeedsHuman?: boolean }` | `200 { run, point }`. `refuseNeedsHuman: true` returns 409 if the Point waits for a decision at launch; by default, running it drops the question. Invalid `inheritStrategy` returns 400 before dispatch. Returns 409 if a Run is active, the Point is a human gate that is not due yet, the inherited upstream still has an active process (wait for exit or pass `mode: "fresh"`), or the Point or workspace changed during SSH pre-flight; refresh and retry. Fails if `mode: "resume"` has no matching `nativeSessionId` for the selected harness. `effort` defaults to `Point.effort`, then `settings.defaultEffort` (`'high'`), lowered to the nearest level the model supports. An AGY model whose name ends in an effort keeps that effort. An explicit `effort` is passed unchanged except for DSH and Cursor, which reject overrides. |
| `POST /api/points/:pointId/stop` | — | `200 { ok: true, point }`. Sends `SIGTERM` to detached process group (`-pid`), escalates to `SIGKILL` after 3s. Marks run `stopped`; reverts `running` point to prior `stale` or `pending`. Also cancels a waiting [automatic resume](#unattended-recovery). |
| `POST /api/points/:pointId/answer` | `{ answer, rerunPoint?: boolean, questionId?: string }` | `200 { point, staledPointIds, run? }`. `409` if the Point is not `needs_human`, if `questionId` does not name its current question in its current Goal, or if a planned gate has unfinished inputs. All three are checked again when the answer is saved, after any SSH check. Appends decision to `prompt` and `conclusion` (`source: "human_edit"`), sets `lockedByHuman: true`, clears `pendingQuestion`/`staleReason`, bumps `version`, propagates `stale` downstream. If `rerunPoint: true`, immediately starts run (`resume` if `nativeSessionId` exists else `fresh`, delivered via updated `prompt` or `[SYNC DELTA]`); else sets status `done`, or `stale` with a reason if the Point or its inputs changed since the asking Run started, or an input is not `done`. The decision is kept, and later steps stay blocked until the Point runs again. |
| `GET /api/points/:pointId/session` | `?level=card\|index\|slice&from=0&limit=60&query=...&runId=...&callerPointId=...&maxChars=N&previewChars=N&eventIndex=I&includeRaw=true` | `200 SessionView`. `limit` clamped `1..200`; invalid budgets or indices return 400. See §2.3. When `callerPointId` is provided and differs from `pointId`, persists a `CrossReadRecord`, appends a `cross_read` event to caller's active run, and emits `session.cross_read` SSE. |
| `POST /api/points/:pointId/agent/commit` | `{ summary, artifacts?, highlights?, runId }` | `200 { point, staledPointIds }`. Requires `runId` (body or `X-Trifold-Run-Id`; `400` if omitted; `trifold commit` sends `TRIFOLD_RUN_ID` automatically) matching the currently `running` Point and active Run. Returns `409` for stopped, ended, already-committed, or superseded runs. Saves `conclusion` (`source: "agent_commit"`), clears the pending question, bumps the version, and propagates invalidation; returns `done` or `stale` as below. |
| `POST /api/points/:pointId/agent/ask-human` | `{ question, options?, runId }` | `200 { point }`. Requires `runId` (body or `X-Trifold-Run-Id`; `400` if omitted; `trifold ask-human` sends `TRIFOLD_RUN_ID` automatically) matching the currently `running` Point and active Run. Marks `needs_human`, records the asking Run in `pendingQuestion.runId`, and appends a `graph_op` event; returns `409` for stopped, ended, or superseded runs. |

**Completion and staleness (V0.4).** A run snapshots its point version and the ID → version map of its direct inputs at prompt compilation. Migration leaves unknown historical snapshots at `pointVersion: 0`, `upstreamVersions: {}` and untracked session versions at `null`. On stream extraction or explicit commit, the server checks the point version, dependency set, upstream versions and upstream `done` status in the same write transaction as the conclusion and downstream invalidation. Editing the Goal description/`cwd`, the Point's Task description, or the Point's own prompt while a run is active bumps the Point's version so the in-flight run finishes `stale` rather than `done`. Adding a new prerequisite edge into a completed Point (via `POST /edges`, `insertBefore`, or `add_edge`) immediately marks that Point and any completed descendants `stale`, blocking downstream readiness and `autoAdvance` until the new prerequisite and recomputed Point complete. If A changes while B runs in A → B → C, B keeps its result for audit but becomes `stale` with a reason. C stays blocked even with `includeStale: true`, and `autoAdvance` will not dispatch C. A successful process exit or HTTP 200 does **not** imply that B is ready for consumption. Inspect `point.status` and `staleReason`, resolve inputs and rerun B.

Invalidation traverses pending nodes. It marks completed descendants stale and preserves all unanswered gates, including worker questions. A decision a person made on a Point without Runs is asked again instead: it returns to `needs_human` with the same question, the previous answer and a new question ID, and is due once its inputs are `done`. Later steps that already ran stay `stale` after the new decision until someone reruns them. Check readiness before soliciting a decision.

### 1.2 Context Compilation & KV-Cache Reuse (`GET /api/points/:id/context`)

Always inspect `GET /api/points/:id/context` before triggering sensitive or expensive runs to verify the planned prefix and synchronization instructions. `kvCacheAttempted` (also exposed as legacy `kvCacheReuse`) means session reuse is planned, not that any provider cached tokens.

`mode` and `inheritStrategy` both default to `auto`. Only `mode=auto` selects an upstream. `mode=fresh` starts a new session; `mode=resume` requires the Point's own matching session (`resume_self`). Send the same options to preview and run, e.g. `?mode=auto&inheritStrategy=fork` and `{"mode":"auto","inheritStrategy":"fork"}`. Preview does not reserve a session.

In auto mode, `planPointContext` considers direct upstreams with the selected harness and a native session. It prefers an eligible `inheritFromPointId`, otherwise the same Task first, then most recently updated. Apply the first matching row to this candidate:

| Condition | Claude Code / Codex `sessionStrategy` | AGY / DSH / Cursor `sessionStrategy` |
| --- | --- | --- |
| No candidate or session already claimed | `fresh` | `fresh` |
| `inheritStrategy=append` | `append_upstream` | `append_upstream` |
| `inheritStrategy=fork` | `fork_upstream` | `fresh` |
| `auto`: detected lossy compaction or unreadable bound DSH log | `fresh` | `fresh` |
| `auto`: same Task and exactly one outgoing edge from the candidate | `append_upstream` | `append_upstream` |
| `auto`: multiple outgoing edges or different Task | `fork_upstream` | `fresh` |

**Isolation.** A session is claimed if any other Point in the Goal besides the candidate and current Point has the same native session ID. This includes ancestors: if A and B share a thread after A → B, C cannot inherit B's thread while A retains that ID. Even an explicit fork would copy the additional turns. The planner falls back to `fresh` + `card_and_read` rather than choosing another candidate. Count all outgoing edges, not just ready siblings. Forced append bypasses topology, not the claim check; do not schedule concurrent appends to one thread.

**Execution.** Append uses `claude -p --resume <upstreamId> ...`, `codex exec resume <upstreamId> -`, `agy --conversation <upstreamId> ...`, `cursor-agent --resume <upstreamId> ...` or `dsh --profile headless ... --session-id <upstreamId> -` and writes to the same thread, allowing immediate prefix reuse. Fork uses `claude -p --resume <upstreamId> --fork-session ...` or `codex exec fork <upstreamId> -` and leaves the original thread unchanged; reuse in the new thread is measured independently. Self-resume targets the Point's own ID. All three set `kvCacheAttempted: true` and use persisted `Run.mode: "resume"` with valid IDs; `fresh` sets it to false and uses `Run.mode: "fresh"`.

**History vs preview.** Read `Run.sessionStrategy` for the strategy used at launch. For legacy runs and native imports it is `null`: report only the coarse `Run.mode` (fresh or inheritance/resume). Never infer history from a new context preview. The drawer's mode selector applies to the next manual run only.

List runs, individual stale reruns in Review and **Create & run** request `auto`. This does not guarantee inheritance. A terminal resume command in Session refers to the selected historical Run, not the Point's current binding. It runs outside Trifold. The UI omits the command for DSH and for missing or unsafe IDs.

Upstream delivery mode (`UpstreamContextItem.delivery`) for each direct upstream:
- `inherited_prefix`: the chosen `inheritFromPointId` base; already in session prefix, omitted from L0 cards.
- `inline_text`: upstream has no `nativeSessionId` and no historical `lastRunId` (e.g., human-answered decision gate); inlined as `decision/inline` text (zero cross-read cost).
- `card_and_read`: other inputs with a native session or persisted Run history (cross-harness, parallel branches, cross-goal moved Points, or forced `fresh`). Read further by **Point ID**, not native session ID. L0 cards contain a prefix, Point ID, title, summary (up to 400 characters) and optional artifacts.

**What the worker receives (V0.5):**

| Strategy | Prompt content |
| --- | --- |
| `fresh` | Goal and description, cwd, Task and description, Point brief, direct upstream cards and conditional tool hints (§2.1). |
| `append_upstream` / `fork_upstream` | Inherited source reference, new Point brief, Task when crossing Tasks, and cards for other direct inputs. |
| `resume_self` | Short continuation cue and only new or changed direct cards since the latest successful run in this session. Without a matching run, send all direct cards. Keep all direct inputs in the version snapshot. |

**Prefix reuse.** Ordinary inheritance and resume skip the Goal, cwd and tool hints to avoid resending large briefs. An imported prefix (`native_import` or `sessionVersion: 0`) lacks Trifold context, so supply the current Goal, cwd, Task and conditional tool hints. Otherwise, resend the latest Goal, `cwd`, or Task block when the target or selected upstream carries the exact corresponding Goal-description, `cwd`, or Task-description change marker in the [context compiler](../server/src/core/context-compiler.ts). This does not replay unchanged cards. Use `fresh` if the prefix may be outdated and that reason is absent. Sync deltas, extra instructions and failure recovery still apply.

**Decision synchronization.** A native session represents `Point.sessionVersion`; answering a gate or editing a brief does not advance this marker. Fork/append inserts a high-priority `[SYNC DELTA …]` block if the inherited version is unknown, older than the point, or the conclusion is a human edit. Resume checks the current point similarly (unknown version requires revision beyond v1 or a human edit). Inspect `upstreams[].hasSyncDelta`, `syncDeltaReason` and `hasSelfSyncDelta`. The latest brief, summary, highlights and artifacts in that block take precedence over conflicting inherited history.

**Codex token accounting.** Before spawning fork or resume (including append), the runner reads the last valid `event_msg` → `token_count` → `info.total_token_usage` in the source rollout. When returned input tokens are at least that baseline, it stores `max(0, returned − baseline)` for each reported input, cached input, cache write and output counter. A missing non-input baseline field deducts nothing. With no baseline, missing input, or a smaller input count, the reported counters are kept as-is; they may not be comparable across CLI versions. Absent stream counters stay absent. Timing and cost are not differenced. Use persisted `Run.usage` for aggregation, not raw cumulative events; do not subtract again.

Harness invocation flags (`server/src/harnesses/runner.ts`):
- **Claude Code worker**: `claude -p --output-format stream-json --verbose [--model <model>] --effort <effort> --include-partial-messages --permission-mode bypassPermissions [--settings <JSON>] [--resume <id> [--fork-session]]`, with the prompt on stdin. It never asks for permission. Under `permissionMode: "workspace-write"` (default), `--settings` enables the CLI's sandbox, which confines shell commands and the built-in file tools to `goal.cwd`, with network access. Shell commands can also write to the CLI's own temporary folder, and the run fails if the sandbox cannot start. It does not cover hooks or MCP servers. The CLI merges path lists from every settings file, so a user setting could widen the limit. Before each limited run, Trifold verifies the selected binary with `--version` and checks its merged settings without running a model. It requires [Claude Code 2.1.314 or later](https://code.claude.com/docs/en/settings-reference#permissions-blockwritesoutsideworkingdirectories): older versions can echo the file-write restriction without enforcing it. A failed or unrecognized version probe or missing write-limit confirmation blocks launch. It refuses to start, and names the setting, when one of these allows outside writes: `permissions.additionalDirectories`, an `Edit(...)` allow rule with an absolute, home or parent path, `sandbox.filesystem.allowWrite` or `sandbox.excludedCommands`. It also refuses when the CLI does not answer. The sandbox blocks SSH, so Claude Code needs `"full-access"` for a Goal with `Goal.remote`. On Linux the sandbox has its own loopback, so workers could not call the Trifold API from it. Outside macOS the run therefore fails before launch with an explanation, until the user chooses `"full-access"`, which omits the sandbox. The user's own hooks, plugins, MCP servers, instructions and automatic memory load as usual, as they do for Codex and AGY; project settings load if the folder is trusted in Claude Code. Claude Code reports `input_tokens` without cache reads and writes; the parser adds them so `Run.usage.inputTokens` has the same meaning for every harness. Its `total_cost_usd` covers the whole session, so `Run.usage` sums `model_usage_since_last_result`, which includes subagents, over every result row of the run. The cost is omitted if any turn that used tokens did not report one. Without that field, tokens come from `usage` and the cost stays absent. Transcript import keeps only user and assistant messages, tool calls and results; it skips account, hook and subagent records.
- **Codex worker**: fresh, fork and resume pass `-m <model>` for a non-default model, `--json`, `-c model_reasoning_effort="<effort>"`, and `--skip-git-repo-check` (fresh also passes `-C <cwd>`). Under `permissionMode: "workspace-write"` (default), workers pass `-c approval_policy="never"`, `-c sandbox_mode="workspace-write"`, `-c sandbox_workspace_write.network_access=true`, `-c sandbox_workspace_write.writable_roots=[]` (and `--sandbox workspace-write` on fresh). The empty list drops extra writable folders from the user's `config.toml`. Under `permissionMode: "full-access"`, workers pass `--dangerously-bypass-approvals-and-sandbox` instead. Prompts arrive on stdin. Resume retries without `--json` only when the CLI rejects that flag before producing session output.
- **AGY worker**: `agy --output-format stream-json [--model <model>] [--effort <effort>] --mode <mode> ... [--conversation <id>] -p=<prompt>`. Under `permissionMode: "workspace-write"` the mode is `accept-edits` with `--sandbox` and session-only `--settings` that allow reads and web reads. AGY's sandbox blocks this machine's ports, so six more rules let only the worker commands of `node "$TRIFOLD_CLI"` run outside it: `graph`, `read-session`, `spawn-point`, `link`, `ask-human` and `commit`. AGY refuses everything else that would need approval, including MCP tools and `install-skill`. Never add `--dangerously-skip-permissions` here: it also approves leaving the sandbox. The sandbox blocks SSH, so AGY needs `"full-access"` for a Goal with `Goal.remote`. Under `"full-access"` the mode is `auto` with `--dangerously-skip-permissions` (`--effort <effort>` is passed by default unless the selected model already encodes a tier suffix and no explicit per-run `effort` override was given).
- **Planners**: graph-patch and AI session-organization planners always run read-only and sandboxed (`claude` without tools, hooks or session persistence, `codex` `read-only` + `--ephemeral`, `agy` `--mode plan --sandbox --disable-slash-commands`, `dsh` with `read-only` and `--approval-policy never`, Cursor with `--mode ask --sandbox enabled`) regardless of `permissionMode`.
- **Remote SSH Goals (`Goal.remote`)**: when `Goal.remote` (`{ sshTarget, remoteCwd }`) is configured, workers still execute via the local harness CLI in the Goal's local scratch `cwd`, receive a compact remote SSH execution contract in compiled context plus `TRIFOLD_SSH_TARGET` and `TRIFOLD_REMOTE_CWD` env vars, and `startPointRun` verifies non-interactive SSH connectivity and remote directory existence before spawning (returning `502` on pre-flight failure without burning tokens).

#### Cursor Agent

Use the Cursor CLI, not the editor launcher. Trifold looks for `cursor-agent`. If only `agent` is available, confirm that `agent --help` identifies **Cursor Agent** before setting `TRIFOLD_CURSOR_BIN` to its absolute path. Other tools also install an executable named `agent`. Detection checks capabilities, not authentication. Use that same executable for `login` and `status`, or supply `CURSOR_API_KEY` in the server environment. Open the Goal directory in Cursor CLI first and review the trust prompt yourself.

- **Launch:** `cursor-agent --print --output-format stream-json --sandbox enabled` reads the prompt on stdin. The CLI selects its model unless given `--model` via Point or settings. Omit `effort`. Only a successful `result` matching the opening chat can supply the conclusion. Token counts come from that result; input includes cache reads and writes.
- **Permissions:** planners add `--mode ask`. Turn off Run Everything (`approvalMode: unrestricted`) and remove `type: "insecure_none"` or outside `additionalReadwritePaths` in `~/.cursor/sandbox.json` and `<workspace>/.cursor/sandbox.json` before sandboxed runs or planning (malformed files are refused too). Only full-access workers use `--sandbox disabled --force`. Trifold never passes `--trust` or `--approve-mcps`. Use trusted local configuration and hooks. Limited workers are not supported for SSH Goals, and custom `sandbox.json` network policies or non-macOS sandboxes that block `127.0.0.1` may require `full-access` for worker CLI calls (`ask-human`, `commit`, `spawn-point`).
- **Sessions & local import:** resume and append use `--resume <chatId>`; fork falls back to fresh. Local import scans top-level `$CURSOR_DATA_DIR/projects/<project>/agent-transcripts/<id>/<id>.jsonl` (default `~/.cursor`), skipping `subagents/`, symlink escapes and Trifold internal planner runs. Only CLI chats with a matching `chats/<md5(cwd)>/<id>/store.db` for the target Goal workspace bind `nativeSessionId` for `--resume`; editor-only or cross-workspace transcripts import full history with `nativeSessionId: null` so downstream Points use `fresh` + `card_and_read` instead of opening an empty CLI store. A chat ID alone does not establish whether earlier turns were compacted.
- **Acceptance:** with authorization for two model calls, create a Cursor Point in a trusted disposable workspace under `workspace-write` asking it to create a small workspace file, remember a unique short word, and call `node "$TRIFOLD_CLI" ask-human`. Verify the file is written, outside writes are blocked by the sandbox, and the Point enters `needs_human`. After answering or completing, resume with an instruction to repeat the word without including it again and verify the answer and unchanged native ID.

#### DeepSeek Harness (dsh)

The minimum is `0.2.2-rc.1`: Trifold needs [explicit permission and approval options](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/bundle/headless/README.md) on both new and resumed runs. For new installations we recommend `npm install -g @deepseek-ai/dsh@0.3.0-rc.2`. Configure the [headless profile](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/packages/bundle/headless/README.md) in the server environment, including `DEEPSEEK_API_KEY` for the shipped route. Set `TRIFOLD_DSH_BIN` to an executable or put `dsh` on PATH. Detection checks the CLI version, not credentials. Omit `effort` and use the default model: the profile owns both.

- **Launch:** `dsh --profile headless --patch <policy> --json --permission-mode <mode> --approval-policy never [--session-id <id>] -` reads the prompt from stdin in the Goal workspace. Fresh runs omit the ID. Resume and append require the exact ID. There is no native fork; a fork request starts fresh with cards and on-demand reads.
- **Permissions:** workers use `workspace-write` or, only for full access, `danger-full-access`. Planners always use `read-only`. Calls requiring approval are denied. A temporary policy sets the workspace root, grants no additional roots and disables the bundled session-log upload; feedback telemetry is disabled separately. DSH may still allow writes to platform temporary directories in `workspace-write` mode. This does not block model requests or isolate arbitrary profile plugins, network services or MCP servers. Use trusted configuration.
- **Output:** JSON lines report committed text, thinking and tool activity, not token deltas. Only a completed `final` supplies the stream conclusion. Sum per-step usage once, including cache reads and writes in input. Missing counters stay unknown.
- **Local import:** scan the highest canonical generation (`session.jsonl[.zstd]` or `session.v1..v4.jsonl[.zstd]`) under `$DSH_HOME/sessions/<project>/<id>/` (default home: `~/.dsh`). Skip unsupported newer generations (`v5+`), ambiguous generations, symlink escapes, subagents, empty sessions and internal planner records. Limits: 32 MiB compressed and 64 MiB decoded. Only plain V4 headless sessions (without an `agentPreset` or `agent-preset/selected` event) imported into the original workspace bind `nativeSessionId` for `--session-id` resume/append; interactive preset sessions, legacy V0–V3 logs and cross-workspace imports preserve full history with `nativeSessionId: null` so downstream Points use `fresh` + `card_and_read`. A durable `compaction/summary` followed by a successful matching `compaction/end` blocks automatic inheritance, not explicit append or self-resume.

### 1.3 Operator Execution Pattern (Parallel Waves & Gates)

**Automatic dispatch (V0.8).** After checking the graph and obtaining authorization for worker costs, use the web toggle or `PATCH /api/goals/:id` with `{"autoAdvance":true}`. The setting persists. Dispatch itself uses no model tokens; workers can be billable. The PATCH response confirms the setting, not that any run started.

- Sending `true`, a successful agent commit, a non-rerun human answer, a worker exit leaving the Point `done` or its Run `failed`, or a server start triggers a check. An early commit can start independent work, but downstream Points wait for their direct upstream processes to exit before inheriting a session. No polling or planner is involved. After graph edits alone, send `true` again to request a check.
- Each check fills free slots up to **three live runs per Goal** with `pending` Points whose whole chain of inputs is `done`. Direct inputs are not enough: while earlier work is being redone, a finished step or decision after it is still based on the old version. It skips a Point whose latest Run a person stopped: run that one explicitly. A `stopped` Run that only a server exit ended (`Run.error` says so) does not hold its Point back. It never automatically retries `stale` Points, and `failed` Points only as [unattended recovery](#unattended-recovery) allows.
- Any `failed` Point, active human gate, or `needs_human` Point with an active or past Run or a conclusion pauses **all** automatic starts in the Goal, even on independent branches. The flag stays on. Resolve active gates or rerun failed Points explicitly.
- [`isActiveHumanGate`](../shared/human-gate.ts) checks only `needs_human` Points. A planned gate waits until **all direct inputs** are `done` (immediately if there are none). Editing its prompt changes its version but does not pause upstream work. A question from `ask-human` (`pendingQuestion.runId`) is due at once, even with unfinished inputs. A decision that is asked again does not pause the Goal before it is due, so the work before it can run. Any other gate with an active Run, a last Run or a conclusion still pauses the Goal immediately (`isPausingHumanGate`), but can only be answered or run once its inputs are `done`. To decide early, remove the edge to the unfinished input.
- Send `{"autoAdvance":false}` to disable further automatic starts. Neither disabling nor pausing stops active workers. Manual `run-ready` uses dependency readiness, not the automatic Goal-wide pause.

#### Unattended recovery

A Goal with `autoAdvance` on gets through temporary failures by itself. Other Goals behave as before. Recovery covers Codex, AGY and Claude Code; a failed DSH or Cursor run stays `failed`.

- **What is resumed.** A Run that ended `failed` on a rate limit, an overloaded service or a dropped connection ([`isTransientFailure`](../server/src/harnesses/parsers.ts) reads `Run.error`), or on the run time limit, and a Run the server's exit left `interrupted`. Subscription limits that reset in hours, exhausted quota or credit, authentication, content filters, context overflow and every unrecognised error are not resumed. The classifier matches error text: it was checked against the real Codex and Claude Code CLIs talking to a local server that returned the errors, but not against AGY or a live provider limit, so expect to refine it.
- **How.** The Point stays `failed` and the Goal stays paused while it waits. Then the server resumes the Point's own native session (`sessionStrategy: resume_self`); it never replays the original turn. It waits while any work before the Point is unfinished. A Point without a native session of the same harness is not resumed.
- **Limits.** At most two automatic resumes in a row per Point, 1 minute and then 5 minutes after the Run they follow ended. After a restart only the remaining wait applies. The count comes from Run history: an automatic resume's `compiledPrompt` starts with `[trifold:auto-resume parent=<runId>]`, and a Run started by a person has no such line and starts the count again. A third failure leaves the Point `failed` for a person.
- **Run time limit.** A worker of a Goal that had `autoAdvance` on at launch is ended after `TRIFOLD_RUN_TIMEOUT_MS` (default `7200000`, 2 hours): `SIGTERM` to its process group, `SIGKILL` after 3s, `Run.error` `Run timed out`. It is then resumed under the same two-resume limit. DSH and Cursor workers are ended too, but stay `failed`.
- **Restart.** After binding its port and reconciling orphaned runs, the server checks every Goal with `autoAdvance` on: it resumes interrupted Points and dispatches ready ones, **which can start billable work without any request**. A graceful shutdown finalizes such a Goal's live Codex, AGY and Claude Code runs as `interrupted` with the Point `failed`, unless a person was already stopping them. After a crash, an interrupted Point is resumed only once the old worker's whole process group (`Run.pid`) is confirmed gone, or the Run predates the machine's boot. The server never signals that old group; while it cannot confirm, the Point stays `failed`, and the next check of the Goal looks again. A worker that had committed early leaves its Point `done` with an `interrupted` Run: the same check holds back the Points that build directly on it, as it would while that worker was live. Only a Point you run yourself skips the check.
- **Backend reload.** With `--watch`, a resume that falls due during the drain is not started; it and the waiting ones pass to the replacement, or stay with the retained server.
- **Cancelling.** While a Point waits, the graph response lists it in `resumingPointIds` and its drawer shows 取消自动续跑 (Cancel auto-resume). Stopping a running Point records `stopped`, which is never resumed. `POST /api/points/:id/stop` on a Point that waits for its resume cancels it and changes that failed or interrupted Run to `stopped`, so no later check or restart schedules it again. This holds while `autoAdvance` is off, while the server is shutting down, and for a Point whose resume was held back because the old worker may still be running. Setting `autoAdvance` to `false`, archiving the Goal, shutting the server down, deleting or moving the Point, switching its harness and running it yourself all cancel a waiting resume. Turning `autoAdvance` back on schedules it again.
- **Remote Goals.** If the SSH pre-flight fails when the resume is due, the Point stays `failed`; nothing counts against the limit.
- **Changes while waiting.** A `failed` Point that keeps its native session records a Goal description, `cwd`, remote or Task description change in `staleReason` without changing status, so the resumed session, automatic or started by you, receives the new text.
- **Windows.** There are no process groups to probe or end. After any restart, a graceful one included, interrupted Points are not resumed and stay `failed` until you run them or the machine reboots; Points that build on an early commit the exit interrupted wait the same way. The run time limit ends only the worker process itself, so tools it started can still be running when the session is resumed. Resumes after a rate limit, an overloaded service or a dropped connection need no such probe.

**Operating sequence:**

1. **Create graph** with the [graph commands](#building-and-changing-a-graph) or over HTTP: Create Goal (`POST /api/goals`) -> Tasks (`POST /api/goals/:id/tasks`) -> Points with `lockedByHuman: true` and explicit `dependsOn` (or one atomic `POST /api/goals/:id/apply-patch`).
2. **Pre-flight context check**: Query `GET /api/points/:id/context` on join/downstream points to verify expected `sessionStrategy` and `upstreams`.
3. **Dispatch** with the [run commands](#starting-and-stopping-runs) or over HTTP: Enable automatic dispatch as above or request a single wave via `POST /api/goals/:id/run-ready` with `{ "maxConcurrency": 3, "includeStale": false }`.
4. **Monitor without busy-spinning**: Run [`trifold wait`](#status-and-wait) in the background. Without the CLI, subscribe to `GET /api/events?goalId=<id>` (wait for `run.completed` / `graph.changed`), or poll `GET /api/goals/:id/graph` checking `liveRunIds` and per-point `status`.
5. **Resolve gates (`needs_human`)** with [`trifold answer`](#answering-a-gate) or over HTTP:
   - Decision-only gate (point exists solely to collect a human choice): `POST /api/points/:id/answer` with `{ "answer": "...", "rerunPoint": false }` -> sets `done` and checks automatic dispatch if enabled.
   - Mid-execution worker question: the inbox and drawer prioritize **Save & run**. Wait for the asking process to exit. If further execution is authorized, choose this action or send `{ "answer": "...", "rerunPoint": true }` to the same endpoint. This resumes the worker with the decision or starts fresh if there is no native session. **Save & finish step** marks the Point done instead, or stale if its inputs changed since the worker asked. The API still defaults to `rerunPoint: false`. Neither action creates downstream Points.
6. **Recover failures / stale nodes**:
   - Inspect failure logs via `GET /api/points/:id/session?level=slice&from=0&limit=60` and `runsByPoint[pointId]`.
   - Finish missing inputs before rerunning a stale Point. Use `POST /api/points/:id/run` (default `mode: "auto"`, optional `extraInstruction`) or request a wave via `POST /api/goals/:id/run-ready` with `{ "includeStale": true }`. For failure recovery, choose `resume` only with a matching session or `fresh` to start over.

#### Status and wait

```bash
trifold status [--json]                          # every open Goal (up to 30)
trifold status --goal <goalId> [--json]          # one Goal, with a cursor
trifold wait --goal <goalId> [--after <cursor>] [--timeout <seconds>] [--json]
```

Both are read-only. `wait` blocks until something needs the operator, then prints the same view as `status` with a `reason`:

| `reason` | Meaning |
| --- | --- |
| `needs_human` | An active human gate is open. Its question and options are never shortened. |
| `failed` | A Point failed. A Point that Trifold will resume by itself does not count. |
| `done` | Every Point is `done` and no process is running. |
| `idle` | Nothing is running, but the Goal is not finished. See `stale` and `ready`. |
| `changed` | Something reported earlier was settled, or work started again. `resolved` shows the outcome, such as an answer given in the web UI. |

- **Cursor:** pass the last cursor to `--after` to hear only about what is new. An open question or failure is reported once; a new question or another failure on the same Point counts as new. After you change the Goal yourself, take a fresh cursor from `status`.
- **Delivery:** `wait` subscribes to events before reading the graph, so it misses nothing in between. It reconnects after a restart and gives up after two minutes without a server. It cannot report a change that came and went while no `wait` was running.
- **Exit codes:** `0` something needs attention, `1` other errors, `2` wrong arguments or called by a worker, `3` preview only, `4` conflict, `5` server unreachable, `124` `--timeout` reached. After `124`, run the same command again. `wait` looks twice, 10 seconds apart, before it reports a remote auto-advancing Goal with ready Points as `idle`, so a shorter timeout ends in `124`.

#### Answering a gate

```bash
trifold answer <pointId> --question-id <id> --text '...' [--rerun | --no-rerun] [--json]
```

Pass on only an answer the user gave. `status` and `wait` print the question ID and what happens after the answer. The ID is required, so an answer meant for an older question is refused. `--text -` reads standard input.

By default, a Point that has run before runs again with the answer, and a gate without runs only records it, as in the web UI. Exit code `4` means the Point was already answered, its question changed or the decision is not due yet: check `status` again instead of retrying.

#### Starting and stopping runs

```bash
trifold run <pointId> [--mode auto|fresh|resume] [--harness <kind>] [--model <id>] [--effort <level>] [--extra '...'] [--yes]
trifold run-ready --goal <goalId> [--include-stale] [--max 3] [--yes]
trifold auto <goalId> on|off [--yes]
trifold stop <pointId>
```

- `run`, `run-ready` and `auto on` use quota. Without `--yes` they only show the Points, harness, model, effort, permission mode and workspace, then exit with code `3`. For a remote Goal they name the SSH target and remote folder, and label the local folder separately. A preview does not connect. `--yes` states that the user agreed. Turning auto-advance on covers every later Point in that Goal, so make that clear when you ask.
- `--harness` and `--model` are saved on the Point, as in the web UI. `--effort` applies to this run only. `trifold edit <pointId> --effort <level>` saves it, so automatic runs use it too.
- `run` refuses a Point that waits for a decision, because starting it would drop the question. The server checks this again at launch, after any SSH check. Use `trifold answer`.
- `run-ready --yes` checks again when it starts, so it can start a Point that became ready after the preview.
- `auto off` and `stop` take effect at once. `stop` ends the worker and leaves its file changes in place. Ask the user before stopping a run.

#### Building and changing a graph

```bash
trifold create-goal --title '...' --cwd <dir> [--description '...'] [--max-auto-spawns N]
trifold apply --goal <goalId> --file <ops.json | ->
trifold edit <goalId | taskId | pointId> [options]
trifold unlink <fromPointId> <toPointId>
trifold move <pointId> [--task <id>] [--goal <id>]
trifold fork <pointId> [--title '...'] [--prompt '...'] [--harness <kind>] [--model <id>]
```

None of these start a run. `apply` takes the same operations as [`apply-patch`](#transactional-patching-planning--native-import), as a JSON array, and either applies all of them or none:

```json
[
  { "op": "create_task", "tempId": "t", "title": "Import" },
  { "op": "create_point", "tempId": "plan", "taskId": "t", "title": "Plan", "prompt": "...", "harness": "codex" },
  { "op": "create_point", "tempId": "gate", "taskId": "t", "title": "Approve the plan", "prompt": "...", "dependsOn": ["plan"] },
  { "op": "create_point", "taskId": "t", "title": "Build", "prompt": "...", "dependsOn": ["gate"] }
]
```

- **Gates:** create the Point, then run `trifold edit <pointId> --gate --question '...' --options 'A|B'` before starting anything.
- **`edit` options:** a Goal takes `--title`, `--description`, `--max-auto-spawns` and `--[no-]archive`; a Task takes `--title` and `--description`; a Point takes `--title`, `--prompt`, `--harness`, `--model`, `--effort` (`default` follows the settings for both) and `--[no-]lock`. Changing a description or prompt marks completed work that depends on it `stale`, and the command lists it.
- **Locked Points:** `apply` ignores title and prompt changes to a locked Point. `edit` changes them, so use it only when the user asked.
- `--description -`, `--prompt -` and `--question -` read standard input.

#### Deleting and settings

```bash
trifold delete <goalId | taskId | pointId> [--yes]
trifold settings [--model <harness>=<model>]... [--effort <level>]
```

- `delete` cannot be undone. Without `--yes` it lists the Points, run history and dependencies that would go, and the Points that build on them, then exits with code `3`. It refuses while a run is live. Workspace files are not touched. Prefer `trifold edit <goalId> --archive` to hide a finished Goal.
- `settings` without options shows the defaults. `<harness>=default` clears a default model. The permission mode is read-only here: only the user changes it, in the web UI.

#### Self-evolving review

Start with `P1 → Review → HumanGate`. Set the planned gate to `needs_human` and check that at least two spawn slots remain. With authorized auto-advance, P1 and Review run before the gate. If Review finds no confirmed P0/P1 blocker, finish without spawning anything.

For an authorized fix, **before finishing Review**:

1. Spawn Fix with `--depends-on "$TRIFOLD_POINT_ID"`. Give it a narrow file scope and verification criteria. Save the returned `point.id` as `fixId`.
2. Spawn DeltaReview with `--depends-on "$TRIFOLD_POINT_ID,$fixId" --insert-before "$gateId"`. Limit it to the fix and its direct effects. The original Review → HumanGate edge stays in place.
3. Check the graph, then finish Review. Fix and DeltaReview run in order. Once both gate inputs are done, new starts pause for the human. Do not start another review loop (see [review limits](#35-review-limits)).

Each spawn is atomic, not the pair. If the second hits the limit, use `ask-human` and report the existing Fix ID. Inspect the graph before resuming; do not spawn Fix twice.

### 1.4 KV-cache comparison

Use Node 24 on a host where the chosen CLIs are authenticated and can persist and reopen native sessions. This invokes real, potentially billable models. The script uses an isolated temporary Trifold store, working directories and a random loopback port; it deletes them at exit. Native CLI history and provider-side caches are **not** reset. Save stdout if you need the evidence.

```bash
node scripts/bench-kv-cache.mjs --harness all --trials 1 --effort low --json
```

- Choose `claude`, `codex`, `agy` or `all`; effort is `low`, `medium` or `high`. `--model ID` overrides the CLI default, so use it with one harness. Outside macOS the Claude Code arm needs `--full-access`, which lifts the write limits of every arm. Omit `--json` for tables. For an offline wiring check, run `node --experimental-strip-types --test --test-name-pattern="KV benchmark" tests/harnesses.test.ts` (synthetic data only).
- Each harness starts each trial with one excluded warmup containing a deterministic lookup table. Sibling Points solve the same two-key lookup. Fresh receives the table in the Goal description; inherited runs use the warmup prefix. Each strategy is previewed and requested explicitly. Unexpected strategy or run mode aborts the comparison. When a successful inherited run reports a session ID, the script also checks that fork changed it and append retained it, without printing IDs.
- **Claude Code and Codex:** `fresh` → `fork_upstream` → `append_upstream`. Fork copies the clean warmup before append mutates it. **AGY:** `fresh` → `append_upstream`. Fresh means a new session, not a cold provider cache. Fixed ordering protects the source thread but does not control for backend cache warming or load.
- A failed warmup or missing native session skips that harness's trial. A sample passes only if both Run and Point finish `done` and the trimmed conclusion exactly matches the expected answer. Any missing or failed sample yields exit code 1.
- `samples` records run IDs, timestamps, answers, status, input and cached token counts, hit rate, TTFT, duration and cost. Only recognized answer formats are printed. `summary` gives pass rate over attempts plus arithmetic means and observation counts for **passed** samples. Missing values remain `null`, not zero. Hit rate is cached/input only for positive input and cached counts in [0, input]. Cost is reported only when provided.
- Runner TTFT is elapsed time from first spawn to the first non-system event, including a tool, reasoning or error event, **not** necessarily first visible answer text. Duration includes CLI retries and exit. Compare complete successful trials within one harness; do not count failed fast exits as speedups. Repeat with the same model configuration and multiple trials before drawing conclusions.

---

## 2. Worker Agent Protocol (Inside a Running Point)

### 2.1 Worker Skill and Injected Environment Variables

[`skills/trifold/SKILL.md`](../skills/trifold/SKILL.md) is the portable worker reference for Claude Code, Codex, Antigravity, DSH and Cursor. Install it locally without a running server:

```bash
npx trifold install-skill                       # one-off npm invocation
trifold install-skill                           # installed CLI: ~/.agents/skills/trifold/SKILL.md
node bin/trifold.mjs install-skill --dir .agents/skills/trifold
node bin/trifold.mjs install-skill --dir .claude/skills/trifold     # Claude Code
```

`--dir` names the directory **containing** `SKILL.md`; installation creates the directory and replaces that file. The compiler checks the default home path, `<goal.cwd>/.agents/skills/trifold/SKILL.md` and `<goal.cwd>/skills/trifold/SKILL.md`. For Claude Code Points it checks `~/.claude/skills/trifold/SKILL.md` and `<goal.cwd>/.claude/skills/trifold/SKILL.md` instead. For Cursor it checks the equivalent `.cursor/skills/trifold/SKILL.md` paths at home and in the workspace. For DSH it checks `skills/trifold/SKILL.md` under `$DSH_HOME` (default `~/.dsh`), `$DSH_AGENTS_HOME` (default `~/.agents`), `<goal.cwd>/.dsh` and `<goal.cwd>/.agents`. A custom path outside these locations is not detected. File presence does not guarantee that a particular agent loaded the Skill.

Only fresh prompts and imported prefixes get tool hints. If the Skill is detected, no CLI syntax is injected; a `card_and_read` input adds just a short Skill reminder. Otherwise a single fallback line explains direct replies, `ask-human` and optional `commit`, adding `read-session` only for `card_and_read`. Tests can set `planPointContext({ ..., skillInstalled: true })` or `false` independently of the host.

Every Point subprocess started by `HarnessRunner` receives:
- `TRIFOLD_API_URL`: Control-plane HTTP base URL (e.g. `http://127.0.0.1:4319`)
- `TRIFOLD_GOAL_ID`: Current Goal ID (`g_...`)
- `TRIFOLD_POINT_ID`: Current Point ID (`p_...`) — automatically attached as `callerPointId` on `read-session`, `spawn-point` and `link`; target of `commit` / `ask-human`
- `TRIFOLD_RUN_ID`: Current Run ID (`r_...`), forwarded as `runId` on `spawn-point`, `link`, `commit` and `ask-human`. CLI and MCP use the injected identities, not caller-supplied tool arguments.
- `TRIFOLD_CLI`: Absolute path to `bin/trifold.mjs`

### 2.2 `$TRIFOLD_CLI` Command Contract

Invoke worker commands via `node "$TRIFOLD_CLI" <command> ...`. HTTP commands return pretty-printed JSON on stdout; non-zero exit code with `trifold: <error>` on stderr on failure (30s HTTP timeout). For local setup see [doctor](#cold-start-and-handoff).

```bash
# 1. Inspect full GoalGraphSnapshot (tasks, points, edges, runsByPoint, crossReads, liveRunIds)
node "$TRIFOLD_CLI" graph [--goal <goalId>]

# 2. Progressive zoom into another Point's session (records CrossReadRecord when TRIFOLD_POINT_ID is set)
node "$TRIFOLD_CLI" read-session <pointId> [--level card|index|slice] [--from 0] [--limit 30] [--query '...'] [--max-chars N]
node "$TRIFOLD_CLI" read-session <pointId> --event-index I [--max-chars N] [--include-raw]

# 3. Dynamically spawn a child/follow-up Point in a Task
#    Add incoming and outgoing edges without removing existing dependencies.
node "$TRIFOLD_CLI" spawn-point --task <taskId> --title '...' --prompt '...' [--harness claude|codex|agy|dsh|cursor] [--depends-on id1,id2] [--insert-before id3,id4]

# 4. Add a directed dependency edge (toPoint builds on fromPoint; fails 409 on cycle/duplicate)
node "$TRIFOLD_CLI" link <fromPointId> <toPointId>

# 5. Pause current Point for a genuine human decision (requires TRIFOLD_POINT_ID)
#    --options is PIPE-separated (A|B|C)
node "$TRIFOLD_CLI" ask-human --question '...' [--options 'Option A|Option B']

# 6. Optional structured conclusion (requires TRIFOLD_POINT_ID; check returned point.status)
#    --artifacts is COMMA-separated (a,b); --highlights is PIPE-separated (h1|h2)
node "$TRIFOLD_CLI" commit --summary '...' [--artifacts 'file1,file2'] [--highlights 'point 1|point 2']

# 7. Run MCP stdio server or Trifold HTTP server directly
node "$TRIFOLD_CLI" mcp
node "$TRIFOLD_CLI" serve
```

Delimiter gotcha in CLI flags (`bin/trifold.mjs`):
- Comma `,`: `--depends-on`, `--insert-before`, `--artifacts`
- Pipe `|`: `--options`, `--highlights`

### 2.3 Progressive L0 / L1 / L2 Session Zoom

Read upstream sessions directly instead of guessing whenever details beyond L0 cards are needed. Start coarse and zoom in to minimize token cost:

| Level | Flag | Returned Payload (`server/src/core/events.ts`) | When to Use |
| --- | --- | --- | --- |
| **L0** | `--level card` | Point metadata, decision, conclusion and cross-reads; `card.totalEvents` and `totalEvents` count session events; `events: []`. | Check status and volume. |
| **L1** | `--level index` (default) | Signals only: tool calls, cross-reads, graph operations, messages, errors and usage. At most 220 characters per preview, 4,000 per page by default. | Find event indices. |
| **L2** | `--level slice` | All event kinds, including tool results and thinking. Default text budget: 8,000 characters per page. | Inspect details or search output. |

- Use `--query` for a case-insensitive substring of the title, full text or tool name. `--from` counts filtered matches, **not** original event indices. `--limit` caps event count (CLI default 30, HTTP default 60, max 200). Advance by the returned `events.length`; `totalEvents` counts all matches.
- `--max-chars N` (positive integer) budgets event text in UTF-16 code units, excluding metadata and raw payloads. A page stops before the next event exceeds the budget; an oversized first event is clipped instead. Check view `truncated` for budget exhaustion and event `truncated` / `originalLength` for individual previews.
- `--event-index I` (zero-based) selects one original event, bypassing level, filters, paging and default budget. Supply an explicit budget to cap it. A missing index returns no events. Use HTTP `runId` to pin an older run. Raw payloads are omitted at both levels unless explicitly requested via `--include-raw` or `includeRaw=true`.
- HTTP lists can use `previewChars=N` (positive integer) instead of the default or explicit page budget. Search matches full text before each row is clipped to N UTF-16 units. Clipped rows carry `truncated: true` and `originalLength`. An exact `eventIndex` ignores `previewChars` but honors explicit `maxChars`.
- The web timeline requests `previewChars=240&limit=200`, loads the final 200 or fewer events in one click, and expands clipped rows by index. The JSON view shows the entire event, including `raw` when available.

### 2.4 MCP Stdio Server Contract

Command: `node bin/trifold.mjs mcp` (or `node --experimental-strip-types server/src/mcp/stdio-server.ts`).
Transport: line-delimited JSON-RPC 2.0 over stdin/stdout (`server/src/mcp/stdio-server.ts`).
Supported methods: `initialize` (negotiates `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`), `ping`, `tools/list`, `tools/call`.

MCP shares the exact `tools` registry and `callTool` dispatcher in `bin/trifold.mjs`, using native JSON types (arrays are `string[]`, NOT delimited strings):

| MCP Tool Name | Required Args | Optional Args | Env Requirements |
| --- | --- | --- | --- |
| `trifold_graph` | — | `goalId: string` | `TRIFOLD_API_URL` (opt), `TRIFOLD_GOAL_ID` (opt) |
| `trifold_read_session` | `pointId: string` | `level: "card"\|"index"\|"slice"`, `from: int >= 0`, `limit: int 1..200`, `query: string`, `maxChars: int >= 1`, `eventIndex: int >= 0`, `includeRaw: boolean` | `TRIFOLD_POINT_ID` (opt, records cross-read if set) |
| `trifold_spawn_point` | `taskId`, `title`, `prompt` | `goalId`, `harness: "claude"\|"codex"\|"agy"\|"dsh"\|"cursor"`, `dependsOn: string[]`, `insertBefore: string[]` | `TRIFOLD_GOAL_ID` (opt; auto-resolved via `taskId`) |
| `trifold_link_points` | `fromPointId`, `toPointId` | `goalId` | `TRIFOLD_GOAL_ID` (opt; auto-resolved via `fromPointId`) |
| `trifold_ask_human` | `question: string` | `options: string[]` | `TRIFOLD_POINT_ID`, `TRIFOLD_RUN_ID` (**required**) |
| `trifold_commit` | `summary: string` | `artifacts: string[]`, `highlights: string[]` | `TRIFOLD_POINT_ID`, `TRIFOLD_RUN_ID` (**required**) |

### 2.5 Worker Completion & Lock Rules

- For an ordinary conclusion, reply directly. On successful exit without `commit` or `ask-human`, `stream_extract` records the final non-empty assistant message with empty `artifacts` and `highlights`. No message means failure.
- To attach structured `artifacts` or `highlights`, optionally use `commit` (or `trifold_commit`) after verification. This records `agent_commit`, not a Git commit. Both completion paths validate the input snapshot (§1.1); check Point status before relying on a result.
- Call `ask-human` **only** when a genuine irreversible human decision or unresolvable ambiguity blocks progress.
- If the compiled prompt includes `[Human-locked]`, follow the brief literally; never silently weaken, drop, or reinterpret its requirements.
- If the compiled prompt includes a `Recovery: run ...` section, read the failed run's `slice` or diagnose the stated error before retrying.

---

## 3. RSI (Recursive Self-Improvement) Safety Protocol

When Trifold orchestrates agents that edit Trifold's own repository (`goal.cwd` = Trifold repo root), the control plane and target codebase are the same system. Enforce the safeguards below.

### 3.1 Strict Disjoint File Ownership for Parallel Points

Follow the [PR-only contract](../AGENTS.md#4-public-safety--hygiene-rules-hard-constraints). The Steward prepares the topic branch before dispatch. Points contributing to the same deliverable share one PR. Use separate Git worktrees for independent PRs running in parallel. Never switch branches under active workers.

Parallel Points under one `goal.cwd` share a single git working tree (Claude Code, Codex, AGY, DSH and Cursor alike). Concurrent edits to the same file cause silent overwrites and merge corruption.

1. Partition work across parallel Points by **strictly disjoint file/directory allowlists** (e.g., Point A owns `.github/workflows/**`; Point B owns `AGENTS.md` + `docs/agent-playbook.md`; Point C owns `web/**`).
2. State `EXCLUSIVE FILE OWNERSHIP: ONLY create/edit <paths> (do NOT touch <other paths>!)` explicitly in every parallel Point's `prompt`, and set `lockedByHuman: true`.
3. Serialize any cross-cutting integration Point (shared type changes, lockfile updates, full-app screenshot capture, README assembly, final verification, `git push`) behind explicit `dependsOn` edges from all upstream producer Points so `run-ready` starts it only after every producer is `done`.
4. Before finishing (direct reply or structured conclusion), each worker MUST verify `git status --short` / `git diff --name-only` to confirm zero out-of-scope edits.

### 3.2 Control-Plane State Isolation (`TRIFOLD_DATA_DIR`)

Live RSI state lives in `~/.trifold/trifold.sqlite` and `~/.trifold/runs/`.

- **NEVER** execute tests, smoke servers, or ad-hoc CLI/API experiments against `~/.trifold` or live port `4319`.
- **ALWAYS** isolate test/smoke runs with a temporary directory and ephemeral port:
  ```bash
  TMP_DATA="$(mktemp -d)"
  TRIFOLD_DATA_DIR="$TMP_DATA" node bin/trifold.mjs serve --host 127.0.0.1 --port 0
  # ... run verification against the printed loopback URL ...
  # clean up process and rm -rf "$TMP_DATA"
  ```
- Unit tests (`tests/core.test.ts`, `tests/harnesses.test.ts`) automatically use `mkdtempSync(join(tmpdir(), 'trifold-...'))` and never touch `~/.trifold`. Preserve this invariant in any new tests.
- Programmatic server startup in tests should pass `startServer({ dataDir: tmpDir, port: 0, seed: false })` unless explicitly testing `ensureStarterGoal`.

### 3.3 Safe Rebuild & Restart After Code Edits

**Opt-in backend reload.** Use `npm start -- --watch` in a trusted checkout or `trifold serve --watch` for the installed backend. This watches the running installation's `server/src` and `shared` modules (checkout: TypeScript; package: JavaScript) and `bin/trifold.mjs`, not the Goal workspace or web assets. It executes edited code with the server's permissions. Use an isolated development store. Do not use watch mode as a production upgrade or schema rollback mechanism.

- New manual starts, waves and AI plans return HTTP 409 during drain. Already accepted SSH preflights, workers and planners can finish. Reload never times them out. Stop a stuck worker explicitly if necessary.
- A fresh process loads the backend and CLI before the old server releases its port. Import failure keeps the old listener; startup failure attempts to rebind it. A successful switch preserves the URL even with `--port 0`. HTTP can briefly disconnect; the UI reconnects and refreshes the graph. Check state before retrying a write.
- Only Goals with an automatic dispatch deferred during the drain or a waiting [automatic resume](#unattended-recovery) are reconsidered, on the replacement or the retained server. A resume keeps its remaining wait. Current settings, failures and human gates still apply. This can start billable work. No queue is persisted. A normal startup, unlike a reload, checks every Goal with `autoAdvance` on.

**Default startup and explicit shutdown.** Without `--watch`, `npm start` and `trifold serve` do not reload backend changes. Node's `npm run dev:server` restarts immediately and can interrupt workers. `SIGTERM`/`SIGINT` now shut the server down gracefully: it refuses new runs, planners and auto-advance starts, sends `SIGTERM` to every live worker's process group (`SIGKILL` after 3s), finalizes each Run as `stopped` (Point back to `pending`/`stale`, so it can simply be run again), then exits 0. In a Goal with `autoAdvance` on, Codex, AGY and Claude Code runs that no person was stopping end `interrupted` with the Point `failed` instead, and the next start [resumes them](#unattended-recovery). The port stays bound until workers are gone. Repeated signals are ignored, because one Ctrl-C under `npm start` delivers two. If shutdown takes over 10s, the server kills the remaining worker groups and exits 1. Whenever a run is finalized (normal exit or stop), its whole process group is `SIGKILL`ed first, so tool children a worker left behind do not outlive it. `reconcileOrphanedRuns()` runs only after the server has bound its port, so a replacement that fails to bind (`EADDRINUSE`) leaves the live server's runs alone. Agent CLIs may run tools in process groups of their own and stop those themselves on `SIGTERM`; tools can outlive a worker that had to be `SIGKILL`ed. A hard server crash (`SIGKILL`, power loss) still leaves workers alive; the next startup's `reconcileOrphanedRuns()` marks those runs `interrupted` and their Points `failed` even though the stray processes (`Run.pid`) may still be running. An unattended Goal resumes such a Point only once that process group is gone.

Execute this exact sequence when updating the live RSI server:
1. **Drain live runs**: Wait for `GET /api/health` to report `activeRunCount: 0` and recheck immediately before the swap. An empty `activeRunGoalIds` list alone is not sufficient. On older servers without the count, check that `liveRunIds` is empty in `GET /api/goals/<goalId>/graph` for every Goal, including archived ones.
2. **Run all verification gates**:
   ```bash
   npm run typecheck && npm test && npm run build:web
   ```
   For any `web/**` change, also run the [browser gate](#browser-gate) immediately after the build. Do not restart the live server if any required gate fails.
3. **Isolated smoke test**: Boot the updated code on a temp `TRIFOLD_DATA_DIR` and non-4319 `TRIFOLD_PORT`; verify `GET /api/health` returns `200 { ok: true, ... }`, `GET /` serves the rebuilt `dist/web/index.html`, and `POST /api/goals` + `GET /api/goals/:id/graph` succeed; then stop the smoke server and delete the temp dir.
4. **Graceful live swap**: Send `SIGTERM` to the live `:4319` Trifold server process (it stops live workers first; allow a few seconds), wait for port `4319` to release, and start the new instance (`npm start` or `node bin/trifold.mjs serve`).
5. **Post-restart integrity check**: Confirm `GET http://127.0.0.1:4319/api/health` is `ok: true` and `GET http://127.0.0.1:4319/api/goals/<goalId>/graph` shows intact Points with zero unexpected `failed`/`interrupted` transitions. Goals with `autoAdvance` on are expected to show their live runs `interrupted` and to resume them about a minute later.

Note: Frontend-only edits (`web/**`) require `npm run build:web` to update `dist/web/`; because `serveStatic` reads `dist/web/` from disk per request, a server restart is only strictly required for `server/`, `shared/`, or `bin/` changes.

#### Browser gate

Run `npm run build:web && npm run verify:ui` for **every change under `web/**`**. CI runs this gate after the production build. Install Chrome or Chromium on the host. Set `CHROME_PATH` to its executable if it is not in the standard macOS location or on `PATH`.

The check serves `dist/web` on ephemeral loopback ports with disposable data and a fresh Chrome profile. It exercises the canvas, sidebar, drawers, session paging, views and dialogs at 1440×900, 1080×760 and 390×844. Layout checks cover English and Chinese in light and dark themes, including split-panel overlap, control reachability and mobile planner collapse. The gate also checks Markdown and math rendering, console errors, uncaught exceptions and network failures.

Synthetic tool probes exercise permission changes and selection invalidation. The gate inspects outgoing run and decision requests without invoking a model. It verifies quota persistence, spawn lineage, parent and event navigation, and the fallback when the parent leaves the Goal. Synthetic local transcripts exercise preview removal and real commits to both new and existing Goals. This is not a test of provider accounts, terminal resume or physical devices.

On failure, report the viewport, UI state, selector and measured dimensions. If the execution sandbox blocks Chrome, run the same gate on a capable host before sign-off; a syntax check or unit test cannot substitute for browser verification.

#### Local npm acceptance

Run `npm pack --dry-run --json` after the gates and inspect the file list and sizes. The `prepack` script compiles the server and shared modules to JavaScript because Node cannot strip TypeScript inside `node_modules`. It also builds the UI. Use the [manifest allowlist](../package.json); do not ship source, tests, demo builds, private data or runtime dependencies. npm forces root `README.*` files into packages: keep the Chinese edition in [README-zh-CN.md](../README-zh-CN.md) and the dotted path as a relative symlink.

The [package test](../tests/package.test.ts) runs a real pack, installs the tarball offline without lifecycle scripts, and verifies the CLI, web assets, health, MCP and Skill in a temporary home. CI also runs the full `npm test` suite on Node 22.18.0, the first 22.x release with both the required SQLite transaction support and TypeScript stripping enabled by default. For manual checks, use `npm pack --pack-destination <temporary-directory>`, install that exact tarball in an empty directory and use the local binary, not an unqualified registry lookup. Local acceptance does not authorize publication.

### 3.4 End-to-End Verification & Public-Safety Pre-Push Checklist

Before committing or pushing any RSI milestone to a public repository:

1. **Build & test gates**: `npm run typecheck && npm test && npm run build:web` all exit `0`. For `web/**` changes, `npm run verify:ui` must also exit `0`.
2. **Git cleanliness**: `git status --short` contains only intended tracked deliverables; no temp files, logs, `.sqlite`, or unintended edits outside Point ownership.
3. **Public-safety grep audit** across tracked diff and `package-lock.json`:
   - Zero hardcoded private/internal model identifiers.
   - Zero machine-local absolute paths (OS user-home or local workspace roots), personal usernames, or private/internal URLs.
   - Zero non-`https://registry.npmjs.org/` `"resolved"` entries in `package-lock.json`.
   - Zero secrets, tokens, or `~/.trifold` dumps.
4. **Human approval gate**: Use `ask-human` or a dedicated `needs_human` Point and wait for explicit confirmation (`POST /api/points/:id/answer`) of the intended actions. Push only the authorized topic branch and open the PR against `main`. A green check or zero required GitHub approvals is not permission to merge or publish.
5. **Merge gate**: Keep the PR branch up to date with `main`. Confirm the [GitHub Actions `verify` job](../.github/workflows/ci.yml) passed on the current revision and all review threads are resolved. With merge authorization, use **Squash and merge** only. If blocked, report the blocker instead of bypassing protection. Publishing to npm requires separate authorization.

### 3.5 Review limits

**1+1 Convergent Review & Occam's Razor Adjudication** — The limit applies per milestone, not per patch or Point.

1. **One full review at most.** Use an independent Codex reviewer to identify real P0/P1 failures. Require a reachable trigger, impact and evidence. Also ask what can be removed: redundant state columns, duplicate sources of truth and unnecessary state machines.
2. **Steward decision.** For a contrived multi-step edge case or a fix requiring new state columns or a complex state machine, the Steward must apply Occam's razor. Prefer a simpler invariant or record **won't fix** with the tradeoff. Never add defensive complexity solely to satisfy a reviewer.
3. **One delta review at most, only after fixing a confirmed P0/P1.** Inspect only the fix, its direct effects and regression evidence. Otherwise skip this round. Do not restart a full review or chain further reviews. Escalate unresolved blockers to the human; passing review does not authorize a Git commit.
