# Changelog

## 0.2.0

Deterministic supervision, durable acknowledgement, and a zero-dependency MCP control
plane. deskward itself still makes no LLM calls and spends no tokens; external MCP
agents decide what to do with the text they read.

### Added

- **Unified alerts** — `lib/alerts.js` derives `stalled` and `looping` incidents with
  stable ids, persists Ack state in `alerts.json`, keeps a live incident's ack
  indefinitely, and retains resolved incidents for seven days.
- **DSH stall detection** — an open turn with a readable log and no progress for
  `stallMinutes` (default 8, configurable 1–120). Pending approvals suppress the alert
  at any age; missing/unreadable logs and unavailable zstd skip detection entirely.
  Mtime-only sources never produce a stall.
- **Claude repetition detection** — three consecutive distinct `tool_use.id` calls
  with the same tool and normalized input whose results are all `is_error: true`,
  detected in a 256 KiB tail. Tool results inside `role: "user"` records are not
  mistaken for new instructions; a success or a real instruction resets the streak.
- **Ack transport** — `POST /api/alerts/ack`, the `{ type: "ack-alert", alertId }`
  action, web Dismiss buttons, capsule Dismiss rows, and MCP `deskward_ack_alert` all
  share one idempotent persistence path.
- **MCP server** — `deskward mcp` speaks JSON-RPC 2.0 over stdio with five tools:
  `deskward_status`, `deskward_list_tasks`, `deskward_read_tail`,
  `deskward_ack_alert`, `deskward_mark_seen`. Online reads use `/api/state?full=1` so
  filtering happens before truncation.
- **Bounded transcript reads** — `read_tail` accepts only an item id, rejects custom
  sources and paths outside the built-in source root, caps raw/zstd/text bytes,
  redacts credentials before UTF-8-safe truncation, and reports unsupported formats
  explicitly.
- **Workbench and capsule alert UI** — active unacked anomalies, Dismiss, quiet
  "Ongoing · Dismissed" badges, an alert count in the pill, and a `stallMinutes`
  setting.

### Fixed

- `makeItem()` now passes through `lastProgressAt`, `approvalUncertain`,
  `hasUnresolvedApproval` and `looping` instead of silently dropping them.
- Claude phase is no longer cached together with file bytes: static facts are cached,
  while status/waiting are recomputed from the current clock, so a file that stops
  changing truly turns idle.
- Action handling persists state before deleting the queue file. A failed
  `alerts.json` write leaves the action queued and rolls back the in-memory ack, so
  the next refresh retries instead of reporting a phantom ack.
- The v0.1 action queue ordering no longer risks losing a review/ack on a crash.
- Claude loop fingerprints are now a 16-hex hash; raw command text no longer reaches
  alerts, `status.json`, `/api/state` or MCP output. Duplicate `tool_result` ids count
  once, switching commands clears the old loop, and the streak survives a rolling
  256 KiB tail while stale idle sessions stop alerting.
- DSH approval asks are remembered per (session, open-turn start) so a large log
  append cannot hide an unresolved approval; partial tails without the current
  turn's start are treated as uncertain.
- `read_tail` now keeps the newest 8192 bytes and decodes multi-frame zstd backwards
  so the last event is always present.
- Ack and review persistence failures no longer abort the rest of the refresh; the
  queue file is kept for a retry and in-memory state rolls back.

### Security

- `read_tail` is confined by `realpath` to known built-in transcript roots, rejects
  symlink escapes, redacts common bearer/token/password shapes before truncation, and
  enforces raw, decompressed and output byte limits.
- Ack writes remain atomic `0600`; the daemon still binds loopback only.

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
