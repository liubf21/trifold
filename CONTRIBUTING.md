# Contributing to Trifold

For a bug, start with the smallest graph that reproduces it. For a feature, describe the workflow you cannot complete today. [Open an issue](https://github.com/liubf21/trifold/issues/new/choose) before changing a public contract, storage format or agent permissions.

## Run a local checkout

Use Node.js 24+, npm and Chrome or Chromium. From your clone:

```bash
npm ci
npm run build:web
TRIFOLD_DATA_DIR="$(mktemp -d)" TRIFOLD_PORT=14319 npm start
```

Open [the local UI](http://127.0.0.1:14319). The last command uses a disposable store in a POSIX shell. Stop with Ctrl+C. A separate store does **not** isolate your installed CLIs or their native sessions. Use a scratch workspace, leave auto-advance off and avoid planning or starting workers unless you intend to spend credits.

### Claude Code on Linux and Windows

Run `node bin/trifold.mjs doctor` and check the **Claude** row, not just the exit code. Another eligible harness can make the overall check pass. For installed packages use `trifold doctor --json` and inspect the Claude entry's `sandbox` and `detail`. On Windows, point `TRIFOLD_CLAUDE_BIN` at the native `claude.exe` if it is not on PATH.

Trifold supports Claude Code workers in `workspace-write` only on macOS with a verified CLI (2.1.314 or newer) and compatible settings. Linux and Windows can still use Claude Code for local read-only planning. Prefer another eligible harness for workers. Only for trusted workspaces, an operator can explicitly choose **Settings → Full access**. This removes worker write limits globally, not just for Claude. Trifold never makes that switch automatically. Doctor checks the default sandbox even if you changed the running server's settings.

## Before opening a pull request

- Read the [engineering contract](./AGENTS.md). Keep the server, shared code, CLI and tests on the Node standard library. Frontend dependencies belong under `web/` in the source tree.
- Add a regression test for behavior changes. Keep test data synthetic and isolated. The regular test suite does not require paid model calls. The [live cache benchmark](./docs/agent-playbook.md#14-kv-cache-comparison) does.
- Update both READMEs when changing onboarding and the [playbook](./docs/agent-playbook.md) when changing agent contracts.
- Use Node 24 for local checks. Run typecheck and the affected tests; for UI changes build and run the affected scenarios. For example:

```bash
npm run typecheck
node --experimental-strip-types --test tests/platform.test.ts
npm run verify:ui -- --list-scenarios
npm run build:web && npm run verify:ui -- --desktop-only --scenario canvas
```

Omit `--desktop-only` for responsive or mobile changes. Set `CHROME_PATH` if the [browser gate](./docs/agent-playbook.md#browser-gate) cannot locate Chrome. A blocked check is not a pass. Run `npm run test:pack` for launch or packaging changes; it packs and installs the tarball offline and is separate from `npm test`.

[CI](./.github/workflows/ci.yml) requires all six combinations of Ubuntu, macOS and Windows with Node 22.18.0 and 24. Every job checks types, CLI syntax, package installation, web build and all three browser sizes. Ubuntu and macOS run the full test and browser suites. Native Windows runs portable core and platform tests and selected browser scenarios; POSIX process groups, shell stubs (including fake SSH), Unix paths and unlinking open databases are not portable. Windows checks headless startup, not the system browser opener. The required `verify` check aggregates the matrix.

Keep the diff focused. Link the issue, explain what changes for users and list the checks you ran. Include redacted before/after screenshots for UI changes. Never post credentials, private model IDs, local paths, raw sessions or database dumps. Keep lockfile URLs on the public npm registry.

## Release from a tag

**Maintainer setup before the first tag:** protect `v*` tags against unauthorized creation, updates and deletion. Restrict the GitHub `npm` environment to those tags and configure required reviewers for publication approval. In the public `trifold` package's [npm trusted publisher settings](https://docs.npmjs.com/trusted-publishers/), authorize GitHub Actions for `liubf21/trifold`, workflow `release.yml`, environment `npm`, with direct publishing enabled. No npm token is needed. Use GitHub-hosted runners with Node 24 and npm 11.5.1 or newer.

1. Merge the version bump, lockfile and changelog through a reviewed PR. Get explicit authorization for tagging and publishing; merging is not release approval.
2. Pushing an authorized `v<version>` tag starts [Release](./.github/workflows/release.yml). The tag must match `package.json` exactly and point to a commit on `main`. After CI passes, the workflow builds a tarball, installs it offline, checks the CLI version and doctor report, and creates a GitHub Release with the tarball and `SHA256SUMS`.
3. The `npm` job verifies the same artifact and publishes it with OIDC and provenance after any environment approval. Prereleases (e.g. `v1.0.0-rc.1`) use the `next` dist-tag; stable versions use `latest`. If npm fails, the GitHub Release may already exist. Check the registry before retrying just the failed job; never move a release tag.
