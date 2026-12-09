# deskward

English | [简体中文](README.zh-CN.md)

A local-first macOS **desk radar and daemon for every coding agent**. One quiet pill
and one local web workbench answer three questions about this machine:

- What is executing right now?
- What is waiting on me — an approval, a question, a blocked turn?
- What finished while I was away and needs a look?

No host lock-in: deskward is not a plugin for one app. It reads the local state your
agents already write, binds only to `127.0.0.1`, and has **zero runtime dependencies**.

deskward itself is **zero token**: it makes no LLM calls and spends no tokens. Every
alert below is computed by deterministic local code. When an external MCP agent reads deskward's
output, what that agent does with the text is governed by its own configuration.

![deskward workbench with fictional demo data](assets/hero.png)

## 30-second quick start

Requires macOS 13+ and Node.js 22+ (Xcode Command Line Tools only if you build the
capsule from source).

```bash
node bin/deskward.mjs install     # daemon + capsule as user LaunchAgents
node bin/deskward.mjs status      # what is on the desk right now
node bin/deskward.mjs open        # open the local workbench
```

`install` is idempotent. It writes two independent launch agents —
`com.deskward.daemon` and `com.deskward.capsule` — into `~/Library/LaunchAgents`,
prefers a prebuilt universal capsule from the matching GitHub Release (verified
against `SHA256SUMS.txt`), and falls back to a local `swiftc` build with an ad-hoc
signature. To run in the foreground instead:

```bash
node bin/deskward.mjs start       # Ctrl+C to stop
```

## The desktop capsule

![deskward capsule and expanded card, rendered from the real Swift views](assets/capsule.png)

The capsule is a small always-on-top pill that follows you across Spaces. It picks
Chinese or English from `Locale.preferredLanguages`, shows only the counters that are
non-zero, and expands into a 390 px card with Waiting / Review / Running sections.

- **Click the pill** to open or close the card; drag it more than 4 px to move it.
  The position is remembered in `window-pos.json`, clamped to the active screen.
- **Click a row** to open its destination. URL jumps are strictly allowlisted
  (`http(s)`, `codex://threads/...`, and thread schemes declared by your own private
  sources); app jumps use a fixed app allowlist; terminal jumps are delegated to the
  daemon, which selects the tmux window and pane and then activates the terminal.
- **The green ✓** hides a review row immediately and writes a `review` action. The
  footer's **Mark all seen** writes `review-all`; **History → Desk** opens the workbench.
- **Anomalies** appear between Waiting and Review. Dismissing one hides it immediately
  and writes an `ack-alert` action; an acked anomaly that is still ongoing stays as a
  quiet "Ongoing · Dismissed" note on its task row.
- **Right-click** for Open Workbench, Reset Position, Hide for 1 Hour, and Quit.

The capsule never talks to the daemon over the network: it reads `status.json`,
`custom-schemes.json`, and writes small atomic `0600` JSON files into `actions/`.
The state lives at `~/Library/Application Support/deskward/`.

## Seven harnesses, one desk

Sources are equal citizens: each is probed, scanned, and reported independently. A
broken or missing source never hides the others.

| Harness | What deskward reads (read-only) | Waiting states | Deep link |
| --- | --- | --- | --- |
| **DSH** | `~/.dsh/storages/session_projcache/sessions/*.json` + session log tail | Questions from the projection, approvals folded from `approval/asked → approval/decided` | Desktop app |
| **Codex** | `~/.codex/sessions/**/*.jsonl`, `~/.codex/sqlite/codex.db` (WAL-safe copy) | `exec_approval_request`, `apply_patch_approval_request`, `request_user_input` | `codex://threads/...`, `hostId` routing, ChatGPT |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` | Pending tool call (running) and `AskUserQuestion` (waiting) | Terminal host from hooks |
| **Cursor** | `~/.cursor/projects/**/agent-transcripts/**` (`subagents/` excluded) | — | Cursor |
| **OpenCode** | `~/.local/share/opencode/opencode.db` or `$XDG_DATA_HOME` (WAL-safe copy) | — | Terminal host from hooks |
| **Gemini CLI** | `~/.gemini/tmp/*/chats/**` | — | Terminal host from hooks |
| **Antigravity** | `~/.gemini/antigravity/conversation_summaries.db` (WAL-safe copy) | `WAITING` / `BUSY` | Antigravity |

Private adapters can extend the desk without touching the core: drop a module into
`~/Library/Application Support/deskward/custom-sources/*.mjs` exporting
`{ id, label, kind, scope, probe, scan, jumpApps?, jumpThreadSchemes? }`. Files must be
regular files owned by you (symlinks are ignored) and are capped at 512 KiB.

## Deterministic supervision (v0.2)

Anomalies come from local, inspectable signals — never from a model guess.

| Signal | Fires when | Never fires when |
| --- | --- | --- |
| **DSH stall** | a DSH turn is open, its session log is readable, no approval is unresolved, and `now - lastProgressAt` reaches `stallMinutes` (default 8, configurable 1–120) | the log is missing/unreadable or zstd is unavailable; an approval was asked and not decided; the source is mtime-only (OpenCode, Cursor, Gemini CLI, hook-less Claude Code) |
| **Claude loop** | three consecutive, distinct `tool_use.id` calls share the same tool and normalized input and each result has `is_error: true` (256 KiB tail) | commands differ, any call succeeds (including a successful `Edit`/`Write`), or a genuine new user instruction arrives |

The approval rule is intentionally conservative. An approval asked at minute 8 is
shown as waiting. After the 30-minute waiting display window it stops looking like a
fresh approval, but `hasUnresolvedApproval` keeps suppressing `stalled` until a
matching decision or `turn/end` is observed. deskward therefore never turns a
still-pending approval into "no activity", no matter how long it has been open.

Acknowledgement is durable rather than cosmetic:

- `alerts.json` stores ack state per incident id (`stalled:<item>:<lastProgressAt>` or
  `looping:<item>:<first failing tool_use.id>`). A live incident keeps its ack for as
  long as it exists; a resolved incident is retained for seven days and then pruned.
- Acking the same id twice is idempotent, and a new incident id can never inherit an
  old ack.
- Queue actions are persisted before the `actions/` file is deleted. If the daemon
  crashes between the two steps, replay is safe because the write is idempotent.
- The copy is literal: "Same command failed 3 times" — deskward does not claim it
  compared error reasons. Command text and tool arguments are normalized and reduced
  to a 16-hex SHA-256 fingerprint for comparison; raw commands never appear in
  alerts, `status.json`, `/api/state`, MCP results, or the UI.
- Repeat detection survives a rolling 256 KiB tail: the first failing tool_use id is
  remembered per session so an existing incident keeps its id and ack. Old idle
  sessions do not keep raising loops after 30 minutes without activity.

## MCP control plane

`deskward mcp` speaks JSON-RPC 2.0 over stdio with no dependencies and no network
listener of its own. A typical client entry:

```json
{
  "mcpServers": {
    "deskward": {
      "command": "deskward",
      "args": ["mcp"]
    }
  }
}
```

| Tool | Behavior |
| --- | --- |
| `deskward_status` | Online: daemon `/api/state`; offline: `status.json`. Returns `offline`, `updatedAt`, stats, active alerts |
| `deskward_list_tasks` | Filters the **complete** online list before truncating; offline filters the snapshot. Supports `status`, `source`, `onlyAlerts`, `limit` |
| `deskward_read_tail` | Requires the daemon. Reads one built-in source transcript by item id; returns `daemon_offline` instead of pretending offline |
| `deskward_ack_alert` | Atomically queues `{ type: "ack-alert", alertId }` into `actions/`; queuing offline is explicit |
| `deskward_mark_seen` | Atomically queues `{ type: "review", id }` into `actions/` |

`read_tail` accepts only an item id — never a path. It rejects private adapters,
resolves the real path and requires it to stay inside that source's root, caps the raw
read at 128 KiB and zstd output at 256 KiB (decoding multi-frame logs from the newest
frame backwards), redacts common bearer/token/password shapes **before** keeping the
newest 8192 UTF-8 bytes on a character boundary. Unsupported or binary formats return
a typed error.

## What is in the box

| Piece | Role |
| --- | --- |
| **Engine** | 3 s scan loop, `fs.watch` on `actions/` and `events/`, single-flight refreshes, four sources in flight, `status.json` |
| **Control plane** | `http://127.0.0.1:<port>/` (default `17325`, ephemeral fallback), CSRF token, Host/Origin checks, `/api/state`, `/api/health`, review/attention/settings/open |
| **Web workbench** | Zero CDN, zero external fonts, system light/dark, English/中文, search, status chips, project-grouped cards |
| **Capsule** | Native AppKit pill + card, bilingual, optimistic review, terminal/URL/app jumps |
| **Hooks (optional)** | `--deskward-hook` adapter for Claude Code, Codex, Cursor; captures `TERM_PROGRAM`, `TMUX_PANE`, `ITERM_SESSION_ID` |
| **LaunchAgents** | `com.deskward.daemon`, `com.deskward.capsule`, logs under `data/logs/` |

`status.json` is the lightweight snapshot (`owner: "daemon"`, stats, items, sources).
Transcript paths are deliberately excluded there and only appear in `/api/state`,
ready for the v0.2 supervisor.

## CLI

| Command | What it does |
| --- | --- |
| `deskward install [--no-capsule] [--port N] [--local-capsule] [--dry-run]` | Install and start the background daemon (and capsule) |
| `deskward start [--port N]` | Run in the foreground |
| `deskward stop` | Unload both LaunchAgents, keep their plists |
| `deskward restart` | Reload both LaunchAgents |
| `deskward status` | Print waiting / executing / review items |
| `deskward open` | Open the workbench (only a strict `127.0.0.1` URL is accepted) |
| `deskward uninstall [--purge]` | Unload and remove agents + capsule; `--purge` also removes state |
| `deskward hooks status \| install \| uninstall` | Manage optional terminal hooks |
| `deskward mcp` | Speak JSON-RPC 2.0 over stdio; stdout carries protocol only |

## Optional terminal hooks

Hooks make waiting states instant and teach the desk which terminal launched a CLI.

```bash
node bin/deskward.mjs hooks status
node bin/deskward.mjs hooks install claude     # claude | codex | cursor
node bin/deskward.mjs hooks uninstall all
```

Only entries carrying the `--deskward-hook` marker are added or removed, a one-time
`.bak` stays next to each modified config, and uninstalling leaves every other hook
untouched.

## Privacy and security boundaries

- **Loopback only.** The HTTP server binds `127.0.0.1`. Write endpoints require both
  `Host: 127.0.0.1:<port>` and the per-process `X-Deskward-Token` injected into the
  page deskward itself served; a mismatched `Origin` is rejected too. That blocks
  CSRF and DNS-rebinding attempts against `/api/open`.
- **No network calls.** No telemetry, update checks, remote fonts, or CDN. The
  workbench loads only `/app.css` and `/app.js` from the same origin.
- **Read-only sources.** Agent directories are only opened for reading. SQLite is
  queried through a private temporary copy of the database and its WAL sidecars, which
  is removed afterwards.
- **Bounded writes.** Everything deskward writes lives under
  `~/Library/Application Support/deskward/` with `0700` directories and `0600` files,
  written through temp file + rename.
- **Allowlisted activation.** `/api/open` and the capsule only accept allowlisted
  apps, allowlisted URL schemes, or a whitelisted terminal host with a `%NN` tmux pane.
  No shell string is ever built; every process is started with a fixed argv vector.
- **Bounded parsing.** File reads and SQLite queries are capped; DSH approval folding
  reads only the tail of the session log and deduplicates frames by sequence number.
- **MCP is not a file server.** `deskward_read_tail` accepts an item id only, refuses
  custom sources and paths outside the source root, bounds raw/zstd/text sizes, and
  redacts credentials before truncation. Its output is data for your agent; deskward
  itself still performs no LLM calls.
- **Private code stays private.** `custom-sources/` modules are local code you own;
  deskward never uploads or shares them.

## Data directory

```
~/Library/Application Support/deskward/
├── status.json        # daemon snapshot (no transcript paths)
├── alerts.json        # durable ack/resolution state per incident id
├── daemon.json        # { pid, port, url, startedAt } while serving
├── settings.json      # language, theme, hidden sources, view
├── reviewed.json      # seen marks + first-run baseline
├── attention.json     # pins (max 3) and snoozes
├── completions.json   # observed running -> idle completions (7 day TTL)
├── window-pos.json    # capsule position
├── custom-schemes.json# thread schemes declared by private sources
├── actions/           # capsule -> daemon review/open actions
├── events/            # hook events
├── custom-sources/    # your read-only adapters
├── logs/              # LaunchAgent stdout/stderr
└── DeskwardCapsule    # native capsule binary
```

`DESKWARD_HOME` relocates the data directory. `DESKWARD_SCAN_HOME` points the
read-only scan at a different home. Both are used by the test suite.

## HTTP API

| Method | Path | Auth |
| --- | --- | --- |
| GET | `/api/state` | loopback `Host` |
| GET | `/api/health` | loopback `Host` |
| POST | `/api/review` | `Host` + `X-Deskward-Token` |
| POST | `/api/attention` | `Host` + `X-Deskward-Token` |
| POST | `/api/settings` | `Host` + `X-Deskward-Token` |
| POST | `/api/alerts/ack` | `Host` + `X-Deskward-Token` |
| POST | `/api/open` | `Host` + `X-Deskward-Token` |

`GET /api/state` returns a 60-item UI snapshot by default; `?full=1` returns the
complete list (used by the MCP server so filtering happens before truncation).

## Roadmap

1. **v0.1 — Radar.** Passive observability: seven harnesses, waiting and review states
   derived from files, native capsule, LaunchAgent, zero-CDN workbench.
2. **v0.2 — Deterministic supervision (this release).** Stall and repetition alerts,
   durable Ack, shared anomaly UI, and a zero-dependency stdio MCP control plane.
3. **v0.3 — Approval gatekeeper.** Opt-in interception of approvals: show the reason,
   the touched paths, and a short diff summary in the capsule, then approve or deny
   once — with the same allowlists and audit trail as today.

## Uninstall

```bash
node bin/deskward.mjs hooks uninstall all   # only if you installed hooks
node bin/deskward.mjs uninstall --purge     # agents, capsule, and state
```

Without `--purge`, the LaunchAgents and capsule binary are removed and your data
directory is kept.

## Development

```bash
npm run preflight     # syntax + Swift typecheck + 400+ contract checks
npm test              # both probes only
npm run assets        # regenerate assets/hero.png and assets/capsule.png
```

The probes build disposable homes, drive all seven sources plus a private adapter, and
exercise the completion/waiting clock invariants, DSH approval suppression, Claude
loop detection, durable Ack, the MCP stdio protocol, transcript redaction and path
confinement, the capsule installer and offscreen renderer, the real loopback server
(including every 403 path), LaunchAgent plists through `plutil`, and
`install`/`uninstall` dry runs.

CI runs on macOS with Node 22; `release.yml` builds `arm64` and `x86_64` capsules,
merges them with `lipo`, ad-hoc signs the universal binary, and uploads
`DeskwardCapsule` plus `SHA256SUMS.txt` on every `v*` tag.

## License

MIT · [github.com/jchen0102/deskward](https://github.com/jchen0102/deskward)
