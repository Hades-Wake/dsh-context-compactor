import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, autoTrimSettings, findMemo, maybeAutoTrim, maybeRemind, hydrateRemindState, flushRemindState } from '../index.js';

/**
 * 0.2.9：她自己写的备忘录要原样留在窗口里。
 * 会话（她按提醒写【留存备忘】）和插件（认出标记、裁不掉就整段搬）两头配合。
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

/** 4 组对话，指定位置那条助手消息改成她手写的【留存备忘】。 */
function buildSessionWithMemo(memoPos, body = '这段是我自己写的：他今天说我像在躲，我确实躲了一下。') {
  const session = new TinySession(`memo-${Math.random().toString(36).slice(2, 8)}`);
  session.append('system/message', {
    message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'system prompt' }], source: { kind: 'system-prompt' } },
  }, { surfaceOp: 'append' });
  session.append('turn/start', { turn: 1 });
  for (let i = 0; i < 4; i += 1) {
    session.append('user/message', {
      id: `u${i}`, role: 'user', content: [{ type: 'text', text: `第 ${i} 问：这是很长的中文提问内容。` }], source: { kind: 'user' },
    }, { surfaceOp: 'append' });
    const text = i === memoPos ? `【留存备忘】\n${body}\n【/留存备忘】\n写完继续。` : `第 ${i} 答：这是同样长的中文回答内容。`;
    session.append('assistant/message', {
      message: {
        id: `a${i}`, role: 'assistant', content: [{ type: 'text', text }],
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

function makeHarness({ tokensPerNode = 100, contextWindow = 1000, pressureTokens, config = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-compactor-memo-'));
  const llm = {
    listProviders() {
      return [{ id: 'mock', models: [{ id: 'mock-flash' }] }];
    },
    async *stream() {
      yield { type: 'text-delta', index: 0, text: '模型摘要。' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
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
    get: (name) => (name === 'llm' ? llm : undefined),
    sessions: { async flush() { return true; } },
    logger: { info() {}, warn() {} },
  };
  apply(ctx, { shadowDir: root, ...config });
  return { ctx, root };
}

const pointerText = (session) =>
  session.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'plugin:dsh-context-compactor' && event.data?.source?.part !== 'tail-anchor')
    .at(-1).data.content[0].text;

test('findMemo：只认最近一份、按收尾标记截断、取不到就跳过', () => {
  const event = (text) => ({
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
  });
  const text = '前面的话\n【留存备忘】\n第一段\n【/留存备忘】\n后面的话\n【留存备忘】\n第二段，最近这份\n【/留存备忘】';
  const inventory = {
    items: [{ index: 1, turn: 1, role: 'assistant' }, { index: 2, turn: 1, role: 'assistant' }],
    events: [event('没有标记的一条'), event(text)],
  };
  const memo = findMemo(inventory, '【留存备忘】');
  assert.ok(memo, '应当认出备忘录');
  assert.equal(memo.index, 2);
  assert.equal(memo.text, '第二段，最近这份');
  assert.equal(findMemo(inventory, '【不存在的标记】'), null);
});

test('备忘录在尾部：裁剪停在它前面，那段原样还在 surface 里', async (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 1000, config: { autoTrimSummary: false } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSessionWithMemo(2); // 备忘录在第 7 个节点
  const memoSeq = session.surface.nodes[6];
  const result = await maybeAutoTrim(ctx, root, session, autoTrimSettings({ autoTrimSummary: false }), new Map());
  assert.ok(result, '应当裁');
  assert.ok(session.surface.nodes.includes(memoSeq), '她写的那条不能被裁掉');
  assert.doesNotMatch(pointerText(session), /我自己写的备忘/, '停得下来时不用重复搬一份');
});

test('备忘录太靠前裁不住时：整段原文搬进替身消息，不靠模型转述', async (t) => {
  const { ctx, root } = makeHarness({ tokensPerNode: 100, contextWindow: 1000, config: { autoTrimSummary: false } });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = buildSessionWithMemo(0); // 备忘录在第 3 个节点，太靠前
  const body = '这段是我自己写的：他今天说我像在躲，我确实躲了一下。';
  const result = await maybeAutoTrim(ctx, root, session, autoTrimSettings({ autoTrimSummary: false }), new Map());
  assert.ok(result, '应当裁');
  const text = pointerText(session);
  assert.match(text, /我自己写的备忘/);
  assert.ok(text.includes(body), '原文要一个字不改地搬进去');
  // 搬的是正文：标记行本身不当作正文的一部分（摘要里可能引用原文，那属于别的事）
  const memoBlock = text.slice(text.indexOf('【我自己写的备忘'), text.indexOf('（以上是我自己写的'));
  assert.doesNotMatch(memoBlock, /【留存备忘】/);
});

test('findMemo：工具结果里的标记字面量不算备忘，行中间的也不算', () => {
  const toolEvent = {
    type: 'tool/result',
    data: { content: [{ type: 'text', text: '{"ev":"apply","memoMarker":"【留存备忘】","memoGuard":true}' }] },
  };
  const assistantEvent = {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: '他说【留存备忘】这个词挺绕的' }] } },
  };
  const inventory = {
    items: [{ index: 1, turn: 1, role: 'tool' }, { index: 2, turn: 1, role: 'assistant' }],
    events: [toolEvent, assistantEvent],
  };
  assert.equal(findMemo(inventory, '【留存备忘】'), null, '这两种都不是她自己写的备忘');
});

test('findMemo：粗体、列表、引用、方括号这些写法都要认出来', () => {
  const ev = (text) => ({
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
  });
  const body = '他今天说我像在躲，我确实躲了一下；不过我不打算改。';
  const forms = [
    `**【留存备忘】**\n${body}\n**【/留存备忘】**`,
    `1. 【留存备忘】\n${body}`,
    `> 【留存备忘】\n${body}`,
    `[留存备忘]\n${body}\n[/留存备忘]`,
    `【留存备忘】：${body}`,
  ];
  for (const text of forms) {
    const inventory = { items: [{ index: 1, turn: 1, role: 'assistant' }], events: [ev(text)] };
    const memo = findMemo(inventory, '【留存备忘】');
    assert.ok(memo, `这种写法应当认出来：${text.slice(0, 16)}`);
    assert.match(memo.text, /他今天说我像在躲/);
  }
});

test('findMemo：句子中间的引用、正文太短的空壳都不算', () => {
  const ev = (text) => ({
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
  });
  const cases = [
    '他说【留存备忘】这个词挺绕的，先别管它。',
    '【留存备忘】见上。',
  ];
  for (const text of cases) {
    const inventory = { items: [{ index: 1, turn: 1, role: 'assistant' }], events: [ev(text)] };
    assert.equal(findMemo(inventory, '【留存备忘】'), null, `不该认：${text}`);
  }
});

test('findMemo：正文里的路径/半截括号不能把备忘截断', () => {
  const body = '这段我自己写：他说的那句我记住了，先不改。原文在 [/tmp/x.log] 里，路径不是结尾标记。';
  const text = `【留存备忘】\n${body}\n【/留存备忘】`;
  const inventory = {
    items: [{ index: 1, turn: 1, role: 'assistant' }],
    events: [{ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } }],
  };
  const memo = findMemo(inventory, '【留存备忘】');
  assert.ok(memo);
  assert.match(memo.text, /路径不是结尾标记/);
  assert.doesNotMatch(memo.text, /【\/留存备忘】/);
});

test('阈值提醒：提醒之后她写过备忘就不再催；备忘比提醒早则照常再提醒', (t) => {
  // 0.2.22（C）：12-26 真机 22:30、23:21 连发两条，压力卡在 62% 不降，
  // 而她已经按提醒写过备忘——提醒该停。
  const { ctx, root } = makeHarness({
    tokensPerNode: 100,
    contextWindow: 2500,
    pressureTokens: 1700,
    config: { remindCooldownMs: 0, remindAsPrompt: false },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = autoTrimSettings({ remindCooldownMs: 0, remindAt: 0.62, remindAsPrompt: false });
  const reminders = new Map();

  const session = buildSessionWithMemo(0); // 备忘在前段，比任何提醒都早
  assert.ok(maybeRemind(ctx, session, settings, reminders), '第一次过线应当提醒');

  session.append('user/message', {
    id: 'u-later', role: 'user', content: [{ type: 'text', text: '继续聊两句。' }], source: { kind: 'user' },
  }, { surfaceOp: 'append' });
  assert.ok(maybeRemind(ctx, session, settings, reminders), '旧的备忘不算做过，照常提醒');

  session.append('assistant/message', {
    message: {
      id: 'a-later', role: 'assistant',
      content: [{ type: 'text', text: '【留存备忘】\n这次是提醒之后新写的那段，只留判断和没做完的。\n【/留存备忘】' }],
      source: { kind: 'model' },
    },
    turn: 1,
    step: 0,
    stream: [],
  }, { surfaceOp: 'append' });
  assert.equal(maybeRemind(ctx, session, settings, reminders), null, '提醒之后写过备忘，就不再催');

  // 压力回落到线以下（裁剪过）→ 冷却记录被清掉，下次过线重新提醒
  const low = makeHarness({ tokensPerNode: 100, contextWindow: 2500, pressureTokens: 1500, config: { remindCooldownMs: 0 } });
  t.after(() => fs.rmSync(low.root, { recursive: true, force: true }));
  assert.equal(maybeRemind(low.ctx, session, settings, reminders), null, '60% 还宽裕，不提醒');
  assert.ok(maybeRemind(ctx, session, settings, reminders), '回落后再涨回来，重新提醒一次');
});

test('提醒状态落盘：重启后仍记得她写过备忘，不再多催一次', (t) => {
  // 12-26 23:36 重启后立刻又提醒一次，把她 23:21 刚写的备忘反衬成旧账。
  const { ctx, root } = makeHarness({
    tokensPerNode: 100,
    contextWindow: 2500,
    pressureTokens: 1700,
    config: { remindCooldownMs: 0, remindAsPrompt: false },
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = autoTrimSettings({ remindCooldownMs: 0, remindAt: 0.62, remindAsPrompt: false });
  const session = buildSessionWithMemo(0);
  const stateFile = path.join(root, 'remind-state.json');
  const live = new Map();

  assert.ok(maybeRemind(ctx, session, settings, live), '第一次过线提醒');
  session.append('user/message', {
    id: 'u-band', role: 'user', content: [{ type: 'text', text: '接着聊。' }], source: { kind: 'user' },
  }, { surfaceOp: 'append' });
  session.append('assistant/message', {
    message: {
      id: 'a-band', role: 'assistant',
      content: [{ type: 'text', text: '【留存备忘】\n这条是带里新写的，重启后也该算数。\n【/留存备忘】' }],
      source: { kind: 'model' },
    },
    turn: 1,
    step: 0,
    stream: [],
  }, { surfaceOp: 'append' });
  assert.equal(maybeRemind(ctx, session, settings, live), null, '写过就停');
  flushRemindState(stateFile, live);

  const afterRestart = new Map();
  hydrateRemindState(stateFile, afterRestart);
  assert.equal(maybeRemind(ctx, session, settings, afterRestart), null, '重启后仍认这条备忘，不再提醒');
});

