import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, autoTrimSettings, maybeAutoTrim, maybeRemind } from '../index.js';

/**
 * 0.2.5 的三条回归：口径换算、语言锚、摘要尾部上下文。
 * 前两条是 2026-12-15 夜间真机事故的直接复现：
 *   「目标 20%，实际把 1225 条全裁掉，压力从 70.7% 掉到 6.7%」。
 */

class TinySession {
  constructor(id) {
    this.id = id;
    this.events = [];
    this.surface = { nodes: [] };
  }

  append(type, data, opts = {}) {
    const event = { type, seq: this.events.length, time: Date.now(), data };
    if (opts.surfaceOp !== undefined) event.surfaceOp = opts.surfaceOp;
    if (opts.sourceEventSeqs !== undefined) event.sourceEventSeqs = opts.sourceEventSeqs;
    this.events.push(event);
    if (opts.surfaceOp === 'append') this.surface.nodes.push(event.seq);
    else if (opts.surfaceOp && typeof opts.surfaceOp === 'object') {
      const startIdx = this.surface.nodes.indexOf(opts.surfaceOp.startSeq);
      const endIdx = this.surface.nodes.indexOf(opts.surfaceOp.endSeq);
      if (startIdx < 0 || endIdx < 0 || startIdx > endIdx) throw new Error('mock: replace range off surface');
      this.surface.nodes.splice(startIdx, endIdx - startIdx + 1, event.seq);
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

/** 1 条 system + pairs 组「用户/助手」，每组两条，每条估算 tokensPerNode。 */
function buildSession(pairs = 8) {
  const session = new TinySession(`cal-${Math.random().toString(36).slice(2, 8)}`);
  session.append('system/message', {
    message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'system prompt' }], source: { kind: 'system-prompt' } },
  }, { surfaceOp: 'append' });
  session.append('turn/start', { turn: 1 });
  for (let i = 0; i < pairs; i += 1) {
    session.append('user/message', {
      id: `u${i}`, role: 'user', content: [{ type: 'text', text: `第 ${i} 问：这是很长的中文提问内容。` }], source: { kind: 'user' },
    }, { surfaceOp: 'append' });
    session.append('assistant/message', {
      message: {
        id: `a${i}`, role: 'assistant', content: [{ type: 'text', text: `第 ${i} 答：这是同样长的中文回答内容。` }],
        source: { kind: 'model', provider: 'mock', model: 'mock-flash' },
      },
      turn: 1,
      step: i,
      stream: [],
    }, { surfaceOp: 'append' });
  }
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  return session;
}

function captureLlm(prompts) {
  return {
    listProviders() {
      return [{ id: 'mock', models: [{ id: 'mock-flash' }] }];
    },
    async *stream(options) {
      const text = options?.messages?.[0]?.content?.[0]?.text ?? '';
      prompts.push(text);
      yield { type: 'text-delta', index: 0, text: '模型摘要：口径换算已改。' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
}

function makeHarness({ tokensPerNode = 100, contextWindow = 1000, pressureTokens, config = {}, prompts = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-compactor-cal-'));
  const llm = captureLlm(prompts);
  const ctx = {
    tools: { register() { return () => {}; } },
    tokenMeter: {
      measure(session) {
        const nodes = session.surface.nodes.map((seq) => ({ seq, tokens: tokensPerNode }));
        return { nodes, totalTokens: nodes.length * tokensPerNode };
      },
      contextPressure(session) {
        const estimated = session.surface.nodes.length * tokensPerNode;
        return {
          contextWindow,
          pressureTokens: pressureTokens ?? estimated,
        };
      },
    },
    get: (name) => (name === 'llm' ? llm : undefined),
    sessions: { async flush() { return true; } },
    logger: { info() {}, warn() {} },
  };
  apply(ctx, { shadowDir: root, ...config });
  return { ctx, root };
}

test('口径换算：压力是估算量的两倍时，按目标停，不会一口气裁到只剩一条', async (t) => {
  // 17 条 surface × 100 = 1700（估算），真实压力 2800（估算的约 1.65 倍，模拟中文被低估）
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 4000, pressureTokens: 2800, config: { autoTrimSummary: false } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(8); // 1 + 16 = 17 条

  const settings = autoTrimSettings({ autoTrimSummary: false });
  const result = await maybeAutoTrim(ctx, root, session, settings, new Map());

  assert.ok(result, '应当裁');
  // 目标 20%：要释放 2800 − 800 = 2000 真实 tokens ≈ 1214 估算 tokens → 停在 13 条
  assert.equal(result.count, 13, `应当按目标裁 13 条，实际 ${result.count}`);

  const pointer = session.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'plugin:dsh-context-compactor' && event.data?.source?.part !== 'tail-anchor')
    .at(-1);
  assert.ok(pointer, '替身消息写进去了');
  // 剩下的历史还在（不是全部清空）：surface 17 → 5 条（system + 3 条尾巴 + 替身），
  // 0.2.25 又在末尾补了一条语言锚 → 6 条。
  assert.equal(session.surface.nodes.length, 6, '尾巴要留着，不能裁到只剩替身');
});

test('语言锚：languageAnch 落在替身消息最后一行，languageHint 留在开头', async (t) => {
  const hint = '裁完先把这三份重读一遍：HANDOFF、说话、AGENTS。';
  const anchor = '思考和回答一律用中文。';
  const { ctx, root } = makeHarness({
    tokensPerNode: 100,
    contextWindow: 1000,
    config: { autoTrimSummary: false, languageHint: hint, languageAnchor: anchor },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(4); // 9 条 × 100 = 900 / 1000 = 90%

  const result = await maybeAutoTrim(
    ctx,
    root,
    session,
    autoTrimSettings({ autoTrimSummary: false, languageHint: hint, languageAnchor: anchor }),
    new Map(),
  );
  assert.ok(result);
  const text = session.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'plugin:dsh-context-compactor' && event.data?.source?.part !== 'tail-anchor')
    .at(-1).data.content[0].text;
  const lines = text.split('\n').filter((line) => line.trim().length > 0);
  assert.equal(lines.at(-1), anchor, '语言锚必须是最后一行');
  assert.notEqual(lines.at(-2), anchor, '只出现一次');
  assert.ok(text.indexOf(hint) < text.indexOf(anchor), '动作指令在开头，语言锚在结尾');
});

test('摘要提示词要求只输出中文正文，不要思考过程', async (t) => {
  const prompts = [];
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 1000, config: {}, prompts });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(4);
  await maybeAutoTrim(ctx, root, session, autoTrimSettings({}), new Map());
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /只输出摘要正文/);
  assert.match(prompts[0], /用中文写/);
  assert.match(prompts[0], /不要输出思考过程/);
});

test('摘要输入带「裁完之后还在窗口里」的上下文，可关', async (t) => {
  const prompts = [];
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 1000, config: { summaryTailItems: 2 }, prompts });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(4);
  const result = await maybeAutoTrim(ctx, root, session, autoTrimSettings({ summaryTailItems: 2 }), new Map());
  assert.ok(result);
  assert.equal(prompts.length, 1, '调了一次摘要模型');
  assert.match(prompts[0], /裁完之后仍留在窗口里的对话/);
  assert.match(prompts[0], /不要复述这部分/);
});

test('summaryTailItems=0 时不附尾部上下文', async (t) => {
  const prompts = [];
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 1000, config: { summaryTailItems: 0 }, prompts });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(4);
  await maybeAutoTrim(ctx, root, session, autoTrimSettings({ summaryTailItems: 0 }), new Map());
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0], /裁完之后仍留在窗口里的对话/);
});

test('阈值提醒：65%~70% 才发一条，冷却期内不重复', (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 2500, pressureTokens: 1700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(8); // 17 条 → 1700 / 2500 = 68%
  const settings = autoTrimSettings({});
  const reminders = new Map();

  const first = maybeRemind(ctx, session, settings, reminders);
  assert.ok(first, '68% 在提醒带里，应当提醒');
  const remind = session.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.reminder === true)
    .at(-1);
  assert.ok(remind, '提醒写进了会话');
  const text = remind.data.content[0].text;
  assert.match(text, /^\[上下文提醒 · 68\.0%\]/);
  assert.match(text, /这不是新的用户指令/);
  assert.match(text, /70% 之后我会自动裁掉大部分历史/);

  const second = maybeRemind(ctx, session, settings, reminders);
  assert.equal(second, null, '冷却期内不重复提醒');
});

test('阈值提醒：低于提醒线不发，到触发线也不发', (t) => {
  const low = makeHarness({ tokensPerNode: 100, contextWindow: 2500, pressureTokens: 1500 }); // 60%
  t.after(() => fs.rmSync(low.root, { recursive: true, force: true }));
  assert.equal(maybeRemind(low.ctx, buildSession(8), autoTrimSettings({}), new Map()), null, '60% 还宽裕，不提醒');

  const high = makeHarness({ tokensPerNode: 100, contextWindow: 2500, pressureTokens: 1750 }); // 70%
  t.after(() => fs.rmSync(high.root, { recursive: true, force: true }));
  assert.equal(maybeRemind(high.ctx, buildSession(8), autoTrimSettings({}), new Map()), null, '到触发线交给裁剪，不再提醒');
});

test('阈值提醒：文案可配，占位符会被换掉', (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 2500, pressureTokens: 1700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(8);
  const settings = autoTrimSettings({ remindText: '现在 {{percent}}%，我盯着 {{threshold}}% 这条线：先写备忘录。' });
  maybeRemind(ctx, session, settings, new Map());
  const text = session.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.reminder === true)
    .at(-1).data.content[0].text;
  assert.match(text, /现在 68\.0%，我盯着 70% 这条线/);
});

test('阈值提醒：remindAt=0 关闭', (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 2500, pressureTokens: 1700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(maybeRemind(ctx, buildSession(8), autoTrimSettings({ remindAt: 0 }), new Map()), null);
});

test('聊天风格：摘要提示词写关系/情绪/原话，不写任务目标', async (t) => {
  const prompts = [];
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 1000, config: {}, prompts });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(4);
  await maybeAutoTrim(ctx, root, session, autoTrimSettings({}), new Map());
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /关系与称呼/);
  assert.match(prompts[0], /她在意什么/);
  assert.match(prompts[0], /抄 5 句左右她的原话/);
  assert.doesNotMatch(prompts[0], /任务目标/);
});

test('聊天风格：规则兜底抓到喜好句和原话，不写工作段落', async (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 1000, config: { autoTrimSummary: false } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(4);
  const settings = autoTrimSettings({ autoTrimSummary: false });
  const result = await maybeAutoTrim(ctx, root, session, settings, new Map());
  assert.ok(result);
  const text = session.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'plugin:dsh-context-compactor' && event.data?.source?.part !== 'tail-anchor')
    .at(-1).data.content[0].text;
  assert.match(text, /## 这段从哪开始/);
  assert.match(text, /## 原话/);
  assert.match(text, /「第 0 问：这是很长的中文提问内容。」/);
  assert.doesNotMatch(text, /## 任务目标/);
  assert.doesNotMatch(text, /## 涉及文件/);
});

test('summaryStyle=work 时用工作提示词（代码会话才用）', async (t) => {
  const prompts = [];
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 1000, config: { summaryStyle: 'work' }, prompts });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(4);
  await maybeAutoTrim(ctx, root, session, autoTrimSettings({ summaryStyle: 'work' }), new Map());
  assert.match(prompts[0], /任务目标/);
  assert.doesNotMatch(prompts[0], /关系与称呼/);
});

test('阈值提醒：有 controller 时走 prompt，当成一条真用户消息推给她', (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 2500, pressureTokens: 1700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(8);
  const calls = [];
  const controller = { prompt(request, signal) { calls.push({ ...request, signal }); return Promise.resolve(); } };
  const result = maybeRemind(ctx, session, autoTrimSettings({}), new Map(), { controller });
  assert.ok(result);
  assert.equal(result.via, 'prompt');
  assert.equal(calls.length, 1, '只推一次');
  assert.equal(calls[0].sessionId, session.id);
  assert.equal(calls[0].mode, 'queue');
  assert.ok(calls[0].requestId, '要带 requestId，否则队列里那条没身份');
  assert.equal(typeof calls[0].signal.throwIfAborted, 'function', '宿主 prompt 第一行就调 signal.throwIfAborted()，必须传 signal');
  assert.match(calls[0].content[0].text, /^\[上下文提醒 · 68\.0%\]/);
  const appended = session.events.filter((event) => event.data?.source?.reminder === true);
  assert.equal(appended.length, 0, '走 prompt 时不再往 surface 里追加');
});

test('阈值提醒：子会话（header.parentSession）不替它开轮，退回 append', (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 2500, pressureTokens: 1700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(8);
  session.header = { id: session.id, parentSession: 'parent-1' };
  const calls = [];
  const controller = { prompt(request, signal) { calls.push({ ...request, signal }); return Promise.resolve(); } };
  const result = maybeRemind(ctx, session, autoTrimSettings({}), new Map(), { controller });
  assert.ok(result);
  assert.equal(result.via, 'append');
  assert.equal(calls.length, 0);
});

test('阈值提醒：prompt 抛错时退回 append，提醒不丢', (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 2500, pressureTokens: 1700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(8);
  const controller = { prompt() { throw new Error('busy'); } };
  const result = maybeRemind(ctx, session, autoTrimSettings({}), new Map(), { controller });
  assert.ok(result);
  assert.equal(result.via, 'append');
  const appended = session.events.filter((event) => event.data?.source?.reminder === true);
  assert.equal(appended.length, 1, 'append 兜住了');
});

test('阈值提醒：remindAsPrompt=false 时强制走 append', (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 2500, pressureTokens: 1700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(8);
  const calls = [];
  const controller = { prompt(request, signal) { calls.push({ ...request, signal }); return Promise.resolve(); } };
  const result = maybeRemind(ctx, session, autoTrimSettings({ remindAsPrompt: false }), new Map(), { controller });
  assert.equal(result.via, 'append');
  assert.equal(calls.length, 0);
});

test('阈值提醒：prompt 异步被拒时退回 append，不留空窗', async (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 2500, pressureTokens: 1700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(8);
  const controller = { prompt() { return Promise.reject(new Error('rejected')); } };
  const result = maybeRemind(ctx, session, autoTrimSettings({}), new Map(), { controller });
  assert.equal(result.via, 'prompt');
  await new Promise((resolve) => setImmediate(resolve));
  const appended = session.events.filter((event) => event.data?.source?.reminder === true);
  assert.equal(appended.length, 1, '被拒之后 append 兜住');
});

