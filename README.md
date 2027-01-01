# Codex Live Compact v0.3.2

<p align="center">
  <img src="docs/penro-v121-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.1 跨四仓能力对齐矩阵" width="100%">
</p>

[English](README.en.md) · Penro Loop v1.2.1 · Node.js 20+ · 零第三方运行时依赖

**v0.3.2** · 2026-12-31 · 感谢 @TbK0ng 提交 [PR #7](https://github.com/MerkyorLynn/codex-live-compact/pull/7)。

- Layer 1 的 `PreToolUse` 和 `PostToolUse` 钩子将 `<live_compact_notice>` 和 MCP 归档指针推迟到下一次 `UserPromptSubmit` 发送，避免在 `custom_tool_call` 或 `function_call` 与其结果之间插入 `developer` 消息，防止严格校验 Responses 消息顺序的服务商拒绝下一轮请求（修复 [#6](https://github.com/MerkyorLynn/codex-live-compact/issues/6)）。
- `SessionStart` 和 rollout 遥测现已支持分页文件名（`rollout-...-<sessionUUID>_<storageUUID>.jsonl`）。文件名中的会话 UUID 和文件头记录的会话 ID 仍须与当前会话一致。

**v0.3.1** 崩溃后遗留的空锁超过 60 秒即可自动回收。打包审计现已校验两份 README 中的 v0.3.0 图表及其引用。

**v0.3.0** 对齐 Penro Loop v1.2.1。本地和包月会话保留工具预览，仅在接近宿主压缩上限时提示折叠。代理按当前请求计入新增工具结果和已提交的替换。Windows 沿用原生 `icacls /save` 和 `/restore` 权限校验。升级后请重新运行 `codex-live-compact install`。

## 最新实测基准（`v0.3.2` · Penro Loop v1.2.1 · GPT-6.3-Astra xhigh 原生 275K · K3.2 Flash 终判）

`gpt-6.3-astra (reasoning=xhigh · ChatGPT OAuth Layer 1)` · `arXiv:2612.27532` §4.2 Table 3 · 原生 `275K`（`258.4K` 有效窗）「Stock 原版 vs `v0.3.2`」同窗配对全量实测（`React-8` 官方 Playwright + Vitest 核验；`LongDS-145` 由 **Kimi Code `K3.2 Flash` (`temp=1`)** 统一终判；原始结构化数据见 [`docs/benchmark/benchmark-codex-v032-275k.json`](docs/benchmark/benchmark-codex-v032-275k.json)）：

- **双赛道精度全面反超原版**：`React-8` 8 阶连续均分 **`78.11% → 98.59%（+20.48 pp）`**，拿下 **`3/8` 满分（`S1/S2/S4 100%`）** 且全 8 阶稳健 **`≥ 95.24%`**（彻底消除原版 `S6 28.0% / S7 44.5%` 断崖失分）；`LongDS-145` K3.2 Flash 同口径 **`101/145 → 106/145（73.10%，+5 题）`**，4 域胜 3 域（`food 28→29`、`eq 18→20`、`movies 20→24`）。
- **端到端狂快 63.0 分钟（`−18.5%`）+ 双轨降未缓 + KV 稳破 `99.05%`**：全集耗时 `20,376s → 16,599s`（SWE 快 `28.6m / −20.1%`，LongDS 快 `34.3m / −17.4%`）；未缓存计费输入双轨齐降 **`1,621.3K → 1,529.1K（−5.7%`；SWE `−8.2%`、总输入 `−3.6%`）**，全集 KV **`99.05%`** 双轨超原版；L1 精准归档 **`141` 份**（SWE `135` 份 + LongDS `6` 份）净拦截 **`147.9K`** 噪声且 **`0` 误切回读**。

![Codex Live Compact v0.3.2 原生 275K 论文 §4.2 基准全量实测](docs/benchmark/charts/benchmark-codex-v032-astra-275k.png)

<details>
<summary>历史版本基准图（v0.3.0 / v0.2.2 275K 实测、v0.2.1 前后端 26 题 &amp; 论文 §4.1）</summary>

### `v0.3.0` · GPT-6.3-Astra xhigh 原生 275K 论文 §4.2（[`benchmark-codex-v030-275k.json`](docs/benchmark/benchmark-codex-v030-275k.json)）

- 全集总输入 `159.04M → 141.33M (−11.13%)`，未缓存 `−10.99%`，耗时快 `98.6m (−29.0%)`；`LongDS-145` `100/145`（KV `99.13%`），`React-8` 均分 `67.43%`（归档 28 / 召回 20）。

### `v0.2.2` · GPT-6.3-Astra xhigh 原生 275K 论文 §4.2 全量 306 轮

`codex-cli 0.180.0-alpha.5.1` · `gpt-6.3-astra (reasoning=xhigh · ChatGPT OAuth Layer 1)` · `arXiv:2612.27532` Table 3 · 原生 `275K`（`258.4K` 有效窗）同窗配对全量实测（`v0.2.2 → v0.2.5` 仅含 Windows 路径/钩子兼容修复，核心压缩策略不变）：

- **React-8（8 阶段连续全栈迁移 · 16 阶段）**：连续均分 **`78.11% → 88.64%（+10.53 pp）`**（原版 S4–S7 撞原生大压缩大幅失血，v0.2.2 在 S4 `+23.4pp` / S6 `+24.0pp` / S7 `+54.9pp` 强势稳住）；总输入 **`95.90M → 83.02M（-13.42%，省 1,287 万）`**、未缓存 **`956.4K → 894.9K（-6.44%）`**、耗时 **`-192.6s`（更准更省更快）**。
- **LongDS-145（4 项目单会话 145 轮 · `GLM-5.3 Flash` `temp=0` 290/290 独立终判）**：**`109/145 (75.17%)`** vs Stock `112/145 (77.24%)`（K3.2 Flash 同口径复判 **`105/145` 反超原版 `101/145`**）；**306 轮全集总输入净省 880 万 Token（`-5.53%`）**，KV 缓存命中 **`98.91%`**（原版 `98.98%`，零前缀破坏）。

![Codex Live Compact v0.2.2 原生 275K 论文 §4.2 基准全量实测](docs/benchmark/charts/benchmark-codex-v022-paper-275k.png)

- **前后端 26 题（`v0.2.1` · 667 项 · 52 场同窗配对）**：满题率 **`19/26 → 21/26（+2 满题）`**、检查项 **`655 → 659/667（均分 97.56% → 98.50%, +0.94 pp）`**（后端双满 `276/276`，前端 `13 → 15/20`）；总输入 **`109.38M → 89.63M（-18.05%，省 1,974 万）`**，**未缓存计费输入 `3,294.9K → 1,740.1K（-47.19%，后端 -66.60%）`**，峰值上下文 **`250.8K → 140.1K（-44.14%）`**，KV 缓存命中率前后端双涨 **`96.99% → 98.06%（+1.07 pp）`**，原生大压缩 **`6 → 0（-100%）`**。

![Codex Live Compact v0.2.1 前后端 26 题同窗对局实测](docs/benchmark/charts/benchmark-codex-v021-fe-be.png)

![Codex Live Compact v0.2.1 论文对齐长程基准实测](docs/benchmark/charts/benchmark-codex-v021-paper-swe-longds.png)

</details>

### 哪些会话支持自动归档

- **本地编排**的独立 Codex CLI 和 Codex Desktop 在插件启用且受信任时支持完整的 Layer 1（命令钩子和 MCP），可以包装符合条件的命令并归档输出。Layer 1 支持官方 ChatGPT OAuth 登录，不启动监听，不改登录和路由。
- **云端编排的 ChatGPT Desktop Work Mode**（包括 Windows）即使在连接的电脑上执行工具，也不会分发本插件的本地 `type: "command"` 钩子。[OpenAI 官方 Hooks 文档](https://learn.chatgpt.com/docs/hooks#hooks-with-cloud-orchestration)说明，云端编排仅在符合条件的托管工作区支持 Global MCP Hooks。已连接本插件的 MCP 工具时，仍可用 `stats` 查看统计，用 `read` 和 `find` 回读可访问的现有档案。仅连接 MCP 无法启用命令自动归档。
- **Layer 2** 是可选的本机回环代理，供单独配置的 API Key 提供商使用。请勿将订阅会话指向代理。

运行 `codex-live-compact doctor --json`。在 `host` 中，`installed` 检查本地插件包，`mcpConnected` 表示 doctor 自行发起的握手结果，`hooksRegistered` 检查本地注册及信任配置。只有 `lastObservedDispatch` 反映当前版本是否在此 Codex 主目录实际收到过钩子事件。本地自检通过时，分发仍可能是 `unverified`。无法检查的项目标为 `unknown`。

用 `live_compact_context {"action":"stats"}` 查看会话的 `lastPreToolUse`、`lastHookError` 和 `lifecycle`。分别核对改写返回 `rewriteReturned`、执行器启动 `runnerStarted` 和归档提交 `archiveCommitted`，再查看 `archivedOutputs` 与 `rawBytes`。连续查询保留查询前的判断。只读复核（`review_only`）不会写入。独立诊断文件 `$CODEX_HOME/.live-compact-diagnostics.json` 最多保留 64 个会话的散列键、插件版本、事件名、时间、状态标记和脱敏的错误类别、阶段与代码，不记录命令、路径、凭据或原始会话 ID。诊断写入失败不会影响命令。若档案权限无法验证，可通过 `doctor` 查看 `lifecycle.lastSanitizedError`。

**v0.2.2 更新** · 修复 Windows Codex CLI/Desktop 下两项关键兼容性问题：按平台原生路径分隔符计算插件内容摘要（解决 7 个钩子误报 `modified`）并改用 PowerShell 调用运算符 `& '...'` 启动钩子（解决 `UnexpectedToken` 退出码 1）；同时增强 Windows `codex.cmd` 探测、`doctor` 分项报错隔离、抑制 PowerShell `CLIXML` 噪音，并在 `stats` 中暴露最近一次钩子错误（`lastHookError`）。Windows 用户升级后请重新执行 `install`。

| 能力 | Layer 1 · 官方登录 Hook + MCP | Layer 2 · 自定义提供商 + 本地代理 |
| --- | --- | --- |
| 登录和传输 | 官方 OAuth，客户端直连 | API Key，自定义 `base_url`，HTTP JSON 或 SSE |
| Shell 预览和精确回读 | 支持 | 配合插件支持 |
| MCP 工具输出替换 | 立即归档收到的 JSON，下次提交提示时附上最近 8 个指针，内联节省为零 | 🟢 在请求中用预览替换大结果 |
| 结构化检查点和原生压缩恢复 | 支持 | 支持 |
| `fold` / `replace` | 保存锚点并返回 `appliedToHistory: false` | 替换已完成任务、当前任务工具组，递归合并摘要或删除片段 |
| 用量来源 | rollout 末尾 256 KiB 或钩子用量 | 上游 JSON 或 SSE 用量 |
| 预设与冻结 | 按会话设置 | 按会话设置，保留已投影的映射 |

## 快速安装与从源码运行

通过 npm 一键安装或升级（支持 Codex CLI 与 Codex Desktop）：

```sh
npx -y codex-live-compact@latest install
npx -y codex-live-compact@latest doctor
```

需要支持插件与钩子的 Codex。CLI、Desktop、MCP 和代理共用同一个 Codex 主目录。以下命令使用当前源码。已安装命令行包时可将 `node bin/codex-live-compact.js` 换成 `codex-live-compact`。

```sh
node bin/codex-live-compact.js install --dry-run
node bin/codex-live-compact.js install
node bin/codex-live-compact.js doctor --json
```

安装后新建会话，必要时重启 Desktop。主目录按 `--codex-home DIR`、`CODEX_HOME`、默认 `~/.codex` 的顺序选择。`CODEX_BIN` 可指定 doctor 检查的程序。doctor 检查配置、插件、权限、登录文件和 MCP 握手，无法验证登录有效性。

| 操作 | 效果 |
| --- | --- |
| `install` | 生成本地市场、版本缓存和双散列信任项。有配置变化时先建立私有备份，重复执行不重复添加 |
| `stats --session ID` | 查看归档量、内联字节、估算节省、原生快照和回读命中数 |
| `uninstall` | 移除托管配置和插件文件，保留 Shadow 与统计 |
| `uninstall --purge-shadow` | 同时永久清除本插件的本地档案和统计，先关闭使用该目录的会话 |

安装器固定当前 Node 路径，移动 Node 或更新包后请重新安装。它保留 TOML 原文，只编辑带摘要的标记块。手工改过的托管块、冲突的同名配置、无法安全追加的内联表和未知插件文件会阻止写入。备份可能包含敏感配置，切勿分享。

## Layer 2 · 可选 API 代理

先安装插件，再保持下列进程运行。端口 0 自动分配空闲端口。长期使用同一配置时可以指定固定端口。

```sh
node bin/codex-live-compact.js proxy --port 0 --upstream https://api.openai.com/v1 --print-config
```

将打印的 `[model_providers.live_compact_api]` 段加入所选主目录的 `config.toml`。在客户端环境设置 `OPENAI_API_KEY`，仅在需要时用 `codex -c 'model_provider="live_compact_api"'` 选择该提供商。打印配置不会改写文件。代理只监听 `127.0.0.1`，请仅在可信本机环境运行，并确认上游可接收提示和 API 凭据。代理拒绝 ChatGPT OAuth 域名和重定向。上游建议使用 HTTPS。在可信网络中，`127.0.0.1` 及以下运行时名称也可用 HTTP。

`ollama`、`vllm`、`lmstudio`、`llamacpp`、`llama-server`、`sglang`、`mlx`、`localai` 可直接用作服务名，也可带 `.local`、`.internal` 或 `.lan` 后缀。自动计费模式下，HTTP 和 HTTPS 均将这些服务识别为本地端点。HTTP 会明文传输提示和凭据。

支持无状态 POST 请求 `/v1/responses` 的 `input[]` 和 `/v1/chat/completions` 的 `messages[]`，最大 32 MiB。其他客户端应通过 `X-Live-Compact-Session` 传递与 MCP 线程相同的 ID。每段会话使用独立 ID，每次发送完整历史。暂不支持服务端托管的历史、WebSocket 和压缩请求体。各提供商对 Codex 专用工具的支持可能不同。

启动前可设置 `CODEX_LIVE_COMPACT_APPEND_ONLY_GUARD`。默认 `auto` 扫描完整请求，锁定从开头到最后一个带签名、加密或已遮蔽的推理标记的分组。跨越该边界的调用与结果整组锁定。只有边界之后的安全分组可替换或生成预览。`on` 锁定整个请求，已有投影也会跳过。`off` 可选择含签名片段，可能导致上游签名校验失败。始终保留系统指令与当前用户请求，工具调用及结果只能整组处理。提示只发往上游。连续两次被拒绝或忽略后暂停常规提示，紧急制动仍然生效。

响应策略提示时，使用 `"source":"policy"` 和提示中列出的分组 ID，每段范围都必须获得当前提示授权。显式指定 `"source":"manual"` 可独立选择可编辑分组，锁定分组仍受保护。省略 `source` 时必须有有效的策略授权，重试时也一样。

## 会话控制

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

请用 `map` 返回的 ID。区间包含两端，互不重叠，以当前投影视图为准。单个 `start_id` 选择一组。`"start_id":"A..B"` 等价于 `"start_id":"A","end_id":"B"`，同一区间只用一种写法。`text: null` 删除所选片段。用 `read` 读取返回的归档目标可追溯原文。代理在后续匹配的请求上应用映射，绝不改写 rollout JSONL。冻结保留已有摘要和预览，新内容原样传递。两种模式均可用 checkpoint 保存结构化锚点，传入 target 即可加载。纯钩子模式下 fold 返回 `mode: "append-only-hook"` 和实际保存结果。

`disable` 仅对当前会话生效，跳过命令包装、新归档和所有代理替换。`PreToolUse` 仍记录跳过原因 `disabled`。已有归档仍可用 `read` 和 `find` 读取。通过 `stats.disabled` 或 `stats --session ID` 查看状态。`enable` 后的下一次请求会重建分组，匹配的历史编辑可以重新生效。冻结状态独立保留。

## 策略与存储

### 窗口与计费设置

Codex 上报的可用窗口已经扣除预留量。在 `Total` 模式下，原生自动压缩上限为原始窗口的 90%，上报的可用窗口和 `model_auto_compact_token_limit` 都可以进一步降低上限。原始窗口为 272,000 token 时，上报值为 258,400，即使配置了 245,000，上限仍为 244,800。原始窗口为 275,000 时，上报值为 261,250，默认上限为 247,500，配置 245,000 后降至 245,000。

只有 `$CODEX_HOME/config.toml` 可以选择 `profile` 和 `model_provider` 并授予项目信任。受信任项目的 `.codex/config.toml` 可覆盖窗口和自动压缩限额，离工作目录越近的设置优先级越高。Codex 上报可用窗口时，Live Compact 将其除以 0.95 并四舍五入，再与配置的原始窗口取较小值。只有一项时使用该项，两者都缺失时按原始窗口 128,000 token 计算。

- `CODEX_LIVE_COMPACT_USABLE_WINDOW` 可进一步降低上限，支持 `200000`、`200k` 和 `0.5m` 等写法。该设置最低按 4,096 token 计算，无法提高宿主上限。
- `CODEX_LIVE_COMPACT_BILLING_MODE` 支持 `auto`（默认）、`metered`、`local` 和 `flat`。自动模式依据提供商标识、`openai_base_url` 或 `base_url`、代理上游和零价费率卡判断，即使显式提供费率也会识别本地路由。若本地中转连接按量计费的 API，可指定 `metered`。
- 本地和包月模式的 L3 租金为零，L1 预览、手动编辑和紧急制动仍然生效。未列名云模型默认使用 `λ = 2` 并提示保留关键事实。已采样至少三次且累计缓存读取为零时，`λ` 提高到 `3`。
- 除 `paper-v1` 外，常规 L3 需要同时满足窗口占用和预计净释放量下限，显式费率也受 L3 固定成本和返工成本的门槛约束。提交替换后暂停累计租金八个策略步骤，紧急制动时也不计租金。每批常规策略替换最多 4 个范围，紧急制动或阶梯价格提示最多 8 个。
- 对相同历史，代理使用扣除一次性提示后的实测输入量。历史改变时只沿用供应商额外开销的正向差额，重新连接后按实际请求重新估算。执行策略编辑前，代理会复核计费模式、费率、窗口、预设、λ 和触发提示的占用量门槛。
- `stats` 中的 `replacementCalls` 统计成功调用次数，`replacements` 统计替换范围数。调用 `fold` 或 `replace` 时请省略所有读取字段，调用 `read` 或 `find` 时请省略所有编辑字段。空数组也算已提供字段。

### 预设与存储

| 行为维度 | `latest`（默认 / `vnext`） | `paper-v1`（论文冻结基线） | `experimental`（可选实验） |
| --- | --- | --- | --- |
| 归档与文件重读识别 | 识别读取与搜索操作数，过滤报错调用与非读命令（支持 Windows 盘符/UNC 与 POSIX 转义） | 论文版路径匹配策略 | 同 `latest` |
| 摘要折叠估算 | 纯摘要折叠与混合折叠独立预测比率（计入 `<penro_directory>` 目录保留开销） | 单一有界保留比率 | 同 `latest` |
| 宽泛检索（`find`） | 默认返回前 20 条匹配并附带 `narrowingHint` 收窄提示 | 默认返回前 20 条 | 同 `latest` |
| 首次活动工作触发与调优 | 可配置（`activeWorkHysteresis` 默认 `2.0×`；DeepSeek Flash 默认 `λ = 2`） | 严格固定为 `2.0×`、`λ = 1` | 同 `latest` |
| 归档回访反馈 | 累计归档未命中次数，压缩次数分母有上限 | 主线累计比率（分母有界） | 按用户轮去重并随时间衰减，安静轮次 `τ` 平滑回落 |
| 输出过期与驻留步数 | 主线复用周期 `τ` 与轮次过期 | 主线复用周期 `τ` 与轮次过期 | 按压缩间隔估算驻留步数，维护 256 条会话滑动窗口 |
| 摘要事实修正（Layer 2 代理模式） | 主线原位替换 | 主线原位替换 | 支持单条摘要尾部追加更正（`correction: true`）与原位重写（`override: true`） |

- 默认 `latest`，别名 `vnext`。`paper-v1` 使用论文设置。`experimental` 对延迟回读和历史未命中反馈进行衰减，从压缩间隔学习携带步数。切换预设重置学习状态，保留已提交的历史映射。
- Layer 1 在实测输入达到可用窗口的 72%，或输入加制动余量达到 85% 时提醒保存检查点。使用 `paper-v1` 的本地和包月会话进入制动区后才提示。仅 `PostCompact` 重置提醒。技能仅在出现 `[shadow:...]`、`<penro_directory>` 或用户明确询问 Live Compact 时触发。
- 只读保护适用于成功的定向 `cat`、`sed`、`nl`、`head`、`tail`、`jq`、`awk`、`grep` 和 `rg`。构建、测试日志和大文件继续按原策略判断。前缀受保护时，`latest` 会预留制动余量与 16,000 token 中的较大值。若加入新输出将达到这条线，可提前归档大结果，已锁定历史保持原样。
- `recallHits` 记录成功取回正文的调用次数。策略反馈对每个来源每轮只计一次，每轮最多 256 个来源。目录读取、空结果和失败查询均不计入。
- 窗口压力采用提供商用量。控制器计算前缀缓存失效、写入溢价、阶梯价格、复用和回读成本。`src/penro-rates.js` 中的参考价格和系列估值用于决策。没有精确计数时，可见文本与入口节省按每四字节一个 token 估算，未扣除回读、提示和模型请求成本。
- 默认权限下，Windows 仅包装 `cat`、`Get-Content`、`gc`、`type` 对单个本地普通文件的字面量读取，例如 `cat probe.txt`。文件须超过当前阈值且不超过 256 MiB。带选项、管道、表达式、通配符、UNC 或备用数据流的命令交回宿主。Windows PowerShell 对这些读取默认使用 UTF-8。macOS 和 Linux 沿用已配置的 shell，允许受限的只读管道。
- Git 和项目测试命令保留宿主审批流程。仅显式 `bypassPermissions` 放宽至一般前台命令。TTY 和后台任务保留原路径。执行器默认继承标准输入并缓冲输出，供 Layer 1 判断是否归档。设置 `CODEX_LIVE_COMPACT_STDIN_IGNORE=1` 可立即返回 EOF，设置 `CODEX_LIVE_COMPACT_STREAM_AFTER_MS=1000` 可在一秒后开始流式输出。进入流式输出或取消后，该命令不再归档。
- `CODEX_LIVE_COMPACT_CLOSE_GRACE_MS` 控制前台进程退出后等待继承管道的时长，默认 600 毫秒。到期时再读取最多 256 KiB 已到达的数据，更晚的后台输出可能丢失。退出或向执行器自身重发信号前会等待输出队列排空。下游阻塞超过五秒的安全时限时，剩余输出可能丢失。
- PreCompact 在可用时保存原始快照。PostCompact 将目录和最近的检查点留给下次会话启动或提交提示。`$CODEX_HOME/live-compact/shadow` 下档案与临时代理快照共享 256 MiB，按最近访问顺序轮换。会话状态、摘要和档案为私有明文，读取档案时校验 SHA-256。回读会把所选内容发送给模型。日志和摘要均应视为不可信数据。

## 回读示例

看到 `[shadow:ingress:…]` 后，可以直接要求 Codex “用 live_compact_context 读取第 1750 行并引用原文”。以下为 MCP 参数示例，请替换 ID。

```json
{"action":"read","target":"ingress:0123456789abcdef0123456789abcdef#L1748-L1752"}
{"action":"find","target":"ingress:","query":"/failed|panic/i","limit":10}
{"action":"checkpoint","summary":"测试通过，待检查打包内容","files":["src/index.js"],"next":["核对包内文件"]}
{"action":"read","target":"fold:index"}
{"action":"read","target":"compact:0123456789abcdef0123456789abcdef","index":true}
{"action":"stats"}
```

行号从 1 开始且包含两端，offset 从 0 开始。`read` 默认返回 120 行，最多 400 行，每次正文上限为 24,000 个字符。长行通过 nextLine 和 nextColumn 续读，下一次指定对应行及 column。列号按 UTF-16 代码单元从 0 计数。长行查询会额外返回以 `matchColumn` 为中心的 `hit` 片段，不影响顺序分页。`find` 的结果也包含命中列号。query 默认为子串，支持 /表达式/i 或 regex=true。find 搜索当前会话以及能从原生会话元数据确认的父档案。

<details>
<summary>历史版本基准归档 · v0.2.0（前后端 / 论文 §4.1 / 论文 Table 3 1M）与 v0.1.0</summary>

### v0.2.0 历史归档（`codex-cli 0.179.0` · `gpt-6.3-astra`）
- [v0.2.0 前后端 26 题图](docs/benchmark/charts/benchmark-codex-v020-fe-be.png) · [v0.2.0 论文 SWE + LongDS 图](docs/benchmark/charts/benchmark-codex-v020-paper-swe-longds.png) · [v0.2.0 论文 1M 超长窗口图（React-8 + LongDS-145）](docs/benchmark/charts/benchmark-codex-v020-paper-1m.png)（详见 [v0.2.0 Release 说明](https://github.com/MerkyorLynn/codex-live-compact/releases/tag/v0.2.0)）。

### v0.1.0 历史归档（52 场对照与等价成本核算）

`gpt-6.3-astra` · 26 题 · 52 次运行 · 每组 667 项检查。每题每组各跑一次。启用插件后通过 **662/667** 项，原版通过 **660/667** 项。两组均有 21/26 题全过。

| 任务 | 通过项（原版 → 插件） | 总输入 | 未缓存输入 | 单请求输入峰值 | CLI 累计耗时 |
| --- | --- | ---: | ---: | ---: | ---: |
| [Backend · 6](docs/benchmark/charts/benchmark-codex-gpt63astra-backend.png) | 276 → 276 | -38.48% | -28.35% | -44.43% | +42.36% |
| [Frontend · 20](docs/benchmark/charts/benchmark-codex-gpt63astra-frontend.png) | 384 → 386 (+2) | +21.06% | -9.29% | -7.63% | +17.94% |
| [Combined · 26](docs/benchmark/charts/benchmark-codex-gpt63astra-overview.png) | 660 → 662 | -28.09% | -19.03% | -44.43% | +29.08% |

合计未缓存输入从 677,116 降至 548,279，缓存命中率从 97.95% 降至 97.69%。两项增分来自不同前端任务，单次配对不足以证明稳定的质量提升。

按未缓存输入等价 token 估算 API 与配额成本（公式：`1× 未缓存输入 + 0.1× 缓存输入 + (4×–6×) 输出`）：含输出时后端八轮调试节省 **33.23%–34.56%**，全部 26 题节省 **20.82%–22.55%**；只计输入分别为 37.45% 和 26.67%（合并区间后端 **33.2%–37.5%**，合计 **20.8%–26.7%**）。

[完整报告与逐题结果](docs/benchmark/BENCHMARK-REPORT.md) · [指标 JSON](docs/benchmark/summary-metrics.json) · [v0.1.0 后端图](docs/benchmark/charts/benchmark-codex-gpt63astra-backend.png) · [v0.1.0 前端图](docs/benchmark/charts/benchmark-codex-gpt63astra-frontend.png) · [v0.1.0 总览图](docs/benchmark/charts/benchmark-codex-gpt63astra-overview.png)

</details>

## 开发与许可

`npm test` · `npm run audit:pack` · `npm pack --dry-run`

原创代码采用 [MIT](LICENSE)。Penro 策略改编自向近（Xiangjin Xie）的 [Penro Loop v1.2.1](https://github.com/muzhi-xie/penro-loop)，[arXiv:2612.27532](https://arxiv.org/abs/2612.27532)，遵循 [Apache-2.0](LICENSE-PENRO)。详见 [NOTICE](NOTICE)。
