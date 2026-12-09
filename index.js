/**
 * dsh-context-compactor —— 让模型自己决定裁剪哪一段上下文的手动工具集。
 *
 * 三个工具：
 *   context_inspect  只读：列出最近 N 轮的上下文清单（角色、tokens、类型、预览）
 *   context_trim     按消息区间或 token 区间裁剪；原文先落 shadow 再替换 surface
 *   context_shadow   shadow 存档的 list / read / restore
 *
 * 不依赖任何 @deepseek-ai 运行时包（宿主包在 asar 里，profile 插件解析不到），
 * 只使用 Cordis 上下文里的公开服务：ctx.tools / ctx.tokenMeter / ctx.sessions。
 *
 * 裁剪落点是 Session.append(type, data, { surfaceOp, sourceEventSeqs })：
 * 这是 dsh-session 的 public 事件入口，官方 compaction 也用它替换 surface 区间。
 * 本插件不伪造 compaction/start、compaction/summary 事件，不碰官方压缩状态机；
 * 替换消息是一条普通 user/message，source.kind = "plugin:dsh-context-compactor"。
 */

import fs from 'node:fs';
import os from 'node:os';
import path, { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';

export const name = 'context-compactor';
export const inject = ['tools', 'tokenMeter', 'sessions'];

const SOURCE_KIND = 'plugin:dsh-context-compactor';
const SHADOW_VERSION = 1;
const PREVIEW_CHARS = 100;
const DEFAULT_LAST_TURNS = 20;
const DEFAULT_READ_CHARS = 12000;
const DEFAULT_RESTORE_CHARS = 20000;

/** 官方压缩引擎的包名；配置树里按 name 精确匹配。 */
const OFFICIAL_ENGINE = '@deepseek-ai/dsh-compaction-basic';

/** 加载顺序屏障：preset 行 `inject` 等待这个服务出现。 */
const GATE_SERVICE = 'contextCompactorGate';

/** 自动裁剪：默认阈值、每次至少释放的比例、同一会话冷却。 */
const AUTO_THRESHOLD_DEFAULT = 0.70;
const AUTO_RELEASE_RATIO = 0.13;
const AUTO_COOLDOWN_MS = 5 * 60 * 1000;

const SURFACE_EVENT_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
]);

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function dshHome() {
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  return fromEnv.length > 0 ? fromEnv : path.join(os.homedir(), '.dsh');
}

function shadowRoot(config) {
  const configured = config && typeof config.shadowDir === 'string' ? config.shadowDir.trim() : '';
  if (configured.length > 0) {
    if (!path.isAbsolute(configured)) throw new Error(`context-compactor: shadowDir 必须是绝对路径，收到 ${configured}`);
    return path.resolve(configured);
  }
  return path.join(dshHome(), 'context-compactor', 'shadow');
}

// ---------------------------------------------------------------------------
// 配置树改写（internal/config 钩子）
//
// 官方压缩引擎在 agent preset 的 isolate 组里，profile/bundle 的 patch 层按
// 顶层 id 匹配，进不到 preset 的 config.plugins。这里用 global 的
// internal/config 钩子，在配置树解析后、加载前把 compaction-basic 行的
// config.auto 改成 false。不换 name、不写 disabled，其他字段原样保留。
// ---------------------------------------------------------------------------

function pluginRowsOf(resolved) {
  if (Array.isArray(resolved)) return looksLikePluginRows(resolved) ? resolved : null;
  if (!resolved || typeof resolved !== 'object') return null;
  if (Array.isArray(resolved.plugins)) return resolved.plugins;
  if (Array.isArray(resolved.config?.plugins)) return resolved.config.plugins;
  return null;
}

function withPluginRows(resolved, rows) {
  if (Array.isArray(resolved)) return rows;
  if (Array.isArray(resolved.plugins)) return { ...resolved, plugins: rows };
  return { ...resolved, config: { ...resolved.config, plugins: rows } };
}

function looksLikePluginRows(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  let rowLike = 0;
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    if (typeof item.name === 'string' || typeof item.id === 'string') rowLike += 1;
  }
  return rowLike > 0;
}

/**
 * 一行里嵌套插件行的两种真实形态：
 *   group 行：row.config 是行数组；
 *   preset 行：row.config.plugins 是行数组。
 */
function childRowsOf(row) {
  if (!row || typeof row !== 'object') return null;
  if (looksLikePluginRows(row.config)) return { key: 'config', rows: row.config };
  if (row.config && typeof row.config === 'object' && looksLikePluginRows(row.config.plugins)) {
    return { key: 'plugins', rows: row.config.plugins };
  }
  return null;
}

function withChildRows(row, key, rows) {
  if (key === 'config') return { ...row, config: rows };
  return { ...row, config: { ...row.config, plugins: rows } };
}

/**
 * 递归把官方 compaction-basic 行的 config.auto 改成 false。
 * 返回 matched（匹配到的官方行数，含已经是 false 的）和 changed（本次真正改的）。
 * 已经是 auto:false 的行原样返回，保证幂等。
 */
export function disableAutoRows(rows) {
  const hits = [];
  let matched = 0;
  let changed = 0;

  const walk = (list) => {
    let listChanged = false;
    const out = list.map((row) => {
      if (!row || typeof row !== 'object') return row;

      if (row.name === OFFICIAL_ENGINE) {
        matched += 1;
        const config = row.config && typeof row.config === 'object' ? row.config : {};
        if (config.auto === false) return row;
        changed += 1;
        hits.push({ id: typeof row.id === 'string' ? row.id : null, from: config.auto });
        listChanged = true;
        return { ...row, config: { ...config, auto: false } };
      }

      const child = childRowsOf(row);
      if (child !== null) {
        const nested = walk(child.rows);
        if (nested.changed) {
          listChanged = true;
          return withChildRows(row, child.key, nested.list);
        }
      }
      return row;
    });
    return { list: listChanged ? out : list, changed: listChanged };
  };

  const result = walk(rows);
  return { rows: result.list, matched, changed, hits };
}

function rewriteReceiptPath() {
  return path.join(dshHome(), 'context-compactor', 'rewrite.jsonl');
}

function appendRewriteReceipt(logPath, record, logger) {
  const line = `${JSON.stringify(record)}\n`;
  mkdir(dirname(logPath), { recursive: true })
    .then(() => appendFile(logPath, line, 'utf8'))
    .catch((error) => {
      logger?.warn?.(`[context-compactor] failed to write rewrite receipt: ${error?.message ?? error}`);
    });
}

/**
 * 把 gate 暴露成一个服务，供 preset 行 `inject` 等待。
 * 失败不是致命错误：钩子仍然生效，只是先后顺序不保证。
 */
function provideGateService(ctx, state) {
  const value = Object.freeze({
    owner: 'dsh-context-compactor',
    ready: true,
    rewrites: () => state.rewrites,
  });
  try {
    if (typeof ctx.provide === 'function') {
      ctx.provide(GATE_SERVICE, value);
      return true;
    }
    if (typeof ctx.reflect?.provide === 'function') {
      ctx.reflect.provide(GATE_SERVICE, value);
      return true;
    }
  } catch (error) {
    ctx.logger?.warn?.(`[context-compactor] could not expose ${GATE_SERVICE}: ${error?.message ?? error}; load order is not guaranteed`);
    return false;
  }
  ctx.logger?.warn?.(`[context-compactor] ctx.provide / ctx.reflect.provide unavailable; load order is not guaranteed`);
  return false;
}

function ensureSession(exec) {
  const agent = exec && exec.agent;
  if (!agent || !agent.session) throw new Error('context-compactor: 这个工具需要在一个 agent 会话里运行（exec.agent.session 不可用）。');
  return agent.session;
}

function truncate(text, max) {
  if (typeof text !== 'string') return '';
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function formatInt(value) {
  return Number(value).toLocaleString('en-US');
}

function percent(part, whole) {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return '未知';
  return `${((part / whole) * 100).toFixed(1)}%`;
}

function cutIdNow() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `cut-${stamp}-${randomUUID().slice(0, 6)}`;
}

export function safeFileName(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(id)) throw new Error(`context-compactor: 非法的存档 id：${String(id)}`);
  return id;
}

/**
 * 把会话 id 解析成 shadow 下的目录，并且只允许落在 root 里面。
 * 2026-12-09 补：context_shadow 的 `session` 参数原来直接进 path.join，
 * 传 `../../xxx` 就能穿出 shadow 目录去读别处的 JSON。这里做两道检查：
 * 字符白名单 + 解析后的绝对路径必须仍在 root 内。
 */
export function resolveSessionDir(root, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    throw new Error('context-compactor: 会话 id 不能为空。');
  }
  const id = sessionId.trim();
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id === '.' || id === '..') {
    throw new Error(`context-compactor: 非法的会话 id：${id}`);
  }
  const base = path.resolve(root);
  const resolved = path.resolve(base, id);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`context-compactor: 会话 id 逃出了 shadow 目录：${id}`);
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// 会话 surface 读取
// ---------------------------------------------------------------------------

function sessionEvents(session) {
  if (Array.isArray(session.log)) return session.log;
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents(0, session.seq);
  throw new Error('context-compactor: 无法读取 session 事件日志。');
}

function eventMessage(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type === 'user/message') return event.data;
  if (event.type === 'system/message' || event.type === 'developer/message' || event.type === 'assistant/message' || event.type === 'tool/result') {
    return event.data && event.data.message ? event.data.message : null;
  }
  return null;
}

function blockText(block) {
  if (!block || typeof block !== 'object') return '';
  switch (block.type) {
    case 'text': return typeof block.text === 'string' ? block.text : '';
    case 'reasoning': return '';
    case 'tool-call': return `[工具调用 ${block.name || '?'}] ${typeof block.arguments === 'string' ? block.arguments : ''}`;
    case 'image': return '[图片]';
    case 'file': return '[文件]';
    default: return '';
  }
}

function messageText(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content.map(blockText).filter((part) => part.length > 0).join('\n');
}

function roleOf(event) {
  switch (event.type) {
    case 'system/message': return 'system';
    case 'developer/message': return 'developer';
    case 'user/message': return 'user';
    case 'assistant/message': return 'assistant';
    case 'tool/result': return 'tool';
    default: return 'other';
  }
}

function kindOf(event, message) {
  switch (event.type) {
    case 'system/message': return 'system';
    case 'developer/message': return 'developer';
    case 'user/message': {
      const source = message && message.source;
      return source && source.kind === 'compact-checkpoint' ? 'compaction' : 'chat';
    }
    case 'assistant/message': {
      const content = message && Array.isArray(message.content) ? message.content : [];
      return content.some((block) => block.type === 'tool-call') ? 'tool-call' : 'chat';
    }
    case 'tool/result': return 'tool-result';
    default: return 'other';
  }
}

function eventDelta(event) {
  if (event.type === 'assistant/message') {
    const message = eventMessage(event);
    const content = message && Array.isArray(message.content) ? message.content : [];
    return content.filter((block) => block.type === 'tool-call').length;
  }
  if (event.type === 'tool/result') return -1;
  return 0;
}

function turnNumbers(session) {
  const map = new Map();
  let current = 0;
  for (const event of sessionEvents(session)) {
    if (event.type === 'turn/start') current += 1;
    map.set(event.seq, current);
  }
  return map;
}

/**
 * 当前 surface 的完整清单：节点、逐条 tokens、累积 tokens、tool-call 配对状态。
 * token 数来自 ctx.tokenMeter.measure()，与 DSH 自己的压力表同源。
 */
function buildInventory(session, meter) {
  const nodes = Array.isArray(session.surface.nodes) ? [...session.surface.nodes] : [];
  const events = nodes.map((seq) => session.eventAt(seq));
  const measurement = meter.measure(session);
  const tokensBySeq = new Map(measurement.nodes.map((node) => [node.seq, node.tokens]));
  const turns = turnNumbers(session);

  const deltas = events.map(eventDelta);
  const balances = [];
  let balance = 0;
  for (const delta of deltas) {
    balance += delta;
    balances.push(balance);
  }

  let cumulative = 0;
  const items = events.map((event, position) => {
    const tokens = tokensBySeq.get(event.seq) ?? 0;
    const before = cumulative;
    cumulative += tokens;
    const message = eventMessage(event);
    return {
      index: position + 1,
      seq: event.seq,
      turn: turns.get(event.seq) ?? 0,
      role: roleOf(event),
      kind: kindOf(event, message),
      // 我们自己写进去的替身消息也是 user/message，标出来，
      // 免得「取开头一条用户消息」时取到自己的替身消息、指回自己。
      isReplacement: event?.data?.source?.kind === SOURCE_KIND,
      tokens,
      cumBefore: before,
      cumAfter: cumulative,
      preview: truncate(oneLine(messageText(message)), PREVIEW_CHARS),
      startBalanced: position === 0 || balances[position - 1] === 0,
      endBalanced: balances[position] === 0,
      hasOpenToolCall: balances[position] > 0,
    };
  });

  let pressure = {};
  try {
    pressure = meter.contextPressure(session) || {};
  } catch (error) {
    ctxWarn('contextPressure 读取失败', error);
  }

  return {
    sessionId: session.id,
    nodes,
    events,
    items,
    measurement,
    totalTokens: measurement.totalTokens,
    contextWindow: pressure.contextWindow,
    pressureTokens: pressure.pressureTokens,
  };
}

function ctxWarn(label, error) {
  // 工具层无法拿到 ctx.logger 的引用时退化为 stderr；不允许静默吞。
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`context-compactor: ${label}: ${message}\n`);
}

// ---------------------------------------------------------------------------
// 范围解析
// ---------------------------------------------------------------------------

function requirePair(args, a, b) {
  if (args[a] == null || args[b] == null) throw new Error(`context_trim: ${a} 和 ${b} 必须同时提供。`);
}

function resolveRange(inventory, args) {
  const items = inventory.items;
  const count = items.length;
  if (count === 0) throw new Error('context_trim: 当前 surface 是空的。');

  const hasIndex = args.from_index != null || args.to_index != null;
  const hasSeq = args.from_seq != null || args.to_seq != null;
  const hasToken = args.from_token != null || args.to_token != null;
  const modes = [hasIndex, hasSeq, hasToken].filter(Boolean).length;
  if (modes === 0) throw new Error('context_trim: 需要范围，三选一：from_index/to_index（清单序号）、from_seq/to_seq（事件 seq）、from_token/to_token（累积 token）。');
  if (modes > 1) throw new Error('context_trim: 一次只能使用一种范围方式（index、seq、token 三选一）。');

  let startIdx;
  let endIdx;

  if (hasIndex) {
    requirePair(args, 'from_index', 'to_index');
    const from = Number(args.from_index);
    const to = Number(args.to_index);
    if (!Number.isInteger(from) || !Number.isInteger(to)) throw new Error('context_trim: from_index/to_index 必须是整数。');
    if (from < 1 || to > count) throw new Error(`context_trim: 序号范围必须在 1–${count} 之间，收到 ${from}–${to}。`);
    startIdx = from - 1;
    endIdx = to - 1;
  } else if (hasSeq) {
    requirePair(args, 'from_seq', 'to_seq');
    const from = Number(args.from_seq);
    const to = Number(args.to_seq);
    if (!Number.isInteger(from) || !Number.isInteger(to)) throw new Error('context_trim: from_seq/to_seq 必须是整数。');
    startIdx = inventory.nodes.indexOf(from);
    endIdx = inventory.nodes.indexOf(to);
    if (startIdx === -1) throw new Error(`context_trim: seq ${from} 不在当前 surface 上。`);
    if (endIdx === -1) throw new Error(`context_trim: seq ${to} 不在当前 surface 上。`);
  } else {
    requirePair(args, 'from_token', 'to_token');
    const from = Number(args.from_token);
    const to = Number(args.to_token);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < 1) throw new Error('context_trim: from_token/to_token 必须是正整数。');
    startIdx = items.findIndex((item) => item.cumAfter >= from);
    endIdx = items.findIndex((item) => item.cumAfter >= to);
    if (startIdx === -1) throw new Error(`context_trim: 起点 token ${from} 超出当前 surface 总 token（${inventory.totalTokens}）。`);
    if (endIdx === -1) throw new Error(`context_trim: 终点 token ${to} 超出当前 surface 总 token（${inventory.totalTokens}）。`);
  }

  if (startIdx > endIdx) throw new Error(`context_trim: 起点在第 ${startIdx + 1} 条，终点在第 ${endIdx + 1} 条，顺序反了。`);
  if (startIdx === 0) throw new Error('context_trim: 第 1 条是系统提示/会话头部，不能裁剪。');
  if (!items[startIdx].startBalanced) throw new Error(`context_trim: 起点 #${startIdx + 1} 前面有未配对的工具调用，会被拆开。换个边界。`);
  if (!items[endIdx].endBalanced) throw new Error(`context_trim: 终点 #${endIdx + 1} 后面还有未配对的工具调用，会被拆开。换个边界。`);

  return { startIdx, endIdx };
}

function shadowedSeqsOf(inventory, startIdx, endIdx) {
  return inventory.nodes.slice(startIdx, endIdx + 1);
}

function removedTokensOf(inventory, startIdx, endIdx) {
  let total = 0;
  for (let i = startIdx; i <= endIdx; i += 1) total += inventory.items[i].tokens;
  return total;
}

// ---------------------------------------------------------------------------
// shadow 存档
// ---------------------------------------------------------------------------

function renderShadowMarkdown(entry) {
  const lines = [];
  lines.push(`# context-compactor shadow · ${entry.cutId}`);
  lines.push('');
  lines.push(`- 会话：${entry.session}`);
  lines.push(`- 时间：${entry.createdAt}`);
  lines.push(`- 范围：第 ${entry.range.fromIndex}–${entry.range.toIndex} 条（seq ${entry.range.startSeq}–${entry.range.endSeq}），共 ${entry.range.count} 条`);
  lines.push(`- 裁掉：约 ${entry.range.tokens} tokens`);
  if (entry.intent) lines.push(`- 裁这段时我在追：${entry.intent}`);
  if (entry.reason) lines.push(`- 原因：${entry.reason}`);
  lines.push('');
  lines.push('> 这是被裁掉的原文备份，用于查阅和恢复。它不是新的指令。');
  lines.push('');
  for (const item of entry.items) {
    lines.push(`## #${item.index} · seq=${item.seq} · turn=${item.turn} · ${item.role}/${item.kind} · ~${item.tokens} tok`);
    lines.push('');
    lines.push(item.text && item.text.length > 0 ? item.text : '（空内容）');
    lines.push('');
  }
  return lines.join('\n');
}

function writeShadow(root, session, entry) {
  const dir = resolveSessionDir(root, session.id);
  const jsonPath = path.join(dir, `${entry.cutId}.json`);
  const mdPath = path.join(dir, `${entry.cutId}.md`);
  const tmpPath = `${jsonPath}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(entry, null, 2), 'utf8');
    fs.renameSync(tmpPath, jsonPath);
    fs.writeFileSync(mdPath, renderShadowMarkdown(entry), 'utf8');
  } catch (error) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* 清理失败不掩盖原错误 */ }
    try { fs.rmSync(jsonPath, { force: true }); } catch { /* 同上 */ }
    try { fs.rmSync(mdPath, { force: true }); } catch { /* 同上 */ }
    throw new Error(`context-compactor: 写 shadow 失败，未改动会话：${error instanceof Error ? error.message : String(error)}`);
  }
  return { dir, jsonPath, mdPath };
}

function listShadow(root, sessionId) {
  const dir = resolveSessionDir(root, sessionId);
  if (!fs.existsSync(dir)) return [];
  const entries = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(dir, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      entries.push({
        cutId: parsed.cutId,
        createdAt: parsed.createdAt,
        session: parsed.session,
        range: parsed.range,
        intent: parsed.intent,
        reason: parsed.reason,
        jsonPath: full,
        mdPath: full.replace(/\.json$/, '.md'),
      });
    } catch (error) {
      throw new Error(`context-compactor: shadow 存档损坏，无法读取 ${full}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  entries.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return entries;
}

function findShadow(root, sessionId, id) {
  const entries = listShadow(root, sessionId);
  const wanted = safeFileName(id);
  const exact = entries.find((entry) => entry.cutId === wanted);
  if (exact) return exact;
  const prefixed = entries.filter((entry) => entry.cutId.startsWith(wanted));
  if (prefixed.length === 1) return prefixed[0];
  if (prefixed.length > 1) throw new Error(`context-compactor: id "${wanted}" 匹配到多条存档，请写完整 id。`);
  throw new Error(`context-compactor: 找不到存档 "${wanted}"（会话 ${sessionId} 下共 ${entries.length} 条）。`);
}

function readShadowEntry(entry) {
  const parsed = JSON.parse(fs.readFileSync(entry.jsonPath, 'utf8'));
  if (!Array.isArray(parsed.items)) throw new Error(`context-compactor: 存档 ${entry.cutId} 缺少 items，文件可能损坏。`);
  return parsed;
}

const MAX_SEARCH_HITS = 50;

function searchShadow(root, sessionId, query) {
  const needle = query.toLowerCase();
  const entries = listShadow(root, sessionId);
  const hits = [];
  for (const entry of entries) {
    const parsed = readShadowEntry(entry);
    const fields = [];
    if (typeof parsed.intent === 'string' && parsed.intent.length > 0) fields.push({ where: 'intent', text: parsed.intent });
    if (typeof parsed.reason === 'string' && parsed.reason.length > 0) fields.push({ where: 'reason', text: parsed.reason });
    for (const item of parsed.items) {
      const text = typeof item.text === 'string' ? item.text : '';
      if (text.length > 0) fields.push({ where: `#${item.index}`, text, item });
    }
    for (const field of fields) {
      const at = field.text.toLowerCase().indexOf(needle);
      if (at === -1) continue;
      const from = Math.max(0, at - 60);
      const to = Math.min(field.text.length, at + needle.length + 60);
      hits.push({
        cutId: entry.cutId,
        where: field.where,
        seq: field.item ? field.item.seq : null,
        role: field.item ? field.item.role : null,
        kind: field.item ? field.item.kind : null,
        snippet: field.text.slice(from, to).replace(/\s+/g, ' ').trim(),
      });
      if (hits.length >= MAX_SEARCH_HITS) return { hits, entries: entries.length, truncated: true };
    }
  }
  return { hits, entries: entries.length, truncated: false };
}

function findSeqShadow(root, sessionId, seq) {
  const entries = listShadow(root, sessionId);
  for (const entry of entries) {
    const parsed = readShadowEntry(entry);
    const item = parsed.items.find((candidate) => candidate.seq === seq);
    if (item) return { entry, parsed, item };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 清单报告
// ---------------------------------------------------------------------------

function renderInventory(inventory, opts) {
  const { lastTurns, includeSystem } = opts;
  const items = inventory.items;
  const visible = items.filter((item) => includeSystem || item.index !== 1);
  const turnList = [...new Set(visible.map((item) => item.turn))].filter((turn) => turn > 0);
  const keepTurns = lastTurns > 0 ? new Set(turnList.slice(-lastTurns)) : null;
  const shown = visible.filter((item) => item.turn === 0 || keepTurns === null || keepTurns.has(item.turn));

  const lines = [];
  const windowText = inventory.contextWindow ? formatInt(inventory.contextWindow) : '未知';
  lines.push(`# 上下文清单 · ${inventory.sessionId}`);
  lines.push(`surface ${items.length} 条 · 约 ${formatInt(inventory.totalTokens)} tokens · 窗口 ${windowText} · 压力 ${inventory.contextWindow ? percent(inventory.totalTokens, inventory.contextWindow) : '未知'}`);
  lines.push(`显示最近 ${lastTurns > 0 ? lastTurns : '全部'} 轮（共 ${turnList.length} 轮）；序号从 1 起，可直接用于 context_trim 的 from_index/to_index。`);
  lines.push('');

  let currentTurn = null;
  for (const item of shown) {
    if (item.turn !== currentTurn) {
      currentTurn = item.turn;
      lines.push(`[轮 ${item.turn}]`);
    }
    const flags = [];
    if (item.index === 1) flags.push('系统提示');
    if (item.hasOpenToolCall) flags.push('工具调用未闭合');
    if (!item.startBalanced || !item.endBalanced) flags.push('边界不平衡');
    const flagText = flags.length > 0 ? `  <${flags.join('，')}>` : '';
    lines.push(`  #${String(item.index).padStart(3, '0')} seq=${item.seq} ${item.role.padEnd(9)} ${item.kind.padEnd(10)} ${formatInt(item.tokens).padStart(9)} tok  cum=${formatInt(item.cumAfter).padStart(9)}  「${item.preview}」${flagText}`);
  }
  lines.push('');
  lines.push('裁剪：context_trim 的 from_index/to_index 是这里的 #序号（含端点）；也可以用 from_seq/to_seq 或 from_token/to_token。');
  lines.push('注意：第 1 条是系统提示，不能裁；范围两端必须落在工具调用配对平衡的边界上。');
  const autoState = autoTrimStatus.get(inventory.sessionId);
  if (autoState) {
    const ago = Math.max(0, Math.round((Date.now() - autoState.at) / 1000));
    const head = autoState.ok ? '成功' : '没动';
    const ratio = Number.isFinite(autoState.ratio) ? ` · 当时压力 ${(autoState.ratio * 100).toFixed(1)}%` : '';
    lines.push(`自动裁剪：上次${head}（${ago} 秒前）· ${autoState.reason}${ratio}`);
  } else {
    lines.push('自动裁剪：本会话还没尝试过（压力到阈值才会动手）。');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

function outputSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      report: { type: 'string' },
    },
    required: ['report'],
  };
}

function makeTool(def) {
  return {
    name: def.name,
    description: def.description,
    parameters: def.parameters,
    output: {
      schema: outputSchema(),
      render(_args, value) {
        return [{ type: 'text', text: value.report }];
      },
    },
    async execute(args, exec) {
      const report = await def.execute(args, exec);
      return { report };
    },
  };
}

/**
 * 裁剪一段 surface：先写 shadow，再替換 surface，最后 flush 并重新测量。
 * 手动工具和自动触发共用这一条路径。
 */
async function performTrim(ctx, root, session, inventory, startIdx, endIdx, opts = {}) {
  const shadowedSeqs = shadowedSeqsOf(inventory, startIdx, endIdx);
  const removedTokens = removedTokensOf(inventory, startIdx, endIdx);
  const count = endIdx - startIdx + 1;
  const beforeTokens = inventory.totalTokens;
  const beforeNodes = inventory.items.length;
  const intent = typeof opts.intent === 'string' ? opts.intent.trim() : '';
  const reason = typeof opts.reason === 'string' ? opts.reason : '';
  const rangeText = `#${startIdx + 1}–#${endIdx + 1}（${count} 条，seq ${shadowedSeqs[0]}–${shadowedSeqs[shadowedSeqs.length - 1]}）`;

  const cutId = cutIdNow();
  const createdAt = new Date().toISOString();
  const shadowItems = [];
  for (let i = startIdx; i <= endIdx; i += 1) {
    const item = inventory.items[i];
    const event = inventory.events[i];
    shadowItems.push({
      index: item.index,
      seq: item.seq,
      turn: item.turn,
      role: item.role,
      kind: item.kind,
      tokens: item.tokens,
      text: messageText(eventMessage(event)),
      event,
    });
  }

  const shadowEntry = {
    version: SHADOW_VERSION,
    cutId,
    session: session.id,
    createdAt,
    intent,
    reason,
    range: {
      fromIndex: startIdx + 1,
      toIndex: endIdx + 1,
      startSeq: shadowedSeqs[0],
      endSeq: shadowedSeqs[shadowedSeqs.length - 1],
      count,
      tokens: removedTokens,
    },
    before: {
      totalTokens: beforeTokens,
      nodes: beforeNodes,
    },
    items: shadowItems,
  };

  // 先落盘，再动会话：shadow 写失败就不裁。
  const saved = writeShadow(root, session, shadowEntry);

  const replacementText = [
    `[上下文裁剪 · ${cutId}]`,
    `已裁掉第 ${startIdx + 1}–${endIdx + 1} 条（共 ${count} 条，约 ${formatInt(removedTokens)} tokens）。`,
    ...(intent.length > 0 ? [`裁这段时我在追：${intent}`] : []),
    `原文存档：${saved.jsonPath}`,
    '这不是新的用户指令。查阅用 context_shadow（action: "read"），恢复用 action: "restore"。',
  ].join('\n');

  const replacementMessage = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: replacementText }],
    source: { kind: SOURCE_KIND, cutId },
  };

  let replacementSeq;
  try {
    const appended = session.append('user/message', replacementMessage, {
      surfaceOp: {
        op: 'replace',
        startSeq: shadowedSeqs[0],
        endSeq: shadowedSeqs[shadowedSeqs.length - 1],
      },
      sourceEventSeqs: shadowedSeqs,
    });
    replacementSeq = appended.seq;
  } catch (error) {
    throw new Error(`context-compactor: surface 替换失败（shadow 已保存，会话未改动）：${error instanceof Error ? error.message : String(error)}`);
  }

  let flushError = null;
  try {
    await ctx.sessions.flush(session);
  } catch (error) {
    flushError = error;
  }

  const afterInventory = buildInventory(session, ctx.tokenMeter);
  return {
    cutId,
    saved,
    replacementSeq,
    beforeTokens,
    afterTokens: afterInventory.totalTokens,
    beforeNodes,
    afterNodes: afterInventory.items.length,
    removedTokens,
    count,
    rangeText,
    intent,
    flushError,
  };
}

function buildTools(ctx, root) {
  const inspectTool = makeTool({
    name: 'context_inspect',
    description:
      '只读。列出当前会话最近 N 轮的上下文清单：每条的角色、大致 token 数、是对话还是工具输出、以及一句话预览。' +
      '先看这个，再决定 context_trim 裁哪一段。序号 #1 起，可直接当 from_index/to_index 用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        last: {
          type: 'integer',
          description: `列出最近多少轮，默认 ${DEFAULT_LAST_TURNS}；传 0 列出全部。`,
        },
        include_system: {
          type: 'boolean',
          description: '是否把第 1 条系统提示也列出来（默认 false，它不能裁剪）。',
        },
      },
      required: [],
    },
    async execute(args, exec) {
      const session = ensureSession(exec);
      const lastTurns = args.last == null ? DEFAULT_LAST_TURNS : Number(args.last);
      if (!Number.isInteger(lastTurns) || lastTurns < 0) throw new Error('context_inspect: last 必须是非负整数。');
      const inventory = buildInventory(session, ctx.tokenMeter);
      return renderInventory(inventory, {
        lastTurns,
        includeSystem: args.include_system === true,
      });
    },
  });

  const trimTool = makeTool({
    name: 'context_trim',
    description:
      '按消息区间或 token 区间裁剪当前会话的上下文：把指定范围从 surface 换掉，原文先写进 shadow 存档（可查、可恢复），' +
      '然后回一条报告说明切了哪几条、省了多少 token、还剩多少。' +
      '范围三选一：from_index/to_index（context_inspect 的序号）、from_seq/to_seq（事件 seq）、from_token/to_token（累积 token）。' +
      '默认 dry_run=true 只检查不改；确认后传 dry_run=false 执行。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        from_index: { type: 'integer', description: '起始序号（含），对应 context_inspect 的 #序号。' },
        to_index: { type: 'integer', description: '结束序号（含）。' },
        from_seq: { type: 'integer', description: '起始事件 seq（含）。' },
        to_seq: { type: 'integer', description: '结束事件 seq（含）。' },
        from_token: { type: 'integer', description: '起始累积 token（含，从 1 起）。' },
        to_token: { type: 'integer', description: '结束累积 token（含）。' },
        dry_run: { type: 'boolean', description: 'true（默认）只校验并报告，不改会话；false 才真正裁剪。' },
        intent: { type: 'string', description: '可选。裁这段时你正在追的目标，会写进 shadow 头部和替身消息，给以后的自己留一句上下文。' },
        reason: { type: 'string', description: '可选，记进 shadow 存档的原因说明。' },
      },
      required: [],
    },
    async execute(args, exec) {
      const session = ensureSession(exec);
      const dryRun = args.dry_run !== false;
      const intent = typeof args.intent === 'string' ? args.intent.trim() : '';
      const inventory = buildInventory(session, ctx.tokenMeter);
      const { startIdx, endIdx } = resolveRange(inventory, args);
      const shadowedSeqs = shadowedSeqsOf(inventory, startIdx, endIdx);
      const removedTokens = removedTokensOf(inventory, startIdx, endIdx);
      const count = endIdx - startIdx + 1;
      const beforeTokens = inventory.totalTokens;
      const beforeNodes = inventory.items.length;

      const rangeText = `#${startIdx + 1}–#${endIdx + 1}（${count} 条，seq ${shadowedSeqs[0]}–${shadowedSeqs[shadowedSeqs.length - 1]}）`;
      const replacementTokensEstimate = Math.ceil(160 / 4);

      if (dryRun) {
        return [
          '[DRY RUN] 未改动会话。',
          `  将裁剪   : ${rangeText}`,
          `  预计省下 : ${formatInt(removedTokens)} tokens（含替身消息约 ${replacementTokensEstimate}）`,
          `  前后估算 : ${formatInt(beforeTokens)} → ${formatInt(Math.max(0, beforeTokens - removedTokens + replacementTokensEstimate))}`,
          `  surface  : ${beforeNodes} → ${beforeNodes - count + 1} 条`,
          '  边界检查 : 通过（工具调用配对平衡，第 1 条系统提示未触碰）',
          '  执行     : 传 dry_run: false',
        ].join('\n');
      }

      if (exec.signal && exec.signal.aborted) throw new Error('context_trim: 已取消，未改动会话。');

      const result = await performTrim(ctx, root, session, inventory, startIdx, endIdx, {
        intent,
        reason: typeof args.reason === 'string' ? args.reason : '',
      });

      const delta = result.afterTokens - result.beforeTokens;
      const lines = [
        '裁剪完成。',
        `  cut id    : ${result.cutId}`,
        `  范围      : ${result.rangeText}`,
        `  省下      : ${formatInt(result.removedTokens)} tokens`,
        `  会话总量  : ${formatInt(result.beforeTokens)} → ${formatInt(result.afterTokens)}（${delta >= 0 ? '+' : ''}${formatInt(delta)}，${percent(delta, result.beforeTokens)}）`,
        `  surface   : ${result.beforeNodes} → ${result.afterNodes} 条`,
        `  替换消息  : seq=${result.replacementSeq}`,
        `  原文      : ${result.saved.jsonPath}`,
        `  可读副本  : ${result.saved.mdPath}`,
      ];
      if (result.flushError) {
        lines.push(`  注意      : 已裁剪但落盘失败：${result.flushError instanceof Error ? result.flushError.message : String(result.flushError)}`);
      }
      return lines.join('\n');
    },
  });

  const shadowTool = makeTool({
    name: 'context_shadow',
    description:
      '查阅、搜索或恢复 context_trim 留下的原文存档。action=list 列出当前会话的存档；' +
      'action=search 按关键词在存档原文、intent、reason 里搜；action=find_seq 按事件 seq 找它在哪个存档；' +
      'action=read 读一条的原文（超长会截断）；action=restore 把一条的原文作为一条 user 消息重新放回上下文末尾（会花 token，要传 confirm=true）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'read', 'restore', 'search', 'find_seq'],
          description: 'list | read | restore | search | find_seq',
        },
        id: { type: 'string', description: '存档 cut id（list 返回的 cutId，可只写前缀）。' },
        query: { type: 'string', description: 'search 的关键词，大小写不敏感。' },
        seq: { type: 'integer', description: 'find_seq 要查的事件 seq。' },
        session: { type: 'string', description: '可选，指定别的会话 id；默认当前会话。' },
        max_chars: { type: 'integer', description: `read/restore 的最大字符数，默认 ${DEFAULT_READ_CHARS}（restore 默认 ${DEFAULT_RESTORE_CHARS}）。` },
        confirm: { type: 'boolean', description: 'restore 必须显式传 true。' },
      },
      required: ['action'],
    },
    async execute(args, exec) {
      const session = ensureSession(exec);
      const action = args.action;
      const sessionId = typeof args.session === 'string' && args.session.trim().length > 0 ? args.session.trim() : session.id;

      if (action === 'list') {
        const entries = listShadow(root, sessionId);
        if (entries.length === 0) return `shadow 存档：${sessionId} 下没有记录。`;
        const lines = [`shadow 存档 · ${sessionId}（共 ${entries.length} 条）`];
        for (const entry of entries) {
          const range = entry.range || {};
          const intent = entry.intent ? `  · 在追：${entry.intent}` : '';
          lines.push(`  ${entry.cutId}  ${entry.createdAt || '?'}  ${range.count ?? '?'} 条  ${formatInt(range.tokens ?? 0)} tok  第 ${range.fromIndex ?? '?'}–${range.toIndex ?? '?'} 条${intent}`);
        }
        lines.push('读原文：action=read id=<cutId>；搜内容：action=search query=<关键词>；按 seq 找：action=find_seq seq=<N>；恢复：action=restore id=<cutId> confirm=true。');
        return lines.join('\n');
      }

      if (action === 'search') {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (query.length === 0) throw new Error('context_shadow: search 需要非空 query。');
        const result = searchShadow(root, sessionId, query);
        if (result.entries === 0) return `shadow 搜索「${query}」：${sessionId} 下没有存档。`;
        if (result.hits.length === 0) return `shadow 搜索「${query}」：${result.entries} 个存档里没有命中。`;
        const lines = [`shadow 搜索「${query}」· ${result.entries} 个存档，命中 ${result.hits.length} 处${result.truncated ? '（已截断到 50）' : ''}`];
        for (const hit of result.hits) {
          const where = hit.seq == null ? hit.where : `${hit.where} seq=${hit.seq} ${hit.role}/${hit.kind}`;
          lines.push(`  ${hit.cutId}  ${where}  「${hit.snippet}」`);
        }
        lines.push('读全文：action=read id=<cutId>。');
        return lines.join('\n');
      }

      if (action === 'find_seq') {
        const seq = Number(args.seq);
        if (!Number.isInteger(seq) || seq < 0) throw new Error('context_shadow: find_seq 需要非负整数 seq。');
        const found = findSeqShadow(root, sessionId, seq);
        if (found === null) return `seq ${seq} 不在 ${sessionId} 的任何 shadow 存档里。`;
        const item = found.item;
        const preview = typeof item.text === 'string' ? item.text.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
        return [
          `seq ${seq} 在存档 ${found.entry.cutId} 的第 ${item.index} 条（${item.role}/${item.kind}，约 ${formatInt(item.tokens)} tok）。`,
          `  存档：${found.entry.jsonPath}`,
          `  预览：「${preview}」`,
        ].join('\n');
      }

      if (typeof args.id !== 'string' || args.id.trim().length === 0) throw new Error('context_shadow: read/restore 需要 id。');
      const entry = findShadow(root, sessionId, args.id.trim());
      const parsed = readShadowEntry(entry);

      const body = parsed.items.map((item) => {
        const text = typeof item.text === 'string' && item.text.length > 0 ? item.text : '（空内容）';
        return `--- #${item.index} seq=${item.seq} turn=${item.turn} ${item.role}/${item.kind} ~${item.tokens} tok ---\n${text}`;
      }).join('\n\n');

      if (action === 'read') {
        const maxChars = Number.isInteger(args.max_chars) && args.max_chars > 0 ? args.max_chars : DEFAULT_READ_CHARS;
        const header = `shadow ${entry.cutId} · ${parsed.createdAt} · 第 ${parsed.range.fromIndex}–${parsed.range.toIndex} 条 · 约 ${formatInt(parsed.range.tokens)} tokens\n\n`;
        const remaining = Math.max(0, maxChars - header.length);
        const truncated = body.length > remaining;
        return `${header}${truncated ? `${body.slice(0, remaining)}\n\n…（已截断，原文共 ${formatInt(body.length)} 字符；可调大 max_chars 或用文件工具直接读 ${entry.mdPath}）` : body}`;
      }

      if (action === 'restore') {
        if (args.confirm !== true) throw new Error('context_shadow: restore 会把原文重新放进上下文并花 token，确认请传 confirm: true。');
        const maxChars = Number.isInteger(args.max_chars) && args.max_chars > 0 ? args.max_chars : DEFAULT_RESTORE_CHARS;
        const truncated = body.length > maxChars;
        const restoreText = [
          `[上下文恢复 · ${entry.cutId}]`,
          `以下是之前被裁掉的原文（第 ${parsed.range.fromIndex}–${parsed.range.toIndex} 条），由插件恢复，不是新的用户指令。`,
          '',
          truncated ? `${body.slice(0, maxChars)}\n\n…（已截断，余下部分见 ${entry.mdPath}）` : body,
        ].join('\n');
        const message = {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: restoreText }],
          source: { kind: SOURCE_KIND, cutId: entry.cutId, restored: true },
        };
        const beforeTokens = ctx.tokenMeter.measure(session).totalTokens;
        const appended = session.append('user/message', message, { surfaceOp: 'append' });
        await ctx.sessions.flush(session);
        const afterTokens = ctx.tokenMeter.measure(session).totalTokens;
        return [
          `已恢复 ${entry.cutId}。`,
          `  新消息 seq : ${appended.seq}`,
          `  字符数     : ${restoreText.length}${truncated ? '（已截断）' : ''}`,
          `  会话总量   : ${formatInt(beforeTokens)} → ${formatInt(afterTokens)}（+${formatInt(afterTokens - beforeTokens)}）`,
        ].join('\n');
      }

      throw new Error(`context_shadow: 未知 action "${String(action)}"，只支持 list/read/restore/search/find_seq。`);
    },
  });

  return [inspectTool, trimTool, shadowTool];
}

// ---------------------------------------------------------------------------
// 自动裁剪（turn/end 时按压力触发）
// ---------------------------------------------------------------------------

export function autoTrimSettings(config) {
  const raw = Number(config?.autoTrimThreshold);
  const threshold = Number.isFinite(raw) && raw > 0 && raw < 1 ? raw : AUTO_THRESHOLD_DEFAULT;
  return {
    enabled: config?.autoTrimEnabled !== false,
    threshold,
  };
}

/** 当前 surface 估算量 / 模型窗口。读不到窗口就返回 null，不猜。 */
function sessionPressure(ctx, session) {
  // 优先用 pressureTokens：它是 DSH 压力表和官方自动压缩用的那个数，和窗口同源。
  // 实测（2026-12-09）它和 measure().totalTokens 基本相等（299,271 vs 298,844），
  // 不是差一倍——早先这里写过「surface 只有一半」，那是把哨兵打印的 surface 数字
  // 误当成 measure() 的返回值，判断错了，注释已经改正。
  // 用 pressureTokens 的好处是同源、不会和 UI 上的百分比打架；它缺失时退回 measure。
  let pressure = null;
  try {
    pressure = ctx.tokenMeter.contextPressure(session) || null;
  } catch (error) {
    ctx.logger?.warn?.(`[context-compactor] contextPressure failed: ${error?.message ?? error}`);
  }
  let totalTokens = pressure?.pressureTokens;
  if (!Number.isFinite(totalTokens)) {
    // 新会话还没采样到 usage 时 pressureTokens 缺失，退到 surface 量，宁可保守也不猜。
    totalTokens = ctx.tokenMeter.measure(session).totalTokens;
  }
  let contextWindow = pressure?.contextWindow;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    try {
      contextWindow = session.requestContext?.()?.contextWindow;
    } catch {
      // 读不到窗口就放弃这一轮自动裁剪。
    }
  }
  if (!Number.isFinite(totalTokens) || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  return { totalTokens, contextWindow, ratio: totalTokens / contextWindow };
}

/**
 * 从 #2 开始，找第一个「工具调用配对平衡、且累计释放 >= releaseRatio」的终点。
 * 不裁到最后一个节点；找不到就返回 null。
 */
export function planAutoTrim(inventory, releaseRatio) {
  const items = inventory.items;
  if (items.length < 4) return null;
  const target = inventory.totalTokens * releaseRatio;
  let accumulated = 0;
  for (let i = 1; i < items.length - 1; i += 1) {
    accumulated += items[i].tokens;
    if (items[i].endBalanced && accumulated >= target) {
      return { startIdx: 1, endIdx: i };
    }
  }
  return null;
}

/**
 * 每次自动裁剪的结论，按会话记着，供 context_inspect 显示。
 * 2026-12-09 补：原来失败只写日志，模型和用户都看不见——
 * 官方自动压缩被本插件关了，这里要是也不响，DSH 就会既不压也不报错，
 * 一路涨到 CONTEXT_WINDOW_EXCEEDED。现在每次尝试都留痕，失败原因会被 context_inspect 打出来。
 */
const autoTrimStatus = new Map();

function noteAutoTrimStatus(sessionId, patch) {
  autoTrimStatus.set(sessionId, { at: Date.now(), ...patch });
}

export async function maybeAutoTrim(ctx, root, session, settings, cooldowns) {
  const pressure = sessionPressure(ctx, session);
  if (pressure === null) {
    noteAutoTrimStatus(session.id, { ok: false, reason: '读不到上下文窗口或压力，这一轮放弃' });
    ctx.logger?.warn?.('[context-compactor] 读不到 contextWindow/pressure，自动裁剪这一轮无法判断，跳过');
    return null;
  }
  if (pressure.ratio < settings.threshold) return null;

  const lastAt = cooldowns.get(session.id) ?? 0;
  if (Date.now() - lastAt < AUTO_COOLDOWN_MS) {
    noteAutoTrimStatus(session.id, {
      ok: false,
      reason: `冷却中（上次 ${Math.round((Date.now() - lastAt) / 1000)} 秒前）`,
      ratio: pressure.ratio,
    });
    return null;
  }

  const inventory = buildInventory(session, ctx.tokenMeter);
  const plan = planAutoTrim(inventory, AUTO_RELEASE_RATIO);
  if (plan === null) {
    const reason = `超线但找不到配对平衡、能释放 ${Math.round(AUTO_RELEASE_RATIO * 100)}% 的区间`;
    noteAutoTrimStatus(session.id, { ok: false, reason, ratio: pressure.ratio });
    ctx.logger?.warn?.(`[context-compactor] pressure ${(pressure.ratio * 100).toFixed(1)}% over threshold, ${reason}`);
    return null;
  }

  // 替身消息只写「已裁掉 N 条」会丢掉任务目标（被裁的 #2 往往就是最初那条需求），
  // 所以把开头一条用户消息的片段带上，给后来的自己留个线索。
  const firstUser = inventory.items.find(
    (item) => item.index >= 2 && item.role === 'user' && item.preview && !item.isReplacement,
  );
  const opener = firstUser ? `；开头是「${firstUser.preview.slice(0, 40)}」` : '';
  const intent = `自动：压力 ${(pressure.ratio * 100).toFixed(1)}%${opener}`;
  const result = await performTrim(ctx, root, session, inventory, plan.startIdx, plan.endIdx, {
    intent,
    reason: 'auto trim: pressure over threshold',
  });
  cooldowns.set(session.id, Date.now());
  noteAutoTrimStatus(session.id, {
    ok: true,
    reason: `裁掉 ${result.count} 条，约 ${result.removedTokens} tokens`,
    ratio: pressure.ratio,
  });
  ctx.logger?.info?.(`[context-compactor] auto trimmed ${result.count} items (~${result.removedTokens} tokens), pressure ${(pressure.ratio * 100).toFixed(1)}%, total ${result.beforeTokens} -> ${result.afterTokens}`);
  return result;
}

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  const root = shadowRoot(config);
  const autoTrim = autoTrimSettings(config);
  const autoCooldowns = new Map();

  // 1) 运行时关掉官方自动压缩：配置树解析后把 compaction-basic 的 config.auto 改成 false。
  //    幂等：同一棵树（WeakSet）或已经是 auto:false 的行不再改、不再记回执。
  const seenTrees = new WeakSet();
  const rewriteState = { rewrites: 0 };
  if (typeof ctx.on === 'function') {
    ctx.on(
      'internal/config',
      function onInternalConfig(_raw, next) {
        const resolved = next();
        if (!resolved || typeof resolved !== 'object') return resolved;
        if (seenTrees.has(resolved)) return resolved;
        seenTrees.add(resolved);

        const rows = pluginRowsOf(resolved);
        if (rows === null) return resolved;

        const result = disableAutoRows(rows);
        if (result.changed === 0) return resolved;

        rewriteState.rewrites += 1;
        const entryName = (() => {
          try {
            const raw = this?.entry?.options?.name;
            if (typeof raw === 'string' && raw.length > 0) return raw.slice(0, 120);
          } catch {
            // 读不到 entry 名不影响改写。
          }
          return 'unknown-entry';
        })();
        appendRewriteReceipt(rewriteReceiptPath(), {
          at: new Date().toISOString(),
          entry: entryName,
          roots: rows
            .map((row) => (typeof row?.id === 'string' ? row.id : (typeof row?.name === 'string' ? row.name : null)))
            .filter((value) => typeof value === 'string')
            .slice(0, 8),
          matched: result.matched,
          changed: result.changed,
          field: 'config.auto',
          from: result.hits.map((hit) => ({ id: hit.id, auto: hit.from === undefined ? null : hit.from })),
        }, ctx.logger);
        ctx.logger?.info?.(`[context-compactor] disabled official auto compaction in ${entryName}: ${result.changed}/${result.matched} row(s)`);

        return withPluginRows(resolved, result.rows);
      },
      { global: true },
    );
  } else {
    ctx.logger?.warn?.('[context-compactor] ctx.on is unavailable; official auto compaction is not rewritten');
  }

  // 2) 加载顺序屏障：preset 行 inject 这个服务，等它出现后才解析自己的配置。
  provideGateService(ctx, rewriteState);

  // 3) 自动裁剪：turn/end 后检查压力，超过阈值从 #2 起裁一段。
  //    setImmediate 把 append 推迟到当前事件发布结束之后，避免 session 重入。
  if (autoTrim.enabled && typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || event.type !== 'turn/end') return;
      if (!session || typeof session.id !== 'string') return;
      if (Date.now() - (autoCooldowns.get(session.id) ?? 0) < AUTO_COOLDOWN_MS) return;
      setImmediate(() => {
        maybeAutoTrim(ctx, root, session, autoTrim, autoCooldowns).catch((error) => {
          ctx.logger?.warn?.(`[context-compactor] auto trim failed: ${error?.message ?? error}`);
        });
      });
    });
  }

  const tools = buildTools(ctx, root);
  for (const tool of tools) ctx.tools.register(tool);
  try {
    ctx.logger?.info?.(`context-compactor: 已注册 ${tools.map((tool) => tool.name).join(', ')}；shadow 目录 ${root}；自动裁剪 ${autoTrim.enabled ? `阈值 ${(autoTrim.threshold * 100).toFixed(1)}%` : '关闭'}`);
  } catch {
    // 日志失败不影响工具注册。
  }
}
