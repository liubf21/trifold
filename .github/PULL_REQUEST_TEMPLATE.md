## Summary

<!-- Explain what changes for users and why. -->

Fixes #

## Changes

- 

## Verification

- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm run build:web`
- [ ] `npm run verify:ui` (required for any `web/**` change)
- [ ] `node --check bin/trifold.mjs`

## Checklist

- [ ] Follows [AGENTS.md](https://github.com/liubf21/trifold/blob/main/AGENTS.md) invariants (4 primitives, zero new backend runtime dependencies)
- [ ] Added or updated regression tests (synthetic, isolated data only)
- [ ] Updated docs (`README.md`, `README-zh-CN.md`, `docs/agent-playbook.md`, or `CHANGELOG.md`) if contracts or onboarding changed
- [ ] Every commit is signed off (`git commit -s`)
- [ ] No private model IDs, machine-local paths, credentials, raw sessions, or non-public npm registry URLs
- [ ] Attached redacted before/after screenshots if UI changed
