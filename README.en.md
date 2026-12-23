# Codex Live Compact

**Live Compact × Penro Loop · 0.1.0**　[中文](README.md)

A local plugin for the official Codex CLI and Desktop. Keep a short diagnostic preview in context, retrieve exact log lines on demand and reopen evidence after native compaction. The package uses trusted command hooks and a stdio MCP server. It keeps official login, provider routing and application updates intact. It has no external npm runtime dependencies or network listener.

## Install

Use Node.js 20+ and a Codex build with plugin and hook support. Tested on macOS with Codex CLI 0.179.0-alpha.5.1 and its app-server. Desktop and CLI must share the selected Codex home.

```sh
npx codex-live-compact@0.1.0 install
npx codex-live-compact@0.1.0 doctor
```

With `npm install -g codex-live-compact@0.1.0`, run `codex-live-compact doctor` directly. To install the same version from Git, use the release tag.

```sh
git clone --branch v0.1.0 --depth 1 https://github.com/MerkyorLynn/codex-live-compact.git
cd codex-live-compact
node bin/codex-live-compact.js install
node bin/codex-live-compact.js doctor --json
```

Start a fresh thread. An open Desktop instance may need a restart. Every command accepts `--json` and `--codex-home DIR`. The home defaults to CODEX_HOME, then ~/.codex. Set `CODEX_BIN` to select a specific executable for doctor. On macOS, if the override is unset and `codex` is missing from PATH, doctor checks the bundled executables in ChatGPT.app and then Codex.app.

| Operation | Behavior |
| --- | --- |
| install | Materializes a local marketplace, version cache and both hook trust digests. Backs up existing TOML before changes. Repeat installs are idempotent. |
| doctor | Checks the binary, login file presence, managed TOML and plugin integrity, vault permissions and MCP connectivity. Presence does not establish login validity. |
| stats --session ID | Reports retained entries, archive and preview bytes, estimated savings, snapshots and successful recalls. Omit the ID to list all sessions. |
| uninstall | Removes managed settings and plugin files. Keeps archives and counters. |
| uninstall --purge-shadow | Also permanently deletes local archives and counters. Close active sessions first. |

The packaged plugin is a template. Use the manager to materialize its runtime, absolute Node paths and trust configuration. Reinstall after moving Node or upgrading the package. The installer preserves unrelated TOML bytes. It stops on conflicting inline tables, edited managed blocks or unexpected bundle content. Configuration backups can contain private settings. After upgrading Codex, verify native trust via hooks/list.

## Paired Benchmark

`gpt-6.3-astra` · 26 tasks · 52 runs · 667 checks per arm. One run per task per arm. Live Compact passed **662/667** checks versus **660/667** for stock Codex. Both passed every check on 21/26 tasks.

| Tasks | Checks (stock → plugin) | Total input | Uncached input | Peak request input | Summed CLI wall time |
| --- | --- | ---: | ---: | ---: | ---: |
| [Backend · 6](docs/benchmark/charts/benchmark-codex-gpt63astra-backend.png) | 276 → 276 | -38.48% | -28.35% | -44.43% | +42.36% |
| [Frontend · 20](docs/benchmark/charts/benchmark-codex-gpt63astra-frontend.png) | 384 → 386 (+2) | +21.06% | -9.29% | -7.63% | +17.94% |
| [Combined · 26](docs/benchmark/charts/benchmark-codex-gpt63astra-overview.png) | 660 → 662 | -28.09% | -19.03% | -44.43% | +29.08% |

Uncached input fell from 677,116 to 548,279 tokens. Aggregate cache hit rate fell from 97.95% to 97.69%. The two extra checks came from separate frontend tasks. One pair per task cannot establish a repeatable quality gain.

### Equivalent API and quota cost

We estimate equivalent API and quota cost in uncached input tokens using `1× uncached input + 0.1× cached input + (4×–6×) output`. With a 90% cache discount and output included, estimated savings are **33.23%–34.56%** for the eight-turn backend marathon and **20.82%–22.55%** across all 26 tasks.

Counting input alone gives 37.45% and 26.67% savings, respectively. Across both accounting methods, the bounds rounded outward to one decimal are **33.2%–37.5%** for backend and **20.8%–26.7%** overall. Actual billing and quota usage depend on the service terms.

![Backend eight-turn marathon paired results](docs/benchmark/charts/benchmark-codex-gpt63astra-backend.png)

![Frontend WebUniverse fixed20 paired results](docs/benchmark/charts/benchmark-codex-gpt63astra-frontend.png)

![Combined overview paired results](docs/benchmark/charts/benchmark-codex-gpt63astra-overview.png)

[Full report and task pairs](docs/benchmark/BENCHMARK-REPORT.md) · [Metrics JSON](docs/benchmark/summary-metrics.json)

## How recall works

**Ingress.** On POSIX, rewriting a Bash command in `PreToolUse` requires `permissionDecision: "allow"`. Review `src/shell-runner.js` before enabling it. The host's permission mode determines which commands qualify.

- **Interactive, unknown or missing mode.** Only simple reads on the allowlist qualify, including `cat`, restricted forms of `git diff/show/log` and `rg`, and recursive `ls -R`. Expressions, scripts and writes stay with the host for its usual permission checks.
- **Host reports `permission_mode === "bypassPermissions"`.** The runner can wrap general non-interactive foreground commands, including Python and Node scripts, builds, tests, loops, pipelines and command chains. It skips known tiny commands and simple reads of files totaling under 5,200 bytes. Detection of editors, interactive tools, background jobs and dev servers is heuristic. TTY requests, explicit background requests, self-calls and Windows commands stay native.

Wrapping adds startup time and buffers output. After the foreground shell exits, the runner waits up to 200 ms for stdout and stderr to drain, then closes any remaining pipes. Descendants that inherit the pipes can lose later output. Small results pass through byte for byte. Eligible large results enter Shadow in observed pipe arrival order. The preview includes the head, diagnostics, tail, exit code and examples of `read` and `find` for omitted lines. Ordering across streams is best effort. Binary output, oversized writes and storage failures fall back to the captured output, subject to host truncation.

**Third-party MCP.** This Codex build rejects updatedMCPToolOutput. The plugin archives eligible delivered JSON and adds a pointer. Original output remains inline and earns zero savings. Data removed by the host before hook delivery cannot be recovered. The recall tool excludes its own results.

**Checkpoints.** When estimated carry cost justifies a checkpoint, PostToolUse emits a short notice. A two-minute cooldown and at least 3,000 additional estimated tokens separate notices. A checkpoint records decisions, constraints, failures and next steps without deleting history.

**Native compaction.** PreCompact archives the accessible rollout JSONL verbatim with physical line ranges for turns, commands, edits, errors and references. PostCompact queues a directory for the next SessionStart or UserPromptSubmit. Manual compaction was exercised live. Automatic compaction uses the same hooks. Recall depends on a readable local rollout, sufficient storage and retention.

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

Ranges are one-based and inclusive. Offset is zero-based. Page size defaults to 50 lines and caps at 200. Resume clipped lines at nextLine with column set to nextColumn. Queries default to substring search. Use /pattern/i or regex=true for regular expressions. Fold aliases checkpoint. Find searches the current session and parents established from native session metadata.

## Storage and accounting

Archives live in `$CODEX_HOME/live-compact/shadow/<session_id>/`. A shared 256 MiB cap covers paired text and metadata files. Reads verify SHA-256. Least recently accessed pairs expire first. POSIX uses 0700 directories and 0600 files. Windows uses icacls. Local plaintext may contain sensitive commands, logs and conversation content. Recalling selected text sends it to the current model.

The Penro model assumes relative input, cached and output weights of 1, 0.1 and 6 for GPT-5/6. More frequent recall raises the threshold. The counters estimate one token per four bytes. Ingress savings exclude the cost of notices, model requests and subsequent reads. They are estimates, not billing measurements.

## Development and licenses

Run `npm test` for offline tests and `npm run audit:pack` for the package audit. CI targets Linux, macOS and Windows with Node 20 and 22.

Original work uses [MIT](LICENSE). The policy adapts [Penro Loop](https://github.com/muzhi-xie/penro-loop) by Xiangjin Xie (向近), [arXiv:2612.27532](https://arxiv.org/abs/2612.27532), under [Apache-2.0](LICENSE-PENRO). See [NOTICE](NOTICE).
