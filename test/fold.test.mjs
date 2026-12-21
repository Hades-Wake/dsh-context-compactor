import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, autoTrimSettings, foldSystemReminders } from '../index.js';

/**
 * 0.2.20：折叠宿主的英文 <system-reminder>。
 * 12-21 实测：一个会话里 116 条 reminder、176,837 个拉丁字母，占窗口约 17%。
 * 这里钉住三条：只折纯提醒、最近的留着、真人消息一个字不动。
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
}

const REMINDER_TEXT = `<system-reminder> The following workspace instructions are relevant to your work. ${'Use them as guidance when applicable. '.repeat(6)}</system-reminder>`;

function textOf(event) {
  const message = event?.data?.message ?? event?.data;
  const parts = Array.isArray(message?.content) ? message.content : [];
  return parts.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n');
}

/** 1 条 system + pairs 组「提醒/用户/助手」。 */
function buildSession(pairs) {
  const session = new TinySession(`fold-${Math.random().toString(36).slice(2, 8)}`);
  session.append('system/message', {
    message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'system prompt' }], source: { kind: 'system-prompt' } },
  }, { surfaceOp: 'append' });
  for (let i = 0; i < pairs; i += 1) {
    session.append('user/message', {
      id: `r${i}`, role: 'user', content: [{ type: 'text', text: REMINDER_TEXT }], source: { kind: 'system-reminder' },
    }, { surfaceOp: 'append' });
    session.append('user/message', {
      id: `u${i}`, role: 'user', content: [{ type: 'text', text: `第 ${i} 句：真人说的话，不能动。` }], source: { kind: 'user' },
    }, { surfaceOp: 'append' });
    session.append('assistant/message', {
      message: { id: `a${i}`, role: 'assistant', content: [{ type: 'text', text: `第 ${i} 答。` }], source: { kind: 'model' } },
      turn: 1,
      step: i,
      stream: [],
    }, { surfaceOp: 'append' });
  }
  return session;
}

function makeCtx({ tokensPerNode = 100, contextWindow = 10000, config = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-compactor-fold-'));
  const ctx = {
    tools: { register() { return () => {}; } },
    tokenMeter: {
      measure(session) {
        const nodes = session.surface.nodes.map((seq) => ({ seq, tokens: tokensPerNode }));
        return { nodes, totalTokens: nodes.length * tokensPerNode };
      },
      contextPressure(session) {
        return { contextWindow, pressureTokens: session.surface.nodes.length * tokensPerNode };
      },
    },
    get: () => undefined,
    sessions: { async flush() { return true; } },
    logger: { info() {}, warn() {} },
  };
  apply(ctx, { shadowDir: root, ...config });
  return { ctx, root };
}

test('折叠旧提醒：只折纯提醒，最近的留着，真人消息不动', async (t) => {
  const { ctx, root } = makeCtx({ tokensPerNode: 100, contextWindow: 10000, config: { foldKeepRecent: 8 } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(10); // 31 条 → 3100/10000 = 31%

  const settings = autoTrimSettings({ foldKeepRecent: 8, foldBatchMin: 0 });
  const result = await foldSystemReminders(ctx, session, settings);
  assert.ok(result.folded > 0, `应该折掉几条，实际 ${result.folded}`);

  const texts = session.surface.nodes.map((seq) => textOf(session.eventAt(seq)));
  const reminders = texts.filter((text) => text.trimStart().startsWith('<system-reminder>'));
  const stubs = texts.filter((text) => text.startsWith('[系统提醒已折叠'));
  assert.ok(stubs.length > 0, '要有存根');
  assert.ok(reminders.length > 0, '最近的提醒得留着');

  // 最后 8 条 surface 里的提醒一条都不许动
  const tail = session.surface.nodes.slice(-8).map((seq) => textOf(session.eventAt(seq)));
  assert.ok(tail.some((text) => text.trimStart().startsWith('<system-reminder>')), '尾巴里的提醒要原样留着');

  // 真人消息一条不少
  const human = texts.filter((text) => /真人说的话/.test(text));
  assert.equal(human.length, 10, '十句真人话一句都不能丢');

  // 再跑一次不应该继续折（存根不匹配提醒）
  const again = await foldSystemReminders(ctx, session, settings);
  assert.equal(again.folded, 0, '存根不该被二次折叠');
});

test('低于阈值不折；关掉开关就一条不动', async (t) => {
  const low = makeCtx({ tokensPerNode: 10, contextWindow: 100000, config: {} });
  t.after(() => fs.rmSync(low.root, { recursive: true, force: true }));
  const session = buildSession(3);
  const skipped = await foldSystemReminders(low.ctx, session, autoTrimSettings({ foldBatchMin: 0 }));
  assert.equal(skipped.folded, 0);
  assert.equal(skipped.skipped, 'below');

  const off = makeCtx({ tokensPerNode: 100, contextWindow: 10000, config: { foldReminders: false } });
  t.after(() => fs.rmSync(off.root, { recursive: true, force: true }));
  const session2 = buildSession(10);
  const disabled = await foldSystemReminders(off.ctx, session2, autoTrimSettings({ foldReminders: false }));
  assert.equal(disabled.folded, 0);
  assert.equal(disabled.skipped, 'off');
});

test('攒够 foldBatchMin 才折：5 条不动，8 条一起折', async (t) => {
  const { ctx, root } = makeCtx({ tokensPerNode: 100, contextWindow: 6000, config: {} });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 7 组：1 + 7×3 = 22 条，扣掉最近 8 条，候选 5 条提醒（位置 1/4/7/10/13）
  const few = buildSession(7);
  const first = await foldSystemReminders(ctx, few, autoTrimSettings({}));
  assert.equal(first.folded, 0, '不足 8 条先不折');
  assert.equal(first.skipped, 'batch');
  assert.equal(first.pending, 5);
  assert.ok(
    few.surface.nodes.map((seq) => textOf(few.eventAt(seq))).some((text) => text.trimStart().startsWith('<system-reminder>')),
    '没折就都还在',
  );

  // 10 组 = 1 + 30 条，扣掉最近 8 条正好 8 条候选
  const enough = buildSession(10);
  const second = await foldSystemReminders(ctx, enough, autoTrimSettings({}));
  assert.equal(second.folded, 8, `攒满应当一次折 8 条，实际 ${second.folded}`);
});

test('带真人内容的混合消息不算纯提醒', async (t) => {
  const { ctx, root } = makeCtx({ tokensPerNode: 100, contextWindow: 10000, config: {} });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSession(10);
  // 把第 2 条提醒换成「提醒 + 真人问题」混排
  const seq = session.surface.nodes[7];
  const event = session.eventAt(seq);
  event.data.content = [{ type: 'text', text: `${REMINDER_TEXT}\n\n这行是真人写的，别折。` }];

  await foldSystemReminders(ctx, session, autoTrimSettings({ foldBatchMin: 0 }));
  const mixed = textOf(session.eventAt(seq));
  assert.ok(mixed.includes('别折'), '带真人内容的消息必须原样留着');
});

