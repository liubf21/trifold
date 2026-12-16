# Changelog

All notable changes to Trifold are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses semantic-style pre-1.0 versioning (`0.x.y`).

## [Unreleased]

### Changed
- `POST /api/points/:id/answer` now returns `409` when the Point is not waiting for a decision, or when a planned gate still has unfinished inputs. Before, an answer could be recorded twice or on a Point that never asked.
- A human gate now opens only when all its inputs are done. Before that a worker cannot be started on it (`409`), and it stays out of the Review list and badge, and shows as not due yet on the graph. Editing it no longer opens it early. A question from a worker still opens at once, and no longer disappears when its last input finishes or changes, or when the Goal background changes. If its inputs changed or are unfinished, answering without a rerun keeps the decision but marks the step stale, so later steps stay blocked.
- When work before a decision changes, the decision is asked again with its previous answer, which can be kept in one click. Before, it became stale, could not be answered, and "rerun all stale" handed it to an AI worker. Only decisions made after the upgrade are asked again.
- A step starts or resumes automatically, or starts through run-ready, only when everything before it is done, not only its direct inputs. Before, a step after a decision could start on the old decision while the reviewed work was being redone.

### Added
- Goals with auto-advance on recover by themselves: after a rate limit, an overloaded service, a dropped connection, the new 2-hour run time limit (`TRIFOLD_RUN_TIMEOUT_MS`) or a server exit, Codex, AGY and Claude Code Points resume their own session, at most twice in a row. **A server start now checks these Goals and can start billable work.** See [unattended recovery](./docs/agent-playbook.md#unattended-recovery).
- Pushing a version tag builds a draft GitHub release. Publishing it submits the same file to npm for approval.
- A Point can store its own reasoning effort, so automatic runs no longer always use the default. Set it in the drawer, with `trifold edit <pointId> --effort <level>` or through the API ([#29](https://github.com/liubf21/trifold/issues/29)).
- Added `trifold delete`, which shows what would be lost first, and `trifold settings` for the default models and effort ([#29](https://github.com/liubf21/trifold/issues/29)).
- Added `trifold create-goal`, `apply`, `edit`, `unlink`, `move` and `fork` to build and change a graph from a conversation ([#29](https://github.com/liubf21/trifold/issues/29)).
- Added `trifold run`, `run-ready`, `auto` and `stop`. Commands that use quota show what would start, and start it only with `--yes` ([#29](https://github.com/liubf21/trifold/issues/29)).
- Added `trifold answer`, which names the question it answers, so a late answer cannot land on a newer question ([#29](https://github.com/liubf21/trifold/issues/29)).
- Added `trifold status` and `trifold wait`, so an agent or a script learns when a Goal needs a decision, failed, finished or stopped, without polling ([#29](https://github.com/liubf21/trifold/issues/29)).

## [0.9.1] - 2026-12-16

### Added
- Run, resume, append and import local [Cursor Agent](./docs/agent-playbook.md#cursor-agent) sessions with `cursor-agent` (CLI and editor transcripts; native `--resume` binds only when a matching CLI chat store exists for the workspace). Cursor does not support native forks in Trifold.
- Import interactive preset and legacy V0–V3 [DeepSeek Harness (`dsh`)](./docs/agent-playbook.md#deepseek-harness-dsh) transcripts alongside V4 headless sessions (only matching-workspace plain V4 headless sessions bind `nativeSessionId` for `--session-id` resume).
- Use `npm start -- --watch` or `trifold serve --watch` to [reload the backend](./docs/agent-playbook.md#33-safe-rebuild--restart-after-code-edits) after workers and planners finish. Only deferred auto-advance requests are reconsidered, and they can start paid work.
- Remove sessions from an import preview, append a batch to the current Goal, or import several sessions individually without reopening the dialog.
- Start an empty Goal manually or with AI planning. Review affected Points before changing the Goal background.
- Added a [security policy](./SECURITY.md), [code of conduct](./CODE_OF_CONDUCT.md), pull request template and Dependabot configuration.

### Changed
- The npm package now runs on Node.js 22.18+ in the 22.x line as well as Node.js 24+.
- Deleting a Point, Task or Goal now removes unshared Trifold event logs and locks after the database commit. Cleanup is best-effort and leaves native sessions and workspace files untouched.
- The inbox and Point details now highlight **Save decision** for planned approvals and **Save & run** for agent questions. To answer an agent without rerunning it, choose **Save & finish step**. Auto-advance can still start other ready Points.
- The starter Goal now walks through **Add a to-do feature**. The sidebar has a compact language picker, and the [English](./docs/getting-started.md) and [Chinese](./docs/getting-started.zh-CN.md) guides cover first runs and CLI readiness.
- Collapse the desktop sidebar or mobile planner for more space. Cards and lists show clearer summaries, errors and unfinished prerequisites.

### Fixed
- Read all frames of compressed DSH and Codex sessions on older Node.js versions so imports and compaction detection no longer miss later events.
- New and follow-up Points only offer tools and models available under the current permissions. If a selection disappears, Trifold requires a new choice before running. Manual creation still works without a ready tool.
- List runs and individual stale reruns in Review now use automatic session selection. Terminal resume commands use the selected historical Run rather than the current Point binding.
- Editing a planned human gate no longer pauses auto-advance before its inputs are ready or makes the gate go stale when a prerequisite is added.
- Fixed drawer overlap in split views, clipped controls and untranslated default task names in the English UI.
- Verified `~/.cursor/sandbox.json` and `<workspace>/.cursor/sandbox.json` for sandboxed Cursor runs, suppressed auto-advance during Goal/Task/Point deletion cascades, added `bind` timeouts and Node 24.0/24.1 compatibility to `serve --watch`, preserved read-only planning when only workers are sandbox-restricted, blocked concurrent runs from inheriting a still-live upstream session, unified `needs_human` run confirmation across the list and drawer, dropped duplicate-target edges on batch append, and counted open worker questions in the Goal background impact check.

## [0.9.0] - 2026-12-16

### Added
- **Compaction-aware context handoffs:** Detects native context compaction across Claude Code, Codex, and Antigravity (AGY), records compaction events in the session timeline, and automatically falls back from `auto` inheritance to a `fresh` session with L0 summary cards and on-demand `read-session`.
- **DeepSeek Harness (`dsh`) support:** Added `dsh` as a fourth native harness covering CLI detection, headless execution, stream parsing, resume, session import, UI selection, and isolated tests.
- **`npx trifold` packaging & cold-start diagnostics:** Added npm package bundling (`prepack` + `files` allowlist), one-line `npx trifold` startup that opens the local web UI, and `trifold doctor [--json]` environment checks for humans and agents.
- **New-user onboarding & illustrated guides:** Added bilingual illustrated getting-started guides ([EN](./docs/getting-started.md) / [zh-CN](./docs/getting-started.zh-CN.md)) and starter Goal setup that adapts to locally installed harnesses.
- **Remote SSH session browsing & directory picker:** Added read-only remote session discovery/import and a remote directory browser with slow-connection guidance.
- **Model-aware reasoning effort & two-page settings:** Resolved default reasoning effort against model capabilities and reorganized Settings into clearer pages.

### Fixed
- Enforced minimum Claude Code sandbox version (`>= 2.1.314` on macOS) and unbound native sessions on harness switch.
- Stopped active agent subprocess groups gracefully on server shutdown and fixed native server startup on Windows.
- Revalidated SSH launches after pre-flight checks and tightened Codex/AGY workspace write boundaries.

## Earlier Milestones (Pre-0.9)

- **V0.8:** Bounded worker self-evolution (`spawn-point`, `link`, `Goal.maxAutoSpawns` quota) and Claude Code native harness support.
- **V0.7:** Local native session organization and batch import into structured Goals.
- **V0.6:** Goal pinning/archiving, same-Goal and cross-Goal Point moves with history preservation, and Markdown/KaTeX rendering.
- **V0.5:** Optional Goal `autoAdvance` (off by default), compact inherited worker prompts, and portable `skills/trifold/SKILL.md`.
- **V0.4:** Transactional causal consistency (`Point.version` / `upstreamVersions` snapshot validation), human lock sovereignty, progressive L0/L1/L2 cross-session reads, and KV-cache reuse strategies.
