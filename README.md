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

> 注意：本插件会通过 `internal/config` 钩子把官方 `compaction-basic` 的 `config.auto` 改成 `false`（只改这一个字段，不动别的），所以装上之后官方自动压缩不再自动触发，改由本插件在 `turn/end` 时按压力自己裁。不想要这个行为，就卸载插件——钩子跟着消失，配置回到默认。

## 它接管了什么（装之前请看完）

这个插件不是无害的小工具：它**把官方自动压缩这个安全网换成了自己的启发式**。下面几条是自己和一次独立审查（2026-12-09）都指出来过的，属于已知代价，不是 bug：

1. **裁不了的时候会不会有人知道**。0.1.3 起，每次自动裁剪的成败都记着，`context_inspect` 的最后一行会打出来，比如「上次没动（30 秒前）· 冷却中」。0.1.2 及以前只写日志——官方压缩关了、自己又没动，就会一路涨到 `CONTEXT_WINDOW_EXCEEDED` 才炸。**装了自动裁剪就偶尔看一眼那行。**

2. **改的是宿主私有接口**。`internal/config` 全局钩子、往四个预设行插 `inject`，都不是稳定 API。DSH 升级后可能失效，而失效的表现正好是第 1 条。

3. **释放量和阈值不是一个口径**。阈值用 `pressureTokens / 窗口`，释放目标用 surface 的 `totalTokens × 13%`。2026-12-09 实测这两个数基本相等（299,271 vs 298,844），所以 13% 大致就是窗口的 13%；但 DSH 若改了 token 计量方式，这个关系要重新量。

4. **存档是明文、没有保留期、没有上限**。`<DSH_HOME>/context-compactor/shadow/<sessionId>/` 下是完整原文，包含工具输出里的文件内容、日志，可能包含密钥。目前没有自动清理，也没有删除命令，自己看着删。

5. **从 `#2` 开始裁，不给摘要**。`#2` 往往就是最初那条需求。0.1.3 起替身消息会带上开头一条用户消息的片段，但不会生成真正的摘要——长任务被裁过之后，模型可能忘记原始目标。

6. **`context_shadow` 的 `session` 参数**：0.1.2 及以前直接进 `path.join`，传 `../` 能穿出 shadow 目录。0.1.3 加了白名单和绝对路径校验。

7. **没发 npm**，`github:` 不写 ref 装的是 HEAD，随时会变。要固定就按 tag 装（现在有 tag 了）：

```sh
dsh plugin --profile <profile> add github:Hades-Wake/dsh-context-compactor#v0.1.4
```

回退也是同一个写法，换个 tag 号就行。要更细的粒度也可以 pin commit，`0.1.4` 对应 `bf306b5d3f11b08e60524a55683e4ebefded323a`；最新 sha 去 commits 页或 API 拿。

最新 sha 去 commits 页拿：`https://github.com/Hades-Wake/dsh-context-compactor/commits/main`。用版本号（`0.1.3`）装不了、也回退不了，只能记 sha。

**最稳的用法**：`autoTrimEnabled: false` 关掉自动触发，只把它当「看清上下文 + 手动裁一段 + 原文可查」的工具；确认手动路径稳定了，再考虑开自动。

## 工具

### `context_inspect`

只读。列出当前会话最近 N 轮的上下文清单：序号、事件 seq、轮次、角色、类型、每条 token、累积 token、一句话预览。

第 1 条系统提示会被标出来，它不能裁剪。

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
- 范围必须在当前 surface 上连续。

### `context_shadow`

- `action: "list"`：列出当前会话的裁剪存档
- `action: "read"`：读一条的原文
- `action: "search"`：按关键词搜存档原文、`intent`、`reason`
- `action: "find_seq"`：按事件 seq 找它在哪个存档
- `action: "restore"`：把原文作为一条 user 消息放回上下文末尾（要 `confirm: true`，会花 token）

## 配置

```yaml
- id: context-compactor
  name: dsh-context-compactor
  config:
    shadowDir: D:\path\to\shadow      # 可选，默认 ~/.dsh/context-compactor/shadow
    autoTrimEnabled: true             # 可选，默认 true
    autoTrimThreshold: 0.70           # 可选，默认 0.70
```

`autoTrimThreshold` 是压力比例（prompt 侧 `contextPressure().pressureTokens` / 上下文窗口，和 DSH 自己的压力表同源；**不是** surface 消息量）。到线后从 `#2` 开始找第一个配对平衡、累计释放 ≥ 13% 的终点裁掉（约窗口的 10 个百分点）；同一会话两次自动裁剪至少隔 5 分钟。

## 原理

- 自动裁剪监听 `session/event` 的 `turn/end`，用 `tokenMeter.contextPressure()` 的 `pressureTokens` 算压力（和 DSH 自己的压力表同源；实测 `measure().totalTokens` 跟它基本相等，不是差一倍——这段更正见 `docs/DETAIL.md`），`setImmediate` 里执行，避免和当前事件发布重入。
- 裁剪落点是 `session.append('user/message', ..., { surfaceOp: { op: 'replace', startSeq, endSeq } })`，这是 dsh-session 的公开事件入口，与官方压缩替换 surface 用同一机制。
- 关闭官方自动压缩用的是 `internal/config` 全局钩子：配置树解析完、插件加载前，把 `name === '@deepseek-ai/dsh-compaction-basic'` 的行只改 `config.auto = false`，保留 id、name 和其他字段；幂等，不写 `disabled`。
- `cordis.patch.yml` 给四个 preset 行加了 `inject: [contextCompactorGate]`，插件 apply 时 provide 这个 gate，保证钩子早于 preset 解析。

## 限制

- 只支持在当前 agent 会话里调用（需要 `exec.agent.session`）。
- 自动裁剪只在 `turn/end` 触发；没有全局队列，多会话同时过线时各自冷却。
- 并发调用两个 `context_trim` 时，后一个的清单可能过期，会报错而不是静默改错。
- shadow 搜索是同步读文件，MB 级存档没有索引。

## License

MIT
