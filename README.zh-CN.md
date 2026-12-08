# deskward

[English](README.md) | 简体中文

一个本地优先的 macOS **多 Agent 桌面雷达与守护进程**。一枚安静的胶囊加一个本地工作台，随时回答本机的三个问题：

- 现在在执行什么？
- 什么在等我——审批、提问，还是被卡住的回合？
- 我离开期间做完了什么，需要我看一眼？

**不依赖任何特定宿主**：deskward 不是某个 App 的插件，而是直接读取编码助手本来就会写下的本地状态；只绑定 `127.0.0.1`，**零运行时依赖**。

![deskward 工作台，全部为虚构演示数据](assets/hero.png)

## 30 秒上手

需要 macOS 13+ 与 Node.js 22+（只有从源码编译胶囊时才需要 Xcode Command Line Tools）。

```bash
node bin/deskward.mjs install     # 后台守护进程 + 胶囊，写入用户 LaunchAgents
node bin/deskward.mjs status      # 现在桌面上有什么
node bin/deskward.mjs open        # 打开本地工作台
```

`install` 可以重复执行。它会写入两个完全独立的 LaunchAgent——`com.deskward.daemon` 与 `com.deskward.capsule`——优先下载同版本 GitHub Release 的通用胶囊并用 `SHA256SUMS.txt` 校验，下载不可用时自动回退本机 `swiftc` 编译并做 ad-hoc 签名。如果只想前台运行：

```bash
node bin/deskward.mjs start       # Ctrl+C 退出
```

## 桌面胶囊

![deskward 胶囊与展开卡，由真实 Swift 视图离屏绘制](assets/capsule.png)

胶囊是一枚常驻置顶、全 Space 可见的小药丸。它根据 `Locale.preferredLanguages` 自动切换中/英，只显示非零的计数，点击后展开为 390 px 的卡片，分「等我 / 待 review / 执行中」三段。

- **点一下药丸**展开或收起；拖动超过 4 px 即移动，位置记忆在 `window-pos.json`，并始终钳制在当前屏幕内。
- **点条目**打开目标：URL 走严格白名单（`http(s)`、`codex://threads/...`，以及你自己私有源声明的 thread scheme）；App 走固定应用白名单；终端跳转交给守护进程，由它用固定 argv 切换 tmux 窗口与 pane，再激活终端。
- **行尾绿色 ✓** 会立刻乐观隐藏该 review 行并写入 `review` action；底部「全部已看」写入 `review-all`；「追溯已做完 → 工作台」打开工作台。
- **右键菜单**：打开工作台、重置位置、隐藏 1 小时、退出。

胶囊从不走网络：它只读 `status.json` 与 `custom-schemes.json`，把原子写入的 `0600` JSON 小文件放进 `actions/`。数据都在 `~/Library/Application Support/deskward/`。

## 7 大 Harness，一张桌面

七个源地位平等：各自探测、各自扫描、各自上报；某个源损坏或不存在，不会遮住其它源。

| Harness | deskward 只读的内容 | 识别到的等待态 | 深链 |
| --- | --- | --- | --- |
| **DSH** | `~/.dsh/storages/session_projcache/sessions/*.json` + 会话日志尾部 | 投影里的提问；日志尾部折叠出的 `approval/asked → approval/decided` 审批 | 桌面 App |
| **Codex** | `~/.codex/sessions/**/*.jsonl`、`~/.codex/sqlite/codex.db`（WAL 安全副本） | `exec_approval_request`、`apply_patch_approval_request`、`request_user_input` | `codex://threads/...`、`hostId` 路由、ChatGPT |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` | 未完成的工具调用（执行中）与 `AskUserQuestion`（等待） | Hooks 采集的终端宿主 |
| **Cursor** | `~/.cursor/projects/**/agent-transcripts/**`（排除 `subagents/`） | — | Cursor |
| **OpenCode** | `~/.local/share/opencode/opencode.db` 或 `$XDG_DATA_HOME`（WAL 安全副本） | — | Hooks 采集的终端宿主 |
| **Gemini CLI** | `~/.gemini/tmp/*/chats/**` | — | Hooks 采集的终端宿主 |
| **Antigravity** | `~/.gemini/antigravity/conversation_summaries.db`（WAL 安全副本） | `WAITING` / `BUSY` | Antigravity |

私有适配器可以在不改核心的前提下扩展桌面：把模块放进
`~/Library/Application Support/deskward/custom-sources/*.mjs`，导出
`{ id, label, kind, scope, probe, scan, jumpApps?, jumpThreadSchemes? }`。文件必须是你拥有的普通文件（符号链接会被忽略），最大 512 KiB。

## 组成

| 部件 | 职责 |
| --- | --- |
| **引擎** | 3 秒扫描循环、`actions/` 与 `events/` 的 `fs.watch`、单飞刷新、同时最多 4 个源、写 `status.json` |
| **本地控制面** | `http://127.0.0.1:<port>/`（默认 `17325`，占用时回退空闲端口）、CSRF token、Host/Origin 校验、`/api/state`、`/api/health`、review/attention/settings/open |
| **Web 工作台** | 零 CDN、零外部字体、跟随系统浅/深色、中/英切换、搜索、状态 chips、按项目分组卡片 |
| **胶囊** | 原生 AppKit 药丸 + 展开卡、双语、乐观 review、终端/URL/App 跳转 |
| **Hooks（可选）** | `--deskward-hook` 适配 Claude Code、Codex、Cursor，并采集 `TERM_PROGRAM`、`TMUX_PANE`、`ITERM_SESSION_ID` |
| **LaunchAgent** | `com.deskward.daemon`、`com.deskward.capsule`，日志在 `data/logs/` |

`status.json` 是轻量快照（`owner: "daemon"`、统计、条目、源状态），**刻意不包含 transcript 路径**；这些路径只出现在 `/api/state`，为 v0.2 的监工预留。

## CLI

| 命令 | 作用 |
| --- | --- |
| `deskward install [--no-capsule] [--port N] [--local-capsule] [--dry-run]` | 安装并拉起后台守护进程（以及胶囊） |
| `deskward start [--port N]` | 前台运行 |
| `deskward stop` | 卸载两个 LaunchAgent，保留 plist |
| `deskward restart` | 重新加载两个 LaunchAgent |
| `deskward status` | 打印等待 / 执行 / 待 review 条目 |
| `deskward open` | 打开工作台（只接受严格的 `127.0.0.1` URL） |
| `deskward uninstall [--purge]` | 卸载并移除 Agent 与胶囊；`--purge` 才清理状态 |
| `deskward hooks status \| install \| uninstall` | 管理可选的终端 hooks |

## 可选终端 Hooks

Hooks 让等待态即时出现，也能告诉桌面是哪个终端拉起的 CLI。

```bash
node bin/deskward.mjs hooks status
node bin/deskward.mjs hooks install claude     # claude | codex | cursor
node bin/deskward.mjs hooks uninstall all
```

只会增删带 `--deskward-hook` 标记的条目；每个被修改的配置旁会留一份一次性 `.bak`；卸载不会碰其它 hook。

## 隐私与安全边界

- **只监听回环。** HTTP 服务绑定 `127.0.0.1`；所有写接口同时要求 `Host: 127.0.0.1:<port>` 和本进程注入到自家页面里的 `X-Deskward-Token`，`Origin` 不匹配也会拒绝。这挡住了针对 `/api/open` 的 CSRF 与 DNS rebinding。
- **零联网。** 没有埋点、更新检查、远程字体或 CDN；工作台只从同源加载 `/app.css` 与 `/app.js`。
- **源只读。** Agent 目录只以读方式打开；SQLite 通过数据库与 WAL 的私有临时副本查询，用完即删。
- **写入有界。** 所有写入都在 `~/Library/Application Support/deskward/` 下，目录 `0700`、文件 `0600`，且一律临时文件 + rename。
- **拉起有白名单。** `/api/open` 与胶囊只接受白名单 App、白名单 URL scheme，或带 `%NN` tmux pane 的白名单终端宿主；从不拼 shell 字符串，所有进程都是固定 argv。
- **解析有上限。** 文件读取与 SQLite 查询都有界；DSH 审批只读会话日志尾部，并按 seq 去重帧。
- **私有代码留在本地。** `custom-sources/` 是你自己的本地代码，deskward 从不上传或分享。

## 数据目录

```
~/Library/Application Support/deskward/
├── status.json        # 守护进程快照（不含 transcript 路径）
├── daemon.json        # 服务中的 { pid, port, url, startedAt }
├── settings.json      # 语言、主题、隐藏源、视图
├── reviewed.json      # 已看标记与首启基线
├── attention.json     # 置顶（最多 3）与稍后
├── completions.json   # 观察到的 running -> idle 完成（7 天 TTL）
├── window-pos.json    # 胶囊位置
├── custom-schemes.json# 私有源声明的 thread scheme
├── actions/           # 胶囊 -> 守护进程的 review/open 动作
├── events/            # hook 事件
├── custom-sources/    # 你的只读适配器
├── logs/              # LaunchAgent stdout/stderr
└── DeskwardCapsule    # 原生胶囊二进制
```

`DESKWARD_HOME` 可迁移数据目录，`DESKWARD_SCAN_HOME` 可把只读扫描指向另一个 home；测试同时使用这两个 seam。

## HTTP API

| 方法 | 路径 | 鉴权 |
| --- | --- | --- |
| GET | `/api/state` | 回环 `Host` |
| GET | `/api/health` | 回环 `Host` |
| POST | `/api/review` | `Host` + `X-Deskward-Token` |
| POST | `/api/attention` | `Host` + `X-Deskward-Token` |
| POST | `/api/settings` | `Host` + `X-Deskward-Token` |
| POST | `/api/open` | `Host` + `X-Deskward-Token` |

## 路线图

1. **v0.1 — 雷达（本版本）。** 被动观测：7 大 Harness、从文件推导等待与待 review、原生胶囊、LaunchAgent、零 CDN 工作台。
2. **v0.2 — 监工巡检。** 使用 `/api/state` 已暴露的 transcript 路径，总结长回合、识别停滞或打转、按项目留存巡检记录；依然只读。
3. **v0.3 — 审批守门。** 可选地接管审批：在胶囊里展示原因、涉及路径与简短 diff 摘要，一次批准或拒绝；沿用今天同样的白名单与审计轨迹。

## 卸载

```bash
node bin/deskward.mjs hooks uninstall all   # 只有装过 hooks 才需要
node bin/deskward.mjs uninstall --purge     # 移除 Agent、胶囊与状态
```

不带 `--purge` 时只移除 LaunchAgent 与胶囊二进制，数据目录保留。

## 开发

```bash
npm run preflight     # 语法 + Swift 类型检查 + 300+ 项契约测试
npm test              # 只跑契约测试
npm run assets        # 重新生成 assets/hero.png 与 assets/capsule.png
```

探针会构造一次性 home，驱动全部 7 个源与私有适配器，验证完成/等待时钟不变量、hook 总线、胶囊安装器与离屏渲染、真实回环服务（含所有 403 路径）、用 `plutil` 校验 LaunchAgent plist，以及 `install`/`uninstall` 的 dry-run。

CI 在 macOS + Node 22 上运行；`release.yml` 会在每个 `v*` tag 上分别编译 `arm64` 与 `x86_64` 胶囊，用 `lipo` 合成通用二进制、ad-hoc 签名，并上传 `DeskwardCapsule` 与 `SHA256SUMS.txt`。

## License

MIT · [github.com/jchen0102/deskward](https://github.com/jchen0102/deskward)
