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
- 加载顺序由 `contextCompactorGate` 服务保证：插件的 `cordis.patch.yml` 给 `preset-standard` / `preset-ptc` / `preset-minimal` / `preset-cordis` 四行加了 `inject: [contextCompactorGate]`，preset 会等 gate 出现后才解析自己的配置。`ctx.provide` 和 `ctx.reflect.provide` 都尝试，失败只 warn，钩子仍靠 `internal/config` 生效（只是不保证先后）。
- 卸载插件后钩子消失，配置树回到原样，官方引擎的 `auto` 恢复默认。

## 自动触发

插件监听 `session/event` 的 `turn/end`（用 `setImmediate` 推迟到当前事件发布结束，避免 `session.append` 重入），按压力（`ctx.tokenMeter.contextPressure(session).pressureTokens` ÷ 模型窗口，与 DSH 自己的压力表同源）触发。超过 `autoTrimThreshold`（默认 0.69）时：

- 从 `#2` 开始，往后找第一个工具调用配对平衡的终点，按最旧优先裁到释放至少 10%；
- 替身消息的 intent 写「自动：压力 X%」；
- 同一会话两次自动裁剪至少隔 5 分钟（内存冷却，重启清零）；
- 找不到安全范围、压力读不到、或裁剪失败时只记日志，不动会话。

配置项（profile patch 里改）：

```yaml
- id: context-compactor
  config:
    autoTrimThreshold: 0.69   # 0–1，默认 0.69
    autoTrimEnabled: true     # false 关闭自动触发
```

## 两个 token 量别混（0.1.1 的修正）

`token-meter` 有两个数，长得像，差一倍：

- `measure(session).totalTokens`：surface 上消息的 token 之和，**不含** system prompt 和工具定义。我这边实测 42 万。
- `contextPressure(session).pressureTokens`：prompt 侧真实发给模型的量，DSH 压力表和官方自动压缩都用它。同一时刻实测 77.8 万。

0.1.1 之前拿前者当分子，比例永远到不了 0.69，自动裁剪一次都没触发过——看着装好了，其实在空转。现在用 `pressureTokens`，只有新会话还没采样到 usage 时才退回 surface 量（宁可不裁，也不误裁）。

还有一条：请求校验是 `messages + max_tokens ≤ contextWindow`，所以真正的输入上限是**窗口减去最大输出**（1048576 − 256000 = 792576，约 75.6%）。压力表上 74% 看着宽裕，其实已经贴着红线了。0.69 的阈值对应 727040，留了 6.5 万缓冲。

## 边界与限制

- 本插件**不注册** `ctx.compaction` 服务，不替换预设里的 `compaction-basic`，也不改插件清单；它只用公开的 `session.append(..., { surfaceOp })`。
- **不伪造** `compaction/start`、`compaction/summary`、`compaction/end` 事件，因此不会干扰官方压缩的锁和状态机；`/compact` 仍按原引擎工作。
- 替身消息是一条普通 `user/message`，`source.kind = "plugin:dsh-context-compactor"`。它会被统计进上下文，所以报告里的「省下」是净变化，不是毛裁剪量。
- 裁剪是**替换**，不是删除日志：原事件仍在 session log 里，surface 通过 `surfaceOp` 折叠掉它们；shadow 另存一份便于直接查阅。
- 只支持在当前 agent 会话里调用（需要 `exec.agent.session`）。
- 不需要排队到 idle：工具执行时当前 step 的请求已经构造并冻结，替换只影响下一个 step 的请求组装；实测同一 turn 内裁完继续执行正常。官方 `compactNow` 要排队是因为它中间有异步摘要窗口，本插件没有。
- 不会自动判断该裁哪段；裁不裁、裁哪里由模型或人决定。
