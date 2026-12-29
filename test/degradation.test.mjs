import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  degenerateSignals,
  degradationSettings,
  watchDegradation,
} from '../index.js';

/**
 * 0.2.27 退化守望：借 dsh-repeat-guard / dsh-thinking-guard 的判据，
 * 做「提醒 + 中文锚 + 旧重复结果卸载」三层，不重写她的历史。
 */

class LocalSession {
  constructor(id) {
    this.id = id;
    this.events = [];
    this.surface = { nodes: [] };
  }

  append(type, data, opts = {}) {
    const event = { type, seq: this.events.length, time: opts.time ?? Date.now(), data };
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

function makeCtx({ tokensPerNode = 100 } = {}) {
  return {
    tools: { register() { return () => {}; } },
    tokenMeter: {
      measure(session) {
        const nodes = session.surface.nodes.map((seq) => ({ seq, tokens: tokensPerNode }));
        return { nodes, totalTokens: nodes.length * tokensPerNode };
      },
      contextPressure() {
        return { contextWindow: 1_000_000, pressureTokens: 1_000 };
      },
    },
    get: () => undefined,
    logger: { info() {}, warn() {} },
  };
}

function addTurn(session, turn, { reasoning = '', visible = '', calls = [] } = {}) {
  session.append('turn/start', { turn });
  const content = [];
  if (reasoning.length > 0) content.push({ type: 'reasoning', text: reasoning });
  if (visible.length > 0) content.push({ type: 'text', text: visible });
  for (const call of calls) {
    content.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.args });
  }
  session.append('assistant/message', {
    message: { id: `a${turn}`, role: 'assistant', content, source: { kind: 'model' } },
    turn, step: 0, stream: [],
  }, { surfaceOp: 'append' });
  for (const call of calls) {
    session.append('tool/result', {
      turn, step: 0,
      message: {
        role: 'tool', source: { kind: 'tool', callId: call.id }, toolCallId: call.id,
        content: [{ type: 'text', text: call.result ?? '结果' }], isError: false, id: `r-${call.id}`,
      },
      meta: { cwd: 'D:/' },
    }, { surfaceOp: 'append' });
  }
  session.append('turn/end', { turn, reason: { kind: 'completed' } });
  return { type: 'turn/end', data: { turn } };
}

function noticesOf(session) {
  return session.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.part === 'degradation-watch')
    .map((event) => event.data.content[0].text);
}

test('statement loop：同一短句刷屏时提醒 + 补中文锚', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-degrade-'));
  const ctx = makeCtx();
  const session = new LocalSession('degrade-statement');
  const reasoning = Array.from({ length: 30 }, () => '好。').join('\n');
  const event = addTurn(session, 1, { reasoning });

  const result = await watchDegradation(ctx, root, session, event, degradationSettings({ degradationGuard: { minChars: 10 } }), { languageAnchor: '思考和回答一律用中文。' }, new Map());
  assert.ok(result, '应当命中');
  assert.equal(result.signals[0].via, 'statement');
  assert.ok(result.signals[0].count >= 25);
  const notices = noticesOf(session);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /退化守望 · 插件写的/);
  assert.match(notices[0], /复读/);
  const anchor = session.events.find((e) => e.data?.source?.part === 'tail-anchor');
  assert.ok(anchor, '要补中文锚');
  assert.match(anchor.data.content[0].text, /思考和回答一律用中文/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('极短句轮换：英文短句轮着写也算退化', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-degrade-'));
  const ctx = makeCtx();
  const session = new LocalSession('degrade-rotation');
  const units = ['Go.', 'Now.', 'OK.', 'Writing.', 'Sure.'];
  const reasoning = Array.from({ length: 45 }, (_, i) => units[i % units.length]).join('\n');
  const event = addTurn(session, 1, { reasoning });

  const result = await watchDegradation(ctx, root, session, event, degradationSettings({ degradationGuard: { minChars: 10 } }), {}, new Map());
  assert.ok(result);
  assert.ok(result.signals.some((signal) => signal.via === 'rotation' || signal.via === 'statement'));
  assert.equal(noticesOf(session).length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('碎片复读阈值可调；正常的中国话长段不动', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-degrade-'));
  const ctx = makeCtx();
  const guard = degradationSettings({ degradationGuard: { minChars: 10, fragmentThreshold: 2 } });

  const noisy = new LocalSession('degrade-fragment');
  const noisyEvent = addTurn(noisy, 1, { reasoning: '先看文件。\n好。\n好。' });
  const hit = await watchDegradation(ctx, root, noisy, noisyEvent, guard, {}, new Map());
  assert.ok(hit, '连续两行空话要算碎片复读');
  assert.equal(hit.signals[0].via, 'fragment');

  const clean = new LocalSession('degrade-clean');
  const prose = '她在想这条会话的压缩参数：阈值 0.70、目标 0.20，先看压力再决定是否换会话。'
    + '如果只是提醒，就不该动窗口；要动也先动工具结果里的噪声。'.repeat(6);
  const cleanEvent = addTurn(clean, 2, { reasoning: prose });
  const none = await watchDegradation(ctx, root, clean, cleanEvent, guard, {}, new Map());
  assert.equal(none, null, '正常长段不提醒');
  assert.equal(noticesOf(clean).length, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('重复动作：同一工具同参三次 → 提醒 + 旧的重复结果卸载', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-degrade-'));
  const ctx = makeCtx();
  const session = new LocalSession('degrade-tool');
  const big = 'x'.repeat(2000);
  // 前一轮先放一组同样的结果，让「更早的那次」有东西可卸
  addTurn(session, 1, {
    calls: [{ id: 'c1', name: 'pwsh', args: '{"command":"npm test"}', result: big }],
  });
  const event = addTurn(session, 3, {
    calls: [
      { id: 'd1', name: 'pwsh', args: '{"command":"npm test"}', result: big },
      { id: 'd2', name: 'pwsh', args: '{"command":"npm test"}', result: big },
      { id: 'd3', name: 'pwsh', args: '{"command":"npm test"}', result: big },
    ],
  });

  const result = await watchDegradation(ctx, root, session, event, degradationSettings({ degradationGuard: { minChars: 10, toolProtectTurns: 0 } }), { keepHead: 0, languageAnchor: '' }, new Map());
  assert.ok(result);
  assert.equal(result.repeated.length, 1);
  assert.equal(result.repeated[0].count, 3);
  assert.match(noticesOf(session)[0], /同一动作做了 3 次/);
  // 前两次的结果被卸载成通告（最近一次留着）
  const cuts = session.events.filter((e) => e.data?.message?.source?.part === 'noise-offload');
  assert.ok(cuts.length >= 1, `应当卸载旧的重复结果，实际 ${cuts.length}`);
  fs.rmSync(root, { recursive: true, force: true });
});

test('同一会话第二次命中：提醒里直接建议写备忘、换会话', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-degrade-'));
  const ctx = makeCtx();
  const session = new LocalSession('degrade-escalate');
  const state = new Map();
  const guard = degradationSettings({ degradationGuard: { minChars: 10 } });
  const reasoning = Array.from({ length: 30 }, () => '好。').join('\n');

  const first = addTurn(session, 1, { reasoning });
  await watchDegradation(ctx, root, session, first, guard, {}, state);
  // 换一个迹象才算「又一次」；同一个迹象连着来只会提醒一次（防刷屏，见下一条测试）
  const second = addTurn(session, 2, { reasoning: Array.from({ length: 30 }, () => '嗯。').join('\n') });
  const result = await watchDegradation(ctx, root, session, second, guard, {}, state);
  assert.equal(result.escalate, true);
  const notices = noticesOf(session);
  assert.match(notices.at(-1), /换一个新会话/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('degenerateSignals：判据能单独自证（不依赖会话）', () => {
  const guard = degradationSettings({ degradationGuard: { minChars: 10 } });
  const loop = degenerateSignals(Array.from({ length: 30 }, () => '我们做').join('\n'), guard);
  assert.ok(loop.some((hit) => hit.via === 'statement'));
  const prose = '现在先把 0.2.26 的小切接回主流程，再决定要不要提前阈值；如果只是提醒就不该动窗口。'.repeat(8);
  assert.equal(degenerateSignals(prose, guard).length, 0);
});

test('同一迹象连着好几轮：只提醒一次，别把提醒本身刷成噪声', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-degrade-'));
  const ctx = makeCtx();
  const session = new LocalSession('degrade-repeat-notice');
  const state = new Map();
  const guard = degradationSettings({ degradationGuard: { minChars: 10 } });
  const reasoning = Array.from({ length: 30 }, () => '好。').join('\n');

  for (const turn of [1, 2, 3]) {
    const event = addTurn(session, turn, { reasoning });
    await watchDegradation(ctx, root, session, event, guard, {}, state);
  }
  assert.equal(noticesOf(session).length, 1, '同一个迹象只写一条提醒');
  fs.rmSync(root, { recursive: true, force: true });
});
