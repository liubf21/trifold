# Security Policy

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues or pull requests.

Use [GitHub Security Advisories](https://github.com/liubf21/trifold/security/advisories/new) to report vulnerabilities privately. Include:

- Affected version or commit SHA
- Minimal reproduction steps or graph setup
- Impact assessment (for example, cross-origin access, sandbox escape, path traversal, or command injection)

Never attach credentials, private model IDs, raw native transcripts, or `~/.trifold` database dumps to a report.

## Supported Versions

Trifold is pre-1.0. Security fixes are applied to `main` and shipped in the next minor or patch release.

| Version | Supported |
| --- | --- |
| `0.9.x` / `main` | Yes |
| `< 0.9.0` | No (upgrade to `0.9.x` or `main`) |

## Security Model & Trust Boundaries

Trifold orchestrates local AI coding CLIs on your machine. Understand the boundaries before running work on a repository:

- **Localhost server only:** Trifold binds to `127.0.0.1` by default and has no user authentication. Do not expose it directly to the public internet.
- **Host & Origin validation:** `/api/*` enforces loopback/configured `Host` checks and exact `Origin` matching to prevent untrusted websites in your browser from invoking the local API.
- **Agent execution permissions:**
  - `workspace-write` (default) restricts supported workers to the Goal's workspace (`goal.cwd`); `full-access` lifts sandbox limits. Planner calls always run read-only.
  - Workers inherit your installed CLI configuration (credentials, hooks, and MCP servers). Only point Goals at trusted folders.
  - Claude Code `workspace-write` requires macOS and a verified Claude Code version `>= 2.1.314`, and is refused when user settings allow writes outside `goal.cwd`. It constrains shell commands and built-in file tools, not user-configured hooks or MCP servers.
- **Native session import:** Local session scanning is read-only and uses `realpathSync` containment checks restricted to known local harness directories.
- **Remote SSH workspaces:** Optional SSH Goals execute non-interactive `ssh -o BatchMode=yes` commands using your existing local SSH configuration and keys.
- **Local-only storage & zero telemetry:** State lives locally in SQLite and JSONL files (`~/.trifold` by default). Trifold collects no telemetry; external model requests are made only by the local agent CLIs you invoke.
