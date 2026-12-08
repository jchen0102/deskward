# Contributing to deskward

Repository: <https://github.com/jchen0102/deskward>

Thanks for helping. deskward is a small, dependency-free macOS project; staying
small is part of the design.

## Setup

- macOS 13+ (the capsule and LaunchAgents are macOS-only; the daemon itself runs on
  Node 22+ elsewhere).
- Node.js 22+ and the Xcode Command Line Tools (`swiftc`) if you touch the capsule.
- No package install step: there are zero runtime dependencies.

```bash
npm run preflight     # syntax, Swift typecheck, and the full contract probe
npm test              # contract probe only
npm run assets        # regenerate assets/hero.png and assets/capsule.png
```

## Ground rules

- **Keep the runtime dependency-free.** Use Node built-ins only. If a feature seems to
  need a package, reconsider the feature.
- **Sources stay read-only.** Never write into an agent's directory. SQLite access must
  go through `lib/sqlite.js` (private WAL-preserving copy).
- **No shell strings.** Processes are started with fixed argv vectors through the
  allowlisted helpers. New executables need a justification and a test.
- **Loopback only.** Do not add a second listener, a telemetry call, an update check,
  or any remote asset.
- **The capsule is isolated.** It may only read `status.json` / `custom-schemes.json`
  and write atomic `0600` files into `actions/`. It must never send network requests.
- **Independent labels.** If you touch launchd integration, keep
  `com.deskward.daemon` and `com.deskward.capsule` separate from every other app's
  agents, and never overwrite a plist deskward did not create.

## Tests are the contract

Add a check to `test/probe.mjs` for every behaviour change. The probe is deliberately
black-box: it builds a disposable home, runs the real modules, boots the real HTTP
server, lints generated plists, and compiles the real capsule. Anything that cannot be
asserted there should be questioned.

Run the probe with `DESKWARD_PROBE_TRACE=1` to see progress, and
`DESKWARD_KEEP_FIXTURE=1` to keep the temporary home for inspection.

## Style

- ES modules, two-space indentation, single quotes, no semicolon-free tricks.
- Comments explain *why* a boundary exists, not what the next line does.
- Keep public JSON and file formats versioned; unknown fields must be ignored.
- Swift follows the same spirit: custom views, no third-party frameworks, and the
  offscreen preview must keep working (`--render-preview`).

## Security reports

Please open a private security advisory rather than a public issue if you find
something that could let a local web page launch an application, read another app's
state, or escape the allowlists.

## License

By contributing, you agree that your contribution is licensed under the MIT License.
