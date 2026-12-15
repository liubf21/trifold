# Changelog

All notable changes to Trifold are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses semantic-style pre-1.0 versioning (`0.x.y`).

## [Unreleased]

### Changed
- Deleting a Goal now stops its live runs first, as deleting a Task or Point already did.
- `POST /api/points/:id/answer` now returns `409` when the Point is not waiting for a decision. Before, an answer could be recorded twice or on a Point that never asked.
- Refined [README.md](./README.md), [README-zh-CN.md](./README-zh-CN.md), and the illustrated Getting Started guides.
- Switched the default first-run starter Goal to **Add a to-do feature** and replaced the sidebar language switch with a compact icon picker.

### Added
- A Point can store its own reasoning effort, so automatic runs no longer always use the default. Set it in the drawer, with `trifold edit <pointId> --effort <level>` or through the API ([#29](https://github.com/liubf21/trifold/issues/29)).
- Added `trifold delete`, which shows what would be lost first, and `trifold settings` for the default models and effort ([#29](https://github.com/liubf21/trifold/issues/29)).
- Added `trifold create-goal`, `apply`, `edit`, `unlink`, `move` and `fork` to build and change a graph from a conversation ([#29](https://github.com/liubf21/trifold/issues/29)).
- Added `trifold run`, `run-ready`, `auto` and `stop`. Commands that use quota show what would start, and start it only with `--yes` ([#29](https://github.com/liubf21/trifold/issues/29)).
- Added `trifold answer`, which names the question it answers, so a late answer cannot land on a newer question ([#29](https://github.com/liubf21/trifold/issues/29)).
- Added `trifold status` and `trifold wait`, so an agent or a script learns when a Goal needs a decision, failed, finished or stopped, without polling ([#29](https://github.com/liubf21/trifold/issues/29)).
- Added open-source governance and security documentation ([SECURITY.md](./SECURITY.md), [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md), [CHANGELOG.md](./CHANGELOG.md), PR template, and Dependabot configuration).

## [0.9.0] - 2026-12-16

### Added
- **Compaction-aware context handoffs:** Detects native context compaction across Codex, Antigravity (AGY), and Claude Code, records compaction events in the session timeline, and automatically falls back from `auto` inheritance to a `fresh` session with L0 summary cards and on-demand `read-session`.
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
