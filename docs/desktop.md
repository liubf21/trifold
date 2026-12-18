# Trifold for macOS

The desktop app supports **macOS on Apple silicon** only. It has no desktop notifications or automatic updates. To update, quit Trifold and replace the app in Applications.

## Install and open

1. [Build the disk image](#build-from-source) if needed, then open `Trifold-arm64.dmg` (about 128 MiB).
2. Drag **Trifold** to **Applications** and eject the disk image.
3. Open **Trifold** from Applications. You don't need to run `npx trifold` first.

The DMG is **unsigned**. The app is signed ad hoc for local use, without a Developer ID or Apple notarization.

On first launch, macOS may say it can't verify the developer or check Trifold for malware. If you trust the source and know the app is intact, choose **System Settings → Privacy & Security → Open Anyway** and confirm. For other warnings, see [Apple's guide to security alerts](https://support.apple.com/en-us/102445).

## When a CLI works in Terminal but fails in Trifold

On launch from the Dock, Trifold imports only `PATH` from your login shell. Agents won't see variables set only in shell startup files, such as `DEEPSEEK_API_KEY` for DSH, `CODEX_HOME`, `DSH_HOME` or proxy settings. Trifold may find the CLI, but a run can fail to authenticate or connect, or use the default configuration directory.

For a CLI that needs a variable, put an executable wrapper with the same name (for example, `dsh`) earlier on your login-shell `PATH`. Have it export the variable and run `exec /absolute/path/to/dsh "$@"` using the real CLI's path. Keep secrets out of the script. Quit and reopen Trifold. This supplies the variable to that CLI only. Trifold itself still uses its own environment for session discovery.

## Where your Goals live

The app bundles Node.js and starts its own server on a free local port. To find your Goals, settings, run history and `backend.log`, press **⇧⌘G** in Finder and paste `~/Library/Application Support/Trifold/backend/`.

`npx trifold` uses `~/.trifold` by default. Desktop doesn't import or sync those Goals. Both can still edit the same workspace files.

## Build from source

Use Node.js 24+, npm, the Xcode Command Line Tools and `rsvg-convert` (from librsvg). In Terminal, run these commands from the repository root.

```bash
npm ci
npm --prefix desktop ci
npm --prefix desktop run desktop:build
```

The build writes `desktop/dist/Trifold.app` and `desktop/dist/Trifold-arm64.dmg`.

- `npm --prefix desktop run desktop:smoke` mounts the DMG, copies the app to a temporary folder and checks startup, a stub worker and shutdown.
- `npm --prefix desktop run desktop:verify` builds a fresh DMG and runs the smoke test.
- `npm --prefix desktop run desktop:dev` runs the checkout with temporary data and stub agents.
