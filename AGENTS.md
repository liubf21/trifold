# AGENTS.md — Trifold Engineering & Operational Contract

Machine-readable root contract for AI agents (Claude Code, Codex, Antigravity/AGY, DeepSeek Harness/DSH, Cursor) working in or operating Trifold.
Full HTTP API, CLI/MCP, context-compilation, and RSI self-iteration manual: `docs/agent-playbook.md`.

**Cold start:** Outside a Point, run `node bin/trifold.mjs doctor --json` (installed CLI: `trifold doctor --json`) in the intended workspace. Check the chosen harness, not just the exit code. No server or model call is required. Only add `--ssh <target>` for an authorized connection. Follow the [operator handoff](docs/agent-playbook.md#cold-start-and-handoff) before dispatch. Inside a Point, use the injected CLI and IDs instead of bootstrapping a second server (except an authorized [post-exit live swap](docs/agent-playbook.md#restarting-the-host-server-from-a-hosted-point)).

## 1. Design Invariants (Non-Negotiable)

### First Principles
- **Exactly 4 primitives** (`shared/types.ts`): `Goal`, `Task`, `Point`, `Edge`. Do not introduce parallel workflow/node/constraint models.
- **Single directed edge**: `fromPointId -> toPointId` ("`toPoint` builds on `fromPoint`"). Acyclic, unique per `(goal_id, from_point_id, to_point_id)`; cycle or duplicate throws `EdgeConflictError` (HTTP `409`).
- **Unified brief + human lock**: Instructions live in `Goal.description` and `Point.prompt` (no separate `constraints`/`pins` lists). Human authority is represented solely by `Point.lockedByHuman: boolean`.

### Occam's Razor
- **Zero external backend runtime dependencies**: Use only the Node standard library. Keep the server, CLI and MCP compatible with [the supported Node versions](package.json) (22.18+ on 22.x, or 24+). Use Node 24 for development and verification. Never add npm runtime deps to backend/CLI/MCP.
- **Frontend isolation**: React 19, Tailwind CSS v4, Lucide, Geist fonts, and Vite 6 live strictly under `web/` and compile to `dist/web/` (`npm run build:web`), served statically by `server/src/api/router.ts`.

### Antifragility
- **Human lock sovereignty**: When `Point.lockedByHuman === true`, `applyGraphPatch` (`server/src/core/graph.ts`) silently ignores `title`/`prompt` changes and `planGraph` instructs planners not to alter them. Human `PATCH /api/points/:id` changing `prompt` auto-sets `lockedByHuman: true`; `POST /api/points/:id/answer` always sets `lockedByHuman: true`.
- **Transactional storage & crash safety**: SQLite (`server/src/core/store.ts`) runs `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;` with `STRICT` tables and `BEGIN IMMEDIATE` transactions. Cross-process JSONL session appends (`server/src/core/events.ts`) serialize index allocation via `.events-lock.sqlite` and recover from torn trailing lines.
- **Causal consistency** (V0.4):
  - Changing `Goal.description` invalidates completed work except inactive archived conclusions. Their native sessions still need the new brief. Semantic point changes bump `Point.version` and invalidate completed descendants transitively, including across pending nodes. Preserve all unanswered `needs_human` gates, including worker questions. A decision a person already made on a Point that no worker ran (`pendingQuestion.answeredAt`) returns to `needs_human` with its question and previous answer instead of going `stale`, so bulk reruns never hand it to a worker.
  - Capture `Run.pointVersion` and direct `upstreamVersions` from the compiled context. Both stream completion and agent commit validate the same snapshot in a SQLite write transaction. Changed point version, dependency set, upstream version or non-`done` input means `stale` with a reason and an auditable conclusion, **not** `done`. Check Point status, not just Run success.
- **Session fidelity**: `Point.sessionVersion` tracks the native session, not later human edits. A harness switch detaches the native binding but preserves Run history. Read actual launch strategy from `Run.sessionStrategy`, never a new preview. Legacy runs and native imports have no recorded strategy. `kvCacheAttempted` is intent, not a hit. Use measured `Run.usage`; missing counters are not zeros.
- **Goal auto-advance (V0.8, narrowed in V0.10)**: `Goal.autoAdvance` defaults to `false`. Enabling it can immediately launch billable work. Enabling, startup, successful completions and exits with an open worker question fill up to three slots with ready `pending` Points, without a planner. All ancestors must be done. Any active-Task `failed` Point pauses new waves Goal-wide without clearing the flag or stopping live runs. `needs_human` gates block only their own downstream edges while unrelated branches continue; to gate an entire next wave, wire edges from the gate to its entry Points or disable `autoAdvance`. See [parallel waves & gates](docs/agent-playbook.md#13-operator-execution-pattern-parallel-waves--gates).
- **Unattended recovery**: Only unarchived Tasks in Goals with `autoAdvance` on, and only Codex, AGY, Claude Code and DSH; a failed or interrupted Cursor run stays `failed` (Cursor emits `init` before any server checkpoint and silently opens a blank chat on `--resume` without one, which would drop the brief). A Run that ends on a temporary failure (`isTransientFailure` in `parsers.ts`) or the run time limit (`TRIFOLD_RUN_TIMEOUT_MS`, default 2 hours, whole process group) leaves the Point `failed` and the Goal paused, then resumes its own native session after 1 and 5 minutes, at most twice. Never replay the turn. Derive the count from Run history (`autoResumeCount`: the first `compiledPrompt` line names the parent Run); add no state for it. Graceful shutdown records such a Goal's live runs as `interrupted`, and startup resumes eligible ones and dispatches ready Points, **which can start billable work**. Resume an interrupted Point only after its old process group is confirmed gone. Never start a Point a person stopped. A backend reload hands waiting resumes to the new process. A stop, closing `autoAdvance`, archiving and shutdown cancel a waiting resume. See [unattended recovery](docs/agent-playbook.md#unattended-recovery).
- **Bounded worker changes (V0.8)**: Preserve the injected Point and Run IDs for `spawn-point`, `link`, `archive-task` and `restore-task`. Check the active Run and mutate in one transaction. Workers may only archive/restore Tasks in their own Goal (never rewrite Task title/description), are refused (`409`) when trying to archive an active Task containing a `failed` Point while `autoAdvance` is on, and emit a `graph_op` audit event when `archived` changes; use them only when authorized since restoring unfinished Tasks can start billable work under `autoAdvance`. `--insert-before` only adds edges. Count current Points with `spawnedByRunId` against `Goal.maxAutoSpawns` (0–200, default 20 for new Goals). Completed Points still count. Preserve existing limits on upgrade. On a quota conflict, use `ask-human` and stop. See [self-evolving review](docs/agent-playbook.md#self-evolving-review).
- **Goal organization (V0.6)**: `Goal.pinned` and `Goal.archived` default to `false`. Use `PATCH /api/goals/:goalId` with boolean flags. Archiving clears both pinning and auto-advance without stopping live runs. Pinning restores an archived Goal. Never request both flags as `true`; restore an archived Goal before enabling auto-advance in a separate request.
- **Point moves (V0.6)**: Use `POST /api/points/:pointId/move` with `targetGoalId`, `targetTaskId` or both. Wait for the active run to exit, even after an early commit. A same-Goal move preserves dependencies. A cross-Goal move keeps Point identity and Run history but invalidates completed source descendants and removes incident edges and cross-reads atomically. See [destination and response rules](docs/agent-playbook.md#goals-tasks-points--edges).
- **Native session organization (V0.7)**: `GET /api/native-sessions` reports `importable`, `alreadyImported`, `importedGoalIds` and `importedGoalTitles`. Exclude metadata-only files. Preview 1–50 sessions with `POST /api/native-sessions/organize` (directory grouping by default; optional AI receives bounded digests). Review the selection, warnings and drafts before `POST /api/native-sessions/commit-goals`. The batch is atomic, not idempotent: duplicate imports are skipped within a target Goal, not across Goals. See [native session organization](docs/agent-playbook.md#native-session-organization).
- **Bounded cross-reads**: use L0 card, L1 index, then `--event-index N` for one event. Limit text with `--max-chars N`; raw payloads are opt-in. See the [playbook](docs/agent-playbook.md) for paging and measurement rules.
- **Truthful liveness**: `GoalGraphSnapshot.liveRunIds` reflects only live entries in `HarnessRunner.activeProcesses`. Startup calls `store.reconcileOrphanedRuns()` to mark crashed `running` runs `interrupted` and their points `failed`. Subprocesses spawn in detached process groups (`-pid` termination: `SIGTERM` -> 3s -> `SIGKILL`).

### Native session selection
`GET /api/points/:id/context` (query) and `POST /api/points/:id/run` (JSON) accept `inheritStrategy`: `auto` (default), `append`, or `fork`; invalid values return 400. In `mode=auto`, apply the first matching row:

| Selected direct upstream | Claude Code / Codex | AGY / DSH / Cursor |
| --- | --- | --- |
| No matching native session, or another Point besides the source and target shares its ID | `fresh` | `fresh` |
| Explicit `append` | `append_upstream` | `append_upstream` |
| Explicit `fork` | `fork_upstream` | `fresh` |
| Automatic inheritance after detected lossy compaction | `fresh` | `fresh` |
| Same Task and exactly one outgoing edge | `append_upstream` | `append_upstream` |
| Fan-out or cross-Task | `fork_upstream` | `fresh` |

`mode=fresh` never inherits; `mode=resume` continues the Point's own matching session. Append mutates the upstream thread; fork creates an isolated branch. For Codex fork/resume, the runner snapshots cumulative usage **before spawn** and deducts it once when the returned input count covers the baseline. Aggregate persisted `Run.usage`, not raw stream totals. See [selection and accounting](docs/agent-playbook.md#12-context-compilation--kv-cache-reuse-get-apipointsidcontext).

### Worker prompts and Skill (V0.5)
- Fresh prompts and imported prefixes need the Goal, cwd and Task. Otherwise append/fork/resume omit the Goal unless the target or selected source has `goal_description_changed` in `staleCodes` (see [context compiler](server/src/core/context-compiler.ts)). Do not replay a large Goal on every turn.
- Append/fork sends the new Point, the Task when crossing Tasks, and non-inherited upstream cards. Self-resume omits the old brief and unchanged cards. Preserve sync deltas, extra instructions and recovery information.
- [`skills/trifold/SKILL.md`](skills/trifold/SKILL.md) is the portable worker reference. `trifold install-skill` copies it to `~/.agents/skills/trifold/SKILL.md`; `--dir <path>` writes directly to `<path>/SKILL.md`. Fresh prompts and imported prefixes get one fallback CLI line without the Skill, otherwise just a Skill hint when a `card_and_read` input exists.
- Reply directly for ordinary conclusions (`stream_extract`). Use Trifold `commit` for structured artifacts/highlights, not as a mandatory final turn; `ask-human` pauses for a genuine decision. Neither command is a Git operation.

### Canonical Enums & TypeScript Rules
- `HarnessKind`: `'claude' | 'codex' | 'agy' | 'dsh' | 'cursor'` (initial default `'codex'`). New Points and AI planners use `settings.defaultHarness` unless explicitly selected. Continuations inherit the source; never substitute the first available tool. `HARNESSES` in `shared/types.ts` is the single list; changing it makes the store rebuild the `points` and `runs` CHECK constraints on next start.
- `ReasoningEffort`: `'low' | 'medium' | 'high' | 'xhigh' | 'max'` (default `'high'`, configurable via `PATCH /api/settings` or `TRIFOLD_DEFAULT_EFFORT`). A default the model does not support falls back to the nearest level it does (`resolveEffort` in `detect.ts`).
- `PermissionMode`: `'workspace-write' | 'full-access'` (default `'workspace-write'`, configurable via `PATCH /api/settings` or `TRIFOLD_PERMISSION_MODE`; planner calls always remain read-only and sandboxed).
- Claude Code workers follow `permissionMode` too. `workspace-write` covers shell commands and built-in file tools, not hooks or MCP servers. It requires macOS and a verified Claude Code version ≥ 2.1.314, and is refused when the user's own Claude Code settings allow writes outside `goal.cwd`. Like the other harnesses, they load the user's own configuration. See [worker commands](docs/agent-playbook.md#12-context-compilation--kv-cache-reuse-get-apipointsidcontext).
- [Cursor Agent](docs/agent-playbook.md#cursor-agent) uses `cursor-agent` or `TRIFOLD_CURSOR_BIN`, not the desktop launcher. Use a trusted workspace. No separate effort or native fork; local transcript import scans `$CURSOR_DATA_DIR/projects` (default `~/.cursor/projects`).
- [DSH](docs/agent-playbook.md#deepseek-harness-dsh) uses the headless profile for model and effort. Do not pass per-run overrides. Workers reapply the selected permissions on resume; planners use read-only mode. DSH does not fork.
- `GoalRemoteConfig`: optional `{ sshTarget, remoteCwd }` on `Goal.remote` (default `null`) for SSH-only remote workspaces (local CLI + non-interactive `ssh -o BatchMode=yes`). Changing `Goal.remote` invalidates completed work and refreshes inherited context via `GOAL_REMOTE_CHANGED`; `startPointRun` runs an SSH pre-flight check before launching a worker.
- `PointStatus`: `'pending' | 'running' | 'needs_human' | 'done' | 'stale' | 'failed'`.
- `StaleCode`: `'goal_description_changed' | 'goal_cwd_changed' | 'goal_remote_changed' | 'task_description_changed'` (persisted on `Point.staleCodes`; `staleReason` is display-only prose).
- `RunStatus`: `'running' | 'done' | 'failed' | 'stopped' | 'interrupted'`.
- `tsconfig.json`: `strict: true`, `allowImportingTsExtensions: true`, `verbatimModuleSyntax: true`, `isolatedModules: true`. Use explicit `.ts` extensions in `server/`, `shared/`, and `tests/` imports, and `import type` for type-only imports (required by Node `--experimental-strip-types`).

## 2. Codebase Ownership Map

| Path | Ownership & Responsibility |
| --- | --- |
| `shared/types.ts` | Canonical domain types (`Goal`, `Task`, `Point`, `Edge`, `Run`, `SessionEvent`, `CrossReadRecord`, `SessionView`, `GoalGraphSnapshot`, `GraphPatchOp`, `PointContextPlan`, `TrifoldSseEvent`). |
| `shared/ready-points.ts` | `getReadyPoints`: which Points may start, shared by scheduling, the CLI and the UI. |
| `shared/human-gate.ts` | The rules for when a human gate is due and how to identify the worker that asked, shared by scheduling, the API, the CLI and the UI. |
| `shared/interfaces.ts` | Internal contracts (`StoreLike`, `EventBusLike`, `HarnessRunnerLike`, CRUD input types). |
| `server/src/index.ts` | Server bootstrap (`startServer`), env bindings (`TRIFOLD_HOST`, `TRIFOLD_PORT`/`PORT`), orphan reconciliation, starter seeding, static `dist/web` mount. |
| `server/src/api/router.ts` | HTTP REST + SSE (`/api/events`) handler, static SPA fallback, stale triggers, human-answer and agent `commit`/`ask-human` endpoints. |
| `server/src/api/seed.ts` | `ensureStarterGoal`: seeds one runnable starter goal only when DB has zero goals. |
| `server/src/core/store.ts` | `TrifoldStore` over `node:sqlite` (`DatabaseSync`), idempotent legacy and V0.4 snapshot migrations, transactions, snapshots. |
| `server/src/core/graph.ts` | DAG cycle detection, downstream BFS, `propagateStale`, `propagateGoalStale`, `outdatedPatch`, `forkPoint`, `isGraphPatchOp`, transactional `applyGraphPatch`. |
| `server/src/core/attention.ts` | `assessGoal`: what needs the operator since a given cursor. Used by `trifold status` and `trifold wait`. |
| `server/src/core/context-compiler.ts` | `planPointContext` / `compilePointPrompt`: session strategy (`fresh`, `fork_upstream`, `append_upstream`, `resume_self`) and upstream delivery (`inherited_prefix`, `inline_text`, `card_and_read`). |
| `server/src/core/events.ts` | `TrifoldEventBus`: SSE fan-out + 15s heartbeat, locked JSONL event append, progressive L0/L1/L2 `buildSessionView`. |
| `server/src/core/session-organizer.ts` | Deterministic directory grouping, L0 planner prompt, session coverage and dependency validation. |
| `server/src/harnesses/runner.ts` | `HarnessRunner`: spawns `claude` / `codex` / `agy` / `dsh` / `cursor-agent`, streams events, `startPointRun`, `stopPointRun`, `runReadyPoints`, `maybeAutoAdvance` (dispatch and automatic resume), `planGraph`, `importNativeSession`, `organizeNativeSessions`, `commitOrganizedGoals`. |
| `server/src/harnesses/detect.ts` | Resolves `claude`/`codex`/`agy`/`dsh`/`cursor-agent` binaries (`TRIFOLD_CLAUDE_BIN`, `TRIFOLD_CODEX_BIN`, `TRIFOLD_AGY_BIN`, `TRIFOLD_DSH_BIN`, `TRIFOLD_CURSOR_BIN`, `PATH`) and dynamically discovers local models (`CODEX_HOME/config.toml`, `agy models`). |
| `server/src/harnesses/native-sessions.ts` | Safe local session scanner (`~/.claude/projects`, `~/.codex/sessions`, `~/.cursor/projects`, `~/.gemini/antigravity/brain`, `~/.gemini/antigravity-cli/conversations`, `~/.dsh/sessions`) with `realpathSync` containment and bounded head/tail digest extraction. |
| `server/src/harnesses/parsers.ts` | Claude Code/Codex/AGY/DSH/Cursor stream-JSON line parsers, native rollout/transcript parsers, `extractJsonFromText`. |
| `server/src/cli/client.ts`, `server/src/cli/operator.ts` | HTTP client shared by the CLI and MCP; commands for whoever operates Trifold (`status`, `wait`, `answer`, `run`, `run-ready`, `auto`, `stop`, `reload`, `create-goal`, `apply`, `edit`, `unlink`, `move`, `fork`, `archive-task`, `restore-task`, `delete`, `settings`) and their exit codes. |
| `server/src/mcp/stdio-server.ts` | Zero-dep JSON-RPC 2.0 MCP stdio server wrapping `bin/trifold.mjs` `tools`/`callTool`. |
| `bin/trifold.mjs` | Unified CLI (`doctor`, `status`, `wait`, `answer`, `run`, `run-ready`, `auto`, `stop`, `reload`, `create-goal`, `apply`, `edit`, `unlink`, `move`, `fork`, `archive-task`, `restore-task`, `delete`, `settings`, `graph`, `read-session`, `spawn-point`, `link`, `ask-human`, `commit`, `install-skill`, `mcp`, `serve`) and canonical MCP tool schemas (`trifold_*`). |
| `web/src/**`, `web/vite.config.ts` | React 19 + Tailwind v4 SPA (`App.tsx`, `lib/api.ts`, `lib/layout.ts`, `components/*`, `styles/trifold.css`). Dev server `:5179` proxies `/api` to `:4319`. |
| `tests/operator.test.ts` | Operator commands against a temporary server: cursors, reconnection, stale answers and exit codes. |
| `tests/core.test.ts`, `tests/harnesses.test.ts` | `node:test` suites covering store, DAG, stale propagation, context compiler, events, router, parsers, runner, CLI, and MCP. |

## 3. Verification & Runtime Commands

**Workers verify the affected scope locally on Node 24.** Run `npm run typecheck` and the tests that cover the change. For example:

```bash
npm run typecheck
node --experimental-strip-types --test tests/core.test.ts
```

For changes under `web/**`, build first and run the affected browser scenarios. Use `--desktop-only` (1440×900) for desktop iteration; omit it for responsive or mobile changes. Repeat `--scenario` with exact names to combine checks. Required setup runs automatically.

```bash
npm run verify:ui -- --list-scenarios
npm run build:web && npm run verify:ui -- --desktop-only --scenario canvas --scenario "human gate"
```

Install Chrome or Chromium or set `CHROME_PATH` to the executable. A blocked browser is not a pass. Report the scope actually verified. See the [browser gate](docs/agent-playbook.md#browser-gate).

**[GitHub CI](.github/workflows/ci.yml) runs the full regression suite.** See [the five-job matrix and portable Windows subsets](CONTRIBUTING.md#open-a-pull-request). Workers need not repeat the full suite locally. Run `npm run test:pack` locally when packaging or launch behavior is affected.

The test suite verifies the benchmark with isolated stub executables. For an **authorized, billable** run, see [KV-cache comparison](docs/agent-playbook.md#14-kv-cache-comparison). Keep Claude Code and Codex in fresh → fork → append order and AGY in fresh → append order so a fork never copies an appended seed. Never use stub metrics as evidence.

Runtime & dev:
- `npm start` or `node bin/trifold.mjs serve` — serve API + `dist/web/` on `http://127.0.0.1:4319` (add `--supervised` for explicit graceful reload via `trifold reload --yes` / `SIGHUP`, or `--watch` for file-watch reload).
- `npm run dev:server` — watch-mode backend (`--experimental-strip-types --watch`).
- `npm run dev:web` — Vite dev server on `:5179` proxying `/api` to `:4319`.
- Key env vars: `TRIFOLD_DATA_DIR` (default `~/.trifold`), `TRIFOLD_HOST` (default `127.0.0.1`), `TRIFOLD_PORT` / `PORT` (default `4319`), `TRIFOLD_API_URL` (default `http://127.0.0.1:4319`), `TRIFOLD_DEFAULT_EFFORT` (default `high`), `TRIFOLD_RUN_TIMEOUT_MS` (default `7200000`, unattended Goals only), `TRIFOLD_CLAUDE_BIN`, `TRIFOLD_CODEX_BIN`, `TRIFOLD_AGY_BIN`, `TRIFOLD_DSH_BIN`, `TRIFOLD_CURSOR_BIN`.

Contribution, review and release rules for humans and agents are in [CONTRIBUTING.md](CONTRIBUTING.md). Sign off every commit with `git commit -s`.

### 1+1 Convergent Review & Occam's Razor Adjudication

- Per milestone, allow at most **one full independent Codex review** for real P0/P1 failures and overengineering, including redundant state columns. Only a confirmed P0/P1 fix permits **one narrow delta review** of that fix. Never restart the full review loop.
- For contrived multi-step edge cases or proposals requiring new state columns or complex state machines, the Steward must apply Occam's razor: prefer a simpler invariant or record **won't fix**. Never add defensive complexity just to satisfy a reviewer. See the [review procedure](docs/agent-playbook.md#35-review-limits).

## 4. Public-Safety & Hygiene Rules (Hard Constraints)

1. **No hardcoded private model names**: Never embed proprietary, internal, or preview model IDs in code, tests, docs, or fixtures. Use `'default'`, `null`, or dynamic discovery via `server/src/harnesses/detect.ts`.
2. **No local paths or PII**: Never commit machine-local absolute paths (OS user-home or workspace roots), personal usernames, internal hostnames, credentials, or `~/.trifold` state.
3. **Public npm registry only**: Every `"resolved"` URL in `package-lock.json` MUST point to `https://registry.npmjs.org/`. Reject any internal mirror URLs before commit.
4. **Never mutate live `~/.trifold` in tests**: Always pass an isolated temp directory via `TRIFOLD_DATA_DIR` (or `new TrifoldStore(tmpDir)`) and use an ephemeral port for smoke tests.
5. **Respect file ownership in parallel runs**: When executing as a Point worker, edit ONLY files explicitly owned by your Point brief.
6. **PR-only `main`**: Every change, including documentation and agent-generated work, must reach `main` through a pull request. Never commit or push directly to `main`, force-push it, delete it or bypass its rules. Use one short-lived branch and PR per independently deliverable change. [Squash and merge](docs/agent-playbook.md#34-end-to-end-verification--public-safety-pre-push-checklist) only after the required checks pass and review threads are resolved. Agents need explicit human authorization for each action: committing, pushing a topic branch, opening a PR, merging and publishing. Approval for one does not imply approval for another.

## 5. Deep Operational Protocol

Read `docs/agent-playbook.md` before:
- Acting as Steward/Operator driving Trifold over HTTP API (`run-ready`, `apply-patch`, `answer`, `/context` inspection).
- Executing inside a Point using `$TRIFOLD_CLI` or MCP stdio (`trifold_*` tools, L0/L1/L2 `read-session`).
- Running Recursive Self-Improvement (RSI) on the Trifold repository itself (disjoint ownership, safe rebuild/restart, pre-push audit).
