# AGENTS.md — Trifold Engineering & Operational Contract

Compact root contract for AI agents working in or operating Trifold.
**Budget: < 8 KB.** Sink versioned feature specs, harness quirks, and details into `docs/` or code validation errors.

**Cold start:** Outside a Point, run `node bin/trifold.mjs doctor --json` (`trifold doctor --json`) in the target workspace, inspect the chosen harness (not just exit code), and follow [cold start & handoff](docs/agent-playbook.md#cold-start-and-handoff). Inside a Point, use `$TRIFOLD_CLI` and injected `TRIFOLD_*` IDs; never start a second server (except an authorized [post-exit live swap](docs/agent-playbook.md#restarting-the-host-server-from-a-hosted-point)).

## 1. Design Invariants (Non-Negotiable)

### First Principles
- **4 primitives only** (`shared/types.ts`): `Goal`, `Task`, `Point`, `Edge`. Never add parallel workflow, node, or constraint models.
- **Single directed edge**: `fromPointId -> toPointId` ("`toPoint` builds on `fromPoint`"). Acyclic and unique per `(goal_id, from_point_id, to_point_id)`; cycles/duplicates throw `EdgeConflictError` (`409`).
- **Unified brief**: Instructions live in `Goal.description` and `Point.prompt` (no `constraints`/`pins` lists).

### Occam's Razor
- **Zero external backend runtime deps**: Node.js stdlib only for `server/`, `shared/`, `bin/`, `tests/`. Support [Node 22.18+/24+](package.json); develop/verify on **Node 24**.
- **Frontend isolation**: React 19, Tailwind v4, Lucide, Geist, and Vite 6 live strictly under `web/` and build to `dist/web/` (`npm run build:web`), served statically by `server/src/api/router.ts`.
- **Single source of truth**: Derive state instead of adding redundant columns or speculative state machines; `HARNESSES` (`shared/types.ts`) drives SQLite `CHECK` migrations.
- **TypeScript strip-types** (`tsconfig.json`): `strict`, `allowImportingTsExtensions`, `verbatimModuleSyntax`, `isolatedModules`. Use explicit `.ts` extensions in `server/`, `shared/`, `tests/` and `import type` for types.

### Antifragility
- **Crash-safe storage**: SQLite (`store.ts`) uses `WAL`, `foreign_keys=ON`, `STRICT`, and `BEGIN IMMEDIATE`. JSONL appends (`events.ts`) serialize via `.events-lock.sqlite` and recover from torn trailing lines.
- **Causal consistency**: Runs snapshot `pointVersion` + direct `upstreamVersions` and validate atomically on completion/commit (`stale`, never `done`, on drift). `Point.staleCodes` drives context refresh (`staleReason` is display-only). Invalidation preserves unanswered gates and reopens human-only decisions ([staleness](docs/http-api.md#execution-gates-and-sessions)).
- **Process isolation & recovery**: Subprocesses spawn in detached process groups (`SIGTERM` → 3s → `SIGKILL`); startup reconciles orphaned `running` runs.

### Explicit Authority & Truthfulness
- **Human lock sovereignty**: Human authority is solely `Point.lockedByHuman: boolean`; when `true`, `applyGraphPatch` ignores `title`/`prompt` changes and planners must not alter them. Prompt edits and `answer` set it.
- **Bounded autonomy & unattended spending**: Defaults stay conservative (`autoAdvance: false`, `permissionMode: "workspace-write"`, bounded `maxAutoSpawns`). Enabling `autoAdvance` or starting with it on can launch billable work; auto-recovery resumes the native session ≤2 times, never replays a turn, and never restarts a human-stopped Point ([rules](docs/agent-playbook.md#unattended-recovery)). Destructive edits, live swaps, and Git/PR actions need explicit approval—never widen scope or bypass gates.
- **Fail-closed truthfulness**: `liveRunIds` reflects live `HarnessRunner.activeProcesses` only; continuations inherit the source harness (never substitute); read persisted `Run.usage` and `Run.sessionStrategy` (missing = `null`, not `0`; `kvCacheAttempted` ≠ hit; blocked checks and stub metrics are never proof).

## 2. Codebase Map

| Path | Responsibility |
| --- | --- |
| `shared/` | Domain types (`types.ts`), interfaces (`interfaces.ts`), readiness (`ready-points.ts`), human-gate rules (`human-gate.ts`). |
| `server/src/api/`, `index.ts` | Server bootstrap (`startServer`), HTTP/SSE router (`router.ts`), starter seed (`seed.ts`). |
| `server/src/core/` | SQLite `store.ts`, DAG/staleness `graph.ts`, `attention.ts`, `context-compiler.ts`, `events.ts`, `session-organizer.ts`. |
| `server/src/harnesses/` | `runner.ts` (execution/auto-advance/recovery), `detect.ts` (binaries/models), `native-sessions.ts`, `parsers.ts`. |
| `server/src/cli/`, `mcp/`, `bin/trifold.mjs` | Shared HTTP client, operator/worker CLI, MCP tool schemas (`trifold_*`), zero-dep JSON-RPC stdio server. |
| `web/` | Isolated React 19 + Tailwind v4 SPA (`web/src/`). Dev `:5179` proxies `/api` to `:4319`. |
| `tests/` | `node:test` suites covering core, harnesses, operator, recovery, doctor, platform, scale, and packaging. |

## 3. Verification, Runtime & Review Commands

Verify affected scope locally on **Node 24** and report what was verified; [CI](.github/workflows/ci.yml) runs the cross-OS matrix ([CONTRIBUTING.md](CONTRIBUTING.md#open-a-pull-request)).

```bash
npm run typecheck
node --experimental-strip-types --test tests/core.test.ts  # affected suites
npm run build:web && npm run verify:ui -- --desktop-only --scenario canvas  # web/**
npm run test:pack  # packaging/launch
```

- **UI gate**: `npm run verify:ui -- --list-scenarios`; omit `--desktop-only` for responsive edits. Requires Chrome/Chromium (or `CHROME_PATH`); blocked browser ≠ pass.
- **Serve & dev**: `npm start` / `node bin/trifold.mjs serve` (`--supervised` for `trifold reload --yes`, `--watch` for dev reload), `npm run dev:server`, `npm run dev:web`.
- **Env vars**: `TRIFOLD_DATA_DIR` (`~/.trifold`), `TRIFOLD_HOST` (`127.0.0.1`), `TRIFOLD_PORT`/`PORT` (`4319`), `TRIFOLD_API_URL`, `TRIFOLD_DEFAULT_EFFORT` (`high`), `TRIFOLD_PERMISSION_MODE` (`workspace-write`), `TRIFOLD_RUN_TIMEOUT_MS` (`7200000`), `TRIFOLD_{CLAUDE,CODEX,AGY,DSH,CURSOR}_BIN`.
- **Commits & review**: Sign off commits (`git commit -s`). Per milestone: ≤1 full independent review + 1 narrow delta review; apply Occam's razor ([review limits](docs/agent-playbook.md#35-review-limits)).

## 4. Public-Safety & Hygiene Rules (Hard Constraints)

1. **No private model names**: Never hardcode proprietary, internal, or preview model IDs in code, tests, docs, or fixtures; use `'default'`, `null`, or dynamic discovery (`detect.ts`).
2. **No local paths or PII**: Never commit machine-local paths, usernames, internal hostnames, credentials, or `~/.trifold` state.
3. **Public npm registry only**: Every `"resolved"` URL in `package-lock.json` MUST start with `https://registry.npmjs.org/`.
4. **Never mutate live `~/.trifold` in tests**: Always pass an isolated temp `TRIFOLD_DATA_DIR` (or `new TrifoldStore(tmpDir)`) and use ephemeral ports.
5. **Respect file ownership in parallel runs**: As a Point worker, edit ONLY files owned by your Point brief.
6. **PR-only `main`**: Every change reaches `main` via PR after CI passes and review threads resolve; never commit, push, or force-push directly to `main`. Require **independent explicit approval** for each action: commit, push, PR, merge, publish (approval for one does not imply another).

## 5. Deep Operational Protocol & Docs

Read the owning doc **before** acting in its scope (do not duplicate details here):
- [docs/agent-playbook.md](docs/agent-playbook.md) — **Read before** operating a Goal, acting inside a Point, or running RSI/restarts (CLI/MCP, context/KV-cache, harness limits, auto-advance & recovery, live swap, review limits).
- [docs/http-api.md](docs/http-api.md) — **Read before** changing HTTP/SSE, staleness, worker mutations, Goal/Point moves, SSH, or native import.
- [skills/trifold/SKILL.md](skills/trifold/SKILL.md) — Portable worker Skill (`trifold install-skill`).
- [CONTRIBUTING.md](CONTRIBUTING.md) — Local checkout, DCO commits, CI matrix, release flow.
