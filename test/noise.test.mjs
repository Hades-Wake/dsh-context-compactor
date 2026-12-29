import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  apply,
  autoTrimSettings,
  clipPlanAgainstProtected,
  maybeAutoTrim,
  noiseCutSettings,
} from '../index.js';

/**
 * 0.2.26 噪声小切：只动工具输出里的可替代噪声，不叫模型。
 *
 * 五条硬保护逐条测：
 *   1) 最近 N 轮的工具结果不动；
 *   2) 记忆文件（DIARY/说话/HANDOFF…）的读回不动；
 *   3) 今天还没写日记 → 今天进窗口的东西不动；
 *   4) 卸载通告带结论行 + 回读提示（她不会主动 restore）；
 *   5) 只切重复读取 / 失败调用 / 超长旧输出。
 * 另测：裁剪计划撞上受保护节点时终点前收；收不回就整轮不动。
 */

const DAY = 24 * 60 * 60 * 1000;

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

function makeHarness({ tokensPerNode = 100, contextWindow = 10_000, pressureTokens, config = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-compactor-noise-'));
  const ctx = {
    tools: { register() { return () => {}; } },
    tokenMeter: {
      measure(session) {
        const nodes = session.surface.nodes.map((seq) => ({ seq, tokens: tokensPerNode }));
        return { nodes, totalTokens: nodes.length * tokensPerNode };
      },
      contextPressure(session) {
        const estimated = session.surface.nodes.length * tokensPerNode;
        return { contextWindow, pressureTokens: pressureTokens ?? estimated };
      },
    },
    get: () => undefined,
    sessions: { async flush() { return true; } },
    logger: { info() {}, warn() {} },
  };
  apply(ctx, { shadowDir: root, autoTrimSummary: false, ...config });
  return { ctx, root };
}

function sys(session) {
  session.append('system/message', {
    message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'system prompt' }], source: { kind: 'system-prompt' } },
  }, { surfaceOp: 'append' });
}

function pair(session, turn, text) {
  session.append('turn/start', { turn });
  session.append('user/message', {
    id: `u${turn}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' },
  }, { surfaceOp: 'append' });
  session.append('assistant/message', {
    message: {
      id: `a${turn}`, role: 'assistant', content: [{ type: 'text', text: `答 ${turn}` }],
      source: { kind: 'model', provider: 'mock', model: 'mock-flash' },
    },
    turn,
    step: 0,
    stream: [],
  }, { surfaceOp: 'append' });
}

function readCall(session, turn, step, callId, filePath) {
  session.append('assistant/message', {
    message: {
      id: `m-${callId}`, role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: 'read', arguments: JSON.stringify({ file_path: filePath }) }],
      source: { kind: 'model', provider: 'mock', model: 'mock-flash' },
    },
    turn,
    step,
    stream: [],
  }, { surfaceOp: 'append' });
}

function readResult(session, turn, step, callId, filePath, text, { time, isError = false } = {}) {
  session.append('tool/result', {
    turn,
    step,
    message: {
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text }],
      isError,
      id: `r-${callId}`,
    },
    meta: { cwd: 'D:/', path: filePath },
  }, { surfaceOp: 'append', time });
}

function bigText(chars = 15_000) {
  const line = '第 12 行：播放量 1234，时长 45s，vis 890，dur 90，点赞 321';
  const lines = [];
  let total = 0;
  for (let i = 0; i < Math.ceil(chars / (line.length + 1)) + 1; i += 1) {
    lines.push(line);
    total += line.length + 1;
    if (total >= chars) break;
  }
  return lines.join('\n').slice(0, chars);
}

test('noiseCut 默认开、参数兜底、可整体关闭', () => {
  const base = noiseCutSettings({});
  assert.equal(base.enabled, true);
  assert.equal(base.protectTurns, 2);
  assert.equal(base.minChars, 12_000);
  assert.equal(base.maxPerRound, 12);
  assert.equal(noiseCutSettings({ noiseCut: false }).enabled, false);
  assert.equal(noiseCutSettings({ noiseCut: { enabled: false } }).enabled, false);
  assert.equal(noiseCutSettings({ noiseCut: { minChars: 10 } }).minChars, 12_000, '低于下限要兜底');
  assert.equal(autoTrimSettings({}).noiseCut.enabled, true, '默认配置也带 noiseCut');
});

test('重复读取：旧的那次卸载成通告，带结论行与回读提示，原文进 shadow', async (t) => {
  // 15 条 × 100 = 1500 / 2100 ≈ 71.4%，切掉一条后 ≈ 66.7% → 压回线下、不叫模型。
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 2100, pressureTokens: 1500 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const session = new LocalSession('noise-dup');
  const yesterday = Date.now() - DAY;
  sys(session);
  pair(session, 1, '一');
  pair(session, 2, '二');
  session.append('turn/start', { turn: 3 });
  session.append('user/message', { id: 'u3', role: 'user', content: [{ type: 'text', text: '看这个文件' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  readCall(session, 3, 1, 'call_a', 'D:/videos/list.md');
  readResult(session, 3, 1, 'call_a', 'D:/videos/list.md', bigText(), { time: yesterday });
  pair(session, 4, '四');
  session.append('turn/start', { turn: 5 });
  readCall(session, 5, 1, 'call_b', 'D:/videos/list.md');
  readResult(session, 5, 1, 'call_b', 'D:/videos/list.md', '短的那次', { time: Date.now() });
  session.append('turn/start', { turn: 6 });
  session.append('assistant/message', {
    message: { id: 'a6', role: 'assistant', content: [{ type: 'text', text: '好' }], source: { kind: 'model' } },
    turn: 6, step: 0, stream: [],
  }, { surfaceOp: 'append' });

  const result = await maybeAutoTrim(ctx, root, session, autoTrimSettings({ autoTrimSummary: false }), new Map());
  assert.ok(result, '应当有小切结果');
  assert.equal(result.summarySource, 'none', '压回线下就不该叫模型');
  assert.equal(result.count, 1);
  assert.match(result.rangeText, /规则小切/);

  const notice = session.events.find((event) => event.type === 'tool/result' && event.data?.message?.source?.part === 'noise-offload');
  assert.ok(notice, '通告节点写进去了');
  const text = notice.data.message.content[0].text;
  assert.equal(notice.data.message.toolCallId, 'call_a', '同 callId，工具配对不断');
  assert.match(text, /播放量 1234/, '结论行要带数字');
  assert.match(text, /context_shadow/, '要给回读提示');
  assert.match(text, /原因：同一文件更早的一次读取/);
  assert.equal(session.events.find((e) => e.data?.message?.toolCallId === 'call_b').data.message.content[0].text, '短的那次', '新的一次不动');

  const shadowFile = fs.readdirSync(path.join(root, session.id), { recursive: true })
    .find((name) => String(name).startsWith('noise-') && String(name).endsWith('.md'));
  assert.ok(shadowFile, '原文要落 shadow');
});

test('记忆文件的读回永远不卸载，哪怕它又大又旧', async (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 1500, pressureTokens: 1100 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = new LocalSession('noise-memory');
  const yesterday = Date.now() - DAY;
  sys(session);
  pair(session, 1, '一');
  pair(session, 2, '二');
  session.append('turn/start', { turn: 3 });
  readCall(session, 3, 1, 'call_d', 'D:/她的/DIARY.md');
  readResult(session, 3, 1, 'call_d', 'D:/她的/DIARY.md', bigText(20000), { time: yesterday });
  pair(session, 4, '四');
  pair(session, 5, '五');

  await maybeAutoTrim(ctx, root, session, autoTrimSettings({ autoTrimSummary: false }), new Map());
  const diaryNode = session.events.find((event) => event.data?.message?.toolCallId === 'call_d');
  assert.ok(diaryNode.data.message.content[0].text.length > 19_000, 'DIARY 的读回不能被替成通告');
  assert.equal(diaryNode.data.message.source.part, undefined);
});

test('最近 2 轮的工具结果不动；昨天没写日记也不影响昨天的候选', async (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 1800, pressureTokens: 1300 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = new LocalSession('noise-recent');
  const yesterday = Date.now() - DAY;
  sys(session);
  pair(session, 1, '一');
  pair(session, 2, '二');
  session.append('turn/start', { turn: 3 });
  readCall(session, 3, 1, 'call_old', 'D:/a.md');
  readResult(session, 3, 1, 'call_old', 'D:/a.md', bigText(), { time: yesterday });
  pair(session, 4, '四');
  session.append('turn/start', { turn: 5 });
  readCall(session, 5, 1, 'call_new', 'D:/b.md');
  readResult(session, 5, 1, 'call_new', 'D:/b.md', bigText(), { time: Date.now() });
  session.append('turn/start', { turn: 6 });
  session.append('assistant/message', {
    message: { id: 'a6', role: 'assistant', content: [{ type: 'text', text: '好' }], source: { kind: 'model' } },
    turn: 6, step: 0, stream: [],
  }, { surfaceOp: 'append' });

  await maybeAutoTrim(ctx, root, session, autoTrimSettings({ autoTrimSummary: false }), new Map());
  // 卸载是「新事件替换旧节点」，所以要看 surface 上现在挂着的那条。
  const onSurface = (callId) => session.surface.nodes
    .map((seq) => session.eventAt(seq))
    .find((event) => event.data?.message?.toolCallId === callId);
  assert.equal(onSurface('call_old').data.message.source.part, 'noise-offload', '第 3 轮的旧输出可以卸载');
  assert.equal(onSurface('call_new').data.message.source.part, undefined, 'turn 5 在第 6 轮的前 2 轮里，不许动');
});

test('今天还没写日记：今天进窗口的工具输出一律不卸载', async (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 1500, pressureTokens: 1100 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = new LocalSession('noise-today');
  sys(session);
  pair(session, 1, '一');
  pair(session, 2, '二');
  session.append('turn/start', { turn: 3 });
  readCall(session, 3, 1, 'call_today', 'D:/c.md');
  readResult(session, 3, 1, 'call_today', 'D:/c.md', bigText(), { time: Date.now() });
  pair(session, 4, '四');
  pair(session, 5, '五');

  await maybeAutoTrim(ctx, root, session, autoTrimSettings({ autoTrimSummary: false }), new Map());
  const node = session.events.find((event) => event.data?.message?.toolCallId === 'call_today');
  assert.equal(node.data.message.source.part, undefined, '今天还没写日记，今天的素材不许卸载');
});

test('裁剪计划撞上受保护节点：终点前收到最近的平衡边界，收不回就整轮不动', () => {
  const mk = (index, { seq = index, balanced = true } = {}) => ({
    index, seq, tokens: 100, startBalanced: true, endBalanced: balanced, hasOpenToolCall: !balanced,
  });
  const inventory = { items: [mk(1), mk(2), mk(3), mk(4), mk(5), mk(6)] };
  const protectedSeqs = new Set([4]);

  const clipped = clipPlanAgainstProtected(inventory, { startIdx: 1, endIdx: 4, released: 300 }, protectedSeqs);
  assert.equal(clipped.endIdx, 2, '要停在受保护节点前最近的平衡边界');
  assert.ok(clipped.released > 0);
  assert.equal(clipped.clippedByProtected, true);

  const blocked = clipPlanAgainstProtected(inventory, { startIdx: 3, endIdx: 4, released: 100 }, protectedSeqs);
  assert.equal(blocked.blocked, 'protected');
  assert.equal(blocked.endIdx, 4, '收不回就保持原计划，由调用方整轮不动');

  const untouched = clipPlanAgainstProtected(inventory, { startIdx: 1, endIdx: 2, released: 200 }, protectedSeqs);
  assert.equal(untouched.endIdx, 2, '没撞上就原样返回');
});

test('省不到一半就不切：短文件重复读取留给模型裁剪', async (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 2100, pressureTokens: 1500 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = new LocalSession('noise-nogain');
  const yesterday = Date.now() - DAY;
  sys(session);
  pair(session, 1, '一');
  pair(session, 2, '二');
  session.append('turn/start', { turn: 3 });
  readCall(session, 3, 1, 'call_s1', 'D:/short.md');
  readResult(session, 3, 1, 'call_s1', 'D:/short.md', bigText(2000), { time: yesterday });
  pair(session, 4, '四');
  session.append('turn/start', { turn: 5 });
  readCall(session, 5, 1, 'call_s2', 'D:/short.md');
  readResult(session, 5, 1, 'call_s2', 'D:/short.md', '新的', { time: Date.now() });
  session.append('turn/start', { turn: 6 });
  session.append('assistant/message', {
    message: { id: 'a6', role: 'assistant', content: [{ type: 'text', text: '好' }], source: { kind: 'model' } },
    turn: 6, step: 0, stream: [],
  }, { surfaceOp: 'append' });

  await maybeAutoTrim(ctx, root, session, autoTrimSettings({ autoTrimSummary: false }), new Map());
  const cut = session.events.find((event) => event.data?.message?.source?.part === 'noise-offload');
  assert.equal(cut, undefined, '通告本身太贵，就不该切');
});
