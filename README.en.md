# Codex Live Compact v0.2.0

<p align="center">
  <img src="docs/penro-v120-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.0 Capability Matrix" width="100%">
</p>

[中文](README.md) · Penro Loop v1.2.0 · Node.js 20+ · Zero runtime dependencies

Use **Layer 1** for official ChatGPT OAuth login in Codex CLI or Desktop. The default plugin starts no listener and leaves provider routing alone. **Layer 2** adds an opt-in loopback proxy for a separate API-key provider. Never point a subscription session at it.

## v0.2.0 Benchmarks (26 FE+BE Tasks · Paper-Aligned `arXiv:2612.27532` · 1M Long-Context Suite)

`codex-cli 0.179.0` · `gpt-6.3-astra` (ChatGPT OAuth Layer 1):

- **Frontend + Backend (26 tasks · 667 checks · 78 audited runs)**: Passed **662/667 checks (`+2` vs stock; Backend `6/6` · `276/276` 100%)**, reducing total input by **`-29.25%`** (`33.00M → 23.35M`), uncached input by **`-18.74%`** (Backend **`-24.17%`**), peak request input by **`-44.06%`** (`99.6K → 55.7K`), KV cache hit **`97.64%`** (Frontend **`95.49%`, `+1.24 pp`**), with **`-38` fewer requests** and **`26 → 2` checkpoints** vs `v0.1.0`.
- **Paper-Aligned Benchmark (`arXiv:2612.27532` §4.1)**: On **Multi-step SWE (9 stages)**, improved pass rate **`4/9 → 5/9 (+11.11 pp; equal-task mean +10.00 pp)`**, reduced uncached input **`-15.69%`**, raised KV hit **`98.63% → 99.01% (+0.38 pp)`**, and sped up agent wall time **`-5.72%`** (`3,985.4s → 3,757.3s`). On **LongDS-Bench v1.1 Lite (94 turns)**, session peaks stayed under `65.6K` (only `1` offload fired under OAuth append-only mode): total input `-1.60%`, uncached `-2.57%`, peak `-5.52%`, KV `98.20%` (`70/94` vs `76/94`).
- **Paper `1M` Long-Context Suite (`arXiv:2612.27532` Table 3 · `1M / auto_compact 984K` · `306/306` turns)**: On **React 8-Stage Full Migration (`steps 01–08`, single continuous session)**, continuous test mean stayed tied (`98.89%` vs `98.74%`; binary `3/8` tied) while Layer 1 actively fired **`69` offloads** (~`86.1K` tokens saved, **`0` wasted recalls**), cutting peak context **`-14.00%` (`489.6K → 421.1K`, `-68.5K`)**, uncached input **`-4.71%`**, and raising KV hit **`99.43% → 99.46%`** (`0` native compactions). On **LongDS 145-Question Continuous Single Session (`food 33 + football 42 + earthquakes 36 + movies 34`, zero resets)** judged `290/290` by `GLM-5.3 Flash`, Live scored **`122/145 (84.14%)`** vs Stock **`101/145 (69.66%, +14.48 pp)`** at identical `99.43%` KV hit (`0` native compactions). *Transparent attribution*: compact `./analysis` JSON outputs stayed below the Penro offload threshold (`archivedOutputs = 0`), so the `+14.48 pp` single-run spread mainly reflects Stock's early rounding drift cascading from `earthquakes#18`, while confirming Penro's economic gate stays safely silent with zero KV degradation when offloading is unnecessary.

![Codex Live Compact v0.2.0 Frontend + Backend 26-Task Benchmark](docs/benchmark/charts/benchmark-codex-v020-fe-be.png)

![Codex Live Compact v0.2.0 Paper-Aligned SWE + LongDS Benchmark](docs/benchmark/charts/benchmark-codex-v020-paper-swe-longds.png)

![Codex Live Compact v0.2.0 Paper 1M Long-Context Benchmark](docs/benchmark/charts/benchmark-codex-v020-paper-1m.png)

| Capability | Layer 1 · native hooks + MCP | Layer 2 · custom provider + proxy |
| --- | --- | --- |
| Login and transport | Official OAuth, native client | API key, custom `base_url`, HTTP JSON or SSE |
| Shell preview and exact recall | Yes | Yes, with the plugin installed |
| Third-party MCP tool output | Retain delivered JSON, add pointer, zero inline savings | 🟢 Replace large wire outputs with previews |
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

Copy the printed `[model_providers.live_compact_api]` section to the chosen home’s `config.toml`. Set `OPENAI_API_KEY` in the client environment and select the provider only for the intended invocation with `codex -c 'model_provider="live_compact_api"'`. Printing configuration never edits the file. The listener binds only to `127.0.0.1`. Only use trusted local accounts and an upstream you trust with prompts and API credentials. The proxy rejects ChatGPT OAuth hosts and redirects. It accepts HTTPS upstreams and loopback HTTP for local providers.

Send stateless POST requests to `/v1/responses` with `input[]` or `/v1/chat/completions` with `messages[]` (32 MiB maximum). Other clients should send `X-Live-Compact-Session` equal to the MCP thread ID. Use a unique ID per conversation. Send full history each time. Server-managed conversations, WebSockets and compressed request bodies are unsupported. Provider support for Codex-specific tools varies.

Set `CODEX_LIVE_COMPACT_APPEND_ONLY_GUARD` before starting the proxy. The default `auto` protects active signed or encrypted reasoning turns. `on` suppresses fresh edits and previews. `off` allows signed spans to be selected and can invalidate provider signatures. Instructions, the current user request and complete call/result groups remain protected against partial deletion. Notices are ephemeral and pause after two rejections or ignored opportunities.

## Session controls

```sh
node bin/codex-live-compact.js preset experimental --session ID
node bin/codex-live-compact.js freeze --session ID
node bin/codex-live-compact.js unfreeze --session ID
node bin/codex-live-compact.js stats --session ID
```

```jsonl
{"action":"preset","preset":"latest"}
{"action":"freeze","freeze":false}
{"action":"map"}
{"action":"replace","changes":[{"start_id":"GROUP_A","end_id":"GROUP_B","text":"Tests passed. Keep the reviewed API."}]}
{"action":"fold","changes":[{"start_id":"SUMMARY_A","text":null},{"start_id":"SUMMARY_B","text":"Merged findings and next steps"}]}
```

Use IDs from `map`. Ranges are inclusive, disjoint and refer to the current projection. Omit `end_id` for one group. A null replacement deletes the selected span. Use `read` on the returned archive target to inspect originals. The proxy applies committed edits on subsequent matching requests. It never edits rollout JSONL. Freeze preserves prior summaries and previews while passing new material through. A checkpoint saves a structured anchor in either mode. Supply its target to load it. A hook-only fold returns `mode: "append-only-hook"` and reports whether it saved a checkpoint.

## Policy and storage

| Behavior | `latest` (default / `vnext`) | `paper-v1` (frozen baseline) | `experimental` (opt-in) |
| --- | --- | --- | --- |
| Archive & offload access | Grammar-aware shell & file read operands (Windows drive/UNC + POSIX escapes), skipping failed calls and non-read commands | Frozen paper heuristic | Same as `latest` |
| Summary fold predictions | Separate pure and mixed fold predictions (including retained directory tokens) | Single bounded retention ratio | Same as `latest` |
| Broad `find` searches | Default 20 matches + `narrowingHint` | Default 20 matches | Same as `latest` |
| First active-work trigger | Configurable (`activeWorkHysteresis` default `2.0×`, DeepSeek Flash default `λ = 2`) | Fixed at `2.0×`, `λ = 1` | Same as `latest` |
| Archive feedback | Mainline bounded cumulative rate | Mainline bounded cumulative rate | Decays over time (once per turn) + quiet-turn `τ` recovery |
| Tool output expiry & carry | Mainline reuse horizon (`τ`) and turn expiry | Mainline reuse horizon (`τ`) and turn expiry | Compaction-interval carry + 256-entry live sliding window |
| Summary corrections (Layer 2 proxy) | Mainline in-place replacement | Mainline in-place replacement | Tail append (`correction: true`) or explicit `override: true` |

- `latest` (alias `vnext`) is the default. `paper-v1` uses the paper settings. `experimental` discounts delayed rereads, decays misses and learns carry from compaction intervals. Preset switches reset learned policy state and preserve history edits.
- Provider counts drive window pressure. The controller models cache invalidation, write premiums, pricing steps, reuse and reread cost. Reference rates and family estimates in `src/penro-rates.js` are decision inputs. Visible text and byte savings use four bytes per token when exact counts are unavailable. Savings exclude recall, notices and model calls.
- macOS and Linux use the configured shell. Windows uses PowerShell. Literal read pipelines qualify for wrapping. Tests, Git and Windows aliases request approval because they may execute project code. The host can decline a rewrite. Only explicit `bypassPermissions` enables general foreground wrapping. TTYs and background jobs stay native. After shell exit, inherited pipes drain for up to 200 ms. Later output may be lost.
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

Ranges are one-based and inclusive. Offset is zero-based. Page size defaults to 50 lines and caps at 200. Resume clipped lines at nextLine with column set to nextColumn. Queries default to substring search. Use /pattern/i or regex=true for regular expressions. Find searches the current session and parents established from native session metadata.

<details>
<summary>Historical paired benchmark archive · v0.1.0 (52 runs & equivalent API/quota cost)</summary>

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

Original work uses [MIT](LICENSE). The policy adapts [Penro Loop v1.2.0](https://github.com/muzhi-xie/penro-loop) by Xiangjin Xie (向近), [arXiv:2612.27532](https://arxiv.org/abs/2612.27532), under [Apache-2.0](LICENSE-PENRO). See [NOTICE](NOTICE).
