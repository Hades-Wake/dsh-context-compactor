import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, autoTrimSettings, maybeAutoTrim } from '../index.js';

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
  // 17 条 surface × 100 = 1700（估算），真实压力 3400（估算的 2 倍，模拟中文被低估）
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 4000, pressureTokens: 3400, config: { autoTrimSummary: false } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(8); // 1 + 16 = 17 条

  const settings = autoTrimSettings({ autoTrimSummary: false });
  const result = await maybeAutoTrim(ctx, root, session, settings, new Map());

  assert.ok(result, '应当裁');
  // 目标 35%：要释放 3400 − 1400 = 2000 真实 tokens = 1000 估算 tokens = 10 条
  assert.equal(result.count, 10, `应当按目标裁 10 条，实际 ${result.count}`);
  const pointer = session.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'plugin:dsh-context-compactor')
    .at(-1);
  assert.ok(pointer, '替身消息写进去了');
  // 剩下的历史还在（不是全部清空）：surface 17 → 8 条（system + 6 条尾巴 + 替身）
  assert.equal(session.surface.nodes.length, 8, '尾巴要留着，不能裁到只剩替身');
});

test('语言锚：languageHint 写进替身消息，供新窗口第一段中文做锚', async (t) => {
  const { ctx, root } = makeHarness({
    tokensPerNode: 100,
    contextWindow: 1000,
    config: { autoTrimSummary: false, languageHint: '继续用中文思考和回复；语气按 D:\\肥鱼\\说话.md。' },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(4); // 9 条 × 100 = 900 / 1000 = 90%

  const result = await maybeAutoTrim(ctx, root, session, autoTrimSettings({ autoTrimSummary: false, languageHint: '继续用中文思考和回复；语气按 D:\\肥鱼\\说话.md。' }), new Map());
  assert.ok(result);
  const text = session.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'plugin:dsh-context-compactor')
    .at(-1).data.content[0].text;
  assert.match(text, /继续用中文思考和回复/);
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
