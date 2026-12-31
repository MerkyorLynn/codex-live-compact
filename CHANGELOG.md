# Changelog

## [0.3.2] - 2026-12-31

Thanks to @TbK0ng for [PR #7](https://github.com/MerkyorLynn/codex-live-compact/pull/7).

- Layer 1 `PreToolUse` and `PostToolUse` hooks now defer `<live_compact_notice>` and MCP archive pointers to the next `UserPromptSubmit`. This keeps `developer` messages out of the gap between a `custom_tool_call` or `function_call` and its result, so strict Responses providers accept the next turn (fixes [#6](https://github.com/MerkyorLynn/codex-live-compact/issues/6)).
- `SessionStart` and rollout telemetry now recognize paginated filenames (`rollout-...-<sessionUUID>_<storageUUID>.jsonl`). Both still require the session UUID in the filename and the rollout header to match the current session.

- Layer 1 的 `PreToolUse` 和 `PostToolUse` 钩子将 `<live_compact_notice>` 和 MCP 归档指针推迟到下一次 `UserPromptSubmit` 发送，避免在 `custom_tool_call` 或 `function_call` 与其结果之间插入 `developer` 消息，防止严格校验 Responses 消息顺序的服务商拒绝下一轮请求（修复 [#6](https://github.com/MerkyorLynn/codex-live-compact/issues/6)）。
- `SessionStart` 和 rollout 遥测现已支持分页文件名（`rollout-...-<sessionUUID>_<storageUUID>.jsonl`）。文件名中的会话 UUID 和文件头记录的会话 ID 仍须与当前会话一致。

## [0.3.1] - 2026-12-30

- Empty locks left by a crash are now reclaimed after 60 seconds. The package audit verifies both v0.3.0 charts and their embeds in both READMEs.
- 崩溃后遗留的空锁超过 60 秒即可自动回收。打包审计现已校验两份 README 中的 v0.3.0 图表及其引用。

## [0.3.0] - 2026-12-29

- Full Penro Loop v1.2.1 alignment keeps cumulative archive feedback in `latest` and validates read and edit arguments separately.
- Local zero-rent economics (`rentCost: () => 0`) keep L1 previews and urgent braking active for local and flat-rate routes. Unlisted cloud models use conservative fold thresholds and fidelity reminders.
- Cap native compaction at 90% of raw context under `Total`. Apply the selected profile, trusted project layers and optional user cap.
- Recheck policy authorizations when billing, rates, limits or presets change. Honor zero-cost response cards and pause rent through urgent post-fold steps.
- Account for parallel tool previews individually and measure replayed history after proxy restarts. Count replacement calls and ranges separately.
- Preserve native Windows `icacls /save + /restore` ACL verification and Windows fixture fixes.
- 对齐 Penro Loop v1.2.1 与 Codex 自动压缩上限，避免重复预留。本地和包月会话零租金，代理按当前请求重算压力，保留 Windows 原生 ACL 校验。

## [0.2.6] - 2026-12-29

- [#4](https://github.com/MerkyorLynn/codex-live-compact/issues/4) and [#5](https://github.com/MerkyorLynn/codex-live-compact/issues/5) · Verify existing Windows owner and DACL without rewriting private directories. Keep stats read-only, sanitize failures, report dispatch separately from local checks and preserve literal PowerShell paths under `bypassPermissions`.
- Drain buffered output before signal exit, keep cancellation final even on exit 0, and support delayed streaming, optional stdin EOF and configurable pipe grace.
- Preserve verbatim JSON previews, structured MCP response bytes, multimodal result arrays and unrelated request spans. Scope policy edits to authorized groups. Return distant match windows alongside sequential pages and deduplicate sparse usage reports.
- 修复 Windows 权限验证、命令路径与诊断，区分本地钩子和云端编排。统计保持只读，信号退出前排空输出。保留 JSON 原文和多模态内容，限制策略替换范围，修复长行回读和缓存重复计数。

## [0.2.5] - 2026-12-27

- Kept work authorization aligned with the protected tail after emergency unlocks. Layer 2 notices now show contiguous groups as `A..B` in map order.
- Restored same-turn recall and usage tracking for resumed rollouts in `sessions/` and `archived_sessions/`, including Windows verbatim paths during PreTurn auto-compaction.
- 紧急解锁后，工作组授权随保护边界同步更新。Layer 2 提示按 `map` 顺序将连续组显示为 `A..B`。
- 从 `sessions/` 或 `archived_sessions/` 恢复会话时，支持 PreTurn 自动压缩后同轮注入目录并读取用量，兼容 Windows 扩展长度路径。

## [0.2.4] - 2026-12-27

- Fixed [#3](https://github.com/MerkyorLynn/codex-live-compact/issues/3) for locally dispatched Windows Codex Desktop hooks. `PreToolUse` pairs every replacement with `permissionDecision: "allow"`. Git and project tests stay with the host unless `bypassPermissions` is explicit.
- Enabled size-checked, single-file PowerShell reads via `cat`, `Get-Content`, `gc` and `type` under normal permissions. Literal reads default to UTF-8. Flags, pipelines, expressions, UNC paths and alternate streams stay native.
- Added raw `exec_command`, `tools.exec_command` and `shell_command` support with `cmd` or `command` alongside standard `Bash` input.
- Added the latest sanitized `lastPreToolUse` decision alongside `lastHookError` in session stats. Recorded reviews leave live state untouched. Run `codex-live-compact install` after upgrading.

## [0.2.3] - 2026-12-27

- **Windows verbatim (`\\?\`) rollout path normalization (`src/shadow.js`, `src/bridge.js`, `src/telemetry.js`, `src/index.js`, `src/shell-runner.js`)**: Normalize Windows extended-length verbatim paths (`\\?\C:\...` and `\\?\UNC\...` emitted by Codex Desktop / Rust `std::fs::canonicalize()`), 8.3 short paths (`fs.realpathSync.native`), and case variants before checking rollout directory containment (`isWithinDir`) and CLI entry identity (`samePath`). Eliminates false `Foreign rollout` rejections during `PreCompact`, `SessionStart`, and rollout telemetry reads (including `PreTurn` auto-compaction on resumed sessions) while strictly preserving symlink, `..` traversal, sibling-prefix, foreign-drive, and `\\.\` device-path security boundaries.

## [0.2.2] - 2026-12-26

- **Windows hook trust fingerprint (`src/bundle.js`)**: Match Codex's platform-native relative path separator (`\` on Windows, `/` on POSIX) when computing `codex-plugin-bundle-v1` `trusted_content_hash`, eliminating the false `modified` status across all 7 hooks on Windows Codex CLI and Desktop.
- **Windows PowerShell hook launch command (`src/bundle.js`)**: Generate `commandWindows` with PowerShell's call operator and single-quoted literal arguments (`& 'node' 'index.js' 'home'`) instead of bare double-quoted paths, fixing PowerShell `UnexpectedToken` (exit code 1) failures on Windows.
- **Windows `doctor` and PowerShell diagnostics (`src/manager.js`, `src/shell-runner.js`)**: Add `cmd.exe /d /s /c codex --version` fallback for npm-installed `codex.cmd` shims, isolate `config` / `bundle` / `privateShadow` / `mcp` checks in `doctor()` with per-check `errors` reporting instead of aborting early, and set `$ProgressPreference = 'SilentlyContinue'` in encoded PowerShell commands to suppress `#< CLIXML` stderr noise.
- **Hook error visibility (`src/index.js`, `src/shadow.js`)**: Record the latest sanitized hook runtime failure (`lastHookError`) in session state and expose it in `stats` so failed hook invocations are inspectable instead of silent.
- Thanks to @kivo27mako08 (#2) and community Windows testers for detailed reproduction reports.

## [0.2.1] - 2026-12-26

- Layer 1 now requests one checkpoint per native compaction cycle at measured pressure. Skill discovery requires an archive pointer, a directory or an explicit Live Compact request.
- Keep successful targeted shell reads up to 12 KiB inline below 65% window usage. Under prefix protection, `latest` can offload large incoming results before native compaction.
- Raise `read` to 120 lines by default, 400 lines maximum and 24,000 characters per call. Learn once per source per user turn. Exclude directories, failed lookups and empty results. Age stale misses after evaluated quiet turns in `latest`.
- Protect all groups through the last signed, encrypted or redacted reasoning item across turns. Recheck cached previews and prior edits against that boundary. Allow edits to safe groups after it.
- Accept `A..B` in `start_id` when `end_id` is absent and report invalid range endpoints separately.
- Extend policy rates for GPT-6, Gemini 4, Helium, Neon Orchestrator, DeepSeek V4 and GLM-5. Reference tables come from [OpenAI](https://developers.openai.com/api/docs/pricing), [Google](https://aistudio.google.com/docs/pricing), [DeepSeek](https://api-docs.deepseek.com/quick_start/pricing/) and [Z.AI](https://docs.z.ai/guides/overview/pricing). Unlisted variants use family estimates.
- Add per-session `disable` and `enable` in CLI and MCP. Disabled sessions retain access to stats and archived evidence. Thanks to @baother for the suggestion.
- Check package, CLI, plugin, cache and MCP versions together and verify all three v0.2.0 benchmark charts by SHA-256.

## [0.2.0] - 2026-12-24

- Aligned core economics with Penro Loop `v1.2.0` (`arXiv:2612.27532`): replaced the simplified v0.1.0 heuristic with full `PolicyController` and `SessionEstimators` (`offloadAlpha` / `offloadBeta` adaptive recall probability `offload_q`, EWMA reuse horizon `τ`, Winsorized step-delta `p90` physical braking margin, exact prefix-cache invalidation accounting), model tariffs and `200K` / `272K` pricing cliffs (`src/penro-rates.js`), and all three presets (`latest` / `vnext`, `paper-v1`, `experimental`).
- Added real Codex `rollout-*.jsonl` tail usage and context-window telemetry (`src/telemetry.js`), cross-platform Windows `commandWindows` PowerShell execution, expanded safe read/diagnostic pipeline and approval-gated test command wrapping (`src/commands.js`), grammar-aware Windows/POSIX reread detection (`src/penro-read-targets.js`), lossless `structure-view` (`@@json-layout` / `@@continued`) JSON archive formatting, and 20-match `find` `narrowingHint`.
- Added opt-in Tier 2 local loopback API projection proxy (`codex-live-compact proxy`, `src/proxy.js` + `src/projection.js`) for API-key / custom `base_url` OpenAI `Responses` and `Chat Completions` providers: supports pre-request `replaceRanges()` history projection across completed tasks, intra-task tool spans, `text: null` span deletion, recursive summary merging, `experimental` `correction` / `override`, wire-level MCP output offloading, and mid-session `freeze` pass-through exit while strictly rejecting closed ChatGPT OAuth hosts.
- Separated `checkpoint` from `fold` / `replace` so Layer 1 append-only hook sessions honestly report `appliedToHistory: false` (`mode: "append-only-hook"`) while saving recoverable checkpoints, and added per-session `preset` and `freeze` / `unfreeze` controls via MCP and CLI.
- **v0.2.0 Full Paired Benchmarks (`codex-cli 0.179.0` · `gpt-6.3-astra`, OAuth Layer 1)**:
  - **Frontend + Backend (26 tasks · 667 checks)**: Passed **21/26 tasks & 662/667 checks (`+2` vs Stock; Backend `6/6` · `276/276` 100%)**, reducing total input by **`-29.25%`** (`33.00M → 23.35M`), uncached input by **`-18.74%`** (Backend **`-24.17%`**), peak request input by **`-44.06%`** (`99.6K → 55.7K`), KV cache hit **`97.64%`** (Frontend **`95.49%`, `+1.24 pp`**), with **`-38` fewer requests** and **`26 → 2` fewer redundant checkpoints** vs `v0.1.0`. Chart: [benchmark-codex-v020-fe-be.png](docs/benchmark/charts/benchmark-codex-v020-fe-be.png).
  - **Paper-Aligned Long-Horizon Benchmark (`arXiv:2612.27532` §4.1)**: On `Multi-step SWE` (9 stages across `css-layout-engine-chain` + `react-classes-to-19`), improved stage pass rate **`4/9 (44.44%) → 5/9 (55.56%, +11.11 pp; equal-task mean +10.00 pp)`**, reduced uncached input by **`-15.69%`** (`568.8K → 479.6K`), raised KV cache hit **`98.63% → 99.01% (+0.38 pp)`**, and cut agent wall time by **`-5.72%`** (`3,985.4s → 3,757.3s`) via `94` ingress offloads. On `LongDS-Bench v1.1 Lite` (94 turns, peak `65.6K`, only `1` offload triggered under OAuth append-only bounds), total input `-1.60%`, uncached `-2.57%`, peak `-5.52%`, KV `98.20%`, `70/94` vs `76/94`. Chart: [benchmark-codex-v020-paper-swe-longds.png](docs/benchmark/charts/benchmark-codex-v020-paper-swe-longds.png).

## [0.1.0] - 2026-12-23

- Initial Codex CLI and Codex Desktop native plugin with `PreToolUse` Bash output offloading, private `0700`/`0600` Shadow Vault recall, `PreCompact` / `PostCompact` rollout recovery, and paired `gpt-6.3-astra` Frontend + Backend benchmark report.
