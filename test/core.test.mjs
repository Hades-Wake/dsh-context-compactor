import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, disableAutoRows, planAutoTrim, autoTrimSettings, maybeAutoTrim, resolveSessionDir, listShadow, provideGateService } from '../index.js';

/**
 * 最小 Session 替身：只实现插件用到的 surface.nodes / eventAt / append / log。
 * 不依赖 @deepseek-ai/dsh-session 或 asar，node test/core.test.mjs 在任何环境可跑。
 */
class MockSession {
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
    if (opts.surfaceOp === 'append') {
      this.surface.nodes.push(event.seq);
    } else if (opts.surfaceOp && typeof opts.surfaceOp === 'object') {
      const startIdx = this.surface.nodes.indexOf(opts.surfaceOp.startSeq);
      const endIdx = this.surface.nodes.indexOf(opts.surfaceOp.endSeq);
      if (startIdx < 0 || endIdx < 0 || startIdx > endIdx) throw new Error('mock: surface replace range is not on the surface');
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

function rid() {
  return Math.random().toString(36).slice(2);
}

function textBlock(text) {
  return { type: 'text', text };
}

function userMsg(text) {
  return { id: `u-${rid()}`, role: 'user', content: [textBlock(text)], source: { kind: 'user' } };
}

function assistantMsg(content) {
  return { id: `a-${rid()}`, role: 'assistant', content, source: { kind: 'model', provider: 'p', model: 'm' } };
}

function toolCallBlock(id, name, args) {
  return { type: 'tool-call', id, name, arguments: args };
}

function toolResultMsg(callId, text) {
  return {
    id: `t-${rid()}`,
    role: 'tool',
    source: { kind: 'tool', callId },
    toolCallId: callId,
    content: [textBlock(text)],
    isError: false,
  };
}

/**
 * surface 结构：
 *   #1 system prompt
 *   #2 user "hello one"
 *   #3 assistant "hi there"
 *   #4 assistant tool-call
 *   #5 tool result
 *   #6 user "hello two"
 *   #7 assistant "answer two"
 *   #8 user "third question"
 *   #9 assistant "third answer"
 */
function buildSession() {
  const session = new MockSession(`session-${rid()}`);
  const assistant = (content, step) => session.append('assistant/message', {
    message: assistantMsg(content),
    turn: 1,
    step,
    stream: [],
  }, { surfaceOp: 'append' });

  session.append('system/message', {
    message: { id: `s-${rid()}`, role: 'system', content: [textBlock('system prompt')], source: { kind: 'system-prompt' } },
  }, { surfaceOp: 'append' });
  session.append('turn/start', { turn: 1 });
  session.append('user/message', userMsg('hello one'), { surfaceOp: 'append' });
  assistant([textBlock('hi there')], 1);
  assistant([toolCallBlock('call-1', 'bash', '{"command":"echo hi"}')], 2);
  session.append('tool/result', { message: toolResultMsg('call-1', 'hi\n') }, { surfaceOp: 'append' });
  session.append('user/message', userMsg('hello two'), { surfaceOp: 'append' });
  assistant([textBlock('answer two')], 3);
  session.append('user/message', userMsg('third question'), { surfaceOp: 'append' });
  assistant([textBlock('third answer')], 4);
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  return session;
}

function estimateEventTokens(event) {
  let text = '';
  if (event.type === 'user/message') {
    text = JSON.stringify(event.data);
  } else if (event.data && event.data.message) {
    text = JSON.stringify(event.data.message);
  } else {
    text = JSON.stringify(event.data);
  }
  return Math.max(1, Math.ceil(text.length / 4));
}

function makeHarness(shadowDir, options = {}) {
  const root = shadowDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-compactor-test-'));
  const registered = new Map();
  const ctx = {
    tools: {
      register(tool) {
        registered.set(tool.name, tool);
        return () => {};
      },
    },
    tokenMeter: {
      measure(session) {
        const nodes = session.surface.nodes.map((seq) => ({
          seq,
          tokens: estimateEventTokens(session.eventAt(seq)),
        }));
        return { nodes, totalTokens: nodes.reduce((total, node) => total + node.tokens, 0) };
      },
      contextPressure() {
        if (!options.contextWindow) return {};
        return {
          contextWindow: options.contextWindow,
          ...(options.pressureTokens === undefined ? {} : { pressureTokens: options.pressureTokens }),
        };
      },
    },
    sessions: {
      async flush() {
        return true;
      },
    },
    logger: { info() {}, warn() {} },
  };
  apply(ctx, { shadowDir: root, ...(options.config || {}) });
  return { registered, root, ctx };
}

async function invoke(harness, name, args, session) {
  const tool = harness.registered.get(name);
  assert.ok(tool, `tool ${name} registered`);
  const result = await tool.execute(args, { agent: { session } });
  assert.equal(typeof result.report, 'string');
  return result.report;
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-compactor-test-'));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不掩盖测试 */ }
  });
  return root;
}

test('inspect lists the surface with turns, roles, kinds and tokens', async (t) => {
  const harness = makeHarness(tempRoot(t));
  const session = buildSession();
  const report = await invoke(harness, 'context_inspect', { include_system: true }, session);
  assert.match(report, /上下文清单/);
  assert.match(report, /#001/);
  assert.match(report, /system/);
  assert.match(report, /tool-result/);
  assert.match(report, /tool-call/);
  assert.match(report, /\[轮 1\]/);
});

test('inspect hides the system head by default and supports last=0', async (t) => {
  const harness = makeHarness(tempRoot(t));
  const session = buildSession();
  const report = await invoke(harness, 'context_inspect', { last: 0 }, session);
  assert.doesNotMatch(report, /#001/);
  assert.match(report, /#002/);
});

test('range by index, seq and token all resolve', async (t) => {
  const harness = makeHarness(tempRoot(t));
  const session = buildSession();

  const byIndex = await invoke(harness, 'context_trim', { from_index: 6, to_index: 7, dry_run: true, intent: '测试三种范围' }, session);
  assert.match(byIndex, /DRY RUN/);
  assert.match(byIndex, /#6–#7/);

  const nodes = [...session.surface.nodes];
  const bySeq = await invoke(harness, 'context_trim', { from_seq: nodes[5], to_seq: nodes[6], dry_run: true }, session);
  assert.match(bySeq, new RegExp(`seq ${nodes[5]}–${nodes[6]}`));

  const inventory = await invoke(harness, 'context_inspect', { last: 0, include_system: true }, session);
  const second = inventory.match(/#002 .*?cum=\s*([\d,]+)/);
  const sixth = inventory.match(/#006 .*?cum=\s*([\d,]+)/);
  assert.ok(second && sixth, 'cumulative tokens are listed');
  const from = Number(second[1].replace(/,/g, '')) + 1;
  const to = Number(sixth[1].replace(/,/g, ''));
  const byToken = await invoke(harness, 'context_trim', { from_token: from, to_token: to, dry_run: true }, session);
  assert.match(byToken, /DRY RUN/);
});

test('boundary refusal: system head, unbalanced tool pair, reversed range', async (t) => {
  const harness = makeHarness(tempRoot(t));
  const session = buildSession();
  const nodesBefore = [...session.surface.nodes];

  await assert.rejects(invoke(harness, 'context_trim', { from_index: 1, to_index: 2, dry_run: false }, session), /第 1 条/);
  await assert.rejects(invoke(harness, 'context_trim', { from_index: 5, to_index: 7, dry_run: false }, session), /工具调用/);
  await assert.rejects(invoke(harness, 'context_trim', { from_index: 7, to_index: 6, dry_run: false }, session), /顺序/);
  assert.deepEqual([...session.surface.nodes], nodesBefore);
});

test('手动裁剪默认不裁受保护节点：起点压在替身消息上就往后挪，force 才放行', async (t) => {
  const harness = makeHarness(tempRoot(t));
  const session = buildSession();
  await invoke(harness, 'context_trim', { from_index: 6, to_index: 7, dry_run: false }, session);

  // 上一刀留下的替身消息现在占住 #6；再裁同一段应该跳过它而不是整段拒绝。
  const again = await invoke(harness, 'context_trim', { from_index: 6, to_index: 7, dry_run: false }, session);
  assert.match(again, /裁剪完成/);
  assert.match(again, /跳过 1 条受保护节点/);

  // 只剩受保护节点可裁时才拒绝，并明确给出 force 这个逃生门。
  await assert.rejects(
    invoke(harness, 'context_trim', { from_index: 6, to_index: 6, dry_run: false }, session),
    /受保护|force/,
  );
});

test('context_summary_probe：真调一次模型但不改会话、不写存档', async (t) => {
  const root = tempRoot(t);
  const harness = makeHarness(root);
  const session = buildSession();
  const before = [...session.surface.nodes];
  const calls = [];
  harness.ctx.get = (key) => (key === 'llm' ? {
    listProviders: () => [{ id: 'deepseek-account', models: [{ id: 'deepseek-flash' }] }],
    stream: (options) => {
      calls.push(options);
      return (async function* () {
        yield { type: 'text-delta', text: '自检：这段在聊三次提问。' };
        yield { type: 'usage', usage: { inputTokens: 900, outputTokens: 20 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  } : undefined);

  const report = await invoke(harness, 'context_summary_probe', { chars: 800 }, session);
  assert.match(report, /摘要自检：成功/);
  assert.match(report, /自检：这段在聊三次提问/);
  assert.match(report, /deepseek-account \/ deepseek-flash/);
  assert.equal(calls.length, 1);
  assert.deepEqual([...session.surface.nodes], before);
  assert.equal(fs.existsSync(path.join(root, session.id)), false);

  // 只给 model、不给 provider 时，挂在会话当前 provider 上试——用来 A/B 换型号。
  calls.length = 0;
  const swapped = await invoke(harness, 'context_summary_probe', { chars: 800, model: 'deepseek-chat' }, session);
  assert.match(swapped, /deepseek-chat/);
  assert.equal(calls.length, 1);
});

test('dry_run changes nothing and writes no shadow', async (t) => {
  const root = tempRoot(t);
  const harness = makeHarness(root);
  const session = buildSession();
  const before = [...session.surface.nodes];
  const report = await invoke(harness, 'context_trim', { from_index: 6, to_index: 7, dry_run: true }, session);
  assert.match(report, /DRY RUN/);
  assert.deepEqual([...session.surface.nodes], before);
  assert.equal(fs.existsSync(path.join(root, session.id)), false);
});

test('trim writes shadow (with intent) then replaces the surface', async (t) => {
  const harness = makeHarness(tempRoot(t));
  const session = buildSession();
  const before = [...session.surface.nodes];
  const report = await invoke(harness, 'context_trim', {
    from_index: 6,
    to_index: 7,
    dry_run: false,
    intent: '在查 token 统计为什么对不上',
    reason: '单元测试',
  }, session);

  assert.match(report, /裁剪完成/);
  const after = [...session.surface.nodes];
  // 0.2.25：替身消息顶掉两条、再在窗口末尾补一条语言锚，节点数不变。
  assert.equal(after.length, before.length);
  assert.notDeepEqual(after, before);

  const dir = path.join(harness.root, session.id);
  const files = fs.readdirSync(dir);
  const jsonFile = files.find((name) => name.endsWith('.json'));
  const mdFile = files.find((name) => name.endsWith('.md'));
  assert.ok(jsonFile && mdFile);
  const entry = JSON.parse(fs.readFileSync(path.join(dir, jsonFile), 'utf8'));
  assert.equal(entry.intent, '在查 token 统计为什么对不上');
  assert.equal(entry.reason, '单元测试');
  assert.equal(entry.range.count, 2);
  assert.ok(entry.items.some((item) => item.text.includes('hello two')));
  assert.match(fs.readFileSync(path.join(dir, mdFile), 'utf8'), /裁这段时我在追：在查 token 统计为什么对不上/);

  const replacement = session.eventAt(after[after.length - 1] ?? after[0]);
  const replacementText = session.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'plugin:dsh-context-compactor' && event.data?.source?.part !== 'tail-anchor')
    .at(-1)?.data.content[0].text ?? '';
  assert.match(replacementText, /裁这段时我在追：在查 token 统计为什么对不上/);
  assert.ok(replacement);

  // 0.2.25：语言锚还要贴着窗口末尾再落一条，离下一轮最近。
  const last = session.eventAt(after[after.length - 1]);
  const lastText = last?.data?.content?.[0]?.text ?? '';
  assert.match(lastText, /思考和回答一律用中文/);
  assert.equal(last?.data?.source?.part, 'tail-anchor');
});

test('shadow write failure leaves the session untouched', async (t) => {
  const root = tempRoot(t);
  const blocker = path.join(root, 'not-a-dir');
  fs.writeFileSync(blocker, 'x', 'utf8');
  const harness = makeHarness(blocker);
  const session = buildSession();
  const before = [...session.surface.nodes];

  await assert.rejects(
    invoke(harness, 'context_trim', { from_index: 6, to_index: 7, dry_run: false }, session),
    /写 shadow 失败/,
  );
  assert.deepEqual([...session.surface.nodes], before);
});

test('shadow search finds text and intent; find_seq locates the entry', async (t) => {
  const harness = makeHarness(tempRoot(t));
  const session = buildSession();
  const trimReport = await invoke(harness, 'context_trim', {
    from_index: 6,
    to_index: 7,
    dry_run: false,
    intent: '在查 token 统计为什么对不上',
  }, session);
  const cutId = trimReport.match(/cut-\d{8}-\d{6}-[a-z0-9]{6}/)[0];
  const seqMatch = trimReport.match(/seq (\d+)–(\d+)/);
  assert.ok(seqMatch, 'trim report carries the seq range');
  const firstSeq = Number(seqMatch[1]);

  const byText = await invoke(harness, 'context_shadow', { action: 'search', query: 'hello two' }, session);
  assert.match(byText, new RegExp(cutId));
  assert.match(byText, /hello two/);

  const byIntent = await invoke(harness, 'context_shadow', { action: 'search', query: 'token 统计' }, session);
  assert.match(byIntent, /intent|在追|token 统计/);

  const missing = await invoke(harness, 'context_shadow', { action: 'search', query: '不存在的词xyz' }, session);
  assert.match(missing, /没有命中/);

  const bySeq = await invoke(harness, 'context_shadow', { action: 'find_seq', seq: firstSeq }, session);
  assert.match(bySeq, new RegExp(cutId));

  const noSeq = await invoke(harness, 'context_shadow', { action: 'find_seq', seq: 9999 }, session);
  assert.match(noSeq, /不在/);
});

test('shadow list, read and restore', async (t) => {
  const harness = makeHarness(tempRoot(t));
  const session = buildSession();
  const trimReport = await invoke(harness, 'context_trim', { from_index: 6, to_index: 7, dry_run: false }, session);
  const cutId = trimReport.match(/cut-\d{8}-\d{6}-[a-z0-9]{6}/)[0];

  const list = await invoke(harness, 'context_shadow', { action: 'list' }, session);
  assert.match(list, new RegExp(cutId));

  const read = await invoke(harness, 'context_shadow', { action: 'read', id: cutId }, session);
  assert.match(read, /hello two/);
  assert.match(read, /answer two/);

  const before = session.surface.nodes.length;
  await assert.rejects(invoke(harness, 'context_shadow', { action: 'restore', id: cutId }, session), /confirm/);
  const restore = await invoke(harness, 'context_shadow', { action: 'restore', id: cutId, confirm: true }, session);
  assert.match(restore, /已恢复/);
  assert.equal(session.surface.nodes.length, before + 1);
});

test('disableAutoRows rewrites nested preset rows and is idempotent', () => {
  const tree = [
    {
      id: 'preset-standard',
      name: '@deepseek-ai/dsh-agent-preset',
      config: {
        id: 'standard',
        plugins: [
          {
            id: 'compaction',
            name: 'cordis:group',
            config: [
              {
                id: 'compaction-basic',
                name: '@deepseek-ai/dsh-compaction-basic',
                config: { thresholdRatio: 0.8, auto: true, headroomTokens: 65536 },
              },
              { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
            ],
          },
        ],
      },
    },
    { id: 'other', name: 'some-plugin', config: {} },
  ];

  const first = disableAutoRows(tree);
  assert.equal(first.matched, 1);
  assert.equal(first.changed, 1);
  const row = first.rows[0].config.plugins[0].config[0];
  assert.equal(row.name, '@deepseek-ai/dsh-compaction-basic', 'name stays untouched');
  assert.equal(row.config.auto, false);
  assert.equal(row.config.thresholdRatio, 0.8, 'other fields preserved');
  assert.equal(row.config.headroomTokens, 65536);
  assert.equal(row.disabled, undefined, 'never writes disabled');
  assert.equal(first.rows[1], tree[1], 'unrelated rows keep identity');

  const second = disableAutoRows(first.rows);
  assert.equal(second.matched, 1);
  assert.equal(second.changed, 0, 'already-auto:false is not rewritten twice');
  assert.equal(second.rows[0], first.rows[0], 'unchanged tree keeps identity');
});

test('disableAutoRows finds the engine in a bare group config array', () => {
  const rows = [
    {
      id: 'compaction',
      name: 'cordis:group',
      config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: {} },
      ],
    },
  ];
  const result = disableAutoRows(rows);
  assert.equal(result.changed, 1);
  assert.equal(result.rows[0].config[0].config.auto, false);
});

test('autoTrimSettings defaults to 0.70 and accepts an override', () => {
  assert.equal(autoTrimSettings({}).threshold, 0.7);
  assert.equal(autoTrimSettings({}).enabled, true);
  assert.equal(autoTrimSettings({ autoTrimThreshold: 0.02 }).threshold, 0.02);
  assert.equal(autoTrimSettings({ autoTrimThreshold: 5 }).threshold, 0.7);
  assert.equal(autoTrimSettings({ autoTrimEnabled: false }).enabled, false);
});

test('planAutoTrim starts at #2 and stops at the first balanced 10% release', () => {
  const inventory = {
    totalTokens: 1000,
    items: [
      { index: 1, tokens: 100, endBalanced: true },
      { index: 2, tokens: 500, endBalanced: false },
      { index: 3, tokens: 100, endBalanced: true },
      { index: 4, tokens: 100, endBalanced: true },
      { index: 5, tokens: 200, endBalanced: true },
    ],
  };
  assert.deepEqual(planAutoTrim(inventory, 0.1), { startIdx: 1, endIdx: 2 });
  assert.equal(planAutoTrim({ totalTokens: 1000, items: inventory.items.slice(0, 3) }, 0.1), null, 'too few nodes');
  const unbalanced = {
    totalTokens: 1000,
    items: inventory.items.map((item) => ({ ...item, endBalanced: false })),
  };
  assert.equal(planAutoTrim(unbalanced, 0.1), null);
});

test('maybeAutoTrim fires over threshold with an auto intent and respects cooldown', async (t) => {
  // 窗口 1000、压力 750（75%），上限按窗口算 400；surface 只有三百多，不会被 40 这种小上限卡住。
  const harness = makeHarness(tempRoot(t), { contextWindow: 1000, pressureTokens: 750 });
  const session = buildSession();
  const settings = { enabled: true, threshold: 0.7 };
  const cooldowns = new Map();
  const beforeNodes = session.surface.nodes.length;

  const result = await maybeAutoTrim(harness.ctx, harness.root, session, settings, cooldowns);
  assert.ok(result, 'auto trim ran');
  assert.match(result.intent, /^自动：压力 \d+\.\d%；开头是「/);
  // 0.2.25：两条被一条替身顶掉、末尾再补一条语言锚，节点数正好扯平。
  assert.equal(session.surface.nodes.length, beforeNodes, 'two nodes replaced by one, plus one tail anchor');

  const replacement = session.events
    .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'plugin:dsh-context-compactor' && event.data?.source?.part !== 'tail-anchor')
    .at(-1);
  assert.ok(replacement, 'replacement message appended');
  assert.match(replacement.data.content[0].text, /自动：压力/);

  const dir = path.join(harness.root, session.id);
  assert.ok(fs.readdirSync(dir).some((name) => name.endsWith('.json')));

  const afterFirst = [...session.surface.nodes];
  const second = await maybeAutoTrim(harness.ctx, harness.root, session, settings, cooldowns);
  assert.equal(second, null, 'cooldown blocks a second run');
  assert.deepEqual([...session.surface.nodes], afterFirst);
});

test('maybeAutoTrim 按 pressureTokens 判定，不用 surface totalTokens', async (t) => {
  // 验证判定口径：压力到线就裁，哪怕 surface 量看着还小。
  // （2026-12-09 一度误判「旧代码永远不触发」，实测 18:44 触发过一次；这两条测的是口径，不是补 bug。）
  const harness = makeHarness(tempRoot(t), { contextWindow: 1000, pressureTokens: 750 });
  const session = buildSession();
  const result = await maybeAutoTrim(
    harness.ctx,
    harness.root,
    session,
    { enabled: true, threshold: 0.7 },
    new Map(),
  );
  assert.ok(result, 'pressureTokens 超阈值就该裁，哪怕 surface 很小');
  assert.match(result.intent, /^自动：压力 75\.0%；开头是「/);
});

test('maybeAutoTrim 在 pressureTokens 缺席时退到 surface 量', async (t) => {
  const harness = makeHarness(tempRoot(t), { contextWindow: 1000 });
  const session = buildSession();
  const measurement = harness.ctx.tokenMeter.measure(session);
  assert.ok(measurement.totalTokens / 1000 < 0.7, 'surface 量确实低于阈值');
  const result = await maybeAutoTrim(
    harness.ctx,
    harness.root,
    session,
    { enabled: true, threshold: 0.7 },
    new Map(),
  );
  assert.equal(result, null, '没有压力采样就不该乱裁');
});

test('第二次自动裁剪的开头片段不会指回替身消息', async (t) => {
  const harness = makeHarness(tempRoot(t), { contextWindow: 100 });
  const session = buildSession();
  const settings = { enabled: true, threshold: 0.7 };
  const first = await maybeAutoTrim(harness.ctx, harness.root, session, settings, new Map());
  assert.ok(first, '第一次应当裁掉一段');
  const second = await maybeAutoTrim(harness.ctx, harness.root, session, settings, new Map());
  // 第二次可能因为剩的节点不够平衡而返回 null；只要它裁了，intent 就不能指回自己写的替身消息。
  if (second) {
    assert.ok(!second.intent.includes('上下文裁剪'), `intent 指回了替身消息：${second.intent}`);
  }
});

test('一个坏 JSON 不会让 listShadow 全线报错', (t) => {
  const root = tempRoot(t);
  const dir = resolveSessionDir(root, 'session-x');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'good.json'), JSON.stringify({ cutId: 'cut-1', createdAt: '2026-12-09T00:00:00Z' }));
  fs.writeFileSync(path.join(dir, 'bad.json'), '{ this is not json');
  const entries = listShadow(root, 'session-x');
  assert.equal(entries.length, 1, '坏文件被跳过，好文件照常列出来');
  assert.equal(entries[0].cutId, 'cut-1');
});

test('planAutoTrim 按目标 token 数停：松、稠密、凑不够三种情况', () => {
  // 10 条可控大小的条目，每条都能平衡停。
  const make = (sizes) => ({
    totalTokens: sizes.reduce((a, b) => a + b, 0) + 100,
    items: [{ index: 1, tokens: 100, startBalanced: true, endBalanced: true }].concat(
      sizes.map((tokens, i) => ({ index: i + 2, tokens, startBalanced: true, endBalanced: true })),
    ),
  });

  // 1) 松：只需要一点点，裁一两条就够
  const loose = make([100, 100, 100, 100, 100, 100, 100, 100, 100]);
  const p1 = planAutoTrim(loose, 0, { targetTokens: 250, maxReleaseRatio: 0.4, allowPartial: true });
  assert.ok(p1, '应当找到断点');
  assert.equal(p1.reached, true, '松的情况应当达到目标');
  assert.ok(p1.released >= 250, `释放量要够 ${p1.released}`);
  assert.ok(p1.endIdx <= 3, `不该多裁，实际停在 ${p1.endIdx}`);

  // 2) 稠密：目标大，要裁掉一大半
  const dense = make([500, 500, 500, 500, 500, 500, 500, 500, 500]);
  const p2 = planAutoTrim(dense, 0, { targetTokens: 2000, maxReleaseRatio: 1, allowPartial: true });
  assert.ok(p2, '应当找到断点');
  assert.equal(p2.reached, true);
  assert.ok(p2.released >= 2000, `释放量要够 ${p2.released}`);

  // 3) 单次上限生效：要 5000，但上限 40%，只能按上限裁
  const capped = planAutoTrim(dense, 0, { targetTokens: 5000, maxReleaseRatio: 0.4, allowPartial: true });
  assert.ok(capped);
  assert.equal(capped.clipped, true, '请求量超过单次上限时应当标记 clipped');
  assert.equal(capped.target, Math.round(capped.target), '目标应当是有限值');
  assert.ok(capped.target <= dense.totalTokens * 0.4 + 1, '目标不超过上限');

  // 4) 凑不够：所有条目加起来都不到目标，裁到底并标 reached=false
  const tiny = make([10, 10, 10]);
  const p4 = planAutoTrim(tiny, 0, { targetTokens: 99999, maxReleaseRatio: 1, allowPartial: true });
  assert.ok(p4, '凑不够也要给出裁到底的方案');
  assert.equal(p4.reached, false, '凑不够应当标 reached=false');
  assert.equal(p4.endIdx, tiny.items.length - 2, '应当裁到最后一个能停的位置');
});

test('resolveSessionDir 挡住路径穿越和非法 id', () => {
  const root = path.join(os.tmpdir(), 'shadow-root');
  assert.match(resolveSessionDir(root, 'session-abc-123'), /session-abc-123$/);
  for (const bad of ['../evil', '..\\evil', '../../etc', 'C:\\Windows', '/etc/passwd', '', '   ']) {
    assert.throws(() => resolveSessionDir(root, bad), /非法|逃出|不能为空/, `应当拒绝：${JSON.stringify(bad)}`);
  }
  assert.throws(() => resolveSessionDir(root, '..'), /非法|逃出/);
  assert.throws(() => resolveSessionDir(root, '.'), /非法|逃出/);
});

test('takeOverOfficialAuto 默认跟随 autoTrimEnabled', () => {
  const calls = [];
  const makeCtx = () => ({
    tools: { register() { return () => {}; } },
    tokenMeter: {
      measure() { return { nodes: [], totalTokens: 0 }; },
      contextPressure() { return {}; },
    },
    sessions: { async flush() { return true; } },
    logger: { info() {}, warn() {} },
    on(name) { calls.push(name); },
    provide() {},
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-compactor-takeover-'));
  try {
    apply(makeCtx(), { shadowDir: root, autoTrimEnabled: false });
    assert.equal(calls.includes('internal/config'), false, '手动模式默认不接管官方自动压缩');

    calls.length = 0;
    apply(makeCtx(), { shadowDir: root, autoTrimEnabled: false, takeOverOfficialAuto: true });
    assert.equal(calls.includes('internal/config'), true, '显式 true 时仍然接管');

    calls.length = 0;
    apply(makeCtx(), { shadowDir: root, autoTrimEnabled: true });
    assert.equal(calls.includes('internal/config'), true, '自动模式默认接管');

    calls.length = 0;
    apply(makeCtx(), { shadowDir: root, autoTrimEnabled: true, takeOverOfficialAuto: false });
    assert.equal(calls.includes('internal/config'), false, '显式 false 时不接管');
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不掩盖测试 */ }
  }
});

test('crossSessionAccess off 挡住其他会话，不回显是否存在', async (t) => {
  const harness = makeHarness(tempRoot(t));
  const current = buildSession();
  const other = buildSession();
  await invoke(harness, 'context_trim', { from_index: 6, to_index: 7, dry_run: false }, other);

  await assert.rejects(
    invoke(harness, 'context_shadow', { action: 'list', session: other.id }, current),
    /未授权访问其他会话/,
  );
});

test('crossSessionAccess read 允许跨会话读取，不许恢复或 clean-all', async (t) => {
  const harness = makeHarness(tempRoot(t), { config: { crossSessionAccess: 'read' } });
  const current = buildSession();
  const other = buildSession();
  const report = await invoke(harness, 'context_trim', { from_index: 6, to_index: 7, dry_run: false }, other);
  const cutId = report.match(/cut-\d{8}-\d{6}-[a-z0-9]{6}/)[0];

  const list = await invoke(harness, 'context_shadow', { action: 'list', session: other.id }, current);
  assert.match(list, new RegExp(other.id));

  const read = await invoke(harness, 'context_shadow', { action: 'read', id: cutId, session: other.id }, current);
  assert.match(read, /hello two/);

  await assert.rejects(
    invoke(harness, 'context_shadow', { action: 'restore', id: cutId, confirm: true, session: other.id }, current),
    /恢复只允许当前会话/,
  );
  await assert.rejects(
    invoke(harness, 'context_shadow', { action: 'clean', all: true, confirm: true }, current),
    /crossSessionAccess: "all"/,
  );
});

test('crossSessionAccess all 允许 clean all，但仍不许恢复其他会话', async (t) => {
  const harness = makeHarness(tempRoot(t), { config: { crossSessionAccess: 'all' } });
  const current = buildSession();
  const other = buildSession();
  await invoke(harness, 'context_trim', { from_index: 6, to_index: 7, dry_run: false }, other);
  const report = await invoke(harness, 'context_trim', { from_index: 6, to_index: 7, dry_run: false }, other);
  const cutId = report.match(/cut-\d{8}-\d{6}-[a-z0-9]{6}/)[0];

  const clean = await invoke(harness, 'context_shadow', { action: 'clean', all: true, max_bytes: 1, confirm: true }, current);
  assert.match(clean, /已删除\s+:\s+[1-9]/);

  await assert.rejects(
    invoke(harness, 'context_shadow', { action: 'restore', id: cutId, confirm: true, session: other.id }, current),
    /恢复只允许当前会话/,
  );
});

// ---------------------------------------------------------------------------
// provideGateService：rc.1 回归（2026-12-13）
// 旧实现在数组字面量里取 ctx.root，rc.1 对未声明属性会抛
// `cannot get property "root" without inject`，导致 gate 永远不提供、
// 内置 preset 全 pending。下面用会抛 .root 的 Proxy 复现那种 ctx。
// ---------------------------------------------------------------------------

function makeRc1Ctx({ provideWorks = true } = {}) {
  const provided = [];
  const base = {
    logger: { warn() {}, info() {} },
    reflect: undefined,
  };
  return {
    provided,
    ctx: new Proxy(base, {
      get(target, prop) {
        if (prop === 'root') throw new Error('cannot get property "root" without inject');
        if (prop === 'provide') {
          return (name) => {
            if (!provideWorks) throw new Error('provide is not available');
            provided.push(name);
          };
        }
        return target[prop];
      },
    }),
  };
}

test('provideGateService 在 rc.1 那种 .root 会抛的 ctx 下仍能 provide', () => {
  const { ctx, provided } = makeRc1Ctx();
  const state = { rewrites: 0 };
  assert.equal(provideGateService(ctx, state), true);
  assert.equal(state.gate, true);
  assert.deepEqual(provided, ['contextCompactorGate']);
});

test('provideGateService 在 provide 不可用时不抛、只降级', () => {
  const { ctx } = makeRc1Ctx({ provideWorks: false });
  const state = { rewrites: 0 };
  assert.equal(provideGateService(ctx, state), false);
  assert.equal(state.gate, false);
});

