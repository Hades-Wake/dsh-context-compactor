# 0.2.30 重构：拆开两个过长函数（行为不变，118 条仍全过）

基线是 0.2.29。只搬代码，不改行为。

## 拆了什么

| 函数 | 拆前 | 拆后 | 办法 |
|---|---|---|---|
| `buildTools` | 316 行 | 154 行 | 四个工具的执行体各搬成一个顶层函数（`runInspectTool` / `runTrimTool` / `runShadowTool` / `runSummaryProbeTool`），依赖收进一个 `deps` 对象；`buildTools` 只剩 schema 和一句 `return runX(args, exec, deps)` |
| `maybeAutoTrim` | 329 行 | 199 行 | ① 规则小切阶段 → `autoTrimNoisePhase`（57 行，自己负责「压回线下就整轮不叫模型」）；② 口径换算 + 备忘录窄/宽两次规划 → `planAutoTrimFor`（93 行） |

搬移方式：按整块切片，函数体内一行未改；只在接缝处补 `return` / 解构，并把噪声阶段里那个早退对象包成 `{ early }`。逐行比对旧文件：**只有接缝新增，没有任何原始逻辑行丢失**（`let plan = rescalePlan(...)` 只是从主函数挪进 `planAutoTrimFor`）。

## 为什么不做更多

`runTrimTool`（119 行）和 `runShadowTool`（128 行）仍偏长，但再往里拆就得把「读参数 → 校验 → 报告」的线性流程切成更多小函数，接缝收益小于理解成本。`index.js` 总行数 4643 → 4729（多出来的是函数头、解构和注释），**这次的目的不是减行，是让改错时能一眼定位到阶段**。

## 验证

- 118 条测试全过（含 target-pressure、calibration、memo、noise、degradation、summary）。
- 摘要回放脚本复跑：A 空正文仍报「max-tokens + 思考 15 字」，B/C 仍出正文，D 仍带上游原因——说明搬动没碰摘要路径。
- 临时脚本（拆分用）已删，源目录干净。

# 0.2.29 自检可以临时换型号，A/B 一次不用改配置

基线是 0.2.28。

`context_summary_probe` 加了两个临时参数：`provider` / `model`。只给 `model` 时挂在会话当前的 provider 上试一次，不写配置、不改路由——用来在不重启、不改 `summaryModel` 的情况下，比较「同一个摘要任务，便宜型号为什么出 0 字、换一个型号行不行」。

顺带给 `pickSummaryTarget` 加了一条 `probe-model` 分支：以前只认「provider + model 都给」才算显式指定，只给 model 会被静默忽略、退回便宜型号，自检就测不到想测的那个型号。

测试 118 通过（新增断言并进原有自检用例：只给 `model` 时输出里出现该型号、且只调一次）。

# 0.2.28 摘要能不能出正文，先给一个能验的工具；手动裁剪不再绕过保护

基线是 0.2.27。这一版没有新功能面，只有「把 0.2.27 审计出来的坑填上」+「把 0.2.24 修过的摘要路径真正验一次」。

## 为什么真机验证不了模型摘要（先说清）

`ctx.llm` 是宿主注入的服务，凭据在 `<DSH_HOME>/.credentials.yaml`，走的是内部网关，不是一个能拿 curl 直接打的 API key。所以「在宿主外面模拟一次摘要」这件事做不到：没有可用的 token，也没有同一个路由。

能做到的是两件：

1. **按官方实现把流形状补齐**（单测层面）——摘要不再手搓解析，改成跟 `dsh-compaction-basic/src/summarizer.ts` 同一口径（`BlockAssembler` 的 chunk 形状：`text-delta` / `reasoning-delta` / `block-end` / `usage` / `finish`），并且兼容「只发 block-end 不发 delta」的适配器。
2. **在宿主内开一个只读自检**（真机层面）——新工具 `context_summary_probe`：真调一次模型写摘要，但不裁剪、不写会话、不写存档，返回 ok/耗时/字数/provider/usage/前 200 字。重启宿主后一条命令就能拿到真机证据，不必等压力到 70% 才试。

12-28 19:57 那次失败的真因也一并说清：当时是 0.2.23，还没传 `reasoningEffort: 'off'`，思考把 `maxTokens` 吃光、正文 0 字，然后空分支里引用了未定义的 `finish` 才抛「finish is not defined」。0.2.24 已经修掉引用，0.2.28 把「为什么是空的」也修掉。

## 修了什么

- **摘要解析**：`block-end` 兜底（delta 一个字没收到时用完整块拼正文，按块序号还原顺序，思考块不混进正文）；`usage` 透传到结果里（日志能记 token）；`finish.kind` 为 `error` / `aborted` 时直接带出 `failure.message`；`max-tokens` 但已有正文时照用（截断的交接条也比没有强）。
- **新工具 `context_summary_probe`**：参数 `chars`（默认 6000，夹在 500–20000）、`style`、`timeout_ms`；轨迹记 `summary-probe`。
- **手动裁剪接保护名单**（最重的一条坑）：`context_trim` 以前只做配对平衡检查，一键就能把她的 `【留存备忘】`、记忆文件读回、上一刀的替身消息裁进 shadow。现在和自动裁剪共用 `protectedNodeSeqs`：终点撞上保护节点时前收到它之前，起点压在保护节点上时后移跳过（报告里写明跳了几条），整段几乎全是保护节点才拒绝，并给出 `force: true` 这个显式逃生门。**默认保护，force 只作逃生。**
- **工具注册逐项兜底**：三个工具各自 `try/catch`，一个注册失败不再连累另外两个，失败记 `tool-register-fail`。
- **`withTailContext` 死分支**：改用 `item.isReplacement` 判断，替身消息不会被当成「裁完还剩的对话」再喂给摘要。
- **`noiseApplied` / `noiseReleasedReal` 赋值**：规则小切的实到条数和真实释放量不再恒为 0（状态行和日志之前一直在说谎）。
- **`foldMinRatio` 暴露成配置**：默认 0.25，压力低于这条线就不折腾折叠；以前写死在代码里。
- **改写回执 entry 兜底**：取不到 entry 时退回 `rows:<id>`，不再写 `undefined`。
- **日记守卫缺 `time`**：保守按「今天」保护，不再因为读不到时间就放行。
- **文档**：`autoTrimTargetRatio` 默认值统一回 0.20（README 第 3 条与 DETAIL 里残留的 0.35 是 0.2.4–0.2.6 的旧账），修掉 `aautoTrimTargetRatio` 笔误，补 `foldMinRatio` / `force` / `context_summary_probe` 说明。

## 测试

118 条（0.2.27 是 111）：

- `summary.test.mjs` 9 条：空输出不抛 ReferenceError、只有思考时写明思考字数、默认 `reasoningEffort=off`、provider 不认 `off` 时剥掉重试、只发 `block-end` 时能拼出正文、`usage` 透传、`finish.error` 带原因、超时不拖住裁剪、`max-tokens` 有正文照用。
- `core.test.mjs` 28 条：新增「手动裁剪默认不裁保护节点（起点后移、全保护则拒绝）」和「`context_summary_probe` 真调一次但会话与存档都不变」。

## 尚未真机验证

- `context_summary_probe` 本身只在单测里跑过，真机要重启宿主后调用一次才有证据。
- 手动裁剪的起点后移逻辑会在报告里写「跳过 N 条受保护节点」，这条路径的单测用 fixture 覆盖，真机上还要看一次实际输出。

# 0.2.27 退化守望：提醒 + 中文锚 + 只卸旧重复结果

基线是 0.2.26。

`dsh-repeat-guard` 声明只兼容 `@deepseek-ai/dsh-agent >=0.2.1-0 <0.3.0-0`，本机宿主是 0.3.0-rc.1，
它已经不上班（日志里没有它的任何输出）；`thinking-guard` 还在跑，但它一命中就整节点折叠，
对陪伴会话太重。这一版把两者的**判据**搬进来，动作换成轻的：提醒、补一句中文锚、
把「同一动作更早那几次」的工具结果卸载掉。判据、动作、保护名单都沿用 0.2.26 那套，
所以它和规则小切是**同一条管线的第三个入口**，不是另起一套。

改法：

- **每轮都判，不占模型**：`agent/turn/end` 后判这一轮新增的 assistant 消息（thinking 与正文），
  零模型调用；与「15 分钟自动裁剪冷却」互不影响——守望在冷却门之前跑。
- **三把尺子**（搬自 `thinking-guard` 的 `detect` / `rotationHit` / 碎片表）：
  `statement`（同一短句重复 ≥ `minRepeats`=25 次且占比 ≥ `minShare`=20%、单元 ≤ 30 字）、
  `rotation`（极短句轮换：短句占比 ≥ 35%、过于集中 ≥ 50%）、
  `fragment`（默认 34 条空话碎片，同一条出现 ≥ 2 次）。`minChars`=400 以下不看，避免寒暄误报。
- **同一轮里同一工具同参数重复 ≥ `toolRepeat`=2 次**算「原地打转」：提醒之外，把**更早的那几次**
  结果换成 0.2.26 的卸载通告（同 `callId`，配对不断），最近一次留着。
- **动作三层**：① 往会话里写一条 `degradation-watch` 提醒（明说「这是插件写的概要，不是她的话」）；
  ② 末尾补 `tail-anchor` 中文锚；③ 卸载旧重复结果。**不折叠历史、不动她的正文、不碰记忆文件**。
- **30 分钟内第二次命中**（`escalateAfter`=2）时提醒升级：直接建议先写 `【留存备忘】`、换新会话。
- **保护口径复用 0.2.26**：最近 `toolProtectTurns`=2 轮的结果不动；记忆文件读回不动；通告 ≤ 原文 50% 才切。
- **提醒不刷屏**：同一个迹象连着好几轮都在时，10 分钟内只写一条（`noticeRepeatMs`），也不重复补中文锚；
  同一迹象不计入升级计数（升级看的是「又出现新的一次退化」，不是同一条复读被数三遍）。
- 新配置 `degradationGuard`：`enabled`（默认 `true`）、`notify`、`minChars`、`minRepeats`、`minShare`、
  `maxUnit`、`tailChars`、`rotation`、`shortShareMin`、`topUnitShareMin`、`fragments`、`fragmentThreshold`、
  `toolRepeat`、`toolProtectTurns`、`escalateAfter`、`escalateWindowMs`、`noticeRepeatMs`。写 `degradationGuard: false` 整体关掉。
- 轨迹：`degrade` / `degrade-notice` / `degrade-anchor` / `degrade-dedupe` / `degrade-dedupe-error` / `degrade-dedupe-fail`。

顺带修的三处（都会影响真机结果，不只是测试）：

- `signatureOf` 之前把「解析后的参数对象」拼进签名，而「同轮重复」那侧给的是原样参数串，
  两边永远对不上 —— 现在统一按原样串比（`toolCallsOf` 多带一份 `argText`）。
- `maxTurn` 之前取「最后一个节点的轮次」，末尾若是没有 `turn` 的用户消息就会算成 0，
  保护窗口跟着错位 —— 改成取所有节点的最大轮次（规则小切与退化卸载都改）。
- 退化卸载里误用了外层的 `event` 变量（未定义，异常被吞）—— 改为取该节点自己的事件。

**测试**：新增 `test/degradation.test.mjs` 7 条（statement / rotation / 碎片阈值与正常长段 / 重复动作卸载 /
第二次命中升级 / 判据自证）。`npm test` 111 通过。

**尚未真机验证**：判据阈值来自 thinking-guard 的历史参数，陪伴会话里的误报率要跑几天才知道；
提醒文案可以按实际观感再调，判定逻辑不必动。

# 0.2.26 规则小切（噪声卸载）：先不叫模型，把可替代的工具输出收掉

基线是 0.2.25。

参考 Merkyor《DSH Live Compact V1.2 / Penro Loop》的两层设计：入站卸载（工具结果先落盘、
窗口只留预览和取回线索）+ 确定性小切（规则清旧工具输出、零模型调用）。这一版只搬这两层，
不动阈值、不动她的原话、不碰记忆，所以压到哪儿仍由原来的目标线决定。

改法：

- **规则小切排在模型摘要之前**。压力过线后先按规则把噪声换掉（不调模型），
  用估算口径判断是否已经回到线下：回到线下就整轮不叫模型（`noise-cut-only`），
  回不去也先把噪声切掉，再走原来的「模型摘要 + 替换」。这条是为了省下摘要那笔钱，
  也为了摘要输入里少 20 万 token 的旧工具输出。
- 三类候选（只认工具结果，不认她说的话和正文）：
  `duplicate`（同一文件更早的一次读取，门槛是 `minChars / 4`）、`failed`（失败的调用）、`oversized`（≥ `minChars` 的旧输出）。
- **省不到一半就不切**：通告（结论行 + 400 字预览 + 200 字结尾）本身也占窗口，
  只有「通告 ≤ 原文 50% 且至少省 400 字」才替换，否则留给模型裁剪（真机实测能省的
  大头是 4 万字的页面输出和重复读取；小文件切了反而更贵）。
- **五条硬保护**，测试逐条覆盖：
  1. 最近 `protectTurns`（默认 2）轮的工具结果不动——她常在一轮里连着读好几个文件；
  2. 记忆文件的读回不动（路径含 `DIARY` / `说话` / `HANDOFF` / `待办` / `AGENTS` / `分岔` / `B站评论` / `救急`）；
  3. 今天还没写日记 → 今天进窗口的节点一律不卸载（她写日记的播放量、`vis/dur/rs` 都在工具结果里）；
  4. 卸载通告带结构化预览：含数字/链接的结论行（最多 12 行）+ 开头预览 + 结尾 + 回读提示（她不会主动 restore）；
  5. 只切可替代噪声，替换节点沿用同一 `callId` 的 `tool/result`，工具调用配对不被拆开。
- **自动裁剪再加一道闸**：裁剪计划撞上受保护节点（记忆读回、开头几条、替身消息）时，
  终点往前收到最近的平衡边界（`trim-protected-clip`）；收不回来这一轮就不裁（`trim-blocked-protected`）。
  「最近 2 轮」和「今天还没写日记」这两条只约束小切，不约束模型裁剪——裁剪本来就动窗口前段，
  硬锁会把今天的长会话永远锁死。
- 新配置 `noiseCut`：`enabled`（默认 `true`）、`minChars`（默认 12000）、`protectTurns`（默认 2）、
  `maxPerRound`（默认 12）。写 `noiseCut: false` 整体关掉。
- 轨迹：`noise-cut` / `noise-cut-after` / `noise-cut-only` / `noise-cut-error` /
  `trim-protected-clip` / `trim-blocked-protected`。

**测试**：新增 `test/noise.test.mjs` 6 条。`npm test` 103 通过。

**尚未真机验证**：替换节点用「同 `callId` 的 `tool/result` + `surfaceOp: replace`」，
单元测试的 mock 不校验工具配对，真机是否接受这种替换要重启后过线才看得到；
被拒时只会落 `noise-cut-error`、不改会话（安全失败），这时的行为等同 0.2.25。

---

# 0.2.25 语言锚改挂到窗口末尾（替身消息在开头，离下一轮太远）

基线是 0.2.24。

12-28 20:10 真机：19:58 那一刀落下去之后，她的第一轮推理**整段英文**
（"We need respond to Doubao's message. Facts: …"），回答本身是中文。
替身消息末行明明写着「思考和回答一律用中文。」——但替身消息在窗口第 5 条，
后面还压着二十来万 token 的历史，离她下一句话隔了一千多条。推理语言跟的是
**离得最近的那几条**：她裁前的最后几百条都在用英文啃插件（代码、日志），
锚在开头等于没说话。

改法：

- 裁完在窗口末尾再补一条极短的 `user/message`：`[插件语言锚｜不是她说的话] 思考和回答一律用中文。`
  位置就在她下一句话前面，每次裁剪只补一条（二十来个 token）。
- 新配置 `tailAnchor`（默认 `true`，写 `false` 关掉）。替身消息里那句锚照旧保留。
- 这条锚带 `source.part = 'tail-anchor'`，方便排查时区分「她自己说的话」和插件写的。

**测试**：`trim writes shadow` 里加了「末节点是语言锚」断言；`npm test` 97 通过
（相关用例的节点数预期同步调整——替身顶掉两条、末尾补一条，净数不变）。

**已知代价**：每次裁剪多一个节点、二十来个 token；`context_inspect` 的条数会多 1。

---

# 0.2.24 摘要不再被思考吃光 + 裁剪不再因为「她中途说了一句话」整轮放弃

基线是 0.2.23。

12-28 19:57 真机第一次到线（70.4%），自动裁剪启动，找到她的备忘（第 197 轮，pos 1438），
21 秒后日志写 `summary ok:false reason:"finish is not defined"`，没有裁剪。

查出来是两件事叠在一起：

1. **`finish` 是 `run()` 里的局部变量，空摘要分支却在外层引用它** —— 一走到「模型返回空摘要」就
   抛 `ReferenceError: finish is not defined`，被外层 `catch` 吞成 `reason`，把真实原因
   （`max_tokens` / 思考吃光额度）盖成了这句假话。
2. **摘要本身真的空转**。两次都是 21 / 24 秒、4096 token、正文 0 字——思考型路由把额度吃光了。
   这个会话是聊天用的，摘要的任务是「把这段讲给她听」，不需要推理。

改法：

- 摘要请求带 `reasoningEffort: 'off'`（新常量 `SUMMARY_REASONING_EFFORT`）。provider 不认这个
  参数时自动剥掉重试一次，不因为一家不支持就退回规则摘要。
- `run()` 拆成 `runOnce(extra)`，把 `text` / `usage` / `finish` / `reasoningChars` 一起带出来；
  空摘要的 `reason` 写成「模型返回空摘要（finish: …）（思考 N 字，正文 0 字）」，下次一看就知道是谁的问题。
- **裁剪的时序判据放宽**：原来摘要期间只要节点总数变了就整轮放弃（她中途说句话就白跑）。
  现在只验「裁区间的两端 seq 还在原位」——追加的新消息排在替身消息之后，`surfaceOp` 用的是
  seq 不是下标，顺序不会乱；只有区间真被改动才放弃，并落一条 `trim-abort reason:range-changed`。
- 补两条轨迹：裁剪成功落 `trim`（含 released/before/after/summarySource/cutId），失败落
  `trim-error`。以前 `ctx.logger.warn` 只进 UI、不落 runtime.log，抛错根本看不见。

**测试**：新增 `test/summary.test.mjs` 4 条（空摘要不再 ReferenceError、只有思考时写清字数、
默认带 off、provider 不认 off 时重试一次）。`npm test` 97 通过。

**真机备注**：19:58:39 那次裁剪其实**落地了**（`cut-20261228-195815-8683b5`，index 5–1153、
1149 条、275,385 tokens est；会话日志 seq 10365 是替身消息；surface 重放 428 节点、0 badOps）。
她看到的 71.4% 是 `session_projcache` 的 `contextPressure` 投影滞后（快照 mtime 19:58:44），
不是没裁。这一版之后要重启宿主才生效。

---

# 0.2.23 提醒的基线改成「这条带从哪开始」+ 状态落盘

基线是 0.2.22。

12-27 凌晨 03:02 又提醒一次（65.0%）。查出来的两段原因：

1. **23:36 重启后立刻提醒过一条**。0.2.22 的冷却表只在内存里，重启就空；而她 23:21 刚写的那份备忘是在那条提醒之前，所以 0.2.22 的「比上次提醒晚」判据认不出来 —— 一重启就多催一次。
2. **判据的基线选错了**。用「上次提醒」当基线，只要她在两次提醒之间没再写新备忘，就会一直被催（03:02 那次就是：她 23:36 明确说“这次不重写备忘”）。

改法：

- 冷却表里多记 `entrySeq`：**这条压力带是从哪一条开始的**（压力第一次过 `remindAt` 时的窗口末尾）。判据变成「带里有没有她自己写的备忘」，不再看“上次提醒之后有没有写”。
- 状态落盘到 `<shadowDir>/remind-state.json`，一个会话一条 `{ at, seq, entrySeq }`，重启后 `hydrateRemindState` 读回来。文件坏了只记一条 `remind-state-error`，不影响裁剪。
- 压力回落到 `remindAt` 以下（裁剪过）仍然清掉这条记录，下次过线重新提醒一次。

**测试**：新增「提醒状态落盘：重启后仍记得她写过备忘，不再多催一次」。`npm test` 93 通过。

**已知边界（没改）**：备忘被裁进替身消息后是 `user` 角色，判据故意不认它（认了就等于这个会话永不再提醒）。

---
# 0.2.22 提醒改成「一次一条线」+ 提醒正文带中文锚

基线是 0.2.21。

**一、她写过备忘就不再催（C 方案）**

12-26 真机：22:30:46 压力 62.05% 发了一条提醒，22:32 冷却挡住，23:21:27 压力 63.22% 又发一条。
她两条都做了五件事，可提醒照发——因为冷却只记时间（30 分钟），记不住「她做过了」。
压力卡在 62–64% 不下来，于是每半小时一条，看着像每轮都在提醒。

现在冷却表里多记一个 `seq`（上次提醒时窗口到哪一条）。每轮判提醒前先认窗口里有没有
她自己写的 `【留存备忘】`：**新写的那份比上次提醒晚，就直接跳过**，轨迹写
`remind-skip / why: memo-done`。第一次过线照常提醒（提醒本身要有用）；压力回落到
`remindAt` 以下、或裁剪把那段搬走之后，记录被清掉，下次过线重新提醒一次。

认备忘用的还是 `memoGuard` 那套（`memoMarker`、`memoMinChars`），只认 assistant 消息，
工具结果里的字面量不算。读窗口失败时按「没认出」处理，照常提醒，不因为一次异常把提醒吞掉。

**二、提醒正文末尾补一行语言锚**

12-26 实测：她收到 63.2% 那条提醒后，第一句是 `We have a new 63.2% reminder...`——英文思考。
0.2.19 的中文锚只挂在裁剪替身消息上，提醒这条路径没有。现在提醒正文最后一行拼
`settings.languageAnchor`（默认「思考和回答一律用中文。」，写空串可关）。

**没变的**：阈值（0.70）、目标（0.20）、提醒线（0.62）、冷却（30 分钟）、折叠参数都不动。

**测试**：`test/memo.test.mjs` 新增一条——旧备忘在提醒前不算做过、提醒后新写的备忘能挡住、
回落后再涨回来能重新提醒。`npm test` 92 通过。

---
# 0.2.21 攒够再折，轨迹写本地时间

基线是 0.2.20。

**一、`foldBatchMin`（默认 8）**：提醒候选不足 8 条就不折，攒满一次折掉。

起因是 12-21 的真实账单——缓存按前缀逐 token 匹配，折一条就改一次前缀，从那条往后全要重新预填。
每轮 `step1` 的 `inputTokens`：

```
turn147 step1  in=115,047   ← 48 条那批刚折完
turn148 step1  in= 39,571
turn149 step1  in= 19,433
turn150 step1  in= 15,622
```

状态栏显示 99% 是因为它取一轮里最后一步（step8: `cacheRead 301,824 / in 228`），
前面的首填看不见。攒 8 条一折，同样的活从「每轮付一次」变成「每八轮付一次」。

**二、轨迹加本地时间**：`trace()` 现在同时写 `at`（UTC，带 Z）和 `local`
（`2026-12-21 23:46:14 +08:00`）。0.2.20 之前只看 `at`，把晚上 22:30 的折叠读成了下午 14:30。

**三、`fold-reminder` 轨迹加 `batchMin`**，便于确认门槛生效。

单测：不足 8 条返回 `skipped: 'batch'` 且一条不动；攒满 8 条一次折 8 条。
`foldBatchMin: 0` 可退回旧行为（每条都折）。

代码改动需重启才生效。

# 0.2.20 折叠宿主的英文系统提醒

基线是 0.2.19。

这个会话里 `<system-reminder>` 攒了 **116 条、176,837 个拉丁字母**（占窗口约 17%），
是英文体量最大的单一来源。它们在 surface 里是普通的 `user/message`，一直没人动。

这一版每个 `turn/end` 扫一遍 surface：

- 只认「整条消息只有 `system-reminder` 块、剥完不剩内容」的条目（≥160 字符）；
- 就地替换成一句存根 `[系统提醒已折叠｜原文在会话日志里]`，不动顺序、不动角色；
- 最近 `foldKeepRecent`（默认 8）条原样保留——当轮的记忆提醒还有用；
- 每轮最多折 `foldMaxPerTurn`（默认 24）条，分批清完，不做一次性大改；
- 压力低于 `foldMinRatio`（默认 0.25）不折，新会话不折腾；
- 带真人文字的混排消息一律不算（单测钉住）。

配置：`foldReminders`（默认 true）、`foldKeepRecent`、`foldMaxPerTurn`。
轨迹：`fold-reminder`（folded / chars / kept / ratio）、`fold-reminder-error`。
`apply` 行新增 `foldReminders` / `foldKeepRecent`，用来确认加载的是这版代码。

注意：折叠后窗口里会多出若干条一句长的存根消息，条数不变、字符数大降；
它不影响备忘识别（只认 assistant），也不影响工具调用配平（user 不参与配平）。

# 0.2.19 语言锚挪到最后一行，摘要不再吐英文

基线是 0.2.18。

12-21 真机排查「裁完还在用英文想事情」，拆出三条互相叠加的原因：

1. **模型摘要其实没跑成**。`cut-20261219-004733-181d62` 里记着
   `summaryMeta: { source: "rule", fallback: "模型返回空摘要", ms: 8088 }`——
   模型 8 秒就结束、一个 `text-delta` 都没吐。`SUMMARY_MAX_TOKENS` 当时是 2000，
   思考型路由很容易把预算吃在思考上，正文没轮到。
   现在 4096；空摘要的失败原因里带上 `finish`（`max_tokens` / `error` / …），
   并在 `runtime.log` 补一条 `summary` 轨迹（成功/失败、provider、model、耗时、字数）。
   提示词开头加输出规则：只输出摘要正文、用中文写、不输出思考过程、不用 JSON/代码块包。
2. **规则摘要把英文抄进了正文**。兜底摘要开头就是
   `<system-reminder> The following workspace instructions are relevant…`，
   整份 1372 字里汉字 419、拉丁 536。这一版只改了提示词；规则摘要的净化
   （剥 `<system-reminder>`、丢汉字占比过低的片段）留到下一版做，因为它动的是兜底内容。
3. **语言锚位置太靠前**。窗口里拉丁 286,485 / 汉字 315,511（0.91:1），
   其中 176,837 个拉丁字母来自 116 条宿主 `<system-reminder>`；
   而语言锚原来在替身消息第三行，离下一轮太远。

这一版的改法：

- 新增配置 `languageAnchor`（默认「思考和回答一律用中文。」），固定拼在替身消息**最后一行**；
  `languageHint` 保留在开头，只放动作指令（裁完重读 HANDOFF / 说话.md / AGENTS.md）。
- 配置里 `languageHint` 的语言那半句已拆走，不再重复。
- `apply` 轨迹新增 `languageAnchorChars`——和 `memoMinChars` 一样，用来确认跑的是新代码。
- 单测：语言锚必须是最后一行且只出现一次；摘要提示词必须含「只输出摘要正文」「用中文写」。

代码改动需重启 dsh 才生效（不热加载代码）。

# 0.2.18 备忘标记不再要求顶格写

基线是 0.2.17。0.2.16 收紧成「行首」之后，识别是准了，但也脆——真机上很常见的三种写法都会漏：

```
**【留存备忘】**      ← 粗体
1. 【留存备忘】        ← 有序列表
> 【留存备忘】         ← 引用
```

漏掉的后果不是报错，而是静默退回「只留摘要」：窗口里没有她的原话，只剩模型转述。

这一版把匹配放宽到「行首 + 允许的修饰」：

- 标记前允许空白、`-`/`*`/`>`/`#`、`1.`/`1、`、`**`/`__`；
- 标记后允许 `**`/`__` 和冒号；
- 认同义标记：`【留存備忘】`、`【备忘】`、`【备忘录】`、`[留存备忘]`、`[备忘]`、`留存备忘`；
- 正文短于 `memoMinChars`（默认 8）的不算候选——`【留存备忘】见上。` 这类引用会被滤掉；
- 仍然只认 `role === 'assistant'` 的消息，工具结果里的字面量照旧不认。

轨迹里新增两条，用来观察她实际怎么写：

```json
{"ev":"memo-found","turn":112,"pos":214,"chars":541,"head":"【留存备忘】","loose":false}
{"ev":"memo-missing"}
```

`loose: true` 就说明她换了写法（靠别名认出来的），可以据此决定要不要把提醒文案也一起改。

用真机数据验过：`session-f49ceae1` 第 112 轮那份备忘（`seq 6079`）能认出来，正文 541 字、`loose: false`。
测试 85 条通过（新增两组：五种写法都要认、句子中间引用与空壳都不认）。
# 0.2.17 只裁到 43% 的账，写进轨迹里

基线是 0.2.16。0.2.16 修了 `findMemo` 认错人，但「为什么只裁了 43%」当时只能靠反推。
这一版把两条规划的实际数字直接落进 `runtime.log`：

```json
{"ev":"auto-trim-plan","memoPos":<当前位置>,"memoTurn":<认到的轮次>,"wantEst":527426,"narrowIdx":<窄规划终点>,"narrowReleased":282456,"wideIdx":<放开终点>,"wideReleased":<放开的释放量>}
```

含义：要释放 527,426，停在她那段（备忘位置）前面只能放多少、放开限制又能放多少，一眼能看出来差距是断点造成的还是判据造成的。

顺带核实的事实（用 `cut-20261219-004733-181d62.json` 的 553 条反算）：

- `tokens` 合计 = 282,456，与状态行完全一致，说明估算口径 `scale ≈ 1.000`，不存在「估得便宜导致凑不够目标」那个老问题；
- 553 条里最长的「未闭合工具调用段」只有 11,036 tokens，边界（`endBalanced`）是密的——**断点不是瓶颈**；
- 真凶是 `findMemo` 停在了第 94/95 轮那条工具结果前面，窄规划只放 282,456；而放行判据是「≥ 目标的一半」（263,713）就收手，于是 43% 就停了。

`findMemo` 修好后 `stopAt` 会落到第 112 轮真备忘（`seq 6079`）前面，中间那段足够放到上限，一刀就能到目标附近。
# 0.2.16 memoGuard 认错了人：工具结果里的标记字面量被当成她的备忘

基线是 0.2.15。2026-12-19 00:47 那次自动裁剪（`cut-20261219-004733-181d62`，553 条 / 282,456 tokens）落地后，
替身消息的 `intent` 写着「她自己写的备忘录（第 117 轮）原样留在窗口里」——这句是错的。

`runtime.log` 里那轮她读了一次轨迹文件，工具结果里出现了：

```
{"ev":"apply","memoMarker":"【留存备忘】","memoGuard":true}
```

旧 `findMemo()` 只要文本里 `includes(head)` 就算命中，于是：

1. 命中的是 `seq 6184 tool/result`，不是她的消息；
2. `stopAt` 停在那条工具结果前面——**她真正写的备忘（第 112 轮，`seq 6079`，758 字）反而被裁出 surface**；
3. 回执文案还宣称保住了，排障时极易被误导。

修法（`index.js`）：

- 只认 `role === 'assistant'` 的条目，工具/用户消息一律跳过；
- 标记必须在行首（前面只允许空白），`他说【留存备忘】这词` 不算；同一段里出现多次取最后一个；
- 正文仍按 `【/留存备忘】` 收尾截断，取不到就在消息末尾收。

测试：新增「工具结果里的标记字面量不算备忘，行中间的也不算」；`npm test` 83 通过。

已知影响：这次真机裁剪已经把她那份旧备忘裁走了（原文在对应 shadow `.json` / `.md` 里），
当前窗口没有属于她的备忘，需要她下一次进 65%–70% 带时补写一份，或就地写一份新的。
# 0.2.15 prompt 真投递跑通：要传 signal，要有 requestId，被拒要回落

基线是 0.2.14。0.2.14 是第一次在真机上跑 prompt，`runtime.log` 抓到的原话：

```
{"ev":"turn-end","seq":6140,"ratio":0.6851,...}
{"ev":"remind","via":"prompt","ratio":0.6851,"percent":"68.5"}
{"ev":"remind-prompt-error","error":"Cannot read properties of undefined (reading 'throwIfAborted')"}
```

对着宿主源码（`packages/api/session-controller/src/index.ts`）核出来的三点：

- `prompt(request, signal)` 第一行就是 `signal.throwIfAborted()`，**不传 signal 直接 TypeError**。
  现在传一个自己持有的 `new AbortController().signal`（不会 abort，只是占位）。
- `SessionPromptRequest` 的字段是 `{ requestId, sessionId, mode: 'queue' | 'steer', content, clientTimeZone? }`，
  之前漏了 `requestId`。补上（`randomUUID()`）。
- prompt 被拒不能算「提醒发过了」：之前先写了 30 分钟冷却，一失败就整整半小时不再提。
  现在失败时立刻退回 `append`（`via: 'append-fallback'`），append 也失败才删冷却、下一轮重试。
- `apply-controller` 那条轨迹删掉——apply 那一刻控制器可能还没注册（实测 `canPrompt:false`，
  到轮末又能取到），会误导；改成每轮 `turn-end` 里带 `canPrompt`。
- 测试：prompt 路径补断言（`requestId`、`signal.throwIfAborted` 可调用），
  新增「异步被拒退回 append」。**82 条全过。**

---

# 0.2.14 补上 remindAsPrompt 开关和四条投递测试

基线是 0.2.13。

- `autoTrimSettings()` 现在真的解析 `remindAsPrompt`（默认 `true`）；之前代码里读它、
  但设置对象不带这个键，写 `remindAsPrompt: false` 是无效的——测试抓到了这个漏。
- 新增 4 条测试：prompt 路径（`via: 'prompt'`、不带 `append`、带 `mode: 'queue'`）、
  子会话退回 append、prompt 抛错退回 append、`remindAsPrompt: false` 强制 append。
  **全量 81 条通过。**
- README：可改项加 `remindAsPrompt`；限制里写清「段带 5 个百分点」「prompt 会开一轮」
  「排障看 runtime.log」。

---

# 0.2.13 控制器改成懒取，不写进 inject

基线是 0.2.12。0.2.12 把 `sessionController` 加进了 `inject`——那是**硬依赖**：
服务一旦不在（宿主换版本、profile 少了插件），apply 就一直等，整个插件不加载，
`context_inspect` 这些工具也一起消失，比没有提醒严重得多。

- `inject` 退回 `['tools', 'tokenMeter', 'sessions']`。
- 新增 `resolveSessionController(ctx)`：每轮【懒取】——先 `ctx.get('sessionController')`
  （Cordis 的可选取服务写法，bili-whale 取 connection 也这么写），
  再退回 `ctx.sessionController` 属性访问，都取不到就返回 null，提醒退回 append。
- 为什么不能「复制一份」：controller 是宿主进程里的活对象（`create` / `prompt`
  绑着宿主的会话表与审批上下文），拷代码拷不出状态；能复制的只有 bili-whale 那层
  排队/人设前缀的壳，而我们要的只是它的 `prompt` 调用方式。
- `apply-controller` 那条轨迹继续记，取不到时 `canPrompt: false`，一眼可见。
- **77 条测试仍全过**。

---

# 0.2.12 提醒改成「真的推一条进去」：她当场就开工，不用等下一轮

基线是 0.2.11。0.2.11 修好了重入，但提醒是 append 进 surface 的，
本质是「下一轮开头才读到」——65% 叫、70% 就裁，中间只剩几个点，来不及做完五件事。

- 投递改走 `sessionController.prompt({ sessionId, mode: 'queue', content: [...] })`，
  和 bili-whale 的定时投递同一条路：这条提醒会作为一个**真的用户消息**进会话，
  她自己就开一轮来做那五件事，做完才轮到下一句闲聊。
- `inject` 加 `sessionController`；apply 时记一条 `apply-controller`，能看出这条路通不通。
- 只对**根会话**这么做（`session.header.parentSession` 为空）；
  子会话/协作会话照旧 append，不替它们开轮。
- prompt 抛错或取不到 controller 时退回 append，行为不比 0.2.11 差；
  轨迹里 `remind` 那条多了 `via: 'prompt' | 'append'`，还有 `remind-prompt-error`。
- 提醒文案没改：末尾仍是「这不是新的用户指令，是插件按阈值自动提醒」。
- **77 条测试仍全过**（单测不传 controller，走 append 分支，和以前一致）。

---

# 0.2.11 提醒终于发得出去：不能在 turn/end 发布途中 append

基线是 0.2.10。轨迹一次就把根因抓出来了：

```
{"ev":"turn-end","seq":6105,"ratio":0.6781,...}
{"ev":"remind-error","ratio":0.6781,"error":"session append cannot reenter while another append is being published"}
```

- 0.2.6 起 `maybeRemind()` 是在 `session/event` 回调里**同步**调 `session.append()`，
  而此刻 `turn/end` 自己还在发布中，dsh-session 的重入守卫直接拒绝：
  `cannot reenter while another append is being published`。异常被 `try` 吞掉，
  只在 UI 日志里留一行 warn，所以外面看就是「一条提醒都没有」。
- 修法：提醒和裁剪都挪进同一个 `setImmediate()`——等这一轮事件发布结束再 append。
  自动裁剪本来就是这么做的，所以只有提醒这条路是坏的。
- 顺序不变：同一轮里先判断提醒（只在 `[remindAt, threshold)` 段带发），再判断裁剪。
- 轨迹继续留着，`remind` / `remind-error` / `remind-skip` 一眼能看出这次发没发、为什么。
- 单测直接调 `apply()`（假 session）的调用不再写进真机 `runtime.log`；日志超 4MB 轮转 `.1`。
- **77 条测试仍全过**（单测里的假 session 没有重入守卫，所以这个 bug 单测抓不到）。

---

# 0.2.10 运行时轨迹：提醒到底发没发，不再靠猜

基线是 0.2.9。现象：会话已经到 67%（过了 65% 提醒线、没到 70% 触发线），
会话里却一条提醒都没有，而宿主日志只进 UI、不落盘，没法定位。

- 新增 `trace()`：apply 时打开 `~/.dsh/context-compactor/runtime.log`，之后追加 JSONL。
  - `apply`：这次加载的版本号、enabled / threshold / target / remindAt / 冷却 /
    remindText 字数 / keepHead / memoGuard / memoMarker / takeover。
  - `turn-end`：每一轮的 ratio、pressureTokens、contextWindow（或读不到时的错误）。
  - `remind-skip`：为什么没发（below / past-threshold / cooldown / no-pressure）；
    `remind` / `remind-error` / `remind-throw`：发了、append 失败、回调里抛了。
  - `auto-trim-candidate`：压力过触发线、进入自动裁剪判定。
- 单测不经过 apply，`tracePath` 为 null，不写任何文件；**77 条仍全过**。
- 行为没改：提醒条件、裁剪口径、备忘保护都和 0.2.9 一样，只是把判断过程记下来。

---

# 0.2.9 裁完留下她自己写的那段：开场导入 + 她的备忘录

基线是 0.2.8。本人要的不是「摘要写得像她」，而是**裁完窗口里能看到她自己写的字**——
会话（她按 65% 提醒写【留存备忘】）和插件（认出标记、不让它被裁）两头配合。

- `findMemo(inventory, marker)`：从后往前找最近一份 `【留存备忘】…【/留存备忘】`，
  只取正文，标记本身不算内容；没写收尾就取到那条消息末尾。
- 选点两段式（`maybeAutoTrim`）：
  1. 先带 `stopAt` 只裁到备忘录前面，让那条消息原样留在 surface 里（首选）；
  2. 释放量不到目标一半（她那段太靠前，停不下来）时放开限制，裁过它——
     但 `performTrim` 把正文**原样**搬进替身消息，放在摘要前面，并写明「原文出自她自己，不是摘要」。
- 不再单独依赖模型：没备忘录时才只有摘要，有备忘录时先读她的字，再读摘要。
- `autoTrimKeepHead`（已有）配合 `memoGuard`：开场导入留着，摘要只负责中段。
- 配置：`memoGuard`（默认 true）、`memoMarker`（默认 `【留存备忘】`）；
  提醒文案第⑤件与 `REMIND_TEXT_DEFAULT` 都加了一句：用标记包起来。
- shadow 里记 `memo: { turn, chars, carried }`，事后能查这段是留下来的还是搬过来的。
- 测试：新增 `test/memo.test.mjs` 3 条（认标记 / 停在它前面 / 裁过它时整段搬），全量 **77 条通过**。
- 所有保留项都能自己改：`autoTrimKeepHead`（留几条开场）、`memoMarker` / `memoGuard`（认不认她的备忘）、`autoTrimTargetRatio`（压到几成）、`remindAt` / `remindText`（提醒线和文案）全在 `cordis.patch.yml` 里，见 README「想改的地方」。

---

# 0.2.8 摘要改成聊天向：关系、情绪、喜好、约定、原话

基线是 0.2.7。本人说明：**这套是聊天、娱乐用的，基本没有工作**——按工作汇报写摘要，
等于把最该留的东西丢了。

- 摘要提示词分两套：`SUMMARY_PROMPT_CHAT`（默认）与 `SUMMARY_PROMPT_WORK`。
  - chat 六段：关系与称呼 / 情绪与状态（要写清他哪句话让她高兴或难受）/ 她在意什么（喜好、讨厌、
    说话方式、称呼、边界）/ 约定与承诺 / 聊到哪儿 / 原话（抄 5 句左右，原样不改写）；
    要求第一人称、像给醒来的自己留字条、不写工作进度和代码路径。
  - work 保持原来的六段（任务目标 / 约束 / 已完成 / 进度 / 未完成 / 文件），代码会话用。
- 规则兜底同样分叉：`buildDigest(..., style)`，chat 走 `buildDigestChat()`
  （这段从哪开始 / 他说过的要紧话 / 我说过的 / 聊到哪儿 / 原话 / 顺手提到的文件），
  work 走原来的 `buildDigestWork()`。
- 配置：`summaryStyle: "chat" | "work"`（默认 chat）；`summaryPrompt` 非空时整段替换提示词。
- 测试：新增 3 条（chat 提示词、chat 规则兜底、work 切换），全量 **74 条通过**。

---

# 0.2.7 目标回到 20%：口径修好了，20% 就是 20%

基线是 0.2.6。本人拍板：**20% 就够**，12-15 那次只剩 3% 是口径 bug 的「意外」，不是这条线的问题。

- `AUTO_TARGET_DEFAULT` 0.35 → **0.20**（0.2.4/0.2.5 的 0.35 只是事故后的临时回调）。
- 口径换算（0.2.5）保留：选点前按 `scale = 真实压力 / Σ 节点估算` 折算，20% 不再变成 3%。
- 测试：默认目标断言回 0.20，端到端回到「裁 6 条」；口径换算那条按 70% 压力重算（17 条里裁 13 条、剩 5 条）。
  全量 **71 条通过**。

---

# 0.2.6 阈值提醒：65% 就在会话里喊「做五件事」

基线是 0.2.5。起因：原来靠外部 `D:\肥鱼\_tools\上下文哨兵.mjs --check` 定时跑，
人一忙就忘，常常是到 70% 被裁完才发现备忘录没写。

- 新增 `maybeRemind()`：`turn/end` 后读同一个 `contextPressure()`，压力进
  `[remindAt, threshold)`（默认 0.65–0.70）就往会话追加一条 user 角色提醒，
  `source: { kind: 'plugin:dsh-context-compactor', reminder: true }`。
- 提醒只在这段带里发：低于 `remindAt` 不发（还宽裕）、到 `threshold` 交给裁剪、
  30 分钟冷却（`remindCooldownMs`）、最后一条已是提醒时不叠加；压力回落到线下会清状态，
  下次过线重新提醒。
- `remindText` 可配，支持 `{{percent}}` / `{{threshold}}` 占位；默认文案只讲
  「写一份概要式备忘录」，具体五件事写在本机 `cordis.patch.yml`。
- `isDigestOrPointer` 增加 `[上下文提醒 ·`，避免替身消息的「开头是「」指到提醒上。
- 启动日志多一行提醒线；测试新增 4 条（带内触发/带外不发/文案占位/0 关闭），
  全量 **71 条通过**。

---

# 0.2.5 口径换算：目标 35% 真的停在 35%

基线是 0.2.4。0.2.4 只加了防超调，没解决根因：**两套 token 口径混用**。

2026-12-15 夜间那次自动裁剪的账：

- 触发时真实 prompt = `input 270 + cacheRead 741,120` = 741,390（窗口 1,048,576，70.7%）。
- 目标 20% 要释放 532,094；单次上限 60% = 629,146，不是限制项。
- 但 `planAutoTrim` 累加的是 `items[i].tokens`（节点估算），1225 条整段只估出 374,231。
- 账面 374,231 < 532,094「还差 158k」→ 一直走到最后一个可裁断点 → 历史全没，还记「未达目标」。
- 实际：下一轮真实 prompt 70,310（6.7%）。真实少了 671k，账面只记 374k，低估约 1.9 倍。

改法：

- `maybeAutoTrim` 选点前算 `scale = pressure.totalTokens / Σ items.tokens`（本例 ≈1.9），
  把 `wantTokens`、`capTokens` 折算成估算口径再交给 `planAutoTrim`；选完用 `rescalePlan`
  换算回真实口径，状态行、日志、`context_inspect` 里的释放量/目标/上限都按真实口径说。
- 状态行改成「约 X tokens（估算口径 Y）」：X 和压力变化对得上，Y 和 shadow 存档对得上。
- 防超调（0.2.4）保留：选点仍然不会一次超目标 1.3 倍。
- **摘要看得到裁完之后**：摘要输入末尾附「裁完仍留在窗口里」的最后 12 条
  （`summaryTailItems`，每条最多 600 字符，0 关闭）——摘要要判断什么重要，得知道后面还要接着干什么。
  仍然是同一个 provider/model 的一次独立请求，不是整窗 70 万 token 硬塞（48k 字符预算装不下、也太贵）。
- **语言锚**：`languageHint` 配置项，非空时写进替身消息正文。裁完只剩摘要时，
  唯一成段的强势文本是英文 system prompt，思考语言会跟着切英文；一句「继续用中文思考和回复」
  让新窗口的第一段中文是它。默认空——插件不规定会话用哪种语言。
- 测试：新增 `test/calibration.test.mjs` 4 条（口径换算不整段清空、语言锚、尾部上下文、可关），
  全量 **67 条通过**。

---

# 0.2.4 默认目标回到 35% + 防超调

基线是 0.2.3。起因：2026-12-15 夜间自动裁剪一次裁掉第 2–1226 条（1225 条、约 374,231 tokens），
豆包提醒裁得有点狠，可能让模型「明显变傻」。

- `AUTO_TARGET_DEFAULT` 0.20 → **0.35**：触发线仍是 0.70，一次要释放 35 个点；先按 0.35 试一轮，觉得行再降。
- `planAutoTrim` 加防超调：按 `targetTokens` 找断点时，如果某个平衡断点要释放超过目标量的
  1.3 倍（`AUTO_OVERSHOOT_FACTOR`），就退回上一个平衡断点，返回 `overshoot: true`、
  `reached: false`、`skippedReleased`；没有更早的断点可退时才裁这一个节点，仍标 `overshoot`。
  老口径调用点（没传 `targetTokens`）行为不变。
- `maybeAutoTrim` 状态行相应加「防超调：下一个断点要释放 X，超过目标 Y 的 1.3 倍，退回上一个断点只释放 Z，未达目标」。
- 测试：默认目标断言改为 0.35；端到端从裁 6 条改为 5 条；新增 3 条防超调测试。

---
# 0.2.3 rc.1 下模型摘要真正拿得到 llm

基线是 tag `v0.2.2`（`d0875b2`）。

dsh 0.3.0-rc.1 的 ctx 代理对未在 `inject` 里声明的属性会抛
`cannot get property "llm" without inject`。0.2.2 里写的是：

```js
llm = ctx?.llm ?? ctx?.get?.('llm') ?? null;
```

左边 `ctx.llm` 一抛，`??` 右边不会执行，整个 try 直接落到 `llm = null`；
于是模型摘要一直报「宿主没有 llm 服务」，静默退回规则摘要。0.2.2 启动能起来，但摘要
其实没走模型。

改法：

- 新增 `resolveLlm(ctx)`：先走不需要 inject 的 `ctx.get('llm')`，取不到再退回
  `ctx.llm`（老宿主/测试 mock）；两边都失败才返回 null。
- `pickSummaryTarget` 改成接收已解析的 `llmService`，不再二次访问 `ctx.llm`。
- 新增 1 条回归测试：Proxy ctx 让 `.llm` 抛错、`.get('llm')` 可用，断言
  `summarySource === 'model'`。**60 条测试全过**。

失败兜底没变：拿不到 llm、模型报错、超时、空文本仍然退回 `buildDigest()`，裁剪照常。

---

# 0.2.2 dsh 0.3.0-rc.1 下 gate 服务没 provide 的真因

基线是 tag `v0.2.1`（`0ff3aac`）。

**症状**：dsh 升到 0.3.0-rc.1 后，桌面端新建会话直接不可用 —— `agent-preset/not-found: Unknown agent preset: standard`。四个内置 preset 全部 pending（`waiting for service: contextCompactorGate`），注册表 definitions 为空。

**真因不是「插件没激活」**。`rewrite.jsonl` 每次启动仍写 4 条 `changed:1` 回执，`apply()` 一直在跑，`internal/config` 钩子也一直在改树。真正的炸点在 `provideGateService()`：

```js
for (const target of [ctx, ctx?.reflect, ctx?.root]) { ... }
```

这个数组字面量会去读 `ctx.root`，而 rc.1 的 ctx 代理对「未在 `inject` 里声明」的属性直接抛 `cannot get property "root" without inject`。异常发生在 `for` 之前，于是每次 attempt 在第一步就炸掉，50/250/1000ms 三次重试全失败，gate 永远不提供 —— preset 等不到它，profile 就起不来。

**改法**（`index.js` 的 `provideGateService`）：

- 候选列表改成按需构造：先 `ctx`，再 `ctx.reflect`，两处各自 try 包裹，**不再碰 `ctx.root`**；
- 每条通路的 `provide` 调用单独 catch，一条失败继续试下一条；
- 失败仍走原有的重试与降级，绝不往外抛。

**`cordis.patch.yml` 仍然不给 preset 挂 `inject`**。理由已写进文件注释：`internal/config` 是全局钩子，在每条 entry 实例化之前触发并返回改写后的配置树，顺序本来就成立，屏障只是额外加固；而硬屏障一旦 provide 失败就是整机不可用，收益不抵风险。注释里保留了恢复步骤 —— 现在恢复也不会再卡住（下面验过）。

**测试**：新增 2 条 —— 用 `.root` 会抛的 Proxy ctx 复现 rc.1 那种上下文，断言仍能 provide、`state.gate=true`；再断言 provide 不可用时只降级、不抛。**59 条全过**。

**验证**：

- 本地 `ccdiag2`（desktop 同构，去掉 `@deepseek-ai/dsh-desktop-host`）：带 gate `inject` 覆盖启动 → 5 个 preset 全部激活，无 pending 告警、无 `startup failed`；不带 gate 覆盖 → 同样干净启动。
- 桌面运行时那份是 `node_modules` 里的**目录拷贝**（不是 link），改插件源目录不会自动生效：需重跑 `dsh plugin --profile desktop install`，或在 app 关闭时覆盖 `node_modules\dsh-context-compactor\`。

---
# 0.2.1 默认目标 20%

基线是 tag `v0.2.0`（`c821939`）。

- `AUTO_TARGET_DEFAULT` 0.35 → **0.20**：触发线仍是 70%，一次要释放 50 个点，单次上限 0.60 仍够用。
- 测试期望同步改：默认目标、夹取基准、端到端从裁 5 条变成裁 6 条，57 条全过。
- 摘要链路不变：模型优先，失败/超时/空文本退回规则六段。

---

# 0.2.0 摘要交给模型，规则摘要兜底

基线是 tag `v0.1.9`（`0893bc2`）。

测试：原有 55 条 + 新增 2 条（模型失败、模型超时），共 **57 条全过**。

```
node --test test/core.test.mjs test/eng-debt.test.mjs test/target-pressure.test.mjs   # 57 pass
```

## 1. 摘要改由模型生成

`performTrim` 在裁剪之前先调一次模型，把被裁那段压成交接条。用的是宿主现成的 `ctx.llm.stream()`（`@deepseek-ai/dsh-llm`），没有新增依赖。

- **模型选择**：显式 `summaryProvider` + `summaryModel` > 会话当前路由（`session.requestHeader().config`）> provider 列表里第一个带 flash/mini/lite/small/nano 的模型 > 第一个可用模型。默认走会话同款路由，摘要是低频操作，质量够用就行。
  - 补记（2026-12-11 晚）：真实 `llm.listProviders()` 只返回 `id` / `name`，没有 `models`，所以「同 provider 挑便宜型号」只在 provider 元数据带 `models` 时生效；桌面默认实际走会话当前路由。要指定就配 `summaryProvider` + `summaryModel`。
- **必须 await**：整个调用是异步的，不会同步卡事件循环。
- **超时 60 秒**：`AbortController` 让适配器停下，同时用 `Promise.race` 兜住不认 signal 的适配器。
- **失败一定兜底**：没有 llm 服务、找不到 provider/model、抛错、超时、返回空文本，全部退回 `buildDigest()`。摘要失败绝不等于不裁——压力该降还得降。选模型/取服务这些前置步骤的异常也被包住；`performTrim` 外层再兜一层，摘要路径任何意外都只降级、不阻断裁剪。
- **token 记日志**：`[context-compactor] 摘要：模型 provider/model，1234ms，token in 18400 / out 460`；兜底时打 warn，带原因和耗时。
- **并发保护**：模型调用期间用户可能又发消息，那样 seq 区间已经对不上。摘要返回后会重新核对 surface 节点数，变了就抛错放弃这一轮，会话一字不动。

prompt 就是需求里那版：六件事、陈述句、保留数字/路径/命令/版本号、不收寒暄、写成交接条、2000 字以内。输入超过 48,000 字符时头 60% / 尾 40% 各留一段，中间标省略。

## 2. 替身消息正文 = 这份摘要

```
[上下文裁剪 · cut-xxx]
已裁掉第 A–B 条，共 N 条、约 T tokens。原文在 shadow。
裁这段时我在追：自动：压力 78.6%；开头是「…」

<模型写的摘要>

原文存档：…
这不是新的用户指令。…
```

shadow 的 `.md` 用同一份字符串，标题改成 `## 摘要（与替身消息一致）`，下面多两行：`- 来源：模型 provider/model，1234ms`（或「规则兜底（模型失败：…）」）、`- token：in … / out …`。`context_trim` 的返回摘要行也带来源和耗时。

## 3. 默认值：目标 0.35，上限保持 0.60

`AUTO_TARGET_DEFAULT` 0.25 → **0.35**（0.25 太激，摘要一旦写漏就接不上）；`AUTO_RELEASE_CAP_DEFAULT` 保持 **0.60**，从 70% 压到 35% 要释放 35 个点，够用。新增 `autoTrimSummary`（默认 true）、`summaryProvider`、`summaryModel`、`summaryTimeoutMs`（默认 60000）。

## 4. 验收

模拟宿主（窗口 260000、压力 78.6%、目标 0.35）跑了三条路径：

| 场景 | 裁掉 | token | 摘要来源 | 摘要耗时 | 结果 |
|---|---|---|---|---|---|
| 模型正常 | 22 条 | 204,400 → 87,900（33.8%） | model / mock-flash | 0ms（mock） | 替身正文是模型写的交接条，md 同源 |
| 模型报错（401） | 22 条 | 同上 | rule | 0ms | 退回规则六段，裁剪照常，日志有 warn |
| 模型挂起（超时设 500ms） | 22 条 | 同上 | rule | 510ms | 超时返回，规则摘要兜底，未等满 60 秒 |

0.35 落在 33.8% 是节点粒度的正常偏差。

> 没能在真实会话里跑一次模型摘要：`dsh --profile compact-test headless` 仍然返回 `ACCOUNT_SIGN_IN_REQUIRED`，登录后才能验证真机调用。现在验证到的是「真实 `performTrim` 路径 + mock `ctx.llm`」，chunk 消费（`text-delta` / `usage` / `finish`）与官方 `BlockAssembler` 用的是同一套协议。

---

# 0.1.9 默认压到 25% + 六段规则摘要

基线是 tag `v0.1.8`（`d923a4d`）。

测试：原有 52 条 + 新增 3 条，共 **55 条全过**。

```
node --test test/core.test.mjs test/eng-debt.test.mjs test/target-pressure.test.mjs   # 55 pass
```

## 1. 默认目标 0.60 → 0.25，单次上限 0.40 → 0.60

0.60 的问题是压完还剩六成，等于没怎么压。目标改成 0.25 之后，从触发线 0.70 要释放 45 个点，原来的 0.40 上限会把目标截断，于是每次都记「未达目标（上限截断）」。上限一起抬到 0.60。

`AUTO_TARGET_DEFAULT = 0.25`、`AUTO_RELEASE_CAP_DEFAULT = 0.60`。目标线仍会被夹到 `threshold − 0.05`，所以 `autoTrimThreshold` 低于 0.30 时目标不是 0.25：threshold 0.20 → 目标 0.15，并标 `targetClamped`。

代价写在 README：0.25 一次裁掉一半以上，剩下全靠摘要接上。保守用法是先写 `autoTrimTargetRatio: 0.35`。

## 2. 替身消息从「指针」改成「指针 + 六段摘要」

原来只写「已裁掉 N 条，原文在 shadow」，被裁掉的任务目标、约束、进度全丢。现在正文是：

```
[上下文裁剪 · cut-xxx]
已裁掉第 A–B 条，共 N 条、约 T tokens。原文在 shadow。
裁这段时我在追：自动：压力 X%…

## 任务目标
## 用户的关键要求/约束
## 已完成
## 当前进度
## 未完成
## 涉及文件
```

`buildDigest` 重写为六段，空段落写「（未记录）」，整体截到 `DIGEST_MAX_CHARS = 3000`（原 1200）。规则：

- 任务目标：整个 surface 最早一条非替身用户消息，取前三句，≤300 字；
- 约束：被裁用户消息里含「不要 / 别 / 必须 / 只能 / 必须 / 注意：」等标记的句子，≤6 条 × 120 字；
- 已完成：assistant 含「已… / 通过 / 验证 / 跑通」等标记的句子（≤6 条 × 140 字）+ 工具调用分布；
- 当前进度：被裁区间最后一条用户诉求（≤160 字）+ 最后一个助手动作（≤160 字）；
- 未完成：含 TODO / 还没 / 下一步 / 还剩 的句子，≤4 条 × 120 字；
- 涉及文件：按出现次数取前 10。

仍然是纯规则、同步执行，不调 LLM（裁剪在同步路径上，调模型会阻塞事件循环，输出也不可复现）。

几个刻意的取舍：

- 不整段抄原话：按句切、限句数、限字数，剥掉「帮我 / 麻烦 / 先 / 然后」这类开场白；
- 任务目标自己的句子不在约束段复读（目标里常带「要求 / 约束」字样，否则约束段会变成复读机）；如果目标本身就是唯一一句约束，则保留，不硬剔；
- 摘要里不会出现 `This is an automatically generated checkpoint` 之类字样，避免被误认成官方压缩摘要。

## 3. shadow 的 `.md` 也写摘要（0.1.8 的缺口）

0.1.8 的 `.md` 只有条目原文，没有 `entry.summary`，于是替身消息和存档对不上。现在 `renderShadowMarkdown` 在头部备份说明之后插入：

```
## 摘要（规则生成，与替身消息一致）
```

内容是同一份 `summary` 字符串，逐字一致，不重新生成。

## 4. 验收

用 `apply()` + 模拟宿主（`measure` / `contextPressure` 按节点给 token，窗口 260000，压力 78.6%）跑了两档：

| 目标 | 裁掉 | token | 压力 | 六段（替身 / md） |
|---|---|---|---|---|
| 0.35 | 22 条 | 204,400 → 87,900 | 78.6% → 33.8% | 六段齐全，md 同源 |
| 0.25 | 27 条 | 204,400 → 63,900 | 78.6% → 24.6% | 六段齐全，md 同源 |

0.35 落在 33.8% 而不是 35.0%，是节点粒度的正常偏差（不能把一条消息切一半）。`dsh --profile compact-test --dump-config` 能正常装配 0.1.9。

> 小窗口要注意：3000 字符摘要约 750 tokens。窗口 8k 时目标 25% 只有 2000 tokens，摘要本身会占掉一大块，「压到 25%」在小窗口上会失真；20 万级窗口没有这个问题。

决定不把摘要 token 从 `wantTokens` 里预扣：预扣等于为了让最终数字好看再多裁一截内容，小窗口上更伤。摘要会计入裁剪后的实际压力，小窗口的目标只是近似值。

---

# 0.1.8 上限口径与 overCap 策略

基线是 tag `v0.1.7`（`f1901d9`）。

测试：原有 48 条 + 新增 4 条，共 **52 条全过**。

```
node --test test/core.test.mjs test/eng-debt.test.mjs test/target-pressure.test.mjs   # 52 pass
```

## 1. 上限口径不一致（真 bug）

选点用的是 `inventory.totalTokens × releaseCap`（surface 口径），状态行和日志打印的是 `contextWindow × releaseCap`（窗口口径）。两个数不相等，文案就会自相矛盾：surface 720 / 窗口 1000 / 两条 360 的会话会打出「360 > 400」，而实际生效的上限是 288。

改法：

- `planAutoTrim` 新增 `opts.capTokens` 绝对值；传了就用它，没传时仍按 `inventory.totalTokens × maxReleaseRatio` 回退，老调用点不受影响。
- `maybeAutoTrim` 统一算 `capTokens = contextWindow × releaseCap`，传给选点，状态行和日志用 `plan.capTokens` 同一个数。
- 复现用例进测试：同一份 inventory，传 `capTokens: 400` 时 `360 ≤ 400` 正常达标；不传时回退 288，才标 `overCap`。

## 2. `autoTrimOverCapPolicy`

`overCap` 是节点粒度下的取舍，不是计算错：单条消息本身就超过上限，不能切一半。默认保持 `trim`（裁这一个节点并标注）；新增 `autoTrimOverCapPolicy: "skip"`，让要严格不超上限的人选择不动。

注意前提：`if (start > items.length - 2) return null` 卡的是「可裁消息数为 0」——系统提示之外只剩最后那一条（它受「不裁最后一个节点」保护）时直接返回 `null`，`overCap` 分支不会发生。所以「总量 100 / 上限 40 / 单节点 60 仍返回 60」只需要**一条**可裁消息（系统提示外至少两条），不是两条可裁；只有连这一条都没有时才连 60 都不裁。

`skip` 的代价要在文档里说清：高密度会话可能永远不裁，最后撞 `CONTEXT_WINDOW_EXCEEDED`。状态行会记「超出上限且策略为 skip」。

## 3. `targetClamped` 的取整误判

原判断是 `target !== requestedTarget`，而 `target` 先四舍五入了：`0.60004` 会被当成「已夹取」。改成先比较夹取前/后的值，再做四舍五入；`0.60004 → 0.6` 现在算取整，不算夹取。

## 测试

新增 4 条：上限绝对值（同一 inventory 传/不传 `capTokens`）、`targetClamped` 取整、`overCapPolicy` 默认/显式、`skip` 端到端（不动会话，`trim` 仍然动）。

另外 `core.test.mjs` 里那条 `maybeAutoTrim` 端到端原来用 `contextWindow: 100`（surface 约 300），窗口口径下上限只有 40，会把「替换两条」卡成「只替一条」。改成 `contextWindow: 1000` + `pressureTokens: 750`，压力仍是 75%，但上限是符合真实的 400；断言意图不变。

---

# 0.1.7 四条审查修复

基线是 tag `v0.1.6`（`24639a9`）。这一版只改行为和边界，不重构。

测试：原有 41 条 + 新增 7 条，共 **48 条全过**。

```
node --test test/core.test.mjs test/eng-debt.test.mjs test/target-pressure.test.mjs   # 48 pass
```

## 1. 单次释放上限原来只夹目标，不夹实际释放量（真 bug）

`planAutoTrim` 里 `target = min(askTokens, capTokens)` 只夹了目标，选点时仍然按「累计释放 ≥ target 的第一个平衡断点」返回；`accumulated` 是整个节点的累加值，所以总量 100、上限 40、第一条 60 tokens 时会释放 60。

改成三段：

1. **正常**：在「累计释放 ≥ target 且 ≤ cap」的平衡断点里取第一个（最小裁剪），标 `reached: true`。
2. **被上限截断**：没有断点同时满足两者时，取 ≤ cap 的最后一个平衡断点，标 `capped: true`、`reached: false`，状态写「未达目标：单次上限 X% 只允许释放 A，需要 B」，冷却后再裁一次。
3. **单节点就超上限**：连一个 ≤ cap 的平衡断点都没有时，只裁第一个平衡断点，标 `overCap: true`。这是节点粒度的物理下限——不能把一条消息切一半；拒绝裁会让高密度会话永远不动，最后撞 `CONTEXT_WINDOW_EXCEEDED`，比超一次上限更严重。

`overCap` / `capped` 会进 `context_inspect` 的状态行。README 写明「上限按节点粒度生效，最多超出单条节点的大小」。

注意：`test/target-pressure.test.mjs` 里「稠密」那条原来把 cap 写成 0.6（570 tokens），却断言释放 600——它恰好编码了旧 bug。现在 cap 改成 0.7（665），断言意图（两条 300 就够）不变。

## 2. 默认目标线可能高于触发线（真 bug）

`autoTrimSettings` 只校验了用户显式传的 `autoTrimTargetRatio < threshold`，默认值 0.60 没参与比较。`autoTrimThreshold: 0.50` 时返回 target 0.60，过线那一刻 `wantTokens` 就是负数，被 `Math.max(0, …)` 吃掉，行为退化。

改成：`target = clamp(有效显式值 ? 显式值 : 默认 0.60, 0.01, threshold − 0.05)`；如果夹完仍然 ≥ threshold，再压到 `threshold − 0.001`。被夹时记 `targetClamped` / `targetClampFrom`，启动日志和 `context_inspect` 都会写。

> 报告里写的是 0.60，本地测的 0.1.6 源码默认值是 0.55；远端 `24639a9` 的提交信息是「目标线默认 0.60（从 0.55 退回）」。两条都 > 0.50，结论一样；请对方贴一下测的 commit 可以对齐数字。

## 3. 手动模式仍然改写官方配置（静态确认）

`apply()` 里 `internal/config` 钩子无条件注册；`autoTrimEnabled: false` 只挡住了 `session/event` 监听。结果是「只当工具用」的人，官方自动压缩照样被关掉。

新增 `takeOverOfficialAuto`：

- 显式 `true` / `false` 优先；
- 不写时**跟随 `autoTrimEnabled`**：自动裁剪开着就接管，手动模式默认不接管；
- 不接管时启动日志写「官方自动压缩：未接管」。

这是本版唯一改变默认行为的改动，单独标出来。想保留旧行为（手动裁、但也关官方压缩），显式写 `takeOverOfficialAuto: true`。

## 4. 存档跨会话没有授权边界（确认，且比报告更宽）

`context_shadow` 的 `session` 参数直接进 `resolveSessionDir`，谁传谁的 id 就念谁的存档；`clean` 的 `all: true` 还会 `pruneRoot` 删所有会话。路径穿越 0.1.3 已挡，但归属没有。

新增 `crossSessionAccess: "off" | "read" | "all"`，默认 `"off"`：

- `off`：`session` 必须等于当前会话，否则统一报「未授权访问其他会话的存档」，不回显对方是否存在；
- `read`：允许 `list` / `read` / `search` / `find_seq` 跨会话，`restore` 和 `clean` 仍限本会话；
- `all`：再放开 `clean all` 和跨会话 `clean`。

另外 `restore` 无论哪种模式都只允许当前会话的存档——把别人的对话注入进来比读更严重。

## 测试

新增 7 条：上限三段（达标不超、被上限截断、单节点超上限）、`threshold 0.50` 下默认目标被夹、极低触发线、`takeOverOfficialAuto` 跟随/显式覆盖、跨会话 `off` / `read` / `all` 三组。

原有 41 条里改了两处 fixture 常量（上面第 1 条提到的 cap 0.6→0.7；`autoTrimSettings(0.9)` 的期望从 0.6 改成 0.65），断言意图不变。

---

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








