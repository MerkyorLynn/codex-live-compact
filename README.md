# Codex Live Compact

**Live Compact × Penro Loop · 0.1.0**　[English](README.en.md)

给官方 Codex CLI 和 Desktop 的本地上下文插件。长日志保留首尾、错误和精确行号，原文进入当前会话的 Shadow。原生压缩后可以按目录找回当时的命令、修改和失败证据。

使用本地插件市场、受信任的命令钩子和一个 stdio MCP 服务。沿用官方登录、模型路由和客户端更新。没有第三方运行时 npm 依赖，也没有代理或常驻网络监听。

## 快速开始

需要 Node.js 20 或更新版本及支持插件和钩子的 Codex。已验证 macOS 上的 Codex CLI 0.179.0-alpha.5.1 和同一二进制的 app-server。桌面端需使用相同的 Codex 主目录。

```sh
npx codex-live-compact@0.1.0 install
npx codex-live-compact@0.1.0 doctor
```

如果已用 `npm install -g codex-live-compact@0.1.0` 全局安装，可直接运行 `codex-live-compact doctor`。也可以从 Git 安装同一版本。

```sh
git clone --branch v0.1.0 --depth 1 https://github.com/MerkyorLynn/codex-live-compact.git
cd codex-live-compact
node bin/codex-live-compact.js install
node bin/codex-live-compact.js doctor --json
```

安装后新建会话，已打开的 Desktop 可能需要重启。每个子命令支持 `--codex-home DIR` 和 `--json`。主目录按参数、环境变量 `CODEX_HOME`、默认 `~/.codex` 的顺序选择。`CODEX_BIN` 可指定 doctor 使用的 Codex 可执行文件。在 macOS 上，若未指定且 PATH 中找不到 `codex`，doctor 会依次检查 ChatGPT.app 和 Codex.app 内置的可执行文件。doctor 检查登录文件是否存在，比对本地配置、插件文件、Shadow 权限并执行 MCP 握手。它不验证账户有效性。

| 操作 | 效果 |
| --- | --- |
| `install` | 生成本地市场、版本缓存和双散列信任项。有配置变化时先建立私有备份，重复执行不重复添加 |
| `stats --session ID` | 查看归档量、内联字节、估算节省、原生快照和回读命中数 |
| `uninstall` | 移除托管配置和插件文件，保留 Shadow 与统计 |
| `uninstall --purge-shadow` | 同时永久清除本插件的本地档案和统计，先关闭使用该目录的会话 |

安装器固定当前 Node 路径，移动 Node 或更新包后请重新安装。它保留 TOML 原文，只编辑带摘要的标记块。手工改过的托管块、冲突的同名配置、无法安全追加的内联表和未知插件文件会阻止写入。备份可能包含敏感配置，切勿分享。

## 配对基准 / Paired Benchmark

`gpt-6.3-astra` · 26 题 · 52 次运行 · 每组 667 项检查。每题每组各跑一次。启用插件后通过 **662/667** 项，原版通过 **660/667** 项。两组均有 21/26 题全过。

| 任务 | 通过项（原版 → 插件） | 总输入 | 未缓存输入 | 单请求输入峰值 | CLI 累计耗时 |
| --- | --- | ---: | ---: | ---: | ---: |
| [Backend · 6](docs/benchmark/charts/benchmark-codex-gpt63astra-backend.png) | 276 → 276 | -38.48% | -28.35% | -44.43% | +42.36% |
| [Frontend · 20](docs/benchmark/charts/benchmark-codex-gpt63astra-frontend.png) | 384 → 386 (+2) | +21.06% | -9.29% | -7.63% | +17.94% |
| [Combined · 26](docs/benchmark/charts/benchmark-codex-gpt63astra-overview.png) | 660 → 662 | -28.09% | -19.03% | -44.43% | +29.08% |

合计未缓存输入从 677,116 降至 548,279，缓存命中率从 97.95% 降至 97.69%。两项增分来自不同前端任务，单次配对不足以证明稳定的质量提升。

### API 与配额等价成本

按未缓存输入等价 token 估算 API 与配额成本。缓存输入按原价的 10%（优惠 90%） 计价，输出按 4 到 6 倍计价。公式为 `1× 未缓存输入 + 0.1× 缓存输入 + (4×–6×) 输出`。含输出时，后端八轮调试节省 **33.23%–34.56%**，全部 26 题节省 **20.82%–22.55%**。

若只计算输入，两组分别节省 37.45% 和 26.67%。将两种口径合并，区间端点向外取至一位小数，后端为 **33.2%–37.5%**，合计为 **20.8%–26.7%**。这是按用量建模的估算，实际账单和配额扣减取决于服务规则。

![后端八轮调试马拉松配对结果](docs/benchmark/charts/benchmark-codex-gpt63astra-backend.png)

![前端 WebUniverse fixed20 配对结果](docs/benchmark/charts/benchmark-codex-gpt63astra-frontend.png)

![前后端合并总览配对结果](docs/benchmark/charts/benchmark-codex-gpt63astra-overview.png)

[完整报告与逐题结果](docs/benchmark/BENCHMARK-REPORT.md) · [指标 JSON](docs/benchmark/summary-metrics.json)

## 一条日志的去向

1. **入口。** 在 POSIX 上，`PreToolUse` 改写 Bash 命令时必须显式返回 `permissionDecision: "allow"`。安装前请审阅 `src/shell-runner.js`。包装范围由宿主提供的权限模式决定。

   - **交互审批、未知或缺失模式。** 只包装白名单上的简单只读命令，包括 `cat`、受限的 `git diff/show/log` 和 `rg`、递归列目录的 `ls -R`。表达式、脚本和写操作仍由宿主按原流程审批。
   - **宿主明确给出 `permission_mode === "bypassPermissions"`。** 可以包装一般非交互前台命令，包括 Python 和 Node 脚本、构建、测试、循环、管道和命令串。跳过已知输出很小的命令，以及目标文件合计不足 5,200 字节的简单 `cat`。插件按命令特征识别并跳过编辑器、交互工具、后台任务和开发服务器。TTY 请求、显式后台请求、自调用和 Windows 命令保持原路径。

2. **判断。** 包装会增加进程启动和缓冲开销。前台 shell 退出后，包装器最多再等 200 毫秒读取 stdout 和 stderr，随后关闭仍被占用的管道。继承管道的后代进程此后写入的内容可能丢失。小输出保留原字节和流。Penro 比较携带原文的预期成本与回读代价，频繁回读会提高阈值。符合条件的大结果按两个管道的到达顺序归档，无法保证跨流的原始时序。预览包含首尾、诊断片段、退出码和查询省略行的 `read`、`find` 示例。二进制、写入失败或超预算时回退到已捕获的输出，宿主仍可能截断它。
3. **阶段。** 未压缩工具内容的预估收益超过成本后，PostToolUse 才会提示保存阶段进展。冷却时间 120 秒，新增至少 3,000 个估算 token 才再次提示。检查点保存决策、约束、失败和后续动作，不直接删除历史。
4. **原生压缩。** PreCompact 保存钩子触发时可读的完整 rollout JSONL，索引按文件实际行号生成。PostCompact 标记完成，在随后的 SessionStart 或 UserPromptSubmit 注入一次目录。手动压缩已实测，自动压缩共用相同的事件路径。没有可读的本地 rollout 或快照超过预算时无法保证回读。

**MCP 限制。** 该版 Codex 拒绝 updatedMCPToolOutput。其他 MCP 工具的长结果会以钩子实际收到的 JSON 归档，并追加回读指针，原结果仍在上下文中，统计不计节省。宿主未交给钩子的字节无法恢复。插件跳过自己的回读结果。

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

行号从 1 开始且包含两端，offset 从 0 开始。默认返回 50 行，最多 200 行。长行通过 nextLine 和 nextColumn 续读，下一次指定对应行及 column。query 默认为子串，支持 /表达式/i 或 regex=true。fold 是 checkpoint 的别名。find 搜索当前会话以及能从原生会话元数据确认的父档案。

## 隐私与核算

- 归档位于 `$CODEX_HOME/live-compact/shadow/<session_id>/`。正文和元数据共享 256 MiB，跨会话按最近访问顺序成对轮换。读取验证 SHA-256。POSIX 目录 0700，文件 0600，Windows 使用 icacls。档案为本机明文，可能包含敏感命令、模型内容或日志。回读会把所选内容交给当前模型。
- 缓存折扣采用输入、缓存、输出相对权重 1、0.1、6，作为 GPT-5/6 的估值假设。每 4 字节估算一个 token。统计是入口正文与预览的差值，未扣除钩子、目录、回读和模型请求的开销，不能直接换算为实际账单。
- 仓库里的插件清单是安装模板。请通过管理器生成包含运行时代码和信任散列的完整本地市场。升级 Codex 后可用 doctor 复核本地安装，并在 hooks/list 检查原生信任状态。

## 开发与许可

`npm test` 运行离线回归，`npm run audit:pack` 检查发布清单和本地信息。CI 覆盖 Linux、macOS、Windows 的 Node 20 和 22。

原创代码采用 [MIT](LICENSE)。Penro 策略改编自向近（Xiangjin Xie）的 [Penro Loop](https://github.com/muzhi-xie/penro-loop)，[arXiv:2612.27532](https://arxiv.org/abs/2612.27532)，遵循 [Apache-2.0](LICENSE-PENRO)。详见 [NOTICE](NOTICE)。
