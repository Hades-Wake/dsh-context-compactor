# 0.1.5 工程债清理

基线是 tag `v0.1.4`（`cdcd430`）：`index.js` 1262 行 / 53,992 字节。
现在 1802 行 / 77,048 字节（多了注释、空行和新函数，不是重写）。

测试：`core.test.mjs` 的 19 条断言**一条没改**，新增 `eng-debt.test.mjs` 14 条，合计 **33 条全过**。

```
node --test test/core.test.mjs test/eng-debt.test.mjs   # 33 pass
```

---

## 1. 存档保留策略 + `clean` 命令

**问题**：`shadow/<sessionId>/` 只增不删。一次裁剪的 JSON 3.6MB（里面连完整 `event` 都存了），MD 359KB，一个长会话几十次裁剪就是几百 MB，而且没有删除入口。

**改法**

- `RETENTION_DEFAULT = { maxPerSession: 20, maxTotalBytes: 256MB, maxAgeDays: 30 }`，`0` 表示该项不限制。
- `retentionSettings(config)` 读 `config.retention`，非法值回退默认。
- `pruneShadow(root, sessionId, policy, { protect, dryRun })`：按「最近 N 份 / 超龄 / 全局总量」删，本次刚写的 `cutId` 用 `protect` 保住，`.json` 和 `.md` 一起删，删完重写索引。
- `pruneRoot(root, policy, { protect, dryRun })`：跨会话按最旧优先删到总量上限以下。
- `performTrim()` 写完 shadow、更新索引之后立刻收一遍，所以不会出现「裁了一整天，晚上才想起来清」。
- 新 action：`context_shadow { action: "clean" }`，参数 `keep` / `older_than_days` / `max_bytes` / `all`，**默认空跑**，`confirm: true` 才真删。

**影响**：这是唯一一个默认会删数据的行为。不想让它删，配置里写：

```yaml
retention: { maxPerSession: 0, maxAgeDays: 0, maxTotalBytes: 0 }
```

**验证**：`pruneShadow keeps the newest N…`、`…honours protect and maxAgeDays…`、`pruneRoot enforces the global byte cap…`、`context_shadow clean is dry by default…`、`trim enforces retention end to end`。

---

## 2. 索引 + 异步搜索

**问题**：`listShadow()` 为了读 `cutId/createdAt/range` 这些元信息，要把每份 JSON（可达 3.6MB）整个 `JSON.parse` 一遍；`searchShadow()` / `findSeqShadow()` 同步全量读，MB 级直接把事件循环按住。

**改法**

- 每个会话目录一份 `index.jsonl`，每次写完追加一行元信息（含 `bytes` / `mdBytes`）。`list` / `find` 只读这个文件。
- 索引缺失（老存档、手工拷进来的目录）时回退扫描一次，扫完自动补建索引。
- 索引里的记录如果对应 `.json` 已经不在（手工删了、被外部清理），就地丢掉并重写索引；同一 `cutId` 重复出现时以后写的为准。
- `searchShadow()` / `findSeqShadow()` 改成 `async`，逐份 `fs.promises.readFile`，每读 8 份 `setImmediate` 让出一次事件循环，命中满 50 条立即返回，不再白读剩下的。

**影响**：`list` 的耗时从「总字节」降到「索引大小」；`search` 的峰值内存从「全部存档」降到「一份」。`listShadow()` 的同步签名保持不变（测试依赖它），只有 search/find 变成异步——它们本来就在 `async execute` 里，调用点已改 `await`。

**验证**：`listShadow builds an index and stops trusting stale records`、`search and find_seq still work through the index (async path)`。

---

## 3. `inject` 降级路径

**问题**：`cordis.patch.yml` 给四个 preset 行加了 `inject: [contextCompactorGate]`（required）。gate 是插件 `apply()` 里 `provide` 的，一旦 `ctx.provide` 不存在或上下文还没装好，服务永远不出现 → 四个 preset 一直等 → profile 起不来。原来这一路只有一句 `warn`。

**改法**

- `provideGateService()` 依次试 `ctx.provide` / `ctx.reflect.provide` / `ctx.root.provide`；都失败按 50/250/1000ms 重试三轮；仍失败才降级，把结果记进 `state.gate` 并明确报警。
- `cordis.patch.yml` 的四处改成 `inject: { optional: [contextCompactorGate] }`：服务在，顺序照旧有保证；服务不在，preset 照常加载，最坏退化成「钩子可能晚于 preset 解析」这条已知代价，而不是起不来。

**影响**：正常路径行为不变（gate 正常 provide 时 optional 与 required 等价）。**如果你的 DSH 版本不认对象形态的 `inject`**，把那四行 `inject` 整行删掉，效果等同：放弃顺序保证，不挡启动。

**验证**：`provideGateService retries and reports state instead of throwing`。

---

## 4. 浅拷贝改成保留原型

**问题**：`disableAutoRows()` 递归重写配置树时用 `{ ...row }` / `{ ...config }`。遇到 class 实例、只读 getter、非枚举字段，原型和访问器会一起丢掉，宿主拿到一个「长得像但不是」的配置对象。

**改法**：新增 `cloneWith(row, patches)` —— `Object.getOwnPropertyDescriptors` + `Object.create(Object.getPrototypeOf(row), ...)`，只覆盖要改的键，其余描述符原样带过去。`withPluginRows` / `withChildRows` / `disableAutoRows` 三处替换。原树始终不被就地修改。

**影响**：对普通字面量对象行为完全相同（`core.test.mjs` 里那两条 `disableAutoRows` 断言照旧通过）；对实例/getter 现在能正确保留。

**验证**：`cloneWith keeps prototype, getters and non-enumerable fields`、`disableAutoRows survives a config accessed through a getter`。

---

## 5. 规则式摘要

**问题**：替身消息只有「已裁掉 N 条 + 开头 40 字」，被裁的往往就是最初那条需求，长任务里模型会丢目标。

**改法**：`buildDigest(inventory, startIdx, endIdx)` 抽五段，纯规则、可复现：

1. `任务目标`：整个 surface 里最早一条非替身的用户消息（200 字）
2. `裁掉的用户诉求`：被裁范围里最后 3 条用户消息（各 160 字）
3. `工具调用`：`bash×12、read_file×5` 这种分布，取前 6
4. `涉及文件`：正则捞路径，按出现次数取前 6
5. `未完成`：含 `TODO / FIXME / 待办 / 下一步 / 还没 / 尚未` 的行，最多 3 条

总长压到 1200 字符以内，写进 shadow 的 `summary` 字段和替身消息正文（`摘要（规则生成，便于接续）：`）。`digest: false` 可关。

**为什么不接本地小模型**：摘要发生在 `turn/end` 的同步裁剪路径上，本地推理要么阻塞事件循环（正是第 2 条要修的病），要么得引出一套异步队列和失败重试；而且小模型输出不可复现，测试只能断言"有东西"，没法断言"内容对"。规则摘要先把「不丢目标」这件事做到可测，模型摘要可以以后作为可选后端加在 `summary` 这一层，不影响现在的结构。

**验证**：`buildDigest picks goal, tools, files and open items`、`buildDigest returns an empty string when there is nothing to say`。

---

## 6. `keepHead`：保留开头 N 条

**问题**：`planAutoTrim()` 起点写死 `startIdx = 1`，第 2 条（常常就是最初的需求）必被裁。

**改法**：`planAutoTrim(inventory, releaseRatio, { keepHead })`，起点 = `max(1, keepHead)`；起点如果落在一次未闭合的工具调用中间，自动后移到一个平衡边界；没得裁返回 `null`。配置项 `autoTrimKeepHead`，默认 `0`。

**影响**：默认 `0`，行为与旧版**逐字一致**（`core.test.mjs` 那条 `planAutoTrim starts at #2…` 原样通过）。想保住开头两条就写 `autoTrimKeepHead: 2`，代价是同样的释放比例会往后多裁一点。

**验证**：`planAutoTrim honours keepHead and never starts mid-tool-pair`。

---

## 新增的对外面

**导出**：`cloneWith`、`provideGateService`、`retentionSettings`、`pruneShadow`、`pruneRoot`、`buildDigest`；`planAutoTrim` 增加第三个参数（可选）。

**配置项**

```yaml
- id: context-compactor
  config:
    shadowDir: D:\path\to\shadow
    autoTrimEnabled: true
    autoTrimThreshold: 0.70
    autoTrimKeepHead: 0          # 新增：保留开头 N 条
    digest: true                 # 新增：false 关掉规则摘要
    retention:                   # 新增：存档保留策略
      maxPerSession: 20
      maxAgeDays: 30
      maxTotalBytes: 268435456
```

**新 action**：`context_shadow { action: "clean", keep, older_than_days, max_bytes, all, confirm }`。

---

## 上线提示

1. `desktop` 是 `link:` 到本地目录，重启 profile 即生效；重启前先跑一遍 `npm test`。
2. 第一次跑建议把 retention 放宽一档（比如 `maxPerSession: 50`），观察 `context_inspect` 里「自动裁剪」那行和 trim 报告里的「清理」行，确认删除行为符合预期再收紧。
3. README「它接管了什么」建议补第 8 条：**默认会按保留策略删旧存档**，并给出关掉的方法。
4. 版本已改到 `0.1.5`，推之前记得 tag；`v0.1.4` 保持不动，回滚就是从 tag 取回 `index.js`。

---

# 0.1.6

## 7. 释放量改成按目标压力（不再固定 13%）

**问题**：旧口径是「过线就释放总量 13%」。压力刚过 70% 时裁 13% 白丢内容；内容稠密时 13% 又不够，5 分钟冷却一过接着裁，连着裁。

**改法**

- 新增 `autoTrimTargetRatio`（默认 `0.55`）。要释放的量 = `pressureTokens − contextWindow × target`。
- `planAutoTrim` 支持 `opts.targetTokens`：找第一个「配对平衡、且累计释放 ≥ 目标」的断点；`opts.maxReleaseRatio` 作为硬上限把目标截住（`clipped = true`）；真的凑不出来时（`opts.allowPartial`）裁到最后一个安全断点并返回 `reached = false`。
- `autoTrimReleaseRatio` 语义从「固定释放比例」改为「单次释放上限」，默认 `0.40`。
- `maybeAutoTrim` 把结果写进状态：`裁掉 N 条，约 X tokens，压力 71.3% → 54.9%`；没达标时加「（未达目标：安全断点只够释放 X，目标 Y）」；被上限截断时加「（被单次上限 40% 截断）」。
- 兼容：`maybeAutoTrim` 的 `settings` 里没有 `target` 时仍走旧的固定比例口径（老调用点、手搓 settings 不受影响）；`planAutoTrim(inventory, ratio)` 不带 `opts` 时返回值仍是 `{ startIdx, endIdx }` 两个键。

**影响**：默认行为变了——同样过 70% 的会话，现在会一次压到 55% 附近，单次可能比过去裁得多；但不会再出现「刚裁完就又过线」。`autoTrimReleaseRatio` 若在老配置里写死 `0.13`，现在会被当成 13% 的上限（比目标还小）→ 每次记未达目标，删掉该行或改 `0.4`。

**验证**：`松` / `稠密` / `不够` 三个场景 + 上限截断 + 旧返回值形状 + 配置解析，共 6 条；端到端一条（800/1000 → 裁 3 条 → 压力 80.0% → 60.0%）。

## 8. `context_inspect` 补存档统计

`context_inspect` 末尾新增一行：`存档：当前会话 N 份 · 共 X MB · 策略上限 每会话 20 份 / 30 天 / 全局 256.0 MB`。份数和大小走索引，不解析存档正文。

**影响**：纯增量；读不到存档目录时这一行不出现，清单其余部分不受影响。

## 9. `inject` 回退成数组形态（实测修正）

0.1.5 用 `inject: { optional: [contextCompactorGate] }` 想做软依赖，**是错的**：宿主 `@deepseek-ai/cordis` 的 `Inject.resolve`（lib/index.js:1563）里数组是必等依赖、对象是「服务名 → intercept 配置」，没有 `required/optional` 这种写法。写成对象会去等一个叫 `optional` 的服务，四个 preset 永远 pending。

已改回 `inject: [contextCompactorGate]`。降级能力保留在插件内部：`provideGateService` 依次试 `ctx.provide` / `ctx.reflect.provide` / `ctx.root.provide`，按 50/250/1000ms 重试，仍失败才置 `state.gate = false` 并 warn。

## 10. 文档

- README：新增第 8 条「存档默认会自动清理」（20 份 / 30 天 / 256MB，附关掉的方法）；第 3、4、5 条按现状重写；配置段补 `autoTrimTargetRatio` / `autoTrimReleaseRatio` 新语义 / `autoTrimKeepHead` / `digest` / `retention`。
- `docs/DETAIL.md`：自动触发一节改成目标口径，补 `inject` 只能用数组的实测结论。
- `REPORT.md` 是第三轮的历史验收记录，不动。

## 测试

`core.test.mjs` 的 19 条断言一条没改；`eng-debt.test.mjs` 14 条不变；新增 `target-pressure.test.mjs` 8 条（三种压力形态、上限截断、旧返回值、配置解析、端到端与 inspect 存档行）。

```
node --test test/core.test.mjs test/eng-debt.test.mjs test/target-pressure.test.mjs   # 41 pass
```