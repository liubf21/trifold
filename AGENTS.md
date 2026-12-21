# AGENTS.md — Trifold Engineering & Operational Contract

Root constitution for AI agents working in or operating Trifold. Keep this file timeless: state invariants, red lines, and doc pointers only—never mirror `package.json`, directory trees, or versioned specs.

## 1. Design Invariants (Non-Negotiable)

### First Principles
- **4 primitives only**: `Goal`, `Task`, `Point`, `Edge`—no parallel workflow, node, or constraint models.
- **Single directed DAG**: Edges express "builds on" (acyclic, unique per pair).
- **Unified brief**: All instructions live in Goal and Point briefs, never separate constraint/pin lists.

### Occam's Razor
- **Zero backend runtime dependencies**: Node stdlib only outside `web/`; keep all frontend packages isolated under `web/`.
- **Single source of truth**: Prefer derived state over redundant storage columns or speculative state machines.

### Antifragility
- **Transactional & crash-safe persistence**: Storage and cross-process logs must be atomic and recover cleanly from crashes or torn writes.
- **Causal consistency**: Never mark drifted work `done`; drive machine behavior from structured state, not display prose; preserve human gates and decisions across invalidation.
- **Process isolation**: Isolate worker processes cleanly and reconcile orphaned runs on startup.

### Explicit Authority & Truthfulness
- **Human sovereignty**: Human locks, gates, and stops are never silently overridden by automation or planners.
- **Bounded autonomy & explicit consent**: Keep defaults conservative and bounded; require explicit human approval for destructive actions or external/irreversible side effects; never widen scope or bypass gates.
- **Fail-closed truthfulness**: Report live reality only—never substitute harnesses silently, fabricate missing metrics as zero, or treat blocked checks or stubs as proof.

## 2. Public-Safety & Hygiene Rules (Hard Constraints)

1. **No private model names**: Never hardcode proprietary, internal, or preview model IDs anywhere; use `default`, `null`, or dynamic discovery.
2. **No local paths or PII**: Never commit machine-local paths, usernames, internal hostnames, credentials, or `~/.trifold` state.
3. **Public npm registry only**: Every `"resolved"` URL in `package-lock.json` MUST start with `https://registry.npmjs.org/`.
4. **Never mutate live `~/.trifold` in tests**: Always isolate test data dirs and use ephemeral ports.
5. **Respect file ownership in parallel runs**: As a Point worker, edit ONLY files owned by your brief.
6. **PR-only `main`**: Changes reach `main` via PR after CI passes and review threads resolve; never commit, push, or force-push `main`, and sign off commits (`git commit -s`). Never infer unapproved external or irreversible actions (push/PR, merge, tag or publish); a human may explicitly authorize a bounded chain at once, pausing if CI, review, or scope deviates.

## 3. Where to Read Details (Before Acting)

Verify affected scope locally via `package.json` scripts and report what actually ran; inside a Point, use injected `$TRIFOLD_CLI` / `TRIFOLD_*` IDs and never start a second server without authorization.

- [docs/agent-playbook.md](docs/agent-playbook.md) — Cold start, operating Goals, worker protocol, recovery, live swap, review limits.
- [docs/http-api.md](docs/http-api.md) — HTTP/SSE contracts, staleness semantics, mutations, SSH, native import.
- [skills/trifold/SKILL.md](skills/trifold/SKILL.md) — Portable worker & operator Skill.
- [CONTRIBUTING.md](CONTRIBUTING.md) — Dev setup, DCO commits, CI matrix, release flow.
