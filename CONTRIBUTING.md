# Contributing to Trifold

For a bug, start with the smallest graph that reproduces it. For a feature, describe the workflow you cannot complete today. [Open an issue](https://github.com/liubf21/trifold/issues/new/choose) before changing a public contract, storage format or agent permissions. Small fixes can go straight to a pull request.

Report security problems privately, as described in the [security policy](./SECURITY.md).

## Run a local checkout

Use Node.js 24+, npm and Chrome or Chromium. From your clone:

```bash
npm ci
npm run build:web
TRIFOLD_DATA_DIR="$(mktemp -d)" TRIFOLD_PORT=14319 npm start
```

Open [the local UI](http://127.0.0.1:14319). The last command uses a disposable store in a POSIX shell. Stop with Ctrl+C. A separate store does **not** isolate your installed CLIs or their native sessions. Use a scratch workspace, leave auto-advance off and avoid planning or starting workers unless you intend to spend credits.

## Make a change

1. Branch from the latest `main`, or from your fork of it. Keep one topic per pull request.
2. Read the [engineering contract](./AGENTS.md). Keep the server, shared code, CLI and tests on the Node standard library. Frontend dependencies belong under `web/` in the source tree.
3. Add a regression test for behavior changes. Keep test data synthetic and isolated. The regular test suite does not require paid model calls. The [live cache benchmark](./docs/agent-playbook.md#14-kv-cache-comparison) does.
4. Add user-visible changes to `Unreleased` in the [changelog](./CHANGELOG.md). Update both READMEs when changing onboarding and the [playbook](./docs/agent-playbook.md) when changing agent contracts.
5. Run focused checks on Node 24. For example, for a change to the drawer and gates:

```bash
npm run typecheck
node --experimental-strip-types --test tests/core.test.ts
npm run build:web
npm run verify:ui -- --scenario "human gate" --scenario "answer with unfinished upstream"
```

For launch or packaging changes also run `npm run test:pack`. For CLI changes check `node --check bin/trifold.mjs`.

Set `CHROME_PATH` if the [browser gate](./docs/agent-playbook.md#browser-gate) cannot locate Chrome. A blocked check is not a pass.

To compare recorded Runs before and after a change, without calling a model, run the read-only diagnostics. They cover first-request cache hits, truncated upstream cards, read-backs, possibly empty conclusions and why sessions started fresh. `--help` explains each measure. The output holds excerpts of your own work, so check it before sharing.

```bash
node scripts/run-diagnostics.mjs --since 2026-01-01 --json
```

### Commits

Write the subject as `<type>(<scope>): <what changes>`, for example `fix(web): keep plans on their Goal`. The scope is optional. Types are `feat`, `fix`, `docs`, `refactor`, `perf`, `test`, `ci` and `chore`. Add `!` before the colon for a breaking change.

Sign off every commit with `git commit -s`. The `Signed-off-by` line certifies the [Developer Certificate of Origin](https://developercertificate.org): you wrote the change or have the right to submit it. To add it to commits you already made, run `git rebase --signoff main`, then `git push --force-with-lease`.

You may use AI tools. You are still responsible for the result: understand the change, run the checks yourself and answer review questions.

## Open a pull request

Link the issue, explain what changes for users and list the checks you ran. Include redacted before/after screenshots for UI changes. Open a draft if you want early feedback.

Never post credentials, private model IDs, local paths, raw sessions or database dumps. Keep lockfile URLs on the public npm registry.

[CI](./.github/workflows/ci.yml) has one required job, `verify`. It requires four combinations: Node 22.18.0 and 24 on Linux and Windows. All run CLI syntax, non-package tests (full on Linux; core, scale, platform, operator, harness and recovery subsets on Windows) and `test:pack` (which also builds `dist/web`). On Node 24, Linux runs `typecheck`, private-reference and public-registry lockfile checks, and all browser scenarios across all three viewports; Windows runs the portable browser scenarios across all three viewports. A separate non-blocking [macOS workflow](./.github/workflows/macos.yml) runs Node 24 tests, `test:pack`, and core desktop browser scenarios on `main` pushes, on a daily schedule, and via manual dispatch, so GitHub Actions macOS ARM64 runner pool queueing does not block pull requests or releases.

## Review and merging

- A maintainer reviews and merges. Every change reaches `main` through a pull request with a green `verify`, including changes by maintainers. Pull requests are squashed into one commit.
- A change to a public contract, storage format or agent permissions needs agreement on its issue before review.
- Push follow-up commits during review instead of rewriting history, so reviewers can see what changed. Adding a missing sign-off is the exception. Resolve a thread once its point is addressed.
- If `main` breaks, revert first and fix in a new pull request.

## Release

For maintainers. Trifold uses [semantic versioning](https://semver.org). Before 1.0, a minor version may contain breaking changes. List them first in the release notes.

1. Open a pull request that sets the version with `npm version <version> --no-git-tag-version` and moves the `Unreleased` entries in the [changelog](./CHANGELOG.md) under that version. Merge it.
2. Tag the merged commit on `main` and push the tag:

   ```bash
   git switch main && git pull
   git tag v<version> && git push origin v<version>
   ```

3. The [release workflow](./.github/workflows/release.yml) checks that the tag matches `package.json` and is on `main`, runs CI again, then packs and smoke-tests the CLI. It creates a **draft** release with the package, `SHA256SUMS` and a signed record of the commit and workflow that built it.
4. Edit the generated notes and publish the draft. Nothing is public before this step.
5. Publishing the release starts the [npm workflow](./.github/workflows/publish-npm.yml). It checks that the released file came from the release workflow, then submits that same file to npm. Prereleases get the `next` tag.
6. Approve the version on npmjs.com, or with `npm stage approve <stage-id>`. Both need 2FA. People can install it only after this step.

The npm workflow needs a one-time setup: in the package settings on npmjs.com, add a GitHub Actions trusted publisher for `liubf21/trifold` with the workflow `publish-npm.yml`, and allow only `npm stage publish`. No npm token is stored in this repository.

If the release workflow fails, nothing was published. Delete the draft if there is one, fix the cause on `main`, then delete the tag and tag again. Never move the tag or replace the files of a published release. Ship a new patch version instead.
