# dsh-context-compactor

给 DeepSeek Harness 的上下文裁剪插件：让模型自己决定什么时候压、压哪一段。

Manual context trimming for DeepSeek Harness — inspect the surface, cut a chosen range, keep the original in a shadow archive.

## 它解决什么

宿主自带的压缩按固定阈值切（默认 69.3%），切的是轮次，不看内容。这个插件换一个做法：

- 给模型一份清单，看清每轮的 token、类型（对话 / 工具调用 / 工具输出）；
- 让模型按区间裁，裁掉的原文先落到 shadow 存档，可查、可恢复；
- 可选自动裁剪：`turn/end` 后压力过线时，按最旧优先自动裁一段；
- 可选接管开关：运行时把官方 `compaction-basic` 的 `config.auto` 改成 `false`，不用改预设、不用写 `disabled`。

不替换压缩引擎，不伪造 `compaction/start` / `compaction/summary` / `compaction/end`，`/compact` 照常可用。

## 安装

**方式一：直接装 GitHub 仓库**（内置命令走 pnpm，pnpm 本身支持 `github:用户/仓库` 这种写法；我没在自己机器上实测过这一条，装不上就换方式二）

```sh
dsh plugin --profile <profile> add github:Hades-Wake/dsh-context-compactor
```

**方式二：下载 ZIP 再装**（GitHub 连不上时的稳妥办法）

去 https://github.com/Hades-Wake/dsh-context-compactor 点 Code → Download ZIP，解压到任意目录，然后：

```sh
dsh plugin --profile <profile> add <解压出来的目录>
```

**方式三：桌面端点**——「插件 → 添加插件」，填本地目录的绝对路径。

装完重启 profile 生效。卸载就是 `dsh plugin --profile <profile> remove dsh-context-compactor`。

> 注意：自动裁剪开启时（`autoTrimEnabled: true`，默认），本插件会通过 `internal/config` 钩子把官方 `compaction-basic` 的 `config.auto` 改成 `false`（只改这一个字段，不动别的），改由本插件在 `turn/end` 时按压力自己裁。0.1.7 起手动模式（`autoTrimEnabled: false`）默认**不接管**官方自动压缩；要连官方压缩一起关，显式写 `takeOverOfficialAuto: true`。卸载插件后钩子消失，配置回到默认。

## 它接管了什么（装之前请看完）

这个插件不是无害的小工具：它**把官方自动压缩这个安全网换成了自己的启发式**。下面几条是自己和一次独立审查（2026-12-09）都指出来过的，属于已知代价，不是 bug：

1. **裁不了的时候会不会有人知道**。0.1.3 起，每次自动裁剪的成败都记着，`context_inspect` 的最后一行会打出来，比如「上次没动（30 秒前）· 冷却中」。0.1.2 及以前只写日志——官方压缩关了、自己又没动，就会一路涨到 `CONTEXT_WINDOW_EXCEEDED` 才炸。**装了自动裁剪就偶尔看一眼那行。**

2. **改的是宿主私有接口**。`internal/config` 全局钩子、往四个预设行插 `inject`，都不是稳定 API。DSH 升级后可能失效，而失效的表现正好是第 1 条。

3. **阈值和目标都按「窗口」算，但依赖 DSH 的计量**。0.1.6 起不再按 surface 的固定比例释放：过线后要释放的量 = 当前压力 − 目标压力（窗口 × `autoTrimTargetRatio`，默认 0.20），并受 `autoTrimReleaseRatio`（单次释放上限，默认 0.60）约束。**2026-12-15（0.2.4）曾把默认目标从 0.20 临时调到 0.35，0.2.7 起又回到 0.20**：当时看到 0.20 在 70% 触发时要一次释放 50 个点、实测一次裁掉 1225 条 / 约 37 万 tokens，判断「裁得太狠」，先按 0.35 试一轮；后来定位到那是估算与真实 token 口径混用导致的选点偏差，0.2.5 修掉后 20% 就是 20%，0.2.7 回到 0.20。同时加了防超调：按目标选点时，如果某个平衡断点要释放超过目标的 1.3 倍，就退回上一个断点并把状态记为「未达目标」，不为凑够数一次清掉太多历史；上一个断点不存在时只能裁这一个节点并标 `overshoot`。0.1.7 起目标线会被夹到 `[0.01, threshold − 0.05]`，默认值也参与夹取；单次释放按节点粒度生效，最多超出单条节点的大小（标 `overCap`）。压力来自 `pressureTokens / 窗口`，与 DSH 压力表同源；`released` 仍按 surface 的 `items[].tokens` 累加，和 `pressureTokens` 不是同一来源——实测两者基本相等（299,271 vs 298,844），若哪天 DSH 改了 surface 估算方式，`reached` 会先歪，届时应以压力为准。DSH 若改了 token 计量方式，这个关系要重新量。

4. **存档是明文**。`<DSH_HOME>/context-compactor/shadow/<sessionId>/` 下是完整原文，包含工具输出里的文件内容、日志，可能包含密钥。0.1.5 起有保留策略和 `context_shadow { action: "clean" }`，但**默认会自动删**（见第 8 条）；明文本身没有加密。

5. **摘要由模型生成，规则摘要只做兜底**。0.2.0 起裁剪前先调一次模型（`ctx.llm.stream`），把被裁那段压成交接条：任务目标 / 关键约束 / 已完成 / 当前进度 / 未完成 / 涉及文件，替身消息正文就是这份摘要，同一份也写进 shadow 的 `.md`。模型调用是异步的，60 秒超时，失败、超时、没有 llm 服务都退回 `buildDigest` 的规则六段——**摘要失败不会导致不裁**。规则摘要上限 3000 字符；模型摘要按同一上限截断。每次调用的耗时和 token（in/out）都记日志。摘要会计入裁剪后的上下文（3000 字符约 750 tokens），8k 级小窗口上实际压力会比目标高一点；不在 `wantTokens` 里预扣，否则为了凑目标还要多裁内容。

6. **`context_shadow` 的 `session` 参数**：0.1.2 及以前直接进 `path.join`，传 `../` 能穿出 shadow 目录。0.1.3 加了白名单和绝对路径校验。

7. **没发 npm**，`github:` 不写 ref 装的是 HEAD，随时会变。要固定就按 tag 装（现在有 tag 了）：

```sh
dsh plugin --profile <profile> add github:Hades-Wake/dsh-context-compactor#v0.1.7
```

回退也是同一个写法，换个 tag 号就行。要更细的粒度也可以 pin commit（`#<sha>`），具体 sha 去 commits 页或 `api.github.com/repos/Hades-Wake/dsh-context-compactor/commits/main` 拿。

8. **存档默认会自动清理**。这是唯一一个默认会删数据的行为：每个会话保留最近 20 份、超过 30 天的删掉、全局超过 256MB 时从最旧的会话开始删。删的是 `shadow/` 下的 `.json` + `.md`，删完只能去别处的原始日志里找。不想让它动，就把三项都设 0：

```yaml
retention: { maxPerSession: 0, maxAgeDays: 0, maxTotalBytes: 0 }
```

**最稳的用法**：`autoTrimEnabled: false` 关掉自动触发，只把它当「看清上下文 + 手动裁一段 + 原文可查」的工具；这时默认不接管官方压缩（官方安全网还在）。想让官方压缩也关掉，再写 `takeOverOfficialAuto: true`。

## 它不解决什么

这个插件治的是**容量**：让上下文别撑爆，被裁掉的东西还能翻回来。它治不了**记忆**。

裁掉的就是裁掉了。存档能查，但模型不会自己想起来去看。一个长会话跑到后面，该记得的目标、约束、约定，靠裁剪是留不住的。

真想让它靠谱，配一个**外部的记忆层**：把重要的事实、判断、约定写进文件或认知图，每次开工先读回来。我们这边用的是自写的灵枢（MDCG，一个 md 认知图，按层存事实、按条件召回），配合日记和交接文件。这不是本仓库交付的东西，但没有它，这个插件只能保证「不爆」，保证不了「记得住」。

## 参考实现

写这个插件前后看过/抄过的东西，思路各异，供想自己做的人参考：

- [dsh-compaction-weave](https://github.com/NightFrost42/dsh-compaction-weave) —— 换掉官方引擎名、自己接管 `ctx.compaction`。本插件的 `internal/config` 钩子写法是从它抄的。
- [dsh-mind](https://github.com/umbapalur-cloud/dsh-mind) —— 「记忆与在场统一层」，把压缩做成降采样：日记先落盘、原文进 archives、能按 seq 取回、压缩请求排队到 idle。本插件 shadow 的「可搜、可按 seq 找、可恢复」对应它的 `mind_search` / `mind_expand`。
- `dsh-live-compact` —— 同样是换引擎 + 做小切，`shadow.js` 那套存档/搜索/清理的实现比本插件完整得多，值得读。
- `@deepseek-ai/dsh-compaction-basic`（DSH 自带）—— 看官方怎么做摘要、怎么用锁、触发线怎么算（`min(窗口×0.8, 窗口−输出预留−headroom)`）。

## 工具

### `context_inspect`

只读。列出当前会话最近 N 轮的上下文清单：序号、事件 seq、轮次、角色、类型、每条 token、累积 token、一句话预览。

第 1 条系统提示会被标出来，它不能裁剪。最后两行是自动裁剪状态（上次成没成、压力从多少降到多少）和存档统计（当前会话几份、共多大、策略上限多少）。

### `context_trim`

按范围裁剪，三种方式三选一：

- `from_index` / `to_index`：清单序号（含端点）
- `from_seq` / `to_seq`：事件 seq
- `from_token` / `to_token`：累积 token 区间

默认 `dry_run: true`，只校验并报告；传 `dry_run: false` 才执行。

可选 `intent`：写一句「裁这段时我在追什么」，进 shadow 头部和替身消息，不生成摘要。

执行顺序是「先写 shadow，成功后才动会话」：存档写失败会直接报错，会话保持原样。

边界规则：

- 不能选中第 1 条系统提示；
- 起点、终点都必须落在工具调用配对平衡的位置（不会把一次 tool-call 和它的 result 拆开）；
- 范围必须在当前 surface 上连续；
- 0.2.28 起和自动裁剪共用同一份保护名单：她的 `【留存备忘】`、记忆文件（`DIARY` / `说话` / `HANDOFF` / `待办` / `AGENTS`）的读回、上一刀留下的替身消息，默认都不进裁剪区间。终点撞上保护节点时自动前收到它之前；起点正好压在保护节点上时起点后移跳过它；整段几乎全是保护节点才拒绝，并提示 `force: true` 这个逃生门（`force: true` 会明确越过保护，报告里会写「已越过保护」）。

### `context_summary_probe`（0.2.28）

只读自检：拿当前会话最近一段对话（默认 6000 字符），**真调一次模型**写摘要——不裁剪、不写会话、不写存档。

用来回答一个手工测不出来的问题：模型摘要到底能不能出正文。返回 `ok`、耗时、字符数、实际 provider/model、`usage`、失败原因，以及摘要前 200 字。失败时只多花一次模型调用，不影响任何状态；轨迹里记一条 `summary-probe`。

```json
{ "chars": 6000 }
```

0.2.29 起可以临时换型号试，不写配置：`{ "chars": 6000, "model": "deepseek-chat" }`（只给 `model` 时挂在会话当前 provider 上）；`provider` 也可以一起给。

### `context_shadow`

- `action: "list"`：列出当前会话的裁剪存档
- `action: "read"`：读一条的原文
- `action: "search"`：按关键词搜存档原文、`intent`、`reason`
- `action: "find_seq"`：按事件 seq 找它在哪个存档
- `action: "restore"`：把原文作为一条 user 消息放回上下文末尾（要 `confirm: true`，会花 token）
- `action: "clean"`：按保留策略删旧存档。默认空跑只报告，传 `confirm: true` 才真删；可以临时覆盖策略（`keep` / `older_than_days` / `max_bytes`）。`all: true` 会清理所有会话，需要配置 `crossSessionAccess: "all"` 才放行。

## 配置

```yaml
- id: context-compactor
  name: dsh-context-compactor
  config:
    shadowDir: D:\path\to\shadow      # 可选，默认 ~/.dsh/context-compactor/shadow
    autoTrimEnabled: true             # 可选，默认 true
    takeOverOfficialAuto: true        # 可选；不写时跟随 autoTrimEnabled（手动模式默认不接管）
    autoTrimThreshold: 0.70           # 可选，默认 0.70，触发线
    autoTrimTargetRatio: 0.20         # 可选，默认 0.20，一次裁到这条线；会被夹到 threshold − 0.05 以下
    autoTrimReleaseRatio: 0.60        # 可选，默认 0.60，单次释放上限（老版本是固定释放比例）
    autoTrimOverCapPolicy: "trim"     # 可选，trim | skip；单节点超上限时裁还是跳过，默认 trim
    autoTrimKeepHead: 0               # 可选，默认 0，原样保留开头 N 条（本机设 4，留开场导入）
    memoGuard: true                   # 可选，默认 true，认她自己写的备忘录，裁不掉就整段搬进替身消息
    memoMarker: "【留存备忘】"         # 可选，备忘录标题标记；正文取到 【/留存备忘】 或该条消息末尾
    crossSessionAccess: "off"         # 可选，off | read | all，默认 off
    digest: true                      # 可选，默认 true，替身消息带摘要
    autoTrimSummary: true             # 可选，默认 true，摘要交给模型写；false 则只用规则摘要
    summaryProvider: ""               # 可选，留空则用会话当前路由里的 provider
    summaryModel: ""                  # 可选，留空则跟随会话当前路由的 model
    summaryTimeoutMs: 60000           # 可选，模型摘要超时，默认 60 秒；超时退回规则摘要
    summaryStyle: "chat"              # 可选，chat（默认，陪聊：关系/情绪/喜好/约定/原话）| work（任务/约束/进度/文件）
    summaryPrompt: ""                 # 可选，整段替换摘要提示词；非空时忽略 summaryStyle
    summaryTailItems: 12              # 可选，摘要再附上「裁完仍留在窗口里」的最后 N 条，0 关闭
    languageHint: ""                  # 可选，写进替身消息的一句话（如「继续用中文思考和回复」），默认空
    noiseCut:                         # 可选，规则小切（0.2.26）：先按规则卸载工具输出里的噪声，不调模型
      enabled: true                   # 默认 true；写 noiseCut: false 整体关掉
      minChars: 12000                 # 默认 12000，多长的旧工具输出算「超长」
      protectTurns: 2                 # 默认 2，最近几轮的工具结果不动
      maxPerRound: 12                 # 默认 12，一次过线最多切几条
    degradationGuard:                 # 可选，退化守望（0.2.27）：复读/原地打转时提醒 + 中文锚 + 卸旧重复结果
      enabled: true                   # 默认 true；写 degradationGuard: false 整体关掉
      minRepeats: 25                  # 同一短句重复多少次算「刷屏」
      minShare: 0.20                  # 复读占比门槛
      toolRepeat: 2                   # 同一轮里同工具同参数重复几次算「原地打转」
      toolProtectTurns: 2             # 最近几轮的旧结果不动
      escalateAfter: 2                # 30 分钟内第几次命中时，提醒升级为「先写备忘、换会话」
      noticeRepeatMs: 600000          # 同一迹象连着好几轮都在时，提醒最多多久写一次
    remindAt: 0.65                    # 可选，到这条线先在会话里发一条提醒（「保存自己」）；0 关闭
    foldReminders: true               # 可选，默认 true，把英文 system-reminder 注入折成一条说明
    foldBatchMin: 8                   # 可选，默认 8，攒够几条折一次
    foldKeepRecent: 8                 # 可选，默认 8，最近几条原样留着
    foldMinRatio: 0.25                # 可选，默认 0.25（0.2.28 起可配）：压力低于这条线就不折腾折叠
    remindCooldownMs: 1800000         # 可选，同一会话两次提醒的最小间隔，默认 30 分钟
    remindText: ""                    # 可选，提醒正文；支持 {{percent}} / {{threshold}} 占位
    retention:                        # 可选，存档保留策略，0 = 该项不限
      maxPerSession: 20
      maxAgeDays: 30
      maxTotalBytes: 268435456
```

`autoTrimThreshold` 是压力比例（prompt 侧 `contextPressure().pressureTokens` / 上下文窗口，和 DSH 自己的压力表同源；**不是** surface 消息量）。到线后从 `#2`（或 `autoTrimKeepHead` 之后）开始，找第一个配对平衡、累计释放 ≥「当前压力 − 窗口 × `autoTrimTargetRatio`」且不超过单次上限的断点裁掉。若这个断点的释放量超过目标的 1.3 倍，会退回上一个平衡断点并把状态记为「未达目标」（防超调，宁可少裁）；没有更早的断点可退时只能裁这一个节点并标 `overshoot`。没有这样的断点时：若存在不超上限的平衡断点，取最后一个并记「未达目标（上限截断）」；若最小断点本身就超上限，只裁这一个节点并记「超出上限」（节点粒度下不能把一条消息切一半）。目标线会被夹到低于触发线（`threshold − 0.05`），默认 0.20 也参与夹取。同一会话两次自动裁剪至少隔 5 分钟。

> 默认目标 0.20：触发 0.70、一次压到 0.20，是本机定的口径，剩下全靠摘要接上。2026-12-15 那次「压到 20% 却只剩 3%」不是这条线的错，是口径混用（估算 vs 真实）导致选点永远凑不够目标、一路裁到底——0.2.5 起按真实 token 折算，20% 就是 20%。中途 0.2.4/0.2.5 曾临时回调到 0.35，根因修掉后 0.2.7 回到 0.20。想更保守就写 autoTrimTargetRatio: 0.35。

> 口径换算（0.2.5）：压力（`pressureTokens`）和目标是真实用量，而选点累加的是 `tokenMeter` 的节点估算。中文 + JSON 工具结果会被估得便宜（本机实测低估约 1.9 倍），两套货币混用会让「要释放 532k」在估算口径里永远凑不够，于是一路裁到底。现在选点前按 `scale = 真实压力 / Σ 节点估算` 把目标和上限折算成估算口径，选完再换算回真实口径写状态——状态行的「约 X tokens」是真实口径，括号里的「估算口径 Y」是 shadow 里存的原始数。

> 摘要风格（0.2.8）：默认 `chat`——这段对话是聊天、是陪伴，摘要要留的是关系与称呼、情绪及其来源、她在意什么（喜好/讨厌/说话方式/边界）、约定与承诺、聊到哪儿，外加抄几句她的原话；不写任务进度和代码路径。代码/项目会话把 `summaryStyle` 写成 `work` 就换回任务目标/约束/进度/文件那套。两套都只是提示词，`summaryPrompt` 可整段替换。
> 她自己写的那段（0.2.9）：摘要终归是模型对同一段话的转述，所以先认她自己写的 `【留存备忘】…【/留存备忘】`——选点时先只裁到它前面，让那条消息原样留在窗口里；实在裁不够（那段太靠前）才裁过它，这时正文整段搬进替身消息、放在摘要前面，并注明「原文出自她自己」。配合 `autoTrimKeepHead`，裁完的窗口就是：开场导入 + 她的备忘 + 摘要（中段）+ 最后的对话。`memoGuard: false` 关掉这套，只留摘要。
> 阈值提醒（0.2.6）：压力进到 `[remindAt, threshold)`（默认 65%–70%）时，插件往当前会话追加一条 user 角色的提醒（`source.reminder = true`），内容由 `remindText` 配。它和外部定时跑哨兵的区别：每轮 `turn/end` 都读同一个 pressure，到线就发，不依赖谁记得执行脚本；过低不发、到触发线交给裁剪、30 分钟内不重复。提醒是给「正在跑的自己」看的，不是给用户的通知——所以写在会话里，下一轮就能读到。

> 退化守望（0.2.27）：`dsh-repeat-guard` 声明只兼容宿主 < 0.3.0，0.3.0-rc.1 下已经不上班；`thinking-guard` 还在跑，但它一命中就整节点折叠。这一版把两者的判据搬进来，动作换成轻的：每轮 `turn/end` 后看这一轮的 thinking 和正文（零模型调用），命中复读（同一短句重复 ≥ 25 次且占两成以上）、极短句轮换、碎片复读（默认表 34 条，同一条 ≥ 2 次）或「同一轮同工具同参数 ≥ 2 次」时，往会话里写一条明说是插件写的提醒、末尾补一句中文锚，并把同一动作更早那几次的工具结果换成卸载通告（最近一次留着）。不折叠历史、不动她的正文、不碰记忆文件；30 分钟内第二次命中时，提醒直接建议先写 `【留存备忘】`、换新会话。它的判据、通告格式、保护名单和规则小切是同一套，只是入口不同。

> 规则小切（0.2.26）：压力过线后**先**做一遍确定性清理（零模型调用），再决定要不要叫模型写摘要；回到线下就整轮不叫模型。只认三类工具结果——同一文件更早的 `read`（门槛 `minChars / 4`）、失败的调用、≥ `minChars` 的旧输出——换成一段通告：含数字/链接的结论行、开头预览、结尾、以及 `context_shadow` 的取回提示；通告省不到原文一半就不切（小文件切了反而更贵）。最近 `protectTurns` 轮的工具结果、记忆文件（`DIARY` / `说话` / `HANDOFF` / `待办` / `AGENTS` 等）的读回、以及「今天还没写日记」时的今天，都不动；裁剪计划撞上这些受保护节点时终点前收，收不回来这一轮就不裁。

`crossSessionAccess` 控制 `context_shadow` 的 `session` 参数能看多远：`off`（默认）只允许当前会话，`read` 允许跨会话 `list` / `read` / `search` / `find_seq`，`all` 再允许 `clean all` 和跨会话 `clean`。`restore` 永远只允许当前会话——把别人的对话注入进来比读更危险。

单次上限统一按窗口算：`contextWindow × autoTrimReleaseRatio`，选点、状态行、日志用同一个绝对值。单个节点本身就超过上限时（`overCap`），默认 `trim` 仍裁这一个节点并标注「超出上限」——节点粒度下没法再小，拒绝裁会让高密度会话永远不动，最后撞 `CONTEXT_WINDOW_EXCEEDED`；要严格不超就写 `autoTrimOverCapPolicy: "skip"`，代价是接受这个停摆风险。

> 从 0.1.5 及更早升上来要注意：`autoTrimReleaseRatio` 的含义变了，从「固定释放比例」变成「单次上限」。老配置里如果写着 `0.13`，现在会被当成 13% 的上限——比需要释放的量还小，于是每次都记「未达目标（上限截断）」。删掉这一行（走默认 0.60）或改成 `0.6`。

## 原理

- 自动裁剪监听 `session/event` 的 `turn/end`，用 `tokenMeter.contextPressure()` 的 `pressureTokens` 算压力（和 DSH 自己的压力表同源；实测 `measure().totalTokens` 跟它基本相等，不是差一倍——这段更正见 `docs/DETAIL.md`），`setImmediate` 里执行，避免和当前事件发布重入。
- 裁剪落点是 `session.append('user/message', ..., { surfaceOp: { op: 'replace', startSeq, endSeq } })`，这是 dsh-session 的公开事件入口，与官方压缩替换 surface 用同一机制。
- 关闭官方自动压缩用的是 `internal/config` 全局钩子：自动裁剪开启（或 `takeOverOfficialAuto: true`）时，配置树解析完、插件加载前，把 `name === '@deepseek-ai/dsh-compaction-basic'` 的行只改 `config.auto = false`，保留 id、name 和其他字段；幂等，不写 `disabled`。手动模式默认不注册这个钩子。
- 0.2.2 起不再给 preset 挂 `inject: [contextCompactorGate]`：`internal/config` 是全局钩子，在每条 entry 的插件实例化前就返回改写后的配置树，顺序本身够用；挂 inject 一旦 gate 提供失败，四个 preset 会一直 pending（0.3.0-rc.1 上表现为 `agent-preset/not-found: Unknown agent preset: standard`）。

## 想改的地方（都在配置里，不用动代码）

保留什么、留多少、提醒说什么，都是 `cordis.patch.yml` 里改，插件本身不替你定：

- `autoTrimKeepHead`：裁完原样保留开头几条（默认 0；想留住开场导入就写 4）。
- `memoMarker`：认哪段是她自己写的。标记可以换成任何字符串，但**必须和她在会话里真写的那行一致**，否则认不出来，退回只留摘要。
- `memoGuard: false`：整套关掉，裁完只留模型摘要。
- `autoTrimTargetRatio` / `autoTrimThreshold` / `autoTrimReleaseRatio`：压到几成、几成触发、单次最多释放多少。
- `remindAt` / `remindCooldownMs` / `remindText`：提醒的线、间隔、正文。正文里那段「四件事/五件事」是本机自己写的，换个人用请整段换成你自己的。
- `remindAsPrompt: false`：提醒不替她开一轮，退回「追加进会话、下一轮才读到」（默认 `true`，走 `sessionController.prompt`）。
- `summaryStyle` / `summaryPrompt` / `summaryTailItems`：摘要的口径，以及要不要附上裁后的尾巴。
- `languageHint`：裁完写进替身消息的一句锚（比如「继续用中文」）；留空就不写。
- `languageAnchor` / `tailAnchor`：语言锚的正文，以及裁完要不要在窗口末尾再补一条极短的（默认 `true`）。替身消息在窗口开头，离下一轮隔十几万 token，只挂在那里常常压不住英文推理；末尾这条紧挨她下一句话。
- `noiseCut`：规则小切（0.2.26）。`enabled` 关掉就完全回到 0.2.25；`minChars` 决定多长的旧输出算噪声；`protectTurns` 是「最近几轮别动」；`maxPerRound` 是一次最多切几条。
- `retention`：shadow 存档留多少份 / 多少天 / 多少字节，0 = 不限。

改完重启宿主生效（运行时把插件目录 link 进去时，改源目录也是重启生效）。

## 限制

- 只支持在当前 agent 会话里调用（需要 `exec.agent.session`）。
- 自动裁剪只在 `turn/end` 触发；没有全局队列，多会话同时过线时各自冷却。
- 阈值提醒只在 `[remindAt, threshold)` 这段带里发；一轮直接从 66% 冲到 71% 时只有裁剪、没有提醒。
- 提醒走 `prompt` 时会真的替她开一轮（花 token）；只对根会话这么做，子会话只追加。
- 排障看 `~/.dsh/context-compactor/runtime.log`：`apply` / `turn-end` / `remind` / `remind-skip` / `noise-cut` 一行一条。
- 规则小切只在压力过线时跑（和自动裁剪同一轮），不会为了省 token 每轮都动窗口；被卸载的原文在 `~/.dsh/context-compactor/shadow/<session>/noise-*.md`，`context_shadow` 可读回。
- 规则小切替换节点用的是「同 `callId` 的 `tool/result` + `surfaceOp: replace`」。宿主若拒绝这种替换，只落 `noise-cut-error`、不改会话，行为等同上一版；这条在 0.2.26 尚未真机验证。
- 并发调用两个 `context_trim` 时，后一个的清单可能过期，会报错而不是静默改错。
- shadow 搜索是同步读文件，MB 级存档没有索引。

## License

MIT
- `memoMarker` 只在**她自己说的消息**里认：工具结果、日志、别人转述里出现这个字符串都不算（0.2.16 修）。写法不用很规整（0.2.18）：`**【留存备忘】**`、`1. 【留存备忘】`、`> 【留存备忘】`、`[留存备忘]` 都认，正文太短的空壳（`【留存备忘】见上`）不认。

