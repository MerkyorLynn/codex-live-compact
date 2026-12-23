# Codex Live Compact 0.1.0 · 配对基准 / Paired benchmark

**Stock**　Official Codex Stock (gpt-6.3-astra)<br>
**Live Compact**　Codex + codex-live-compact v0.1.0 (gpt-6.3-astra)

OpenAI Codex CLI `0.179.0-alpha.5.1` · `dc7e27490c423652cfc01db6c6adcfdddaa136b8` · 26 对 / pairs · 52 次运行 / runs · 667 项检查 / checks per arm

## 主要发现 / Key findings

在同一批 26 题中，Live Compact 少用 128,837 个未缓存输入 token，单次请求的输入峰值从 99,623 降到 55,360。两臂均有 21 题全过。增加的两项分别来自前端 08083 和 00219，均未让整题达到满分。

Live Compact used less uncached input on 18 of 26 tasks. The two additional checks came from separate frontend tasks. The paired reward interval includes zero, and only two task scores changed. The observed difference does not establish a repeatable quality gain.

前端的总输入增加了 21.06%，未缓存输入减少了 9.29%。合并口径下，后端的输入权重由约 83% 降至约 71%，而后端本身的缓存命中率较高。因此前端命中率上升与合计命中率下降可以同时发生。

Frontend total input grew 21.06% as uncached input fell 9.29%. Backend requests had a higher cache hit rate and accounted for a smaller share of total input under Live Compact. That shift in weights helps explain why the combined hit rate fell despite a frontend increase.

## API 与配额等价成本 / Equivalent API and quota cost

按未缓存输入等价 token 估算 API 与配额成本。缓存输入按原价的 10%（优惠 90%） 计价，输出按 4 到 6 倍计价。公式为 `1× 未缓存输入 + 0.1× 缓存输入 + (4×–6×) 输出`。含输出时，后端八轮调试节省 **33.23%–34.56%**，全部 26 题节省 **20.82%–22.55%**。

若只计算输入，两组分别节省 37.45% 和 26.67%。将两种口径合并，区间端点向外取至一位小数，后端为 **33.2%–37.5%**，合计为 **20.8%–26.7%**。这是按用量建模的估算，实际账单和配额扣减取决于服务规则。

We estimate equivalent API and quota cost in uncached input tokens using `1× uncached input + 0.1× cached input + (4×–6×) output`. With a 90% cache discount and output included, estimated savings are **33.23%–34.56%** for the eight-turn backend marathon and **20.82%–22.55%** across all 26 tasks.

Counting input alone gives 37.45% and 26.67% savings, respectively. Across both accounting methods, the bounds rounded outward to one decimal are **33.2%–37.5%** for backend and **20.8%–26.7%** overall. Actual billing and quota usage depend on the service terms.

节省比例 / Savings = `1 − Live Compact / Stock`。推理已计入输出。Reasoning tokens are included in output once.

| 任务 / Tasks | 输出权重 / Output weight | Stock | Live Compact | 节省 / Savings |
|---|---:|---:|---:|---:|
| Backend · 6 × 8 turns | 仅输入 / Input only | 3,034,969.0 | 1,898,502.2 | 37.45% |
| Backend · 6 × 8 turns | 4× | 3,212,537.0 | 2,102,398.2 | 34.56% |
| Backend · 6 × 8 turns | 6× | 3,301,321.0 | 2,204,346.2 | 33.23% |
| Combined · 26 | 仅输入 / Input only | 3,909,293.5 | 2,866,499.8 | 26.67% |
| Combined · 26 | 4× | 4,418,497.5 | 3,422,183.8 | 22.55% |
| Combined · 26 | 6× | 4,673,099.5 | 3,700,025.8 | 20.82% |

## 总览 / Combined

Live Compact 通过 662/667 项，Stock 通过 660/667 项。与原版相比，插件组在 2 题通过项更多，24 题持平，0 题更少。
Live Compact versus Stock changed uncached input by -19.03% and cache hit by -0.259 pp.

[高清图 / High-resolution chart](charts/benchmark-codex-gpt63astra-overview.png)

| 指标 / Metric | Stock | Live Compact | Δ Live − Stock |
|---|---:|---:|---:|
| 通过检查项 / Checks passed | 660/667 | 662/667 | +2 |
| 整题通过 / Tasks passed | 21/26 | 21/26 | +0 |
| 全项通过 / Perfect tasks | 21/26 | 21/26 | +0 |
| 逐题平均得分 / Mean reward | 98.5119% | 98.9927% | +0.4808 pp |
| 加权缓存命中率 / Weighted cache hit | 97.9481% | 97.6896% | -0.2585 pp |
| 输入 / Input tokens | 32,998,891 | 23,730,487 | -9,268,404 |
| 缓存输入 / Cached input | 32,321,775 | 23,182,208 | -9,139,567 |
| 未缓存输入 / Uncached input | 677,116 | 548,279 | -128,837 |
| 输出 / Output tokens | 127,301 | 138,921 | +11,620 |
| 推理输出 / Reasoning output | 1,911 | 1,668 | -243 |
| 单次请求峰值 / Peak request input | 99,623 | 55,360 | -44,263 |
| 平均每请求输入 / Mean request input | 40,890.819 | 28,183.476 | -12,707.343 |
| 各题末次请求平均输入 / Mean final request input | 35,384.385 | 30,420.577 | -4,963.808 |
| 请求 / Requests | 807 | 842 | +35 |
| 交互轮次 / Turns | 68 | 68 | +0 |
| 模型工具调用 / Model tool calls | 739 | 774 | +35 |
| 插件 MCP 调用 / Plugin MCP calls | 0 | 322 | +322 |
| MCP 回读请求 / MCP reads and finds | 0 | 296 | +296 |
| 原生压缩 / Native compactions | 0 | 0 | +0 |
| 累计用时 / Summed wall time (s) | 5,136.294 | 6,630.119 | +1,493.825 |
| 后端分区命令 / Trace commands | 360 | 360 | +0 |
| 原文完整可见 / Verbatim trace outputs | 36 | 2 | -34 |
| Shadow · 归档输出 / Archived outputs | — | 333 | — |
| Shadow · 原始字节 / Raw bytes | — | 5,117,873 | — |
| Shadow · 内联字节 / Inline bytes | — | 1,117,920 | — |
| Shadow · 字节差 / Saved bytes | — | 3,999,953 | — |
| Shadow · 回读命中 / Recall hits | — | 84 | — |
| Shadow · 检查点 / Checkpoints | — | 26 | — |
| Shadow · 压缩快照 / Compaction snapshots | — | 0 | — |

本地会话最大启动间隔 / Max session start skew 0.737 s · 首次会话至末次清理 / First session to last cleanup 3,699.02 s

| 逐题差值 / Task delta | 均值 / Mean | 95% bootstrap | 正 / 零 / 负 · + / = / − |
|---|---:|---:|---:|
| 得分 / Reward (pp) | +0.481 | [+0.000, +1.202] | 2 / 24 / 0 |
| 未缓存 / Uncached | -4,955.269 | [-10,337.154, +449.115] | 8 / 0 / 18 |
| 耗时 / Seconds | +57.455 | [+44.987, +69.561] | 23 / 0 / 3 |

## 后端八轮调试 / Backend marathon

Live Compact 通过 276/276 项，Stock 通过 276/276 项。与原版相比，插件组在 0 题通过项更多，6 题持平，0 题更少。
Live Compact versus Stock changed uncached input by -28.35% and cache hit by -0.209 pp.

[高清图 / High-resolution chart](charts/benchmark-codex-gpt63astra-backend.png)

| 指标 / Metric | Stock | Live Compact | Δ Live − Stock |
|---|---:|---:|---:|
| 通过检查项 / Checks passed | 276/276 | 276/276 | +0 |
| 整题通过 / Tasks passed | 6/6 | 6/6 | +0 |
| 全项通过 / Perfect tasks | 6/6 | 6/6 | +0 |
| 逐题平均得分 / Mean reward | 100.0000% | 100.0000% | +0.0000 pp |
| 加权缓存命中率 / Weighted cache hit | 98.7301% | 98.5209% | -0.2091 pp |
| 输入 / Input tokens | 27,236,761 | 16,754,723 | -10,482,038 |
| 缓存输入 / Cached input | 26,890,880 | 16,506,912 | -10,383,968 |
| 未缓存输入 / Uncached input | 345,881 | 247,811 | -98,070 |
| 输出 / Output tokens | 44,392 | 50,974 | +6,582 |
| 推理输出 / Reasoning output | 118 | 167 | +49 |
| 单次请求峰值 / Peak request input | 99,623 | 55,360 | -44,263 |
| 平均每请求输入 / Mean request input | 50,720.225 | 34,905.673 | -15,814.552 |
| 各题末次请求平均输入 / Mean final request input | 66,853.333 | 50,536.833 | -16,316.500 |
| 请求 / Requests | 537 | 480 | -57 |
| 交互轮次 / Turns | 48 | 48 | +0 |
| 模型工具调用 / Model tool calls | 489 | 432 | -57 |
| 插件 MCP 调用 / Plugin MCP calls | 0 | 317 | +317 |
| MCP 回读请求 / MCP reads and finds | 0 | 294 | +294 |
| 原生压缩 / Native compactions | 0 | 0 | +0 |
| 累计用时 / Summed wall time (s) | 2,343.995 | 3,336.961 | +992.966 |
| 后端分区命令 / Trace commands | 360 | 360 | +0 |
| 原文完整可见 / Verbatim trace outputs | 36 | 2 | -34 |
| Shadow · 归档输出 / Archived outputs | — | 309 | — |
| Shadow · 原始字节 / Raw bytes | — | 4,832,078 | — |
| Shadow · 内联字节 / Inline bytes | — | 1,064,814 | — |
| Shadow · 字节差 / Saved bytes | — | 3,767,264 | — |
| Shadow · 回读命中 / Recall hits | — | 82 | — |
| Shadow · 检查点 / Checkpoints | — | 23 | — |
| Shadow · 压缩快照 / Compaction snapshots | — | 0 | — |

本地会话最大启动间隔 / Max session start skew 0.656 s · 首次会话至末次清理 / First session to last cleanup 1,770.17 s

| 逐题差值 / Task delta | 均值 / Mean | 95% bootstrap | 正 / 零 / 负 · + / = / − |
|---|---:|---:|---:|
| 得分 / Reward (pp) | +0.000 | [+0.000, +0.000] | 0 / 6 / 0 |
| 未缓存 / Uncached | -16,345.000 | [-37,458.333, +5,846.667] | 3 / 0 / 3 |
| 耗时 / Seconds | +165.494 | [+123.460, +204.178] | 6 / 0 / 0 |

后端六题得分相同。插件组三题的未缓存输入减少，另三题增加。两臂均无原生压缩，因而无法用这组成绩评价原生压缩后的恢复效果。

Both arms passed all backend checks. Live Compact reduced uncached input on three tasks and increased it on three. Neither arm triggered native compaction, so these scores leave post-compaction recovery untested.

在 quota 任务中，插件包装了全部 60 次分区命令，前 9 次归档，之后返回原文。这与插件按回读情况调整归档门槛的行为一致。

On quota, the plugin wrapped all 60 trace commands and archived the first nine. Its adaptive policy can raise the archive threshold as successful recalls accumulate.

## 前端 / WebUniverse fixed20

Live Compact 通过 386/391 项，Stock 通过 384/391 项。与原版相比，插件组在 2 题通过项更多，18 题持平，0 题更少。
Live Compact versus Stock changed uncached input by -9.29% and cache hit by +1.441 pp.

[高清图 / High-resolution chart](charts/benchmark-codex-gpt63astra-frontend.png)

| 指标 / Metric | Stock | Live Compact | Δ Live − Stock |
|---|---:|---:|---:|
| 通过检查项 / Checks passed | 384/391 | 386/391 | +2 |
| 整题通过 / Tasks passed | 15/20 | 15/20 | +0 |
| 全项通过 / Perfect tasks | 15/20 | 15/20 | +0 |
| 逐题平均得分 / Mean reward | 98.0655% | 98.6905% | +0.6250 pp |
| 加权缓存命中率 / Weighted cache hit | 94.2515% | 95.6927% | +1.4412 pp |
| 输入 / Input tokens | 5,762,130 | 6,975,764 | +1,213,634 |
| 缓存输入 / Cached input | 5,430,895 | 6,675,296 | +1,244,401 |
| 未缓存输入 / Uncached input | 331,235 | 300,468 | -30,767 |
| 输出 / Output tokens | 82,909 | 87,947 | +5,038 |
| 推理输出 / Reasoning output | 1,793 | 1,501 | -292 |
| 单次请求峰值 / Peak request input | 33,753 | 31,176 | -2,577 |
| 平均每请求输入 / Mean request input | 21,341.222 | 19,270.066 | -2,071.156 |
| 各题末次请求平均输入 / Mean final request input | 25,943.700 | 24,385.700 | -1,558.000 |
| 请求 / Requests | 270 | 362 | +92 |
| 交互轮次 / Turns | 20 | 20 | +0 |
| 模型工具调用 / Model tool calls | 250 | 342 | +92 |
| 插件 MCP 调用 / Plugin MCP calls | 0 | 5 | +5 |
| MCP 回读请求 / MCP reads and finds | 0 | 2 | +2 |
| 原生压缩 / Native compactions | 0 | 0 | +0 |
| 累计用时 / Summed wall time (s) | 2,792.299 | 3,293.158 | +500.859 |
| Shadow · 归档输出 / Archived outputs | — | 24 | — |
| Shadow · 原始字节 / Raw bytes | — | 285,795 | — |
| Shadow · 内联字节 / Inline bytes | — | 53,106 | — |
| Shadow · 字节差 / Saved bytes | — | 232,689 | — |
| Shadow · 回读命中 / Recall hits | — | 2 | — |
| Shadow · 检查点 / Checkpoints | — | 3 | — |
| Shadow · 压缩快照 / Compaction snapshots | — | 0 | — |

本地会话最大启动间隔 / Max session start skew 0.737 s · 首次会话至末次清理 / First session to last cleanup 1,917.55 s

| 逐题差值 / Task delta | 均值 / Mean | 95% bootstrap | 正 / 零 / 负 · + / = / − |
|---|---:|---:|---:|
| 得分 / Reward (pp) | +0.625 | [+0.000, +1.562] | 2 / 18 / 0 |
| 未缓存 / Uncached | -1,538.350 | [-3,045.400, -241.700] | 5 / 0 / 15 |
| 耗时 / Seconds | +25.043 | [+15.096, +34.972] | 17 / 0 / 3 |

## 逐题结果 / Task pairs

每格按 Stock → Live Compact 排列。Each cell lists Stock → Live Compact.

| 任务 / Task | 检查 / Checks | 得分 / Reward | 未缓存输入 / Uncached | 缓存 / Hit | 峰值 / Peak | 秒 / Seconds |
|---|---:|---:|---:|---:|---:|---:|
| 1-ledger | 46/46 → 46/46 | 100.0000% → 100.0000% | 85,012 → 43,599 | 98.7216% → 98.7696% | 94,223 → 52,783 | 375.581 → 597.716 |
| 2-canary | 46/46 → 46/46 | 100.0000% → 100.0000% | 28,295 → 33,246 | 98.7415% → 97.8901% | 37,503 → 42,550 | 389.373 → 484.367 |
| 3-coldstore | 46/46 → 46/46 | 100.0000% → 100.0000% | 90,415 → 40,777 | 98.7203% → 97.2929% | 99,623 → 50,111 | 388.764 → 483.616 |
| 4-quota | 46/46 → 46/46 | 100.0000% → 100.0000% | 26,518 → 46,164 | 98.8122% → 98.6878% | 35,717 → 55,360 | 388.162 → 578.299 |
| 5-restore | 46/46 → 46/46 | 100.0000% → 100.0000% | 86,886 → 42,666 | 98.7150% → 98.7170% | 96,094 → 51,865 | 389.127 → 599.512 |
| 6-grid | 46/46 → 46/46 | 100.0000% → 100.0000% | 28,755 → 41,359 | 98.7386% → 98.7412% | 37,960 → 50,552 | 412.988 → 593.451 |
| webuniverse-11057 | 30/30 → 30/30 | 100.0000% → 100.0000% | 15,577 → 16,634 | 92.9631% → 96.1746% | 24,920 → 25,914 | 150.626 → 219.852 |
| webuniverse-00732 | 23/24 → 23/24 | 95.8333% → 95.8333% | 17,955 → 17,951 | 94.7897% → 96.2885% | 27,306 → 27,300 | 194.724 → 219.839 |
| webuniverse-03875 | 22/22 → 22/22 | 100.0000% → 100.0000% | 14,650 → 13,684 | 95.3197% → 95.9619% | 24,017 → 23,070 | 161.221 → 163.359 |
| webuniverse-09595 | 20/21 → 20/21 | 95.2381% → 95.2381% | 19,907 → 15,477 | 95.6033% → 95.9215% | 29,256 → 24,802 | 190.596 → 194.465 |
| webuniverse-11860 | 20/21 → 20/21 | 95.2381% → 95.2381% | 24,336 → 21,771 | 93.4063% → 94.8108% | 33,753 → 31,176 | 180.892 → 211.804 |
| webuniverse-04806 | 21/21 → 21/21 | 100.0000% → 100.0000% | 12,485 → 13,449 | 91.3769% → 96.3234% | 21,920 → 22,785 | 109.965 → 162.057 |
| webuniverse-12054 | 21/21 → 21/21 | 100.0000% → 100.0000% | 14,281 → 14,101 | 92.4325% → 96.9148% | 23,710 → 23,447 | 128.007 → 175.240 |
| webuniverse-13500 | 20/20 → 20/20 | 100.0000% → 100.0000% | 17,423 → 14,005 | 95.4305% → 95.7149% | 26,696 → 23,372 | 174.471 → 158.295 |
| webuniverse-00841 | 20/20 → 20/20 | 100.0000% → 100.0000% | 21,168 → 16,775 | 95.2102% → 95.3167% | 30,448 → 26,180 | 188.272 → 175.081 |
| webuniverse-12954 | 19/19 → 19/19 | 100.0000% → 100.0000% | 12,170 → 13,406 | 93.3830% → 96.1894% | 21,553 → 22,780 | 113.178 → 159.479 |
| webuniverse-11099 | 18/18 → 18/18 | 100.0000% → 100.0000% | 17,398 → 14,995 | 90.7926% → 93.3170% | 26,830 → 24,434 | 111.875 → 147.015 |
| webuniverse-06559 | 18/18 → 18/18 | 100.0000% → 100.0000% | 18,954 → 14,933 | 94.9194% → 96.0453% | 28,321 → 24,238 | 136.761 → 163.816 |
| webuniverse-06972 | 18/18 → 18/18 | 100.0000% → 100.0000% | 11,240 → 13,928 | 91.9245% → 95.2414% | 20,675 → 23,269 | 94.540 → 151.485 |
| webuniverse-09805 | 18/18 → 18/18 | 100.0000% → 100.0000% | 16,088 → 15,755 | 94.4707% → 95.0218% | 25,461 → 25,144 | 119.247 → 141.160 |
| webuniverse-12059 | 17/17 → 17/17 | 100.0000% → 100.0000% | 15,757 → 15,110 | 95.4028% → 96.3462% | 25,127 → 24,443 | 134.548 → 164.170 |
| webuniverse-05683 | 17/17 → 17/17 | 100.0000% → 100.0000% | 11,881 → 15,138 | 93.8073% → 94.7433% | 21,323 → 24,552 | 110.280 → 138.988 |
| webuniverse-14033 | 17/17 → 17/17 | 100.0000% → 100.0000% | 14,454 → 12,525 | 93.1448% → 94.5591% | 23,880 → 21,945 | 116.810 → 122.312 |
| webuniverse-10340 | 17/17 → 17/17 | 100.0000% → 100.0000% | 21,747 → 9,787 | 88.1394% → 92.8602% | 31,201 → 19,235 | 66.991 → 74.225 |
| webuniverse-08083 | 14/16 → 15/16 | 87.5000% → 93.7500% | 21,281 → 18,683 | 96.0988% → 96.0030% | 30,590 → 27,896 | 199.549 → 198.126 |
| webuniverse-00219 | 14/16 → 15/16 | 87.5000% → 93.7500% | 12,483 → 12,361 | 95.0891% → 96.0427% | 21,887 → 21,732 | 109.746 → 152.389 |

## 未通过的检查项 / Failed checks

| 任务 / Task | 两臂均未通过 / Both failed | 仅原版通过 / Stock only passed | 仅插件组通过 / Live only passed |
|---|---|---|---|
| webuniverse-00732 | `sc_5` | — | — |
| webuniverse-09595 | `sc_6` | — | — |
| webuniverse-11860 | `vf_2` | — | — |
| webuniverse-08083 | `cm_1` | — | `tc_3` |
| webuniverse-00219 | `tc_3` | — | `sc_2` |

## 方法与限制 / Methods and limitations

每题每臂各取一次完整结果。后端 6 题各 8 轮，每轮开始前轮换证据，按原评分器每题判 46 项。前端沿用 fixed20 顺序、原提示词及浏览器验证器，串行评分。两臂提示词哈希逐轮一致。每次运行隔离配置与授权，插件组另装指定提交并通过 doctor。结束后授权副本为 0。

Each arm used the same base configuration and isolated home. Four workers paired starts by task. Backend threads resumed by ID. Frontend used Node 22.22.2, the original Playwright seed and a single grader lock. Failed infrastructure attempts are excluded from the scored metrics. Low scores are retained.

复测尝试 / Cases with multiple attempts · 无 / None

首次协议冒烟在 20 秒截止时未完成第二轮。新目录复测两轮用时 43.01 秒，成功回读第 301 行和口令。另一次独立探针验证了原生压缩前后钩子。上述探针均排除在成绩外。

The initial 20-second probe timed out during turn two. The two-turn retry verified recall and cumulative usage. A separate manual compaction verified both compact hooks. Scored tasks had no forced compaction.

平均得分按题等权。整题通过按原验证器布尔判定，全项通过要求所有检查均通过。缓存命中率按总输入加权。逐请求汇总并对照线程累计值，推理输出包含在输出中。累计耗时只加总 Codex 进程运行秒数，不含准备、重试与评分。峰值取单次请求最大输入。

Mean reward gives each task equal weight. Cache hit divides summed cached input by summed input. Token totals sum request records once and reconcile to cumulative usage. Reasoning is a subset of output. Summed invocation time differs from elapsed span under concurrency. Shadow bytes describe archived versus inline content and cannot establish API cost savings.

后端每臂预期 360 个分区。分区命令统计当轮执行成功的不同编号。原文可见数要求工具返回文本含完整原文，忽略结尾换行。模型可能在工具内选择部分行，插件也会返回预览，因此命令执行数和原文可见数可能不同。两者均为补充观察，不改变原评分。

Model tool calls count rollout call items. MCP reads and finds count nested plugin requests separately. Backend command coverage and verbatim tool output are distinct. Agent-side filtering and plugin previews can both reduce verbatim delivery.

每组每题只运行一次。配对区间以任务为单位，在各套件内有放回重采样 10,000 次，种子 120023。区间描述这批题的差异，无法估计同题重复运行的随机波动。共享服务负载和缓存可能影响耗时与命中率。

The intervals resample task pairs within each suite. They describe task composition uncertainty on this fixed set. A single run per arm cannot isolate run-to-run variability, provider load or shared cache effects. Sign tests in the JSON are exploratory, two-sided and unadjusted.

[机器可读明细 / Machine-readable results](summary-metrics.json)
