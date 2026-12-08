# deskward 0.1.0

The first public beat: a local-first desk radar for every coding agent, plus a native
macOS capsule and a supervised daemon.

## Added

- **Engine** — 3 s scan loop, `fs.watch`-driven immediate refresh, single-flight
  coalescing, four sources in flight, and a daemon-owned `status.json`.
- **Seven read-only sources** — DSH (projection cache + session-log approval folding),
  Codex (rollout files + WAL-safe `codex.db`), Antigravity, Claude Code, Cursor,
  OpenCode, and Gemini CLI. One failing source never hides the others.
- **Private sources** — drop-in `custom-sources/*.mjs` adapters with symlink rejection
  and a bounded 512 KiB read.
- **Local control plane** — loopback-only HTTP on `127.0.0.1`, preferred port `17325`
  with ephemeral fallback, per-process CSRF token, strict `Host`/`Origin` checks, and
  `daemon.json` discovery.
- **Zero-CDN web workbench** — English/中文, system light/dark, status counters, search,
  filter chips, project-grouped cards, optimistic review, pins, snoozes, and a sources
  drawer.
- **Native capsule** — always-on-top pill, 390 px keyable panel, drag-to-move with
  remembered position, automatic language selection, review/open actions, terminal
  host jumps, and offscreen `--render-preview` for documentation assets.
- **Full CLI** — `install`, `start`, `stop`, `restart`, `status`, `open`, `uninstall`
  (with `--purge`), and `hooks`.
- **LaunchAgent hosting** — independent `com.deskward.daemon` and
  `com.deskward.capsule` labels, logs under the data directory, idempotent install.
- **Optional hooks** — `--deskward-hook` adapter for Claude Code, Codex, and Cursor,
  capturing `TERM_PROGRAM`, `TMUX_PANE`, and `ITERM_SESSION_ID`.
- **CI and releases** — macOS CI with Swift typecheck; tag releases build `arm64` and
  `x86_64` capsules, `lipo` them into a universal binary, sign ad hoc, and publish
  `DeskwardCapsule` + `SHA256SUMS.txt`.

## Fixed (first-beat review)

- `actions/*.json` now routes by `type` (`review`, `review-all`, `open`) and is drained
  during every refresh, so a missed `fs.watch` event cannot lose a capsule click.
- `markAllSeen` no longer clears snoozed items.
- DSH approval folding deduplicates overlapping zstd frames and replay by `seq` and
  approval id, and the 30-minute approval window is enforced on every cache read.
- VS Code terminal jumps use the real application name (`Visual Studio Code`), and a
  tmux pane selects its window before its pane.
- `deskward open` refuses any daemon URL that is not a strict
  `http://127.0.0.1:<port>/` target.

## Security

- Loopback binding, `Host` allowlist, CSRF token assertion, and `Origin` validation on
  every write endpoint.
- Read-only agent sources; SQLite through a private WAL-preserving temporary copy.
- Fixed-argv allowlists for apps, URLs, and tmux; no shell strings.
- `0700` data directories, `0600` state files, atomic writes.

## Known limits

- DSH approval detection reads the last 256 KiB of a session log and needs Node's
  built-in zstd support (Node 22.15+; verified on Node 24).
- Antigravity, OpenCode, and Codex database queries require the system `sqlite3` CLI;
  without it those sources are simply reported as unavailable.
- The capsule requires macOS 13+; the daemon runs anywhere Node 22+ runs.
- v0.1 is passive: it observes state and opens destinations, but never approves or
  edits agent work.
