import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, autoTrimSettings, maybeAutoTrim, planAutoTrim } from '../index.js';

/**
 * 2026-12-09 第二批：自动裁剪从「固定释放 13%」改成「压到目标线」。
 *   松（刚过线）→ 只裁一点点
 *   稠密（每条都很大）→ 裁到凑够就行，不会一条条磨
 *   不够（安全断点凑不出目标）→ 裁到底并标 reached = false
 * 另外覆盖 context_inspect 末尾的存档统计行。
 */

/** 第 1 条当系统提示，不参与裁剪；counts 是后面每条的 tokens。 */
function mkInventory(totalTokens, counts, { tailUnbalanced = false } = {}) {
  const items = [{ index: 1, tokens: 0, endBalanced: true }];
  counts.forEach((tokens, i) => {
    items.push({
      index: i + 2,
      tokens,
      endBalanced: !(tailUnbalanced && i === counts.length - 1),
      startBalanced: true,
    });
  });
  return { totalTokens, items };
}

// ---------------------------------------------------------------------------
// 三种压力形态
// ---------------------------------------------------------------------------

test('松：刚过 70%，只裁到目标线就停，不多丢', () => {
  // 720 / 1000 = 72%，目标 55% → 要释放 170
  const inventory = mkInventory(720, [80, 90, 100, 100, 100, 100, 150]);
  const plan = planAutoTrim(inventory, 0, {
    targetTokens: 720 - 550,
    maxReleaseRatio: 0.4,
    allowPartial: true,
  });
  assert.equal(plan.startIdx, 1);
  assert.equal(plan.endIdx, 2, '第一个能凑够 170 的平衡断点');
  assert.equal(plan.released, 170);
  assert.equal(plan.target, 170);
  assert.equal(plan.reached, true);
  assert.equal(plan.clipped, false);
  assert.ok(plan.endIdx < inventory.items.length - 2, '没有一路裁到底');
});

test('稠密：两条 300 释放 600 超过目标 1.3 倍，退回一条 300 并标未达目标', () => {
  // 950 / 1000 = 95%，目标 55% → 要释放 400；600 > 400 × 1.3（520），退回上一个断点 300。
  const inventory = mkInventory(950, [300, 300, 300, 50]);
  const plan = planAutoTrim(inventory, 0, {
    targetTokens: 950 - 550,
    maxReleaseRatio: 0.7,
    allowPartial: true,
  });
  assert.equal(plan.target, 400);
  assert.equal(plan.endIdx, 1, '两条 300 会释放 600，超过目标 1.3 倍，退回第一条');
  assert.equal(plan.released, 300);
  assert.equal(plan.reached, false);
  assert.equal(plan.overshoot, true);
  assert.equal(plan.skippedReleased, 600);
  assert.equal(plan.capped, false);
  assert.equal(plan.overCap, false);
});

test('不够：安全断点凑不出目标，裁到底并标未达目标', () => {
  // 尾部那条不能裁，剩下的平衡条目只有 50 + 60 = 110 < 170
  const inventory = mkInventory(720, [50, 60, 610], { tailUnbalanced: true });
  const plan = planAutoTrim(inventory, 0, {
    targetTokens: 170,
    maxReleaseRatio: 0.4,
    allowPartial: true,
  });
  assert.equal(plan.startIdx, 1);
  assert.equal(plan.endIdx, 2, '最后一个平衡断点');
  assert.equal(plan.released, 110);
  assert.equal(plan.target, 170);
  assert.equal(plan.reached, false);
});

test('超过单次上限时按上限截断并标记', () => {
  const inventory = mkInventory(720, [80, 90, 100, 100, 100, 100, 150]);
  const plan = planAutoTrim(inventory, 0, {
    targetTokens: 170,
    maxReleaseRatio: 0.1, // 上限 72 tokens；第一个平衡点 80 就超了
    allowPartial: true,
  });
  assert.equal(plan.target, 72);
  assert.equal(plan.clipped, true);
  assert.equal(plan.endIdx, 1, '80 tokens 那条是节点粒度下的最小片段');
  assert.equal(plan.released, 80);
  assert.equal(plan.reached, false);
  assert.equal(plan.overCap, true, '单节点超上限');
  assert.equal(plan.capped, false);
});

test('上限内凑不够目标：取最后一个不超上限的断点并标 capped', () => {
  // 总量 720，目标 500，上限 40% = 288；80+90+100=270 是最后一个 ≤ 上限的断点
  const inventory = mkInventory(720, [80, 90, 100, 100, 100, 100, 150]);
  const plan = planAutoTrim(inventory, 0, {
    targetTokens: 500,
    maxReleaseRatio: 0.4,
    allowPartial: true,
  });
  assert.equal(plan.target, 288);
  assert.equal(plan.endIdx, 3);
  assert.equal(plan.released, 270);
  assert.equal(plan.reached, false);
  assert.equal(plan.capped, true, '被上限截断，不是单节点超限');
  assert.equal(plan.overCap, false);
});

test('旧口径调用点仍然只拿到 startIdx/endIdx 两个键', () => {
  const inventory = mkInventory(1000, [500, 100, 100, 200]);
  assert.deepEqual(planAutoTrim(inventory, 0.1), { startIdx: 1, endIdx: 1 });
});

test('防超调：断点释放超过目标 1.3 倍就退回上一个断点，标未达目标', () => {
  // 目标 300：第一个够数的断点是 600（> 390），上一个断点只有 200。
  const inventory = mkInventory(1000, [100, 100, 400, 100, 100]);
  const plan = planAutoTrim(inventory, 0, {
    targetTokens: 300,
    maxReleaseRatio: 0.6,
    allowPartial: true,
  });
  assert.equal(plan.endIdx, 2, '退回到 200 那个断点，不是 600');
  assert.equal(plan.released, 200);
  assert.equal(plan.reached, false, '宁可记为未达目标');
  assert.equal(plan.overshoot, true);
  assert.equal(plan.skippedReleased, 600);
  assert.equal(plan.capped, false);
});

test('防超调：没超过 1.3 倍就正常达标', () => {
  // 目标 500，断点 600 ≤ 650，照常裁。
  const inventory = mkInventory(1000, [100, 100, 400, 100, 100]);
  const plan = planAutoTrim(inventory, 0, {
    targetTokens: 500,
    maxReleaseRatio: 0.6,
    allowPartial: true,
  });
  assert.equal(plan.endIdx, 3);
  assert.equal(plan.released, 600);
  assert.equal(plan.reached, true);
  assert.equal(plan.overshoot, false);
});

test('防超调：第一个节点就超调时只能裁这个节点，并标出来', () => {
  // 没有更早的平衡断点可退，600 这个节点本身超过 200 × 1.3。
  const inventory = mkInventory(1000, [600, 100, 100, 100]);
  const plan = planAutoTrim(inventory, 0, {
    targetTokens: 200,
    maxReleaseRatio: 0.6,
    allowPartial: true,
  });
  assert.equal(plan.endIdx, 1, '节点粒度下限，只能裁这一个');
  assert.equal(plan.reached, true);
  assert.equal(plan.overshoot, true);
  assert.equal(plan.skippedReleased, 600);
});

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

test('autoTrimSettings 给出目标与上限的默认值', () => {
  const defaults = autoTrimSettings({});
  assert.equal(defaults.threshold, 0.7);
  assert.equal(defaults.target, 0.20, '默认压到窗口的 20%');
  assert.equal(defaults.releaseCap, 0.6, '要能从 70% 释放 50 个点，上限留足余量');
  assert.equal(defaults.targetClamped, false);

  assert.equal(autoTrimSettings({ autoTrimTargetRatio: 0.6 }).target, 0.6);
  assert.equal(autoTrimSettings({ autoTrimTargetRatio: 0.9 }).target, 0.65, '高于触发线时夹到 threshold-0.05');
  assert.equal(autoTrimSettings({ autoTrimTargetRatio: 0 }).target, 0.2, '非法值回退默认');

  assert.equal(autoTrimSettings({ autoTrimReleaseRatio: 0.2 }).releaseCap, 0.2);
  assert.equal(autoTrimSettings({ autoTrimReleaseRatio: 0 }).releaseCap, 0.6, '0 当非法，回退默认');
  assert.equal(autoTrimSettings({ autoTrimReleaseRatio: 3 }).releaseCap, 0.6);
});

test('默认目标线也参与夹取：threshold 0.20 时目标夹到 0.15', () => {
  const settings = autoTrimSettings({ autoTrimThreshold: 0.2 });
  assert.equal(settings.threshold, 0.2);
  assert.equal(settings.target, 0.15);
  assert.equal(settings.targetClamped, true);
  assert.equal(settings.targetClampFrom, 0.2);
});

test('显式目标线高于触发线时同样被夹住', () => {
  const settings = autoTrimSettings({ autoTrimThreshold: 0.5, autoTrimTargetRatio: 0.6 });
  assert.equal(settings.target, 0.45);
  assert.equal(settings.targetClamped, true);
  assert.equal(settings.targetClampFrom, 0.6);
});

test('极低触发线也保证目标低于触发线', () => {
  const settings = autoTrimSettings({ autoTrimThreshold: 0.06 });
  assert.ok(settings.target < settings.threshold);
  assert.ok(settings.target >= 0.001);
});

test('targetClamped 只认真正的夹取，不把取整当夹取', () => {
  const rounded = autoTrimSettings({ autoTrimTargetRatio: 0.60004 });
  assert.equal(rounded.target, 0.6);
  assert.equal(rounded.targetClamped, false, '0.60004 → 0.6 是取整，不是夹取');

  const clamped = autoTrimSettings({ autoTrimTargetRatio: 0.9 });
  assert.equal(clamped.target, 0.65);
  assert.equal(clamped.targetClamped, true);
  assert.equal(clamped.targetClampFrom, 0.9);
});

test('autoTrimOverCapPolicy 默认 trim，显式 skip 才生效', () => {
  assert.equal(autoTrimSettings({}).overCapPolicy, 'trim');
  assert.equal(autoTrimSettings({ autoTrimOverCapPolicy: 'skip' }).overCapPolicy, 'skip');
  assert.equal(autoTrimSettings({ autoTrimOverCapPolicy: 'nonsense' }).overCapPolicy, 'trim');
});

test('上限用绝对值时选点和文案是同一个数：surface 720 / 窗口 1000 / cap 400', () => {
  const inventory = mkInventory(720, [360, 360]);

  // 窗口口径 cap 400：360 ≤ 400，正常达标，不该标 overCap。
  const under = planAutoTrim(inventory, 0, {
    targetTokens: 170,
    maxReleaseRatio: 0.4,
    capTokens: 400,
    allowPartial: true,
  });
  assert.equal(under.capTokens, 400);
  assert.equal(under.released, 360);
  assert.equal(under.reached, true);
  assert.equal(under.overCap, false);

  // 不传 capTokens 时退回 surface 口径：720 × 0.4 = 288，360 才超限。
  const fallback = planAutoTrim(inventory, 0, {
    targetTokens: 170,
    maxReleaseRatio: 0.4,
    allowPartial: true,
  });
  assert.equal(fallback.capTokens, 288);
  assert.equal(fallback.overCap, true);
  assert.equal(fallback.released, 360);
});

test('overCapPolicy skip 时不裁，默认 trim 仍然裁', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-compactor-overcap-'));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不掩盖测试 */ }
  });
  const { ctx, registered } = makeHarness(root, { tokensPerNode: 500, contextWindow: 1000 });

  // 上限压到 10%（100 tokens），单节点 500 必然超限，才能走到 overCap。
  const skipped = buildSession(2);
  const before = [...skipped.surface.nodes];
  const skipSettings = autoTrimSettings({ autoTrimOverCapPolicy: 'skip', autoTrimReleaseRatio: 0.1 });
  const skipResult = await maybeAutoTrim(ctx, root, skipped, skipSettings, new Map());
  assert.equal(skipResult, null, 'skip 策略下 overCap 不裁');
  assert.deepEqual([...skipped.surface.nodes], before);
  const inspect = await registered.get('context_inspect').execute({}, { agent: { session: skipped } });
  assert.match(inspect.report, /skip/);

  const trimmed = buildSession(2);
  const trimSettings = autoTrimSettings({ autoTrimReleaseRatio: 0.1 });
  const trimResult = await maybeAutoTrim(ctx, root, trimmed, trimSettings, new Map());
  assert.ok(trimResult, '默认 trim 策略仍然动');
  assert.equal(trimResult.count, 1, 'overCap 只裁第一个平衡节点');
  const replacement = trimmed.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'plugin:dsh-context-compactor' && event.data?.source?.part !== 'tail-anchor')
    .at(-1);
  assert.ok(replacement, 'overCap 也留下替身消息');
});

// ---------------------------------------------------------------------------
// 端到端：maybeAutoTrim + context_inspect 的存档统计行
// ---------------------------------------------------------------------------

class TinySession {
  constructor(id) {
    this.id = id;
    this.events = [];
    this.surface = { nodes: [] };
  }

  append(type, data, opts = {}) {
    const event = { type, seq: this.events.length, data };
    if (opts.surfaceOp !== undefined) event.surfaceOp = opts.surfaceOp;
    this.events.push(event);
    if (opts.surfaceOp === 'append') {
      this.surface.nodes.push(event.seq);
    } else if (opts.surfaceOp && typeof opts.surfaceOp === 'object' && opts.surfaceOp.op === 'replace') {
      const { startSeq, endSeq } = opts.surfaceOp;
      this.surface.nodes = this.surface.nodes.filter((seq) => seq < startSeq || seq > endSeq);
      this.surface.nodes.push(event.seq);
    }
    return event;
  }

  eventAt(seq) {
    return this.events[seq];
  }

  get log() {
    return this.events;
  }
}

function buildSession(extraTurns = 6) {
  const session = new TinySession(`target-${Math.random().toString(36).slice(2, 8)}`);
  session.append('system/message', {
    message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'system prompt' }], source: { kind: 'system-prompt' } },
  }, { surfaceOp: 'append' });
  session.append('turn/start', { turn: 1 });
  // 真实宿主里 user/message 的 data 就是消息本体，不再套一层 message。
  const userBody = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
  session.append('user/message', userBody('u0', '最初的需求'), { surfaceOp: 'append' });
  for (let i = 1; i <= extraTurns; i += 1) {
    session.append('user/message', userBody(`u${i}`, `第 ${i} 问`), { surfaceOp: 'append' });
  }
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  return session;
}

function fakeLlm(text = '模型摘要：把摘要改成模型生成，涉及 index.js。', { fail = false, hang = false } = {}) {
  return {
    listProviders() {
      return [{ id: 'mock', models: [{ id: 'mock-flash' }] }];
    },
    async *stream(options) {
      if (hang) {
        await new Promise((resolve) => {
          if (options?.signal?.aborted) resolve();
          else options?.signal?.addEventListener('abort', resolve, { once: true });
        });
        return;
      }
      if (fail) throw new Error('mock llm 不可用');
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'usage', usage: { inputTokens: 1200, outputTokens: 80 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
}

function makeHarness(root, { tokensPerNode = 100, contextWindow = 1000, llm } = {}) {
  const registered = new Map();
  const llmService = llm ?? fakeLlm();
  const ctx = {
    tools: { register(tool) { registered.set(tool.name, tool); return () => {}; } },
    tokenMeter: {
      measure(session) {
        const nodes = session.surface.nodes.map((seq) => ({ seq, tokens: tokensPerNode }));
        return { nodes, totalTokens: nodes.length * tokensPerNode };
      },
      contextPressure(session) {
        return { contextWindow, pressureTokens: session.surface.nodes.length * tokensPerNode };
      },
    },
    llm: llmService,
    // rc.1 下 ctx.llm 会因未 inject 抛错，正式路径走 ctx.get('llm')。
    get(name) {
      return name === 'llm' ? llmService : undefined;
    },
    sessions: { async flush() { return true; } },
    logger: { info() {}, warn() {} },
  };
  apply(ctx, { shadowDir: root });
  return { ctx, registered };
}

test('端到端：按目标线裁剪，并把存档统计写进 context_inspect', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-compactor-target-'));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不掩盖测试 */ }
  });

  const { ctx, registered } = makeHarness(root);
  const session = buildSession();
  // 8 条 surface × 100 = 800 / 1000 = 80%
  const settings = autoTrimSettings({});
  const result = await maybeAutoTrim(ctx, root, session, settings, new Map());

  assert.ok(result, '应该动手了');
  assert.equal(result.count, 6, '800 → 目标 200，要释放 600，六条 100 到 600 才够');
  // mock 里每条节点固定 100 tokens，替身消息也算一条 100；末尾那条语言锚在 mock 里同样算 100
  // （真机只有二十来个 token）。6 条裁掉后剩 3 条 + 锚 = 400，目标 200 加节点粒度偏差。
  assert.ok(result.afterTokens / 1000 <= 0.45, '裁完接近 20%（节点粒度偏差内）');

  const inspect = await registered.get('context_inspect').execute({}, { agent: { session } });
  const report = inspect.report;
  assert.match(report, /压力 80\.0% → /);
  assert.match(report, /存档：当前会话 1 份 · 共 .+ · 策略上限 每会话 20 份 \/ 30 天 \/ 全局 256\.0 MB/);
  assert.match(report, /摘要 模型 mock-flash \d+ms/);

  // 替身消息正文用的是模型摘要，不是规则切片。
  const replacement = session.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'plugin:dsh-context-compactor' && event.data?.source?.part !== 'tail-anchor')
    .at(-1);
  const text = replacement.data.content[0].text;
  assert.equal(result.summarySource, 'model');
  assert.equal(result.summaryMeta.model, 'mock-flash');
  assert.match(text, /模型摘要：把摘要改成模型生成/);
  assert.doesNotMatch(text, /automatically generated/i);

  // shadow 的 md 里是同一份摘要，并标注来源。
  const cutId = result.cutId;
  const md = fs.readFileSync(path.join(root, session.id, `${cutId}.md`), 'utf8');
  assert.match(md, /## 摘要（与替身消息一致）/);
  assert.match(md, /- 来源：模型 mock\/mock-flash，\d+ms/);
  assert.match(md, /- token：in 1200 \/ out 80/);
  assert.ok(md.includes('模型摘要：把摘要改成模型生成'), 'md 里也是模型摘要');
  assert.ok(md.includes('## 任务目标') === false, '模型摘要不再带规则六段的标题');
});

test('rc.1 的 ctx 代理读 .llm 会抛，仍能用 ctx.get 拿到模型写摘要', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-compactor-proxy-llm-'));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不掩盖测试 */ }
  });

  const { ctx } = makeHarness(root);
  const guarded = new Proxy(ctx, {
    get(target, prop, receiver) {
      if (prop === 'llm') throw new Error('cannot get property "llm" without inject');
      return Reflect.get(target, prop, receiver);
    },
  });
  const session = buildSession();
  const result = await maybeAutoTrim(guarded, root, session, autoTrimSettings({}), new Map());

  assert.ok(result, '摘要取模型失败也不能不裁');
  assert.equal(result.summarySource, 'model', '应走 ctx.get("llm")，不是规则兜底');
  assert.match(result.summary, /模型摘要/);
});

test('模型失败时退回规则摘要，裁剪照常进行', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-compactor-fallback-'));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不掩盖测试 */ }
  });

  const { ctx, registered } = makeHarness(root, { llm: fakeLlm('', { fail: true }) });
  const session = buildSession();
  const settings = autoTrimSettings({});
  const result = await maybeAutoTrim(ctx, root, session, settings, new Map());

  assert.ok(result, '模型挂了也要裁');
  assert.equal(result.summarySource, 'rule');
  assert.match(result.summaryMeta.fallback, /mock llm 不可用/);
  assert.ok(result.removedTokens > 0);

  const replacement = session.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'plugin:dsh-context-compactor' && event.data?.source?.part !== 'tail-anchor')
    .at(-1);
  const text = replacement.data.content[0].text;
  // 默认是聊天风格（chat）：兜底摘要留关系、情绪、原话，不写工作进度和文件。
  for (const heading of ['这段从哪开始', '他说过的要紧话', '我说过的', '聊到哪儿', '原话']) {
    assert.match(text, new RegExp(`## ${heading}`), `兜底摘要缺「${heading}」`);
  }
  assert.doesNotMatch(text, /## 任务目标/, '聊天风格不该出现工作汇报的段落');
  const inspect = await registered.get('context_inspect').execute({}, { agent: { session } });
  assert.match(inspect.report, /规则兜底（mock llm 不可用）/);
});

test('模型超时退回规则摘要，耗时记在结果里', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-compactor-timeout-'));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不掩盖测试 */ }
  });

  const { ctx } = makeHarness(root, { llm: fakeLlm('', { hang: true }) });
  const session = buildSession();
  const settings = autoTrimSettings({ summaryTimeoutMs: 50 });
  const started = Date.now();
  const result = await maybeAutoTrim(ctx, root, session, settings, new Map());
  const elapsed = Date.now() - started;

  assert.ok(result, '超时也要裁');
  assert.equal(result.summarySource, 'rule');
  assert.match(result.summaryMeta.fallback, /超时/);
  assert.ok(result.summaryMeta.ms >= 40, `耗时应接近超时阈值，实际 ${result.summaryMeta.ms}ms`);
  assert.ok(elapsed < 5000, `不该真的等 60 秒，实际 ${elapsed}ms`);
});
