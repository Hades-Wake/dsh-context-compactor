import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  apply,
  buildDigest,
  cloneWith,
  disableAutoRows,
  listShadow,
  planAutoTrim,
  pruneRoot,
  pruneShadow,
  provideGateService,
  resolveSessionDir,
  retentionSettings,
} from '../index.js';

/**
 * 这一组测的是 2026-12-09 那批工程债：
 *   保留策略 / 清理命令、索引、异步搜索、gate 降级、原型保留、规则摘要、keepHead。
 * core.test.mjs 的 19 条断言一条没动。
 */

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-compactor-debt-'));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不掩盖测试 */ }
  });
  return root;
}

function seedCut(root, sessionId, cutId, createdAt, text = 'hello two') {
  const dir = resolveSessionDir(root, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const entry = {
    version: 1,
    cutId,
    session: sessionId,
    createdAt,
    intent: '测试',
    reason: '',
    range: { fromIndex: 2, toIndex: 3, startSeq: 1, endSeq: 2, count: 2, tokens: 10 },
    items: [{ index: 2, seq: 1, turn: 1, role: 'user', kind: 'chat', tokens: 10, text }],
  };
  fs.writeFileSync(path.join(dir, `${cutId}.json`), JSON.stringify(entry, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, `${cutId}.md`), `# ${cutId}\n`, 'utf8');
  return dir;
}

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
    if (opts.surfaceOp === 'append') this.surface.nodes.push(event.seq);
    return event;
  }

  eventAt(seq) {
    return this.events[seq];
  }

  get log() {
    return this.events;
  }
}

function makeHarness(root, config = {}) {
  const registered = new Map();
  const ctx = {
    tools: { register(tool) { registered.set(tool.name, tool); return () => {}; } },
    tokenMeter: {
      measure(session) {
        const nodes = session.surface.nodes.map((seq) => ({ seq, tokens: 10 }));
        return { nodes, totalTokens: nodes.length * 10 };
      },
      contextPressure() {
        return {};
      },
    },
    sessions: { async flush() { return true; } },
    logger: { info() {}, warn() {} },
  };
  apply(ctx, { shadowDir: root, ...config });
  return { registered };
}

async function invoke(harness, name, args, session) {
  const tool = harness.registered.get(name);
  assert.ok(tool, `tool ${name} registered`);
  const result = await tool.execute(args, { agent: { session } });
  return result.report;
}

// ---------------------------------------------------------------------------
// 1. 保留策略 + clean
// ---------------------------------------------------------------------------

test('retention defaults and overrides', () => {
  const defaults = retentionSettings({});
  assert.equal(defaults.maxPerSession, 20);
  assert.equal(defaults.maxAgeDays, 30);
  assert.ok(defaults.maxTotalBytes > 0);

  const custom = retentionSettings({ retention: { maxPerSession: 5, maxAgeDays: 7, maxTotalBytes: 1024 } });
  assert.deepEqual(custom, { maxPerSession: 5, maxAgeDays: 7, maxTotalBytes: 1024 });

  const zero = retentionSettings({ retention: { maxPerSession: 0, maxAgeDays: 0, maxTotalBytes: 0 } });
  assert.deepEqual(zero, { maxPerSession: 0, maxAgeDays: 0, maxTotalBytes: 0 });

  const bad = retentionSettings({ retention: { maxPerSession: -3, maxAgeDays: 'x' } });
  assert.equal(bad.maxPerSession, 20, '非法值回退默认；0 才是“不限制”');
  assert.equal(bad.maxAgeDays, 30);
});

test('pruneShadow keeps the newest N and deletes json+md', (t) => {
  const root = tempRoot(t);
  const session = 'session-prune';
  for (let i = 1; i <= 5; i += 1) {
    seedCut(root, session, `cut-2026120${i}-000000-aaaaaa`, `2026-12-0${i}T00:00:00Z`);
  }
  const dir = resolveSessionDir(root, session);
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.json')).length, 5);

  const result = pruneShadow(root, session, { maxPerSession: 2, maxAgeDays: 0, maxTotalBytes: 0 });
  assert.equal(result.deleted.length, 3);
  assert.equal(result.kept, 2);

  const left = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  assert.deepEqual(left, ['cut-20261204-000000-aaaaaa.json', 'cut-20261205-000000-aaaaaa.json']);
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.md')).length, 2, 'md 一起删');
});

test('pruneShadow honours protect and maxAgeDays, and supports dry run', (t) => {
  const root = tempRoot(t);
  const session = 'session-protect';
  const oldest = 'cut-20260101-000000-aaaaaa';
  seedCut(root, session, oldest, '2026-01-01T00:00:00Z');
  seedCut(root, session, 'cut-20261201-000000-bbbbbb', '2026-12-01T00:00:00Z');
  seedCut(root, session, 'cut-20261209-000000-cccccc', '2026-12-09T00:00:00Z');

  const dry = pruneShadow(root, session, { maxPerSession: 1, maxAgeDays: 0, maxTotalBytes: 0 }, { dryRun: true });
  assert.equal(dry.deleted.length, 2);
  assert.equal(fs.readdirSync(resolveSessionDir(root, session)).filter((n) => n.endsWith('.json')).length, 3, '空跑不动文件');

  const kept = pruneShadow(root, session, { maxPerSession: 1, maxAgeDays: 0, maxTotalBytes: 0 }, { protect: oldest });
  assert.deepEqual(kept.deleted.map((entry) => entry.cutId), ['cut-20261201-000000-bbbbbb']);

  const byAge = pruneShadow(root, session, { maxPerSession: 0, maxAgeDays: 30, maxTotalBytes: 0 });
  assert.deepEqual(byAge.deleted.map((entry) => entry.cutId), [oldest], '超龄的被删，protect 只管当次');
});

test('pruneRoot enforces the global byte cap oldest-first', (t) => {
  const root = tempRoot(t);
  seedCut(root, 'session-a', 'cut-20261201-000000-aaaaaa', '2026-12-01T00:00:00Z', 'x'.repeat(400));
  seedCut(root, 'session-b', 'cut-20261205-000000-bbbbbb', '2026-12-05T00:00:00Z', 'y'.repeat(400));
  seedCut(root, 'session-b', 'cut-20261209-000000-cccccc', '2026-12-09T00:00:00Z', 'z'.repeat(400));

  const result = pruneRoot(root, { maxPerSession: 0, maxAgeDays: 0, maxTotalBytes: 1200 });
  assert.equal(result.deleted[0].cutId, 'cut-20261201-000000-aaaaaa', '最旧的先删');
  assert.ok(result.deleted.length >= 1);
});

test('context_shadow clean is dry by default and deletes with confirm', async (t) => {
  const root = tempRoot(t);
  const harness = makeHarness(root);
  const session = new TinySession('session-clean');
  for (let i = 1; i <= 4; i += 1) {
    seedCut(root, session.id, `cut-2026120${i}-000000-aaaaaa`, `2026-12-0${i}T00:00:00Z`);
  }

  const dry = await invoke(harness, 'context_shadow', { action: 'clean', keep: 1 }, session);
  assert.match(dry, /DRY RUN/);
  assert.match(dry, /将删除\s*: 3 份/);
  assert.equal(fs.readdirSync(resolveSessionDir(root, session.id)).filter((n) => n.endsWith('.json')).length, 4);

  const done = await invoke(harness, 'context_shadow', { action: 'clean', keep: 1, confirm: true }, session);
  assert.match(done, /已删除\s*: 3 份/);
  assert.equal(fs.readdirSync(resolveSessionDir(root, session.id)).filter((n) => n.endsWith('.json')).length, 1);

  const again = await invoke(harness, 'context_shadow', { action: 'clean', keep: 1, confirm: true }, session);
  assert.match(again, /没有超出策略/);
});

test('trim enforces retention end to end (two cuts, maxPerSession=1)', async (t) => {
  const root = tempRoot(t);
  const harness = makeHarness(root, { retention: { maxPerSession: 1, maxAgeDays: 0, maxTotalBytes: 0 } });
  const session = new TinySession('session-e2e');
  const push = (type, text) => session.append(type, type === 'user/message'
    ? { id: `u${session.events.length}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
    : { message: { id: `a${session.events.length}`, role: 'assistant', content: [{ type: 'text', text }] } }, { surfaceOp: 'append' });

  push('system/message', 'system prompt');
  push('user/message', 'hello one');
  push('assistant/message', 'hi');
  push('user/message', 'hello two');
  push('assistant/message', 'ok');
  push('user/message', 'hello three');

  await invoke(harness, 'context_trim', { from_index: 2, to_index: 3, dry_run: false }, session);
  const dir = resolveSessionDir(root, session.id);
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.json')).length, 1);

  await invoke(harness, 'context_trim', { from_index: 2, to_index: 2, dry_run: false }, session);
  const left = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  assert.equal(left.length, 1, '第二刀之后仍然只留 1 份');
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.md')).length, 1, 'md 同步清理');
});

// ---------------------------------------------------------------------------
// 2. 索引：list 不再解析整份 JSON
// ---------------------------------------------------------------------------

test('listShadow builds an index and stops trusting stale records', (t) => {
  const root = tempRoot(t);
  const session = 'session-index';
  const dir = seedCut(root, session, 'cut-20261209-000000-aaaaaa', '2026-12-09T00:00:00Z');
  seedCut(root, session, 'cut-20261208-000000-bbbbbb', '2026-12-08T00:00:00Z');

  assert.equal(fs.existsSync(path.join(dir, 'index.jsonl')), false);
  assert.equal(listShadow(root, session).length, 2);
  assert.equal(fs.existsSync(path.join(dir, 'index.jsonl')), true, '首次 list 顺手建索引');

  fs.rmSync(path.join(dir, 'cut-20261208-000000-bbbbbb.json'));
  const after = listShadow(root, session);
  assert.equal(after.length, 1, '文件没了，索引里的记录要被丢掉');
  assert.equal(after[0].cutId, 'cut-20261209-000000-aaaaaa');
  const indexLines = fs.readFileSync(path.join(dir, 'index.jsonl'), 'utf8').trim().split('\n');
  assert.equal(indexLines.length, 1, '索引就地重写');
});

// ---------------------------------------------------------------------------
// 3. 异步搜索仍然给出同样的结果
// ---------------------------------------------------------------------------

test('search and find_seq still work through the index (async path)', async (t) => {
  const root = tempRoot(t);
  const harness = makeHarness(root);
  const session = new TinySession('session-search');
  seedCut(root, session.id, 'cut-20261201-000000-aaaaaa', '2026-12-01T00:00:00Z', 'needle here');
  seedCut(root, session.id, 'cut-20261202-000000-bbbbbb', '2026-12-02T00:00:00Z', 'nothing');

  const hit = await invoke(harness, 'context_shadow', { action: 'search', query: 'needle' }, session);
  assert.match(hit, /cut-20261201-000000-aaaaaa/);
  assert.match(hit, /needle here/);

  const found = await invoke(harness, 'context_shadow', { action: 'find_seq', seq: 1 }, session);
  assert.match(found, /cut-20261201-000000-aaaaaa/);

  const miss = await invoke(harness, 'context_shadow', { action: 'find_seq', seq: 424242 }, session);
  assert.match(miss, /不在/);
});

// ---------------------------------------------------------------------------
// 4. gate 降级
// ---------------------------------------------------------------------------

test('provideGateService retries and reports state instead of throwing', () => {
  const bare = { logger: { info() {}, warn() {} } };
  const state = { rewrites: 0 };
  assert.equal(provideGateService(bare, state), false);
  assert.equal(state.gate, false, '没有 provide 就记降级，不要假装成功');

  const provided = [];
  const rich = { provide(name, value) { provided.push([name, value]); }, logger: { info() {}, warn() {} } };
  const okState = { rewrites: 3 };
  assert.equal(provideGateService(rich, okState), true);
  assert.equal(okState.gate, true);
  assert.equal(provided[0][0], 'contextCompactorGate');
  assert.equal(provided[0][1].rewrites(), 3);

  const viaReflect = [];
  const reflectOnly = { reflect: { provide(name, value) { viaReflect.push([name, value]); } }, logger: { info() {}, warn() {} } };
  assert.equal(provideGateService(reflectOnly, { rewrites: 0 }), true, 'ctx.reflect.provide 也要试');
});

// ---------------------------------------------------------------------------
// 5. 原型 / 访问器保留
// ---------------------------------------------------------------------------

test('cloneWith keeps prototype, getters and non-enumerable fields', () => {
  class Row {
    constructor(name) {
      this.name = name;
      this.id = 'r1';
    }

    get label() {
      return `label:${this.name}`;
    }
  }
  const row = new Row('engine');
  Object.defineProperty(row, 'hidden', { value: 42, enumerable: false });

  const copy = cloneWith(row, { extra: true });
  assert.ok(copy instanceof Row, '原型不能丢');
  assert.equal(copy.label, 'label:engine', 'getter 仍然可用');
  assert.equal(copy.hidden, 42, '非枚举字段保留');
  assert.equal(Object.keys(copy).includes('hidden'), false, '仍然不可枚举');
  assert.equal(copy.extra, true);
  assert.equal(row.extra, undefined, '不改动原对象');
});

test('disableAutoRows survives a config accessed through a getter', () => {
  const engine = { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { auto: true, thresholdRatio: 0.8 } };
  const rows = [
    {
      id: 'compaction',
      name: 'cordis:group',
      get config() {
        return [engine];
      },
    },
  ];
  const result = disableAutoRows(rows);
  assert.equal(result.changed, 1);
  const rewritten = result.rows[0].config[0];
  assert.equal(rewritten.config.auto, false);
  assert.equal(rewritten.config.thresholdRatio, 0.8);
  assert.equal(rows[0].config[0].config.auto, true, '原树不被就地修改');
});

// ---------------------------------------------------------------------------
// 6. 规则摘要
// ---------------------------------------------------------------------------

test('buildDigest picks goal, tools, files and open items', () => {
  const event = (type, message) => ({ type, data: type === 'user/message' ? message : { message } });
  const system = event('system/message', { role: 'system', content: [{ type: 'text', text: 'system prompt' }] });
  const goal = event('user/message', {
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '给 shadow 加保留策略，重点看 C:\\Users\\62330\\dsh\\index.js' }],
  });
  const call = event('assistant/message', {
    role: 'assistant',
    content: [{ type: 'tool-call', name: 'bash', arguments: '{"command":"ls C:\\\\Users\\\\62330\\\\dsh"}' }],
  });
  const todo = event('user/message', {
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'TODO 还要补 clean 命令' }],
  });
  const inventory = {
    totalTokens: 400,
    events: [system, goal, call, todo],
    items: [
      { index: 1, role: 'system', isReplacement: false, preview: 'system prompt' },
      { index: 2, role: 'user', isReplacement: false, preview: '给 shadow 加保留策略' },
      { index: 3, role: 'assistant', isReplacement: false, preview: '[工具调用 bash]' },
      { index: 4, role: 'user', isReplacement: false, preview: 'TODO 还要补 clean 命令' },
    ],
  };

  const digest = buildDigest(inventory, 1, 3);
  for (const heading of ['任务目标', '用户的关键要求/约束', '已完成', '当前进度', '未完成', '涉及文件']) {
    assert.match(digest, new RegExp(`^## ${heading.replace('/', '\\/')}$`, 'm'), `缺少「${heading}」段`);
  }
  assert.match(digest, /## 任务目标\n给 shadow 加保留策略/);
  assert.match(digest, /## 已完成\n[\s\S]*工具调用：bash×1/);
  assert.match(digest, /## 未完成\nTODO 还要补 clean 命令/);
  assert.match(digest, /## 涉及文件\n.*index\.js/);
  assert.match(digest, /## 用户的关键要求\/约束\n（未记录）/, '没有约束词时写「未记录」而不是留空');
  assert.ok(digest.length <= 3000);
  assert.doesNotMatch(digest, /automatically generated/i);
});

test('buildDigest 抽得出约束、已完成和当前进度', () => {
  const user = (text) => ({ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } });
  const assistant = (text) => ({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } });
  const system = { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } };

  const inventory = {
    totalTokens: 400,
    events: [
      system,
      user('把索引改成按会话分片，不要动 context_trim 的参数。'),
      assistant('索引已经改好，测试跑通。'),
      user('还剩 clean 命令没做。'),
    ],
    items: [
      { index: 1, role: 'system', isReplacement: false, preview: 'sys' },
      { index: 2, role: 'user', isReplacement: false, preview: '把索引改成按会话分片' },
      { index: 3, role: 'assistant', isReplacement: false, preview: '索引已经改好' },
      { index: 4, role: 'user', isReplacement: false, preview: '还剩 clean 命令没做' },
    ],
  };

  const digest = buildDigest(inventory, 1, 3);
  assert.match(digest, /## 用户的关键要求\/约束\n[^\n]*不要动 context_trim 的参数/, '约束段要抓到「不要」那句');
  assert.match(digest, /## 已完成\n[^\n]*测试跑通/, '已完成段要抓到「跑通」');
  assert.match(digest, /## 当前进度\n[^\n]*还剩 clean 命令没做/, '当前进度取最后一条用户诉求');
  assert.match(digest, /## 未完成\n还剩 clean 命令没做/);
  assert.ok(digest.length <= 3000);
});

test('任务目标的句子不在约束段重复出现', () => {
  const system = { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } };
  const userEvent = (text) => ({ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } });
  const inventory = {
    totalTokens: 200,
    events: [system, userEvent('加摘要：任务目标、约束、进度都要有。摘要必须规则抽取。'), userEvent('压缩目标改成 25%。')],
    items: [
      { index: 1, role: 'system', isReplacement: false, preview: 'sys' },
      { index: 2, role: 'user', isReplacement: false, preview: '加摘要' },
      { index: 3, role: 'user', isReplacement: false, preview: '压缩目标' },
    ],
  };
  const digest = buildDigest(inventory, 1, 2);
  const constraintSection = digest.split('## 用户的关键要求/约束')[1].split('## 已完成')[0];
  assert.doesNotMatch(constraintSection, /任务目标、约束、进度都要有/, '目标句不该在约束段复读');
  assert.match(constraintSection, /摘要必须规则抽取/, '真正的约束要留住');
});

test('buildDigest returns an empty string when there is nothing to say', () => {
  const inventory = {
    totalTokens: 0,
    events: [],
    items: [{ index: 1, role: 'system', isReplacement: false, preview: 'sys' }],
  };
  assert.equal(buildDigest(inventory, 0, 0), '');
});

// ---------------------------------------------------------------------------
// 7. keepHead
// ---------------------------------------------------------------------------

test('planAutoTrim honours keepHead and never starts mid-tool-pair', () => {
  const items = [
    { index: 1, tokens: 100, endBalanced: true, startBalanced: true },
    { index: 2, tokens: 100, endBalanced: true, startBalanced: true },
    { index: 3, tokens: 400, endBalanced: true, startBalanced: true },
    { index: 4, tokens: 100, endBalanced: true, startBalanced: true },
    { index: 5, tokens: 100, endBalanced: true, startBalanced: true },
  ];
  const inventory = { totalTokens: 800, items };
  assert.deepEqual(planAutoTrim(inventory, 0.1), { startIdx: 1, endIdx: 1 }, '默认行为不变：从 #2 起');
  assert.deepEqual(planAutoTrim(inventory, 0.1, { keepHead: 2 }), { startIdx: 2, endIdx: 2 }, 'keepHead=2 从第 3 条起');

  const unbalancedStart = items.map((item, position) => ({ ...item, startBalanced: position !== 2 }));
  assert.deepEqual(
    planAutoTrim({ totalTokens: 800, items: unbalancedStart }, 0.1, { keepHead: 2 }),
    { startIdx: 3, endIdx: 3 },
    '起点落在未闭合的工具调用上时往后挪',
  );

  assert.equal(planAutoTrim({ totalTokens: 800, items: items.slice(0, 3) }, 0.1, { keepHead: 2 }), null, '保留太多就没得裁');
});