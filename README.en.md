# Codex Live Compact v0.3.2

<p align="center">
  <img src="docs/penro-v121-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.1 4-Repo Capability Alignment Matrix" width="100%">
</p>

[中文](README.md) · Penro Loop v1.2.1 · Node.js 20+ · Zero runtime dependencies

**v0.3.2** · 2026-12-31 · Thanks to @TbK0ng for [PR #7](https://github.com/MerkyorLynn/codex-live-compact/pull/7).

- Layer 1 `PreToolUse` and `PostToolUse` hooks now defer `<live_compact_notice>` and MCP archive pointers to the next `UserPromptSubmit`. This keeps `developer` messages out of the gap between a `custom_tool_call` or `function_call` and its result, so strict Responses providers accept the next turn (fixes [#6](https://github.com/MerkyorLynn/codex-live-compact/issues/6)).
- `SessionStart` and rollout telemetry now recognize paginated filenames (`rollout-...-<sessionUUID>_<storageUUID>.jsonl`). Both still require the session UUID in the filename and the rollout header to match the current session.

**v0.3.1** Empty locks left by a crash are now reclaimed after 60 seconds. The package audit verifies both v0.3.0 charts and their embeds in both READMEs.

**v0.3.0** aligns with Penro Loop v1.2.1. Local and flat-rate sessions keep automatic tool previews and fold only under window pressure. The proxy accounts for new tool results and committed edits on the next request. Windows retains native `icacls /save` and `/restore` verification. Run `codex-live-compact install` again after upgrading.

## Latest Benchmark (`v0.3.2` · Penro Loop v1.2.1 · GPT-6.3-Astra xhigh Native 275K · K3.2 Flash Judge)

`gpt-6.3-astra (reasoning=xhigh · ChatGPT OAuth Layer 1)` · `arXiv:2612.27532` §4.2 Table 3 · Native `275K` (`258.4K` usable window) paired Stock vs `v0.3.2` runs (`LongDS-145` judged uniformly by **Kimi Code `K3.2 Flash` (`temp=1`)**; full structured JSON in [`docs/benchmark/benchmark-codex-v032-275k.json`](docs/benchmark/benchmark-codex-v032-275k.json)):

- **Beats Stock on both accuracy tracks**: `React-8` continuous mean jumped **`78.11% → 98.59% (+20.48 pp)`** with **`3/8` strict `100%` solves (`S1/S2/S4`)** and every single stage **`≥ 95.24%`** (eliminating Stock's `S6 28.0% / S7 44.5%` drop-offs); `LongDS-145` rose **`101/145 → 106/145 (73.10%, +5 tasks)`**, winning 3 of 4 domains (`food 28→29`, `eq 18→20`, `movies 20→24`).
- **63.0 min faster (`−18.5%`), lower uncached on both tracks, and `99.05%` KV hit**: combined wall clock fell `20,376s → 16,599s` (SWE `−20.1% / 28.6m faster`, LongDS `−17.4% / 34.3m faster`); combined uncached input fell **`1,621.3K → 1,529.1K (−5.7%`; SWE `−8.2%`, total input `−3.6%`)** with higher KV hit on both tracks (`99.05%` vs `98.98%`); L1 archived **`141` noisy outputs** (`147.9K` estimated tokens saved) with **`0` archive misses**.

![Codex Live Compact v0.3.2 Native 275K Paper §4.2 Benchmark](docs/benchmark/charts/benchmark-codex-v032-astra-275k.png)

<details>
<summary>Previous Release Benchmark Charts (v0.3.0 / v0.2.2 275K, v0.2.1 FE+BE 26 Tasks &amp; v0.2.1 Paper §4.1)</summary>

### `v0.3.0` · GPT-6.3-Astra xhigh Native 275K Paper §4.2 ([`benchmark-codex-v030-275k.json`](docs/benchmark/benchmark-codex-v030-275k.json))

- Combined total input `159.04M → 141.33M (−11.13%)`, uncached `−10.99%`, wall clock `−29.0%` (`98.6 min` faster); `LongDS-145` `100/145` (KV `99.13%`), `React-8` mean `67.43%` (28 archived / 20 recalls).

### `v0.2.2` · GPT-6.3-Astra xhigh Native 275K Paper §4.2 · 306 Turns

`codex-cli 0.180.0-alpha.5.1` · `gpt-6.3-astra (reasoning=xhigh · ChatGPT OAuth Layer 1)` · `arXiv:2612.27532` Table 3 · Native `275K` (`258.4K` usable window) same-window paired runs (`v0.2.2 → v0.2.5` only fixed Windows path/hook compatibility; core compression policy is unchanged):

- **React-8 (8-stage continuous full-stack migration · 16 stages)**: Mean continuous score **`78.11% → 88.64% (+10.53 pp)`** (holding S4 `+23.4pp`, S6 `+24.0pp`, and S7 `+54.9pp` after native compactions), total input **`95.90M → 83.02M (-13.42%, saving 12.87M tokens)`**, uncached **`956.4K → 894.9K (-6.44%)`**, and **`192.6s` faster** than stock.
- **LongDS-145 (4 projects × 145 continuous turns · `GLM-5.3 Flash` `temp=0` 290/290 judged)**: **`109/145 (75.17%)`** vs stock `112/145 (77.24%)` (re-judged under K3.2 Flash: **`105/145` vs stock `101/145`**). Across all 306 turns/stages, total input drops **`-5.53%` (`-8.80M` tokens)** at **`98.91%`** KV hit (stock `98.98%`, zero prefix regression).

![Codex Live Compact v0.2.2 Native 275K Paper §4.2 Benchmark](docs/benchmark/charts/benchmark-codex-v022-paper-275k.png)

- **Frontend + Backend (`v0.2.1` · 26 tasks · 667 checks · 52 same-window paired runs)**: Full-pass tasks **`19/26 → 21/26 (+2)`**, rubric checks **`655 → 659/667` (task mean `97.56% → 98.50%, +0.94 pp`**; Backend `6/6 · 276/276` 100%, Frontend `13 → 15/20`), reducing total input **`-18.05%` (`109.38M → 89.63M`)**, **uncached billed input `-47.19%` (`3,294.9K → 1,740.1K`, Backend `-66.60%`)**, peak request input **`-44.14%` (`250.8K → 140.1K`)**, raising KV cache hit on **both** suites (**`96.99% → 98.06%, +1.07 pp`**), and eliminating native compactions (**`6 → 0`**).

![Codex Live Compact v0.2.1 Frontend + Backend 26-Task Paired Benchmark](docs/benchmark/charts/benchmark-codex-v021-fe-be.png)

![Codex Live Compact v0.2.1 Paper-Aligned SWE + LongDS Benchmark](docs/benchmark/charts/benchmark-codex-v021-paper-swe-longds.png)

</details>

### Where automatic archiving works

- **Local orchestration** in standalone Codex CLI and locally orchestrated Codex Desktop supports full Layer 1 (command hooks and MCP) when the plugin is enabled and trusted. Eligible shell commands can be wrapped and archived. Layer 1 works with official ChatGPT OAuth, starts no listener and leaves provider routing alone.
- **Cloud-orchestrated ChatGPT Desktop Work Mode**, including on Windows, does not dispatch this plugin’s local `type: "command"` hooks, even for tools executing on a connected computer. [OpenAI’s Hooks documentation](https://learn.chatgpt.com/docs/hooks#hooks-with-cloud-orchestration) limits cloud hook support to Global MCP Hooks in eligible managed workspaces. When the MCP tool is connected, `stats`, `read` and `find` still work for accessible archives. An MCP connection alone cannot enable automatic shell archiving.
- **Layer 2** is an optional loopback proxy for a separate API-key provider. Never point a subscription session at it.

Run `codex-live-compact doctor --json`. Under `host`, `installed` checks the local bundle, `mcpConnected` reports the doctor's own handshake, and `hooksRegistered` checks the local registration and trust configuration. Only `lastObservedDispatch` reports whether this version has actually observed a live hook in this Codex home. A local check can pass while dispatch remains `unverified`. An unavailable check is `unknown`.

Use `live_compact_context {"action":"stats"}` for the session. Inspect `lastPreToolUse`, `lastHookError` and `lifecycle`. Follow `rewriteReturned`, `runnerStarted` and `archiveCommitted` separately, then check `archivedOutputs` and `rawBytes`. Repeated stats inspections preserve the preceding decision. Recorded reviews (`review_only`) make no writes. The independent, best-effort `$CODEX_HOME/.live-compact-diagnostics.json` retains up to 64 hashed session keys, plugin version, event names, times, flags and sanitized error categories, stages and codes. It omits commands, paths, credentials and raw session IDs. If the vault ACL cannot be verified, use `doctor` to inspect `lifecycle.lastSanitizedError`.

**New in v0.2.2** · Fixed two Windows Codex CLI/Desktop P0 issues: compute plugin trust fingerprints with platform-native path separators (`\` on Windows, fixing `modified` status across all 7 hooks) and launch Windows hooks via PowerShell `& '...'` call-operator syntax (fixing `UnexpectedToken` exit code 1). Also added `codex.cmd` detection fallback, per-check `doctor` error isolation, PowerShell `CLIXML` suppression, and `lastHookError` telemetry in `stats`. Windows users should re-run `install` after upgrading.

| Capability | Layer 1 · native hooks + MCP | Layer 2 · custom provider + proxy |
| --- | --- | --- |
| Login and transport | Official OAuth, native client | API key, custom `base_url`, HTTP JSON or SSE |
| Shell preview and exact recall | Yes | Yes, with the plugin installed |
| Third-party MCP tool output | Archive delivered JSON immediately; show up to 8 recent pointers on the next user prompt. No inline savings. | 🟢 Replace large wire outputs with previews |
| Structured checkpoint and native recovery | Yes | Yes |
| `fold` / `replace` | Save anchor, report `appliedToHistory: false` | Replace completed or active tool groups, merge summaries, delete spans |
| Provider usage | Last 256 KiB of rollout or hook usage | Upstream usage from JSON or SSE |
| Preset and freeze | Per session | Per session, existing projections persist |

## Install & run from checkout

Install or upgrade directly via npm (for both Codex CLI and Codex Desktop):

```sh
npx -y codex-live-compact@latest install
npx -y codex-live-compact@latest doctor
```

Use a Codex build with plugin and hook support. CLI, Desktop, MCP and the proxy must use the same Codex home. These commands use this checkout. For an installed package substitute `codex-live-compact` for `node bin/codex-live-compact.js`.

```sh
node bin/codex-live-compact.js install --dry-run
node bin/codex-live-compact.js install
node bin/codex-live-compact.js doctor --json
```

Start a new thread. Restart Desktop if necessary. Select the home with `--codex-home DIR` or `CODEX_HOME` (default `~/.codex`). Set `CODEX_BIN` to select a binary for doctor.

| Operation | Behavior |
| --- | --- |
| install | Materializes a local marketplace, version cache and both hook trust digests. Backs up existing TOML before changes. Repeat installs are idempotent. |
| doctor | Checks the binary, login file presence, managed TOML and plugin integrity, vault permissions and MCP connectivity. Presence does not establish login validity. |
| stats --session ID | Reports retained entries, archive and preview bytes, estimated savings, snapshots and successful recalls. Omit the ID to list all sessions. |
| uninstall | Removes managed settings and plugin files. Keeps archives and counters. |
| uninstall --purge-shadow | Also permanently deletes local archives and counters. Close active sessions first. |

The packaged plugin is a template. Use the manager to materialize its runtime, absolute Node paths and trust configuration. Reinstall after moving Node or upgrading the package. The installer preserves unrelated TOML bytes. It stops on conflicting inline tables, edited managed blocks or unexpected bundle content. Configuration backups can contain private settings. After upgrading Codex, verify native trust via hooks/list.

## Layer 2 · optional API proxy

Install the plugin first, then keep this process running. Port 0 selects a free port. Use a fixed port for a persistent provider entry.

```sh
node bin/codex-live-compact.js proxy --port 0 --upstream https://api.openai.com/v1 --print-config
```

Copy the printed `[model_providers.live_compact_api]` section to the chosen home’s `config.toml`. Set `OPENAI_API_KEY` in the client environment and select the provider only for the intended invocation with `codex -c 'model_provider="live_compact_api"'`. Printing configuration never edits the file. The listener binds only to `127.0.0.1`. Only use trusted local accounts and an upstream you trust with prompts and API credentials. The proxy rejects ChatGPT OAuth hosts and redirects. Use HTTPS for upstreams. On trusted networks, HTTP is also accepted for `127.0.0.1` and the following runtime names.

`ollama`, `vllm`, `lmstudio`, `llamacpp`, `llama-server`, `sglang`, `mlx`, `localai` work as bare service names or with a `.local`, `.internal` or `.lan` suffix. Both HTTP and HTTPS select local billing in automatic mode. HTTP sends prompts and credentials in plaintext.

Send stateless POST requests to `/v1/responses` with `input[]` or `/v1/chat/completions` with `messages[]` (32 MiB maximum). Other clients should send `X-Live-Compact-Session` equal to the MCP thread ID. Use a unique ID per conversation. Send full history each time. Server-managed conversations, WebSockets and compressed request bodies are unsupported. Provider support for Codex-specific tools varies.

Set `CODEX_LIVE_COMPACT_APPEND_ONLY_GUARD` before starting the proxy. The default `auto` scans the entire request for signed, encrypted or redacted reasoning. It locks every group through the last such item, including a call group that straddles the boundary. Only groups strictly after that boundary can be edited or previewed. `on` locks the entire request, including previously projected ranges. `off` allows signed spans to be selected and can invalidate provider signatures. Instructions, the current user request and complete call/result groups remain protected against partial deletion. Routine notices pause after two rejections or ignored opportunities. Urgent window warnings remain active.

For a policy notice, use `"source":"policy"` with the listed group IDs. Each range must be authorized by the current notice. Explicit `"source":"manual"` selects editable groups independently. Locked groups stay protected. Omitting `source` requires a valid policy notice, including on retries.

## Session controls

```sh
node bin/codex-live-compact.js preset experimental --session ID
node bin/codex-live-compact.js freeze --session ID
node bin/codex-live-compact.js unfreeze --session ID
node bin/codex-live-compact.js disable --session ID
node bin/codex-live-compact.js enable --session ID
node bin/codex-live-compact.js stats --session ID
```

```jsonl
{"action":"preset","preset":"latest"}
{"action":"freeze","freeze":false}
{"action":"disable"}
{"action":"enable"}
{"action":"map"}
{"action":"replace","source":"manual","changes":[{"start_id":"GROUP_A","end_id":"GROUP_B","text":"Tests passed. Keep the reviewed API."}]}
{"action":"fold","source":"manual","changes":[{"start_id":"SUMMARY_A","text":null},{"start_id":"SUMMARY_B","text":"Merged findings and next steps"}]}
```

Use IDs from `map`. Ranges are inclusive, disjoint and refer to the current projection. A single `start_id` selects one group. The shorthand `"start_id":"A..B"` selects the same range as `"start_id":"A","end_id":"B"`. Use only one form per change. A null replacement deletes the selected span. Use `read` on the returned archive target to inspect originals. The proxy applies committed edits on subsequent matching requests. It never edits rollout JSONL. Freeze preserves prior summaries and previews while passing new material through. A checkpoint saves a structured anchor in either mode. Supply its target to load it. A hook-only fold returns `mode: "append-only-hook"` and reports whether it saved a checkpoint.

`disable` skips shell wrapping, new archives and all proxy substitutions for this session. `PreToolUse` still records the reason `disabled`. Existing archives remain available through `read` and `find`. Check `stats.disabled` or run `stats --session ID`. After `enable`, the next request rebuilds the group map and can reuse matching edits. The freeze setting is independent.

## Policy and storage

### Window and billing controls

Codex reports usable context after reserving headroom. Under `Total`, native auto-compaction caps the budget at 90% of the raw window. The reported usable window and `model_auto_compact_token_limit` can each lower that cap. A raw window of 272,000 reports 258,400 usable tokens and caps at 244,800 even with a 245,000 limit. A raw window of 275,000 reports 261,250 and caps at 247,500, or 245,000 with that limit.

Only `$CODEX_HOME/config.toml` selects `profile` and `model_provider` and grants project trust. Trusted project `.codex/config.toml` files can override window and compaction limits, with closer files taking precedence. When Codex reports usable context, Live Compact divides it by 0.95, rounds to the nearest token and takes the smaller of that result and the configured raw window. With only one value it uses that value, and with neither it assumes 128,000 raw tokens.

- `CODEX_LIVE_COMPACT_USABLE_WINDOW` can lower the budget. Use a token count such as `200000`, `200k` or `0.5m`. The override has a 4,096-token floor and cannot raise the host limit.
- `CODEX_LIVE_COMPACT_BILLING_MODE` accepts `auto` (default), `metered`, `local` or `flat`. Automatic detection uses the provider ID, `openai_base_url` or `base_url`, proxy upstream and zero-cost cards, even with explicit rates. Set `metered` for a local relay to a paid API.
- Local and flat-rate sessions accrue zero L3 rent. L1 previews, manual edits and urgent braking stay enabled. Unlisted cloud models start at `λ = 2` with a fidelity reminder. Three or more samples with no cache reads raise it to `3`.
- Outside `paper-v1`, routine L3 decisions require enough occupied context and predicted net savings. L3 clamps fixed and rework costs even with explicit rates. A committed edit pauses rent for eight policy steps, including urgent steps. A policy batch accepts up to four changes, or eight for urgent or pricing-cliff notices.
- The proxy uses measured input for the same history, excluding the one-time notice. When the history changes, it carries over only positive provider overhead. After reconnecting it measures the request afresh. Before applying an edit it rechecks billing, rates, window, preset, λ and the occupancy threshold that triggered the notice.
- In `stats`, `replacementCalls` counts successful edits and `replacements` counts their ranges. Omit all read fields from `fold` and `replace`, and all edit fields from `read` and `find`. Empty arrays still count as supplied fields.

### Presets and storage

| Behavior | `latest` (default / `vnext`) | `paper-v1` (frozen baseline) | `experimental` (opt-in) |
| --- | --- | --- | --- |
| Archive & offload access | Grammar-aware shell & file read operands (Windows drive/UNC + POSIX escapes), skipping failed calls and non-read commands | Frozen paper heuristic | Same as `latest` |
| Summary fold predictions | Separate pure and mixed fold predictions (including retained directory tokens) | Single bounded retention ratio | Same as `latest` |
| Broad `find` searches | Default 20 matches + `narrowingHint` | Default 20 matches | Same as `latest` |
| First active-work trigger | Configurable (`activeWorkHysteresis` default `2.0×`, DeepSeek Flash default `λ = 2`) | Fixed at `2.0×`, `λ = 1` | Same as `latest` |
| Archive feedback | Cumulative misses with a bounded compaction denominator | Mainline bounded cumulative rate | Decays over time (once per turn) + quiet-turn `τ` recovery |
| Tool output expiry & carry | Mainline reuse horizon (`τ`) and turn expiry | Mainline reuse horizon (`τ`) and turn expiry | Compaction-interval carry + 256-entry live sliding window |
| Summary corrections (Layer 2 proxy) | Mainline in-place replacement | Mainline in-place replacement | Tail append (`correction: true`) or explicit `override: true` |

- `latest` (alias `vnext`) is the default. `paper-v1` uses the paper settings. `experimental` discounts delayed rereads, decays misses and learns carry from compaction intervals. Preset switches reset learned policy state and preserve history edits.
- Layer 1 requests a checkpoint when measured input reaches 72% of the usable window or input plus the braking margin reaches 85%. For local and flat-rate `paper-v1` sessions, this reminder waits until the braking margin. Only `PostCompact` resets it. Skill discovery is scoped to `[shadow:...]`, `<penro_directory>` or an explicit Live Compact request.
- The read floor covers successful targeted `cat`, `sed`, `nl`, `head`, `tail`, `jq`, `awk`, `grep` and `rg` commands. Build and test output and larger reads follow the normal preview policy. Under prefix protection, `latest` can offload a large incoming result when projected input reaches the window minus the larger of the braking margin and 16,000 tokens. Locked history stays intact.
- Successful content calls count toward `recallHits`. Policy feedback counts each source once per user turn, up to 256 sources. Directory reads, empty results and failed lookups contribute neither.
- Provider counts drive window pressure. The controller models cache invalidation, write premiums, pricing steps, reuse and reread cost. Reference rates and family estimates in `src/penro-rates.js` are decision inputs. Visible text and byte savings use four bytes per token when exact counts are unavailable. Savings exclude recall, notices and model calls.
- Under normal permissions, Windows wraps only `cat`, `Get-Content`, `gc` and `type` with a single literal local file path, such as `cat probe.txt`. The regular file must exceed the current threshold and be at most 256 MiB. Options, pipelines, expressions, wildcards, UNC paths and alternate streams stay with the host. Windows PowerShell defaults to UTF-8 for these reads. macOS and Linux use the configured shell and support restricted read-only pipelines.
- Git and project tests follow the host's approval flow. Only explicit `bypassPermissions` enables general foreground wrapping. TTYs and background jobs stay native. The runner inherits stdin and buffers output for Layer 1 by default. Set `CODEX_LIVE_COMPACT_STDIN_IGNORE=1` for immediate EOF or `CODEX_LIVE_COMPACT_STREAM_AFTER_MS=1000` to stream after one second. Streaming and cancellation disable archiving for that command.
- `CODEX_LIVE_COMPACT_CLOSE_GRACE_MS` sets the wait for inherited pipes after shell exit (default 600 ms). At the deadline the runner drains up to 256 KiB of available pipe data. Later descendant output can be lost. Queued writes drain before exit or signal propagation to the runner itself. A blocked consumer can lose remaining output after the five-second safety timeout.
- PreCompact saves a verbatim snapshot when available. PostCompact queues an index and the latest checkpoint for the next session start or prompt. Vault pairs in `$CODEX_HOME/live-compact/shadow` share a 256 MiB LRU budget, including temporary proxy snapshots. Session state, summaries and archives are private plaintext. Reads verify SHA-256. Recall sends selected content to the model. Treat logs and summaries as untrusted.

## MCP examples

Ask Codex to use live_compact_context on a shadow pointer. Replace the example ID with a returned ID.

```json
{"action":"read","target":"ingress:0123456789abcdef0123456789abcdef#L1748-L1752"}
{"action":"find","target":"ingress:","query":"/failed|panic/i","limit":10}
{"action":"checkpoint","summary":"Tests passed","files":["src/index.js"],"next":["Inspect package"]}
{"action":"read","target":"fold:index"}
{"action":"read","target":"compact:0123456789abcdef0123456789abcdef","index":true}
{"action":"stats"}
```

Ranges are one-based and inclusive. Offset is zero-based. `read` returns up to 120 lines by default, with a maximum of 400 lines and 24,000 characters per call. Resume clipped lines at `nextLine` with `column` set to `nextColumn`. Columns are zero-based UTF-16 offsets. A long-line query also returns a separate `hit` window around `matchColumn` without moving the page cursor. Each `find` hit includes the match column. Queries default to substring search. Use /pattern/i or regex=true for regular expressions. Find searches the current session and parents established from native session metadata.

<details>
<summary>Historical benchmark archive · v0.2.0 (FE+BE / Paper §4.1 / Paper Table 3 1M) & v0.1.0</summary>

### v0.2.0 archive (`codex-cli 0.179.0` · `gpt-6.3-astra`)
- [v0.2.0 FE+BE 26-task chart](docs/benchmark/charts/benchmark-codex-v020-fe-be.png) · [v0.2.0 Paper SWE + LongDS chart](docs/benchmark/charts/benchmark-codex-v020-paper-swe-longds.png) · [v0.2.0 Paper 1M chart (React-8 + LongDS-145)](docs/benchmark/charts/benchmark-codex-v020-paper-1m.png) (see [v0.2.0 Release notes](https://github.com/MerkyorLynn/codex-live-compact/releases/tag/v0.2.0)).

### v0.1.0 archive (52 runs & equivalent API/quota cost)

`gpt-6.3-astra` · 26 tasks · 52 runs · 667 checks per arm. One run per task per arm. Live Compact passed **662/667** checks versus **660/667** for stock Codex. Both passed every check on 21/26 tasks.

| Tasks | Checks (stock → plugin) | Total input | Uncached input | Peak request input | Summed CLI wall time |
| --- | --- | ---: | ---: | ---: | ---: |
| [Backend · 6](docs/benchmark/charts/benchmark-codex-gpt63astra-backend.png) | 276 → 276 | -38.48% | -28.35% | -44.43% | +42.36% |
| [Frontend · 20](docs/benchmark/charts/benchmark-codex-gpt63astra-frontend.png) | 384 → 386 (+2) | +21.06% | -9.29% | -7.63% | +17.94% |
| [Combined · 26](docs/benchmark/charts/benchmark-codex-gpt63astra-overview.png) | 660 → 662 | -28.09% | -19.03% | -44.43% | +29.08% |

Uncached input fell from 677,116 to 548,279 tokens (cache hit 97.95% → 97.69%). Using `1× uncached input + 0.1× cached input + (4×–6×) output` (90% cache discount), estimated savings are **33.23%–34.56%** on backend and **20.82%–22.55%** across all 26 tasks (input-only: 37.45% and 26.67%; combined bounds **33.2%–37.5%** and **20.8%–26.7%**).

[Full report and task pairs](docs/benchmark/BENCHMARK-REPORT.md) · [Metrics JSON](docs/benchmark/summary-metrics.json) · [v0.1.0 Backend chart](docs/benchmark/charts/benchmark-codex-gpt63astra-backend.png) · [v0.1.0 Frontend chart](docs/benchmark/charts/benchmark-codex-gpt63astra-frontend.png) · [v0.1.0 Overview chart](docs/benchmark/charts/benchmark-codex-gpt63astra-overview.png)

</details>

## Development and licensing

`npm test` · `npm run audit:pack` · `npm pack --dry-run`

Original work uses [MIT](LICENSE). The policy adapts [Penro Loop v1.2.1](https://github.com/muzhi-xie/penro-loop) by Xiangjin Xie (向近), [arXiv:2612.27532](https://arxiv.org/abs/2612.27532), under [Apache-2.0](LICENSE-PENRO). See [NOTICE](NOTICE).
