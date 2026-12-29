# 上下文裁剪（Context compactor）

让模型自己决定什么时候压缩、压缩哪一段。它不按固定阈值自动切，也不改写整条会话；只在你指定的区间上换一段替身消息，原文先落 shadow 存档。

## 三个工具

### `context_inspect`

只读。列出当前会话最近 N 轮的上下文清单：

- 序号（`#1` 起，可直接当 `from_index`/`to_index`）
- 事件 seq、轮次、角色
- 类型：聊天、工具调用、工具输出、压缩摘要、系统提示
- 每条大致 token 数、累积 token
- 一句话预览

第 1 条系统提示会被标出来，它不能裁剪。

### `context_trim`

按范围裁剪，三种方式三选一：

- `from_index` / `to_index`：清单序号（含端点）
- `from_seq` / `to_seq`：事件 seq
- `from_token` / `to_token`：累积 token 区间

默认 `dry_run: true`，只校验并报告；传 `dry_run: false` 才执行。

可选 `intent` 写「裁这段时我在追什么」：进 shadow JSON 的 `intent` 字段、`<cutId>.md` 头部，以及替身消息正文。不生成摘要，只加一句上下文。

执行顺序是「先写 shadow，成功后才动会话」：存档写失败会直接报错，会话保持原样。裁剪成功后回一条报告，写明范围、省下多少 token、前后总量、surface 条数、替身消息 seq 和存档路径。

边界规则：

- 不能选中第 1 条系统提示
- 起点、终点都必须落在工具调用配对平衡的位置（不会把一次 tool-call 和它的 result 拆开）
- 范围必须在当前 surface 上连续

### `context_shadow`

- `action: "list"`：列出当前会话的裁剪存档（带 intent）
- `action: "search"` + `query`：在存档原文、intent、reason 里搜关键词，返回 cutId、序号、片段
- `action: "find_seq"` + `seq`：按事件 seq 找它在哪个存档、哪一条
- `action: "read"`：读一条的原文（可按 `max_chars` 截断）
- `action: "restore"`：把原文作为一条 user 消息重新放回上下文末尾（要 `confirm: true`，会花 token）

## 存档

默认目录：`<DSH_HOME>/context-compactor/shadow/<session-id>/`，每次裁剪一对文件：

- `<cutId>.json`：完整事件快照，含每条消息的原始事件，可程序化恢复
- `<cutId>.md`：同样内容的可读版本

`cutId` 形如 `cut-20261207-202530-a1b2c3`。

## 运行时关掉官方自动压缩

`internal/config` 是加载期钩子：配置树解析完成、插件加载之前把树交给监听器。本插件注册一个 `{ global: true }` 的监听器，递归遍历插件行（包括 preset 里嵌套的 `config.plugins` 和 group 的 `config` 数组），找到 `name === '@deepseek-ai/dsh-compaction-basic'` 的行，只把 `config.auto` 改成 `false`，其他字段原样保留；不换 `name`，不写 `disabled`。

- 幂等：同一棵树对象被处理过就不再处理；行里已经是 `auto: false` 就跳过。
- 每次真正改写追加一条回执到 `<DSH_HOME>/context-compactor/rewrite.jsonl`，记时间、来源入口、顶层行 id、匹配行数、改动字段和原值。
- 加载顺序由 `contextCompactorGate` 服务保证：插件的 `cordis.patch.yml` 给 `preset-standard` / `preset-ptc` / `preset-minimal` / `preset-cordis` 四行加了 `inject: [contextCompactorGate]`，preset 会等 gate 出现后才解析自己的配置。`ctx.provide` / `ctx.reflect.provide` / `ctx.root.provide` 依次尝试，失败按 50/250/1000ms 重试；仍失败才置 `state.gate = false` 并 warn，钩子仍靠 `internal/config` 生效（只是不保证先后）。
- **`inject` 只能写数组**。0.1.5 曾试图用 `inject: { optional: [...] }` 做软依赖，实测不行：宿主 `@deepseek-ai/cordis` 的 `Inject.resolve`（lib/index.js:1563）里，数组的每一项是必等依赖，对象的每个 key 是**服务名**、value 是 intercept 配置，没有 `required/optional` 这种写法。写成对象会去等一个叫 `optional` 的服务，四个 preset 永远 pending，profile 起不来。已改回数组。
- 卸载插件后钩子消失，配置树回到原样，官方引擎的 `auto` 恢复默认。

## 自动触发

插件监听 `session/event` 的 `turn/end`（用 `setImmediate` 推迟到当前事件发布结束，避免 `session.append` 重入），按压力（`ctx.tokenMeter.contextPressure(session).pressureTokens` ÷ 模型窗口，与 DSH 自己的压力表同源）触发。超过 `autoTrimThreshold`（默认 0.70）时：

- 从 `#2`（或 `autoTrimKeepHead` 之后）开始，往后找工具调用配对平衡的断点，裁到「累计释放 ≥ 当前压力 − 窗口 × `autoTrimTargetRatio`（默认 0.20）」为止；配不出这么多就裁到最后一个安全断点，并在状态里记「未达目标」。选点断点释放超过目标的 1.3 倍时退回上一个断点并记「未达目标」（防超调，0.2.4 起）。单次释放不超过总量的 `autoTrimReleaseRatio`（默认 0.60，0.1.6 起从「固定比例」改成「上限」）；0.2.1 起上限默认 0.60；0.2.4–0.2.6 目标默认 0.35，0.2.7 修掉口径混用后回到 0.20；
- 裁剪前先调一次模型（`ctx.llm.stream`，异步、60 秒超时）写交接条，替身消息正文就是这份摘要；模型没配好、报错、超时都退回 `buildDigest` 的规则六段（任务目标 / 用户的关键要求·约束 / 已完成 / 当前进度 / 未完成 / 涉及文件），**摘要失败不影响裁剪**；同一份文本写进 shadow 的 `.md`（`## 摘要（与替身消息一致）`，并标来源与 token）；
- 同一会话两次自动裁剪至少隔 5 分钟（内存冷却，重启清零）；
- 找不到安全断点、压力读不到、或裁剪失败时只记日志，不动会话（`context_inspect` 末行能看到上次结论）。

配置项（profile patch 里改）：

```yaml
- id: context-compactor
  config:
    autoTrimThreshold: 0.70       # 0–1，默认 0.70，触发线
    autoTrimTargetRatio: 0.20     # 0–1，默认 0.20，裁到这条线；必须低于阈值
    autoTrimReleaseRatio: 0.60    # 0–1，默认 0.60，单次释放上限
    autoTrimKeepHead: 0           # 默认 0，原样保留开头 N 条
    autoTrimEnabled: true         # false 关闭自动触发
```

## 两个 token 量别混（0.1.1 的修正）

`token-meter` 给了两个数，长得很像：

- `measure(session).totalTokens`：按 surface 消息估算的 token 和，实时算的。
- `contextPressure(session).pressureTokens`：上一次请求 prompt 侧的实际用量，是采样值，会滞后。

2026-12-09 实测两者同一时刻基本同量级（约 79 万 vs 78 万）。当天一度误判成「前者只有后者一半、自动裁剪从没触发过」——那是把上下文哨兵打印的 `surface` 数字（它自己按文本估的）当成了 `measure()` 的返回值，不是同一个东西。实际 18:44 就有过一次自动裁剪：217 条、约 8 万 token、压力 75.7%。所以「从来没触发」是错的，这条更正留在这儿。

现在优先用 `pressureTokens`（和 DSH 自己的压力表同源，避免两套口径打架），它缺失时才退回 `measure`（宁可不裁，也不误裁）。

还有一条：请求校验是 `messages + max_tokens ≤ contextWindow`，所以真正的输入上限是**窗口减去最大输出**（1048576 − 256000 = 792576，约 75.6%）。压力表上 74% 看着宽裕，其实已经贴着红线了。0.70 的阈值对应 734003，留 5.8 万缓冲，一轮涨 2 万左右，够撑两三轮。

## 边界与限制

- 本插件**不注册** `ctx.compaction` 服务，不替换预设里的 `compaction-basic`，也不改插件清单；它只用公开的 `session.append(..., { surfaceOp })`。
- **不伪造** `compaction/start`、`compaction/summary`、`compaction/end` 事件，因此不会干扰官方压缩的锁和状态机；`/compact` 仍按原引擎工作。
- 替身消息是一条普通 `user/message`，`source.kind = "plugin:dsh-context-compactor"`。它会被统计进上下文，所以报告里的「省下」是净变化，不是毛裁剪量。
- 裁剪是**替换**，不是删除日志：原事件仍在 session log 里，surface 通过 `surfaceOp` 折叠掉它们；shadow 另存一份便于直接查阅。
- 只支持在当前 agent 会话里调用（需要 `exec.agent.session`）。
- 不需要排队到 idle：工具执行时当前 step 的请求已经构造并冻结，替换只影响下一个 step 的请求组装；实测同一 turn 内裁完继续执行正常。官方 `compactNow` 要排队是因为它中间有异步摘要窗口，本插件没有。
- 不会自动判断该裁哪段；裁不裁、裁哪里由模型或人决定。


