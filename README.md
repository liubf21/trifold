**English** | [简体中文](./README-zh-CN.md)

# Trifold

> **A bootloader for silicon life.**

[![MIT License](https://img.shields.io/badge/license-MIT-171717.svg)](./LICENSE)
[![CI](https://github.com/liubf21/trifold/actions/workflows/ci.yml/badge.svg)](https://github.com/liubf21/trifold/actions/workflows/ci.yml)

**Chat was built for humans taking turns. For AI agents tackling complex work, that single thread is the biggest bottleneck.**

Trifold connects local sessions from Claude Code, Codex and other AI tools in a single task graph.

In the demo below, Codex audits webhooks while Antigravity load-tests checkout. When Codex writes the migration runbook, it can read Antigravity’s session directly. You can trace `p99 = 318 ms` in the runbook back to the raw test output, too.

![Billing v2 demo: inspect a migration runbook, follow a cross-session read to the checkout benchmark, then revise the webhook audit](https://raw.githubusercontent.com/liubf21/trifold/main/docs/assets/trifold-demo-en.gif)

*Billing v2 · Sample data* — Add one question to the webhook audit: “Could a retry 24 hours later charge the customer twice?” Trifold marks the audit and runbook as stale. **No need to rerun the checkout benchmark.**

## Quick Start

Run the npm release with **Node.js 22.x (22.18 or later) or 24+**. No clone or build required:

```bash
npx trifold
```

On Node.js 20 or an older 22.x? Run `npx -p node@24 npx trifold` instead. This uses Node.js 24 for this command without changing your default version.

Your browser opens [the local app](http://127.0.0.1:4319). Keep the terminal running; press Ctrl+C to stop.

If you have no goals at startup, Trifold creates **Starter · Add a to-do feature**. Click **Make a choice**, pick a feature and click **Save decision**. **Run ready (2)** means you can now design the user flow and write test cases in parallel. No AI tool or model call is needed to get this far.

The interface follows your browser language. Click the language icon beside **Trifold** to switch between English and 简体中文.

[**Illustrated guide: finish the example, start your own project and troubleshoot setup**](./docs/getting-started.md) · [Run a checkout](./CONTRIBUTING.md#run-a-local-checkout)

To plan or run work with AI, configure one local CLI: Claude Code, Codex, Antigravity (AGY), DeepSeek Harness (DSH) or [Cursor Agent](docs/agent-playbook.md#cursor-agent). Previews and runs may use paid credits. Choose a trusted folder: agents can run commands and edit files.

### Setup and options

- `npx trifold doctor` checks local prerequisites without starting a server or testing login. Add `--json` for agents.
- `npx trifold install-skill` writes the optional Skill to `~/.agents/skills/trifold/SKILL.md`, replacing any previous copy. Use `--dir <directory>` to choose the folder containing `SKILL.md`.
- `npx trifold --no-open --host 127.0.0.1 --port 0 --data-dir ./demo-data` skips the browser, picks a free port and prints the URL. The default data directory is `~/.trifold`. Keep the server on loopback; don't expose it to the public internet.
- Developing Trifold? `npm start -- --watch` (or `trifold serve --watch`) waits for workers and planners to finish before [reloading the backend](docs/agent-playbook.md#33-safe-rebuild--restart-after-code-edits). Use only with trusted code. Deferred auto-advance can start paid work.

For regular use, `npm install -g trifold` gives you `trifold`, `trifold doctor` and `trifold install-skill`. The explicit `trifold serve` command stays headless.

## Why *Trifold*

The name and core mechanics borrow three ideas from Liu Cixin’s *The Three-Body Problem*:

- **Dimensional unfolding (*Fold*).** Each node stays a compact **Point** on the canvas, keeping raw tokens folded away; when you or an agent need details, Trifold unfolds the underlying live **Session** on demand.
- **Transparent thought.** Trisolarans do not separate *thinking* from *speaking*—their thoughts are directly readable. Instead of relaying lossy chat summaries between agents, Trifold lets agents read upstream raw sessions directly via `read-session`.
- **Three-layer control & mental seal (*Tri*).** Complex work runs as a coupled **Goal → Task → Point** hierarchy. Humans lock key Points (a *mental seal* that planners never silently overwrite) while agents advance independent branches in parallel.

## Core Mechanics

### One Edge, Four Primitives

A **Goal** defines the outcome and workspace. A **Task** groups related work. A **Point** represents one agent run or human decision. An **Edge** has a single meaning: `A → B` means B depends on A.

### Context Assembly: KV Cache Reuse vs. Cross-Session Reading

- **Fork or append (KV Cache reuse).** A Point can inherit one same-harness upstream session prefix to reuse **KV Cache** (actual cache hits depend on the model provider). By default, all five can append to an unclaimed session on a single path within a Task. At a split or across Tasks, Claude Code and Codex fork; Antigravity, DSH and Cursor start fresh with upstream summaries. Automatic inheritance also starts fresh after detected context compaction.
- **Cross-harness reading.** Start with a summary card, search the event index, then fetch one event by index. The agents don’t need to share a native session.
- **Inline human decisions.** Decisions without a session (such as “roll back if p99 exceeds 400 ms”) go directly into the compiled prompt.

### What if the inputs change mid-run?

Suppose you switch from “Complete multiple tasks” to “Due date reminders” while an agent is writing the ticket. The user flow and test cases based on the old choice become `stale`. Unrelated work stands. Before accepting the ticket, Trifold checks versions and dependencies against the launch snapshot. If the inputs changed, you can still inspect the draft, but it cannot unblock the next step.

### Auto-advance and the portable Skill

[Auto-advance](./docs/agent-playbook.md#13-operator-execution-pattern-parallel-waves--gates) is **off by default**. Enabling it can immediately start paid work. It fills up to three slots per Goal with ready `pending` Points, without a planner call. A failure or an active human gate pauses new automatic starts across the Goal. Running agents continue.

The [portable Skill](./skills/trifold/SKILL.md) teaches workers how to read evidence, ask a human and report results. See [per-harness paths](./docs/agent-playbook.md#21-worker-skill-and-injected-environment-variables).

### Native Session Import

If an investigation is already underway, select **Import sessions** in the sidebar to import an eligible local Antigravity, Claude Code, Codex, Cursor or DSH transcript as a Point, inspect past tool calls, and continue the work.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/liubf21/trifold/main/docs/assets/trifold-hero-dark-en.png">
  <img src="https://raw.githubusercontent.com/liubf21/trifold/main/docs/assets/trifold-hero-en.png" alt="The Billing v2 graph connects a webhook audit, a checkout benchmark, and a rollout decision to one migration runbook">
</picture>

## Research Directions

Trifold is both a usable local tool and an open testbed for graph-native agent orchestration. Active research tracks live in GitHub Issues:

| Track | Focus | Status |
| --- | --- | --- |
| [KV Cache vs. Compaction](https://github.com/liubf21/trifold/issues/1) | When is a fresh session more accurate than continuing a compacted thread? | Measuring |
| [Causal DAGs & Human Sovereignty](https://github.com/liubf21/trifold/issues/2) | Snapshot-checked parallel commits, human locks, and conflict handling across concurrent branches | Partially implemented |
| [Universal Multi-Harness](https://github.com/liubf21/trifold/issues/3) | Extending beyond Claude Code, Codex, Antigravity, DSH and Cursor to other local CLIs via portable `SKILL.md` | Active |
| [Trajectory Diagnostics & Safe RSI](https://github.com/liubf21/trifold/issues/4) | Zero-token telemetry diagnostics and safe self-bootstrapping workflows | Active |

## Contributing

[Development setup and checks](./CONTRIBUTING.md) · [Changelog](./CHANGELOG.md) · [Security policy](./SECURITY.md) · [Report a bug or propose a feature](https://github.com/liubf21/trifold/issues/new/choose)

## For AI Agents

Start with [AGENTS.md](./AGENTS.md) for repository invariants and the [Agent Playbook](./docs/agent-playbook.md) for the HTTP API, CLI, MCP, and RSI (self-bootstrapping) workflow.

## License

[MIT](./LICENSE)
