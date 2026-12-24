# Changelog

## [0.2.0] - 2026-12-24

- Aligned core economics with Penro Loop `v1.2.0` (`arXiv:2612.27532`): replaced the simplified v0.1.0 heuristic with full `PolicyController` and `SessionEstimators` (`offloadAlpha` / `offloadBeta` adaptive recall probability `offload_q`, EWMA reuse horizon `τ`, Winsorized step-delta `p90` physical braking margin, exact prefix-cache invalidation accounting), model tariffs and `200K` / `272K` pricing cliffs (`src/penro-rates.js`), and all three presets (`latest` / `vnext`, `paper-v1`, `experimental`).
- Added real Codex `rollout-*.jsonl` tail usage and context-window telemetry (`src/telemetry.js`), cross-platform Windows `commandWindows` PowerShell execution, expanded safe read/diagnostic pipeline and approval-gated test command wrapping (`src/commands.js`), grammar-aware Windows/POSIX reread detection (`src/penro-read-targets.js`), lossless `structure-view` (`@@json-layout` / `@@continued`) JSON archive formatting, and 20-match `find` `narrowingHint`.
- Added opt-in Tier 2 local loopback API projection proxy (`codex-live-compact proxy`, `src/proxy.js` + `src/projection.js`) for API-key / custom `base_url` OpenAI `Responses` and `Chat Completions` providers: supports pre-request `replaceRanges()` history projection across completed tasks, intra-task tool spans, `text: null` span deletion, recursive summary merging, `experimental` `correction` / `override`, wire-level MCP output offloading, and mid-session `freeze` pass-through exit while strictly rejecting closed ChatGPT OAuth hosts.
- Separated `checkpoint` from `fold` / `replace` so Layer 1 append-only hook sessions honestly report `appliedToHistory: false` (`mode: "append-only-hook"`) while saving recoverable checkpoints, and added per-session `preset` and `freeze` / `unfreeze` controls via MCP and CLI.

## [0.1.0] - 2026-12-23

- Initial Codex CLI and Codex Desktop native plugin with `PreToolUse` Bash output offloading, private `0700`/`0600` Shadow Vault recall, `PreCompact` / `PostCompact` rollout recovery, and paired `gpt-6.3-astra` Frontend + Backend benchmark report.
