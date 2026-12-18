**English** | [简体中文](./README-zh-CN.md)

![Trifold — Your agents, one graph.](https://raw.githubusercontent.com/liubf21/trifold/main/docs/assets/trifold-banner-light.webp)

# Trifold

> **A bootloader for silicon life.**

[![MIT License](https://img.shields.io/badge/license-MIT-171717.svg)](./LICENSE)
[![CI](https://github.com/liubf21/trifold/actions/workflows/ci.yml/badge.svg)](https://github.com/liubf21/trifold/actions/workflows/ci.yml)

Trifold connects local sessions from Claude Code, Codex and other coding agents in one task graph. Each agent can check the original tool output behind an upstream result. Change a decision and Trifold flags the work that depends on it. [Watch the demo](#demo).

## How we used Trifold to fix Trifold

Panning a graph of 94 cards felt sluggish. **We asked two agents on that very graph to find out why.**

Codex timed the `pointermove` handler in isolation: just **0.1 ms at p95**. Antigravity traced the live page in Chrome, then used Trifold’s `read-session` to check the Codex experiment. The delay came from repeatedly redrawing the canvas, not from handling the pointer events.

The maintainer approved a [two-file fix](https://github.com/liubf21/trifold/commit/81b67c2db021670c0c5eb03be0e70ce33a2d210f). [PR #94](https://github.com/liubf21/trifold/pull/94) changed how the graph renders without rewriting the layout algorithm.

<details>
<summary>Follow the evidence: what happened when we turned off the grid?</summary>

Antigravity simulated a 50-step drag in Chrome at 12.8% zoom. These timings cover the whole drag. They come from the investigation, not a benchmark of the merged fix.

| Experiment | Elapsed time |
| --- | ---: |
| Original canvas | 4,036 ms |
| Hide the dot grid | 4,063 ms |
| Keep the grid hidden and give the graph its own compositor layer | 1,251 ms |

Hiding the grid alone didn’t help. The fix **kept the grid** and [moved it on a separate layer](https://github.com/liubf21/trifold/blob/81b67c2db021670c0c5eb03be0e70ce33a2d210f/web/src/styles/trifold.css#L1611-L1622). A reviewer then asked whether zooming in would blur the text. [See the screenshot comparison results](https://github.com/liubf21/trifold/pull/94#discussion_r4976293298).

</details>

## Quick Start

Run the npm release with **Node.js 22.x (22.18 or later) or 24+**. No clone or build required:

```bash
npx trifold
```

On Node.js 20 or an older 22.x? Run `npx -p node@24 npx trifold` instead. This uses Node.js 24 for this command without changing your default version.

Your browser opens [the local app](http://127.0.0.1:4319). Keep the terminal running; press Ctrl+C to stop.

If you have no goals at startup, Trifold creates **Starter · Add a to-do feature**. Click **Make a choice**, pick a feature and click **Save decision**. **Run ready (2)** means you can now design the user flow and write test cases in parallel. No AI tool or model call is needed to get this far.

The interface follows your browser language. Use the language picker at the bottom of the sidebar (or in **Settings**) to switch between English and 简体中文. Open **Overview** in the sidebar to watch running, awaiting-review, failed, and recently completed (last hour) Points across all unarchived Goals.

[**Illustrated guide: finish the example, start your own project and troubleshoot setup**](./docs/getting-started.md) · [Run a checkout](./CONTRIBUTING.md#run-a-local-checkout)

To plan or run work with AI, configure one local CLI: Claude Code, Codex, Antigravity (AGY), DeepSeek Harness (DSH) or [Cursor Agent](docs/agent-playbook.md#cursor-agent). AI planning and worker runs may use paid credits. Choose a trusted folder: agents can run commands and edit files.

### Operate from the CLI

Keep the server running. In a second terminal use the matching CLI. Substitute `npx trifold` for `trifold` below if using the npm release, or `node bin/trifold.mjs` in the same checkout. Check `trifold --help` for these commands. If the server uses a custom port, set `TRIFOLD_API_URL` to its printed URL. Set `goal` to the Goal ID from `trifold create-goal` or the Goal you verified in `trifold graph`.

```bash
trifold status --goal "$goal"
trifold run-ready --goal "$goal"
trifold wait --goal "$goal" --timeout 300
```

`status` shows live work, questions, failures and reported token, cache and cost totals. `run-ready` **only previews** the next wave (exit code 3). To launch it, review the workspace and Points, then run `trifold run-ready --goal "$goal" --yes`. `wait` watches existing work; `idle` does not mean finished, and a timeout exits 124.

[Build a graph without spending credits](./docs/agent-playbook.md#11-build-and-preview-a-graph) · [Answer a gate or resume a worker](./docs/agent-playbook.md#answer-a-human-gate) · [Read the usage ledger](./docs/agent-playbook.md#read-the-ledger)

### Setup and options

- `npx trifold doctor` checks local prerequisites without starting a server or testing login. Add `--json` for agents.
- `npx trifold install-skill` writes the optional Skill to `~/.agents/skills/trifold/SKILL.md`, replacing any previous copy. Use `--dir <directory>` to choose the folder containing `SKILL.md`.
- `npx trifold --no-open --host 127.0.0.1 --port 0 --data-dir ./demo-data` skips the browser, picks a free port and prints the URL. The default data directory is `~/.trifold`. Keep the server on loopback; don't expose it to the public internet.
- Developing Trifold? Start with `trifold serve --supervised` for explicit graceful reloads (`trifold reload --yes`, no file watching), or `npm start -- --watch` (`trifold serve --watch`) to [reload the backend](docs/agent-playbook.md#33-safe-rebuild--restart-after-code-edits) after workers and planners finish. Use only with trusted code. Deferred auto-advance can start paid work.

For regular use, `npm install -g trifold` gives you `trifold`, `trifold doctor` and `trifold install-skill`. The explicit `trifold serve` command stays headless.

## Demo

**Billing v2 · Sample data.** Codex writes a migration runbook using an Antigravity load test. Follow `p99 = 318 ms` back to the test output, then change the webhook audit.

![Billing v2 demo: inspect a migration runbook, follow a cross-session read to the checkout benchmark, then revise the webhook audit](https://raw.githubusercontent.com/liubf21/trifold/main/docs/assets/trifold-demo-en.gif)

Add one question to the webhook audit: “Could a retry 24 hours later charge the customer twice?” Trifold marks the audit and runbook as stale. **No need to rerun the checkout benchmark.**

## What we're betting on

Trifold's design rests on four bets:

- **Frontier models and their native agents will co-evolve.** Foundation labs tune their own CLIs and harnesses alongside every new model release. A thick third-party framework competing on tool loops or prompt scaffolding gets wiped out every few months. Trifold stays thin—orchestrating native harnesses instead of rebuilding them.
- **Combining frontier agents beats betting on a single vendor.** No model wins at every part of a hard job. Pairing different harnesses—one to explore and build, another to audit—breaks correlated blind spots. No lab has an incentive to orchestrate its competitors, so that layer has to stay vendor-neutral.
- **Sharing raw trajectories beats passing chat summaries.** Handing Agent B a summary from Agent A drops the messy evidence: failed commands, edge cases, exact outputs. Keeping raw sessions folded by default—and letting downstream agents inspect the actual trace on demand—beats lossy telephone.
- **The real bottleneck in AI work is human intent, not autonomy.** Humans are on the hook for delivery, yet rarely know the exact spec up front. On complex work, intent emerges only after seeing intermediate outputs and steering in detail. Instead of locking you out of a black box or trapping you in one linear chat thread, Trifold lets you lock key decisions, revise one node, and re-run only what depends on it.

**What we're not betting on:** single-shot fixes belong in a plain chat window—don't bring a graph to a five-line edit. Prompt-and-pray full autonomy won't carry complex engineering on its own. Individual models and sessions are disposable; what should survive locally is the task graph: dependencies, raw evidence, and human decisions.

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

[Auto-advance](./docs/agent-playbook.md#13-operator-execution-pattern-parallel-waves--gates) is **off by default**. Enabling it or restarting the server while it is on can start paid work. Eligible workers can [resume automatically](./docs/agent-playbook.md#unattended-recovery) up to twice after temporary failures or interruptions. Archived Tasks and manually stopped Points do not restart automatically. It keeps up to three ready `pending` Points of a Goal running at once, without a planner call; change the number, 1 to 16, in Goal settings. A failure in an unarchived Task pauses new automatic starts across the Goal; a human gate blocks only its downstream steps while unrelated branches continue. Running agents continue.

Create, hide or restore Tasks with `trifold create-task`, `trifold archive-task "$task"` and `trifold restore-task "$task"` (active workers can also use these within their own Goal when authorized). Archiving removes a Task from planning and ready waves without stopping live work or losing history; dependencies still count. Set a Point's preferred effort with `trifold edit "$point" --effort medium`; `--effort default` clears it. Cursor and DSH have no separate effort setting.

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

Use the [CLI playbook](./docs/agent-playbook.md) to operate a Goal. Inside a Point, follow the [worker Skill](./skills/trifold/SKILL.md) with the injected CLI and IDs. See [AGENTS.md](./AGENTS.md) for repository rules and the [HTTP and SSE appendix](./docs/http-api.md) for integrations.

## License

[MIT](./LICENSE)
