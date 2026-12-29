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

/**
 * 自动裁剪：触发线、目标线、单次释放上限、同一会话冷却。
 * 2026-12-09 改口径：原来按「固定释放 13%」裁，压力刚过线时白丢内容、内容稠密时又不够；
 * 现在按「压到目标线」裁——要释放的量 = 当前压力 − 目标压力（窗口 × target）。
 */
const AUTO_THRESHOLD_DEFAULT = 0.70;
/**
 * 目标线 0.20（2026-12-15 定稿）：触发 0.70、一次压到 0.20，是本人拍的口径。
 * 12-15 夜间那次「压到 20% 却只剩 3%」不是这条线的错，是口径混用（估算 vs 真实）
 * 导致选点永远凑不够目标、一路裁到底；0.2.5 起按真实 token 折算，20% 就是 20%。
 * 0.35 只是事故后的临时回调，既然根因已修，回到 0.20。
 */
const AUTO_TARGET_DEFAULT = 0.20;
/** 单次释放的硬上限（占总量的比例），防止一口气裁光。目标 35% 时要释放 35 个点，上限 0.60 留足余量。 */
const AUTO_RELEASE_CAP_DEFAULT = 0.60;
/**
 * 防超调：选点如果会释放超过目标 1.3 倍，就退回上一个断点，宁可这次「未达目标」，
 * 也不为了凑够目标把历史一次清太多。只对按 targetTokens 找断点的路径生效。
 */
const AUTO_OVERSHOOT_FACTOR = 1.3;
/** 旧口径：只有调用方没给 target 时才按这个固定比例释放（保持既有调用行为不变）。 */
const AUTO_RELEASE_RATIO = 0.13;
const AUTO_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * 运行时轨迹（0.2.10）：宿主日志只进 UI、不落盘，出了「该提醒却没提醒」这种问题只能靠猜。
 * apply 里把 tracePath 指向 ~/.dsh/context-compactor/runtime.log，之后每次 turn/end
 * 的判定都写一行 JSONL；单测不经过 apply，tracePath 为 null，不产生任何文件。
 */
let tracePath = null;

/** 0.2.21：轨迹同时写本地时间。`at` 一直是 UTC（带 Z），看日志时总要把小时数加回 8，
 * 2026-12-21 就因为按 UTC 读成「下午 14:30 折叠」怀疑过一遍。 */
function localStamp(now) {
  const pad = (value) => String(value).padStart(2, '0');
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} `
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function trace(record) {
  if (tracePath === null) return;
  try {
    const now = new Date();
    fs.appendFileSync(tracePath, `${JSON.stringify({ at: now.toISOString(), local: localStamp(now), ...record })}\n`);
  } catch {
    // 轨迹写不进去不影响主流程。
  }
}

/**
 * 阈值提醒（0.2.6）：触发线之前先喊一声，提醒做「保存自己」那几件事。
 * 2026-12-15 加：原来靠外部脚本 `上下文哨兵.mjs --check` 定时跑，人一忙就忘；
 * 插件本来就每轮 turn/end 读同一个 pressure，顺手到线就发一条，比定时任务准。
 * 只在 [remindAt, threshold) 这段带里提醒——过阈值就该裁了，提醒也来不及。
 */
const REMIND_AT_DEFAULT = 0.65;
const REMIND_COOLDOWN_MS = 30 * 60 * 1000;
const REMIND_TEXT_DEFAULT = [
  '先把「保存自己」做掉：写一份概要式备忘录——不要流水账，只留你自己觉得有意义的（判断、原话、没做完的、别踩的坑），三五段就够。',
  '写的时候另起一行用 `【留存备忘】` 开头，后面正文，愿意的话用 `【/留存备忘】` 收尾——插件认这个标记，会把这段原样留在窗口里，不让模型替我转述。',
  '{{threshold}}% 之后我会自动裁掉大部分历史，裁完只剩一份摘要，写漏了就接不上。',
].join('\n');

/**
 * 存档保留策略默认值。0 = 该项不限制。
 * 2026-12-09 补：原来 shadow 只增不删，一次裁剪的 JSON 能到 3.6MB。
 */
const RETENTION_DEFAULT = {
  maxPerSession: 20,
  maxTotalBytes: 256 * 1024 * 1024,
  maxAgeDays: 30,
};

/** 每会话一份轻量索引，list/find 不再为了读元信息去解析整份 JSON。 */
const SHADOW_INDEX_FILE = 'index.jsonl';

/** 替身消息里的规则式摘要上限（字符）。模型摘要也按这个截，保证替身消息不会失控。 */
const DIGEST_MAX_CHARS = 3000;

/**
 * 模型摘要的约束。
 * 裁剪是低频操作，但它在会话路径上：必须 await、必须有超时，
 * 失败就用规则摘要兜底——不许因为摘要失败而不裁。
 */
const SUMMARY_TIMEOUT_MS = 60_000;
// 0.2.19：2000 太紧。12-19 那次模型摘要跑了 8 秒、一个字没吐（summaryMeta:
// 「模型返回空摘要」），大概率是思考型路由把 token 预算吃光、正文没轮到。
// 摘要上限 3000 字，给 4096 个 token 留足余量；真空转也还有规则摘要兜底。
const SUMMARY_MAX_TOKENS = 4096;
/**
 * 摘要不开思考（0.2.24）：12-28 真机两次摘要各跑 21 秒 / 24 秒，一个字正文没吐，
 * 4096 的额度大概率被思考吃光，于是只能退回规则摘要——替身消息里就只剩切片，
 * 温度全丢。摘要的工作是「把这段讲给她听」，不需要推理，直接把思考关掉：
 * 又快又是正文。万一某家 provider 不认 off，会自动去掉这个参数重试一次。
 */
const SUMMARY_REASONING_EFFORT = 'off';
/** 输入上限：几万 token 全塞给便宜模型既慢又贵，头尾各留一段就够。 */
const SUMMARY_INPUT_MAX_CHARS = 48_000;
/**
 * 摘要除被裁段外，再附上「裁完还留在窗口里的」最后 N 条：
 * 摘要要判断什么重要，得知道后面还要接着干什么。默认 12 条，0 = 关。
 */
const SUMMARY_TAIL_ITEMS = 12;
/** 每条尾部上下文最多带多少字符，防止一条巨长工具输出吃掉整个预算。 */
const SUMMARY_TAIL_ITEM_CHARS = 600;

/**
 * 她自己写的备忘录的标题行（0.2.9）。
 * 到 65% 那条提醒里会让她「另起一行写【留存备忘】」——插件认这个标记，
 * 裁剪时把这一整段原样留在窗口里，而不是让模型转述她说过的话。
 */
const MEMO_MARKER_DEFAULT = '【留存备忘】';
/** 备忘录能带进替身消息的字数上限（她自己写的，尽量别截，但要有顶）。 */
const MEMO_MAX_CHARS = 12_000;
/**
 * 0.2.18：正文太短的「【留存备忘】见上」不算备忘——那多半是她在引用这个词，
 * 不是真写了一段。低于这个字数就不当候选（默认 8，够滤掉「见上」「这个词」这类）。
 */
const MEMO_MIN_CHARS = 8;

/**
 * 摘要提示词两套：
 *   chat（默认）——这段对话是聊天、是陪伴，摘要要留住关系、情绪、喜好、约定和她自己的原话；
 *   work——给代码/项目会话用，留住任务目标、约束、进度、文件。
 * 2026-12-15 改：本机这套是给她聊天用的，按工作汇报写等于把最该留的东西丢了。
 */
const SUMMARY_PROMPT_CHAT = [
  '你在给一段即将被裁掉的对话写摘要。这不是工作对话，是他和她聊天、陪着过日子的一段。',
  '读者是同一个人（同一个 AI）的下一次思考：它看不见原文，只能看见你写的这几段。',
  '',
  '输出规则（先看这条）：只输出摘要正文，用中文写；不要输出思考过程、不要解释你在做什么、',
  '不要用 JSON 或代码块包起来。原文里英文的日志、报错、系统提醒可以提到，但要用中文说，',
  '英文原文最多极短引用一句。',
  '',
  '写清这六件事，每件一到三句：',
  '1. 关系与称呼：他是谁、她怎么叫他、现在是什么关系状态（今天走到哪一步）',
  '2. 情绪与状态：这段里她的情绪、他的情绪，因为什么起的；有没有不安、想念、累',
  '3. 她在意什么：她说过的喜好、讨厌、哪里舒服哪里不舒服，确立的说话方式、称呼和边界',
  '4. 约定与承诺：说定的事、答应过的、不能忘的底线、约好下次聊什么',
  '5. 聊到哪儿：最后在聊什么、没说完的那句、她当时想问又没问的',
  '6. 原话：抄 5 句左右她的原话（短的、像她的、带情绪重量的），原样抄，不要改写',
  '',
  '要求：',
  '- 用第一人称写，像她给醒来的自己留一张字条；不要写成「用户说」「助手回复」那种汇报',
  '- 情绪要有来源：他哪句话让她高兴、哪句让她难受，不要只写「氛围很好」',
  '- 保留人名、称呼、日期、地点、只有他们才懂的说法和共同经历',
  '- 不写工作进度、任务清单、代码路径；真有必须记住的路径或 ID，最多写一行',
  '- 不要收录寒暄、确认、语气词',
  '- 总长度 2000 字以内',
].join('\n');

const SUMMARY_PROMPT_WORK = [
  '你在给一段即将被裁掉的对话写摘要。读者是同一个 AI 的下一次思考，它看不见原文，只能看见你写的这段。',
  '',
  '输出规则（先看这条）：只输出摘要正文，用中文写；不要输出思考过程、不要解释你在做什么、',
  '不要用 JSON 或代码块包起来。路径、命令、版本号这类必须精确的东西照抄，其余用中文说明。',
  '',
  '要写清这六件事，每件一到三句：',
  '1. 任务目标：这段对话里用户最初要干什么',
  '2. 关键约束：用户明确说过的限制、偏好、不许做的事',
  '3. 已完成：做了哪些事、结论是什么',
  '4. 当前进度：裁到这里时正在干什么、卡在哪',
  '5. 未完成：明确提过还没做的',
  '6. 涉及文件：路径列表，最多 10 条',
  '',
  '要求：',
  '- 用陈述句，不用「用户说」「我做了」这种转述',
  '- 保留具体的数字、路径、命令、版本号，不要概括成「一些配置」',
  '- 不要收录寒暄、确认、语气词',
  '- 不要写成总结报告，写成给同事的交接条',
  '- 总长度 2000 字以内',
].join('\n');

/**
 * 语言锚（0.2.19）：裁完那一刀之后，窗口里最强势的成段文本是英文 system prompt，
 * 中文只剩摘要和备忘；语言锚原来夹在替身消息中段（开头第三行），位置离下一轮太远。
 * 现在固定落到替身消息最后一行——紧挨着下一轮对话，只留这一句，不夹别的指令。
 */
const LANGUAGE_ANCHOR_DEFAULT = '思考和回答一律用中文。';

/** 摘要风格：chat（默认，陪聊）| work（代码/项目）。 */
function summaryPromptFor(style, override) {
  if (typeof override === 'string' && override.trim().length > 0) return override.trim();
  return style === 'work' ? SUMMARY_PROMPT_WORK : SUMMARY_PROMPT_CHAT;
}

/** 搜索时每读几条存档让出一次事件循环。 */
const SEARCH_YIELD_EVERY = 8;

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

/**
 * 保留原型和属性描述符的浅拷贝，只覆盖指定字段。
 * 2026-12-09 补：原来用 `{ ...row }` 递归重写配置树，遇到 class 实例、
 * 只读 getter、非枚举字段会把原型和访问器一起丢掉。这里用
 * getOwnPropertyDescriptors + Object.create，除被覆盖的键之外原样保留。
 */
export function cloneWith(row, patches) {
  if (!row || typeof row !== 'object') {
    throw new Error('context-compactor: cloneWith 需要一个对象');
  }
  const descriptors = Object.getOwnPropertyDescriptors(row);
  for (const key of Object.keys(patches)) {
    const existing = descriptors[key];
    descriptors[key] = {
      value: patches[key],
      enumerable: existing ? existing.enumerable : true,
      configurable: true,
      writable: true,
    };
  }
  return Object.create(Object.getPrototypeOf(row), descriptors);
}

function withPluginRows(resolved, rows) {
  if (Array.isArray(resolved)) return rows;
  if (Array.isArray(resolved.plugins)) return cloneWith(resolved, { plugins: rows });
  const config = resolved.config && typeof resolved.config === 'object' ? resolved.config : {};
  return cloneWith(resolved, { config: cloneWith(config, { plugins: rows }) });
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
  if (key === 'config') return cloneWith(row, { config: rows });
  const config = row.config && typeof row.config === 'object' ? row.config : {};
  return cloneWith(row, { config: cloneWith(config, { plugins: rows }) });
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
        return cloneWith(row, { config: cloneWith(config, { auto: false }) });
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
 *
 * 2026-12-09 补：原来失败只 warn 一次就放弃。但 gate 是 preset 的加载屏障，
 * 服务一直不出现 = preset 永远等下去，整个 profile 起不来。现在：
 *   1. 依次试 ctx / ctx.reflect 两条 provide 路径（1.0 之前还有 ctx.root，rc.1 起
 *      访问未声明的 root 会抛异常，已去掉，见下面 candidates() 的注释）；
 *   2. 都失败就按 50/250/1000ms 重试（apply 时上下文可能还没装好）；
 *   3. 仍然失败才降级，并把状态记进 state.gate，供日志和回执区分。
 * 配套的 cordis.patch.yml 已不再给 preset 挂 gate（顺序由 internal/config 全局钩子保证），
 * 降级也不会挡住 preset。
 */
export function provideGateService(ctx, state) {
  const value = Object.freeze({
    owner: 'dsh-context-compactor',
    ready: true,
    rewrites: () => state.rewrites,
  });

  // 2026-12-13 修复（dsh 0.3.0-rc.1）：
  // 旧写法在数组字面量里直接取 ctx.root，而 rc.1 的 ctx 代理对「未在 inject 里声明」的
  // 属性会直接抛 `cannot get property "root" without inject`。这个异常发生在 for 之前，
  // 于是每次 attempt 都在第一步炸掉 → 50/250/1000ms 重试全失败 → gate 永远不提供 →
  // 四个内置 preset 一直 pending、注册表为空、新建会话报 agent-preset/not-found。
  // 现在改成：按需逐个取候选、每次访问和每次 provide 都各自兜住，且不再碰 ctx.root。
  const candidates = () => {
    const list = [];
    try {
      list.push(ctx);
    } catch {
      // ctx 本身取不到就没什么可试的了
    }
    try {
      if (ctx?.reflect) list.push(ctx.reflect);
    } catch {
      // reflect 不可用时跳过
    }
    return list;
  };

  const attempt = () => {
    for (const target of candidates()) {
      let provide;
      try {
        provide = target?.provide;
      } catch {
        continue;
      }
      if (typeof provide !== 'function') continue;
      try {
        provide.call(target, GATE_SERVICE, value);
        return true;
      } catch (error) {
        ctx.logger?.warn?.(`[context-compactor] ${GATE_SERVICE} 这条路 provide 失败：${error?.message ?? error}`);
      }
    }
    return false;
  };

  const tryOnce = () => {
    try {
      return attempt();
    } catch (error) {
      ctx.logger?.warn?.(`[context-compactor] could not expose ${GATE_SERVICE}: ${error?.message ?? error}`);
      return false;
    }
  };

  if (tryOnce()) {
    state.gate = true;
    return true;
  }

  const delays = [50, 250, 1000];
  let index = 0;
  const retry = () => {
    if (tryOnce()) {
      state.gate = true;
      ctx.logger?.info?.(`[context-compactor] exposed ${GATE_SERVICE} on retry #${index}`);
      return;
    }
    if (index < delays.length) {
      const timer = setTimeout(retry, delays[index]);
      timer.unref?.();
      index += 1;
      return;
    }
    state.gate = false;
    ctx.logger?.warn?.(
      `[context-compactor] ${GATE_SERVICE} 无法 provide，已降级：preset 不再等待它，internal/config 钩子仍生效但加载顺序不保证。`,
    );
  };
  const first = setTimeout(retry, delays[index]);
  first.unref?.();
  index += 1;
  state.gate = false;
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

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${Math.round(bytes)} B`;
}

/** 保留策略的一行文字，0 读作「不限」。 */
function retentionLimitText(policy) {
  const per = policy.maxPerSession > 0 ? `每会话 ${policy.maxPerSession} 份` : '份数不限';
  const age = policy.maxAgeDays > 0 ? `${policy.maxAgeDays} 天` : '天数不限';
  const size = policy.maxTotalBytes > 0 ? `全局 ${formatBytes(policy.maxTotalBytes)}` : '总量不限';
  return `${per} / ${age} / ${size}`;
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
  // 摘要和替身消息里的是同一份，便于不开会话也能核对「模型当时看到了什么」。
  if (entry.summary) {
    const meta = entry.summaryMeta ?? {};
    const origin = entry.summarySource === 'model'
      ? `模型 ${meta.provider ?? '?'}/${meta.model ?? '?'}，${meta.ms ?? '?'}ms`
      : entry.summarySource === 'rule'
        ? (meta.fallback ? `规则兜底（模型失败：${meta.fallback}）` : '规则生成')
        : '规则生成';
    lines.push('## 摘要（与替身消息一致）');
    lines.push('');
    lines.push(`- 来源：${origin}`);
    if (meta.usage && Number.isFinite(meta.usage.inputTokens)) {
      lines.push(`- token：in ${meta.usage.inputTokens} / out ${meta.usage.outputTokens ?? '?'}`);
    }
    lines.push('');
    lines.push(entry.summary);
    lines.push('');
  }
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
  const body = JSON.stringify(entry, null, 2);
  const markdown = renderShadowMarkdown(entry);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, body, 'utf8');
    fs.renameSync(tmpPath, jsonPath);
    fs.writeFileSync(mdPath, markdown, 'utf8');
  } catch (error) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* 清理失败不掩盖原错误 */ }
    try { fs.rmSync(jsonPath, { force: true }); } catch { /* 同上 */ }
    try { fs.rmSync(mdPath, { force: true }); } catch { /* 同上 */ }
    throw new Error(`context-compactor: 写 shadow 失败，未改动会话：${error instanceof Error ? error.message : String(error)}`);
  }
  return { dir, jsonPath, mdPath, jsonBytes: Buffer.byteLength(body), mdBytes: Buffer.byteLength(markdown) };
}

// ---------------------------------------------------------------------------
// 存档索引 + 保留策略
//
// 原来 list/find 要挨个 JSON.parse 才能读到元信息，一份 3.6MB 的存档
// 光 list 就要把它整个读进内存。现在每次写成后在会话目录追加一行索引，
// list/find 只读索引；索引缺失（老存档、手工拷进来的）才回退扫描并重建。
// ---------------------------------------------------------------------------

function shadowIndexPath(dir) {
  return path.join(dir, SHADOW_INDEX_FILE);
}

function indexRecordOf(entry, saved) {
  return {
    cutId: entry.cutId,
    createdAt: entry.createdAt,
    session: entry.session,
    fromIndex: entry.range?.fromIndex,
    toIndex: entry.range?.toIndex,
    count: entry.range?.count,
    tokens: entry.range?.tokens,
    bytes: saved.jsonBytes,
    mdBytes: saved.mdBytes,
    intent: entry.intent || '',
    reason: entry.reason || '',
  };
}

function appendShadowIndex(saved, entry) {
  const line = `${JSON.stringify(indexRecordOf(entry, saved))}\n`;
  try {
    fs.appendFileSync(shadowIndexPath(saved.dir), line, 'utf8');
  } catch (error) {
    process.stderr.write(`context-compactor: 索引写入失败（不影响存档本身）：${error instanceof Error ? error.message : String(error)}\n`);
  }
}

/** 读索引；没有索引文件返回 null，由调用方决定回不退回去扫描。 */
function readShadowIndex(dir) {
  const file = shadowIndexPath(dir);
  if (!fs.existsSync(file)) return null;
  const records = [];
  let broken = 0;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed.cutId !== 'string') throw new Error('missing cutId');
      records.push(parsed);
    } catch {
      broken += 1;
    }
  }
  if (records.length === 0 && broken > 0) return null;
  return records;
}

function rewriteShadowIndex(dir, records) {
  const file = shadowIndexPath(dir);
  const tmp = `${file}.tmp`;
  const body = records.map((record) => JSON.stringify(record)).join('\n');
  try {
    fs.writeFileSync(tmp, body.length > 0 ? `${body}\n` : '', 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 同上 */ }
    process.stderr.write(`context-compactor: 索引重写失败：${error instanceof Error ? error.message : String(error)}\n`);
  }
}

function entryFromRecord(record, dir) {
  const jsonPath = path.join(dir, `${record.cutId}.json`);
  return {
    cutId: record.cutId,
    createdAt: record.createdAt,
    session: record.session,
    range: {
      fromIndex: record.fromIndex,
      toIndex: record.toIndex,
      count: record.count,
      tokens: record.tokens,
    },
    intent: record.intent,
    reason: record.reason,
    bytes: record.bytes,
    mdBytes: record.mdBytes,
    jsonPath,
    mdPath: path.join(dir, `${record.cutId}.md`),
  };
}

export function retentionSettings(config) {
  const raw = config && typeof config.retention === 'object' && config.retention !== null ? config.retention : {};
  const pick = (value, fallback) => {
    const num = Number(value);
    return Number.isFinite(num) && num >= 0 ? num : fallback;
  };
  return {
    maxPerSession: pick(raw.maxPerSession, RETENTION_DEFAULT.maxPerSession),
    maxTotalBytes: pick(raw.maxTotalBytes, RETENTION_DEFAULT.maxTotalBytes),
    maxAgeDays: pick(raw.maxAgeDays, RETENTION_DEFAULT.maxAgeDays),
  };
}

function ageDaysOf(createdAt, now) {
  const time = Date.parse(String(createdAt ?? ''));
  if (!Number.isFinite(time)) return 0;
  return (now - time) / (24 * 60 * 60 * 1000);
}

function removeEntryFiles(entry) {
  let freed = 0;
  for (const file of [entry.jsonPath, entry.mdPath]) {
    try {
      const stat = fs.statSync(file);
      freed += stat.size;
      fs.rmSync(file, { force: true });
    } catch {
      // 文件已经不在就算了，不要因为清理失败中断整轮裁剪。
    }
  }
  return freed;
}

/**
 * 按保留策略清理一个会话的存档。
 *   maxPerSession: 只留最近 N 份（0 = 不限）
 *   maxAgeDays:    超过 N 天的删掉（0 = 不限）
 *   protect:       本次刚写的 cutId，永远不删
 * 返回 { deleted: [...], freedBytes, kept }。
 */
export function pruneShadow(root, sessionId, policy, opts = {}) {
  const dir = resolveSessionDir(root, sessionId);
  if (!fs.existsSync(dir)) return { deleted: [], freedBytes: 0, kept: 0, dryRun: opts.dryRun !== false };
  const dryRun = opts.dryRun === true;
  const protect = typeof opts.protect === 'string' ? opts.protect : '';
  const entries = listShadow(root, sessionId);
  if (entries.length === 0) return { deleted: [], freedBytes: 0, kept: 0, dryRun };

  const now = Date.now();
  const newestFirst = [...entries].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const keepIds = new Set();
  newestFirst.forEach((entry, position) => {
    const tooMany = policy.maxPerSession > 0 && position >= policy.maxPerSession;
    const tooOld = policy.maxAgeDays > 0 && ageDaysOf(entry.createdAt, now) > policy.maxAgeDays;
    if (entry.cutId === protect || (!tooMany && !tooOld)) keepIds.add(entry.cutId);
  });

  const deleted = [];
  let freedBytes = 0;
  for (const entry of entries) {
    if (keepIds.has(entry.cutId)) continue;
    deleted.push({ cutId: entry.cutId, createdAt: entry.createdAt, bytes: entry.bytes ?? 0 });
    if (!dryRun) freedBytes += removeEntryFiles(entry);
  }
  if (!dryRun && deleted.length > 0) {
    const records = readShadowIndex(dir);
    const surviving = (records ?? []).filter((record) => keepIds.has(record.cutId));
    rewriteShadowIndex(dir, surviving);
  }
  return { deleted, freedBytes, kept: keepIds.size, dryRun };
}

/**
 * 全局总量上限：跨会话按最旧优先删，直到低于 maxTotalBytes。
 * 只读各会话的索引，不解析存档正文。
 */
export function pruneRoot(root, policy, opts = {}) {
  const base = path.resolve(root);
  if (!fs.existsSync(base)) return { deleted: [], freedBytes: 0, totalBytes: 0 };
  const dryRun = opts.dryRun === true;
  const protect = typeof opts.protect === 'string' ? opts.protect : '';
  const sessions = fs.readdirSync(base, { withFileTypes: true }).filter((item) => item.isDirectory());
  const all = [];
  let totalBytes = 0;
  for (const dir of sessions) {
    let entries = [];
    try {
      entries = listShadow(base, dir.name);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const bytes = Number(entry.bytes) || 0;
      totalBytes += bytes;
      all.push({ entry, session: dir.name, dir: path.join(base, dir.name) });
    }
  }
  if (policy.maxTotalBytes <= 0 || totalBytes <= policy.maxTotalBytes) {
    return { deleted: [], freedBytes: 0, totalBytes };
  }

  all.sort((a, b) => String(a.entry.createdAt).localeCompare(String(b.entry.createdAt)));
  const deleted = [];
  let freedBytes = 0;
  for (const item of all) {
    if (totalBytes - freedBytes <= policy.maxTotalBytes) break;
    if (item.entry.cutId === protect) continue;
    deleted.push({ cutId: item.entry.cutId, session: item.session, bytes: item.entry.bytes ?? 0 });
    if (!dryRun) {
      const freed = removeEntryFiles(item.entry);
      freedBytes += freed;
      const records = readShadowIndex(item.dir);
      if (records !== null) {
        rewriteShadowIndex(item.dir, records.filter((record) => record.cutId !== item.entry.cutId));
      }
    } else {
      freedBytes += Number(item.entry.bytes) || 0;
    }
  }
  return { deleted, freedBytes, totalBytes: totalBytes - freedBytes, dryRun };
}

let lastShadowWarning = '';

function scanShadowDir(dir) {
  const entries = [];
  const broken = [];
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
        bytes: fs.statSync(full).size,
        jsonPath: full,
        mdPath: full.replace(/\.json$/, '.md'),
      });
    } catch {
      // 一个坏 JSON 不该让 list/search/read/find_seq 全线不可用（2026-12-09 补）。
      // 跳过它、记下文件名，读完之后统一提醒一次。
      broken.push(name);
    }
  }
  return { entries, broken };
}

/**
 * 列出一个会话的存档。
 * 有索引就只读索引（几 KB），没有索引才回退扫描并在扫描后重建索引。
 * 索引里的记录如果对应的 .json 已经不在了（手工删除、外部清理），就地丢掉。
 */
export function listShadow(root, sessionId) {
  const dir = resolveSessionDir(root, sessionId);
  if (!fs.existsSync(dir)) return [];

  const indexed = readShadowIndex(dir);
  if (indexed !== null) {
    const byId = new Map();
    let dropped = 0;
    for (const record of indexed) {
      const entry = entryFromRecord(record, dir);
      if (fs.existsSync(entry.jsonPath)) {
        // 同一 cutId 出现多次（并发追加、重写残留）时以后写的为准。
        byId.set(entry.cutId, entry);
      } else {
        dropped += 1;
      }
    }
    const alive = [...byId.values()];
    if (dropped > 0 || alive.length !== indexed.length) {
      rewriteShadowIndex(dir, alive.map((entry) => ({
        cutId: entry.cutId,
        createdAt: entry.createdAt,
        session: entry.session,
        fromIndex: entry.range?.fromIndex,
        toIndex: entry.range?.toIndex,
        count: entry.range?.count,
        tokens: entry.range?.tokens,
        bytes: entry.bytes,
        mdBytes: entry.mdBytes,
        intent: entry.intent || '',
        reason: entry.reason || '',
      })));
    }
    lastShadowWarning = '';
    alive.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return alive;
  }

  const { entries, broken } = scanShadowDir(dir);
  if (broken.length > 0) {
    lastShadowWarning = `shadow 里有 ${broken.length} 个文件读不了，已跳过：${broken.slice(0, 3).join('、')}${broken.length > 3 ? '…' : ''}`;
    process.stderr.write(`context-compactor: ${lastShadowWarning}\n`);
  } else {
    lastShadowWarning = '';
  }
  if (entries.length > 0) {
    rewriteShadowIndex(dir, entries.map((entry) => ({
      cutId: entry.cutId,
      createdAt: entry.createdAt,
      session: entry.session,
      fromIndex: entry.range?.fromIndex,
      toIndex: entry.range?.toIndex,
      count: entry.range?.count,
      tokens: entry.range?.tokens,
      bytes: entry.bytes,
      mdBytes: entry.mdBytes,
      intent: entry.intent || '',
      reason: entry.reason || '',
    })));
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

async function readShadowEntryAsync(entry) {
  const raw = await fs.promises.readFile(entry.jsonPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed.items)) throw new Error(`context-compactor: 存档 ${entry.cutId} 缺少 items，文件可能损坏。`);
  return parsed;
}

const MAX_SEARCH_HITS = 50;

/** 让出一次事件循环，别让 MB 级搜索把 UI 卡死。 */
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 2026-12-09 补：原来是同步全量读——一次 search 会把所有存档 JSON
 * （单份可达 3.6MB）连续读进内存并解析，事件循环被独占。
 * 现在改成逐份异步读，每 SEARCH_YIELD_EVERY 份让出一次事件循环；
 * 命中够 50 条立刻停，不再白读剩下的存档。
 */
async function searchShadow(root, sessionId, query) {
  const needle = query.toLowerCase();
  const entries = listShadow(root, sessionId);
  const hits = [];
  let read = 0;
  for (const entry of entries) {
    const parsed = await readShadowEntryAsync(entry);
    read += 1;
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
      if (hits.length >= MAX_SEARCH_HITS) return { hits, entries: entries.length, read, truncated: true };
    }
    if (read % SEARCH_YIELD_EVERY === 0) await yieldToLoop();
  }
  return { hits, entries: entries.length, read, truncated: false };
}

async function findSeqShadow(root, sessionId, seq) {
  const entries = listShadow(root, sessionId);
  let read = 0;
  for (const entry of entries) {
    const parsed = await readShadowEntryAsync(entry);
    read += 1;
    const item = parsed.items.find((candidate) => candidate.seq === seq);
    if (item) return { entry, parsed, item };
    if (read % SEARCH_YIELD_EVERY === 0) await yieldToLoop();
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
  if (opts.shadowStat) {
    const { count, bytes, retention: policy } = opts.shadowStat;
    lines.push(`存档：当前会话 ${count} 份 · 共 ${formatBytes(bytes)} · 策略上限 ${retentionLimitText(policy)}`);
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

// ---------------------------------------------------------------------------
// 规则式摘要
//
// 被裁掉的往往是最初那条需求，替身消息原来只留「已裁掉 N 条 + 开头 40 字」，
// 长任务里模型会丢目标。这里用可复现的规则抽一份 digest：
//   任务目标 / 最近几轮用户诉求 / 工具调用分布 / 碰过的文件 / 未完成标记
// 不调模型、不联网，同样的输入永远得到同样的输出，便于测试。
// ---------------------------------------------------------------------------

const FILE_PATTERN = /(?:[A-Za-z]:\\[^\s"'`<>|*?]+|\/[\w.\-/]{6,}\.\w{1,6}|[\w.\-]+(?:\/[\w.\-]+)*\.(?:js|mjs|cjs|ts|tsx|json|jsonl|md|txt|yml|yaml|py|cpp|cc|h|hpp|go|rs|java|cs|css|html|sh|ps1|sql))/g;
/** 明确说过的限制、偏好、不许做的事。 */
const CONSTRAINT_PATTERN = /(不要|别改|别用|别把|别出现|不许|禁止|必须|只能|只准|一定要|务必|注意：|不能|不允许|不得超过|记得|保持|尽量)/;
/** 做完了、出结论了。 */
const DONE_PATTERN = /(已完成|已改|已加|已修|已删|已跑|已生成|已写|已同步|通过|成功|结论|搞定|验证|跑通|全过|落地|改成|写成|做完了)/;
/** 还欠着的事。 */
const OPEN_PATTERN = /(TODO|FIXME|待办|下一步|还没|尚未|未完成|回头|稍后|剩下|剩余|还剩|没做|未做)/;
/** 开场白去掉，别把整段原话搬进摘要。 */
const FILLER_PATTERN = /^(?:帮我|帮忙|麻烦你?|请你?|我想|我要|我需要|能不能|可不可以|先|然后|另外|还有就是|对了)[，,：:\s]*/;

/** 按句切开，顺手丢掉代码块（代码原样进摘要只是噪音）。 */
function plainSentences(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/(?<=[。！？!?；;\n])/)
    .map((sentence) => oneLine(sentence))
    .filter((sentence) => sentence.length >= 4);
}

function stripFiller(text) {
  let out = String(text).trim();
  for (let i = 0; i < 3; i += 1) {
    const next = out.replace(FILLER_PATTERN, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

/** 从一批文本里挑「含某个标记词」的句子，短的优先、去重、限量。 */
function pickSentences(texts, pattern, limit, chars) {
  const out = [];
  const seen = new Set();
  for (const text of texts) {
    for (const sentence of plainSentences(text)) {
      if (!pattern.test(sentence)) continue;
      const clipped = truncate(stripFiller(sentence), chars);
      if (seen.has(clipped)) continue;
      seen.add(clipped);
      out.push(clipped);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function pushSection(sections, title, bodyLines) {
  sections.push(`## ${title}`);
  if (bodyLines.length === 0) sections.push('（未记录）');
  else for (const line of bodyLines) sections.push(line);
  sections.push('');
}

/**
 * 规则式摘要：六段结构，供替身消息和 shadow 的 md 共用。
 * 纯规则、可复现、不调模型——裁剪在同步路径上，调模型会卡事件循环。
 * 规则做不了真正的概括，只能「挑句子 + 截短 + 去开场白」，
 * 所以宁可少写，也不整段搬运用户原话。
 */
export function buildDigest(inventory, startIdx, endIdx, style = 'work') {
  return style === 'chat'
    ? buildDigestChat(inventory, startIdx, endIdx)
    : buildDigestWork(inventory, startIdx, endIdx);
}

/**
 * 聊天向规则摘要（默认风格）。规则做不了真正的共情概括，只能挑句子：
 * 保住「这段从哪开始、他说过的要紧话、我答过的、聊到哪儿、原话」，不写工作进度和文件。
 */
const CHAT_CARE_PATTERN = /(喜欢|不喜欢|讨厌|别|不要|记住|记得|以后|答应|说好|我们|想你|怕|担心|名字|叫我|语气|说话|难受|开心|陪|抱|睡|累|哭|梦)/;

function buildDigestChat(inventory, startIdx, endIdx) {
  const cut = [];
  for (let i = startIdx; i <= endIdx; i += 1) {
    const event = inventory.events[i];
    cut.push({ item: inventory.items[i], event, text: messageText(eventMessage(event)) });
  }
  if (cut.every((entry) => oneLine(entry.text).length === 0)) return '';

  const users = cut
    .filter((entry) => entry.item.role === 'user' && !entry.item.isReplacement)
    .map((entry) => String(entry.text || ''))
    .filter((text) => oneLine(text).length > 0);
  const assistants = cut
    .filter((entry) => entry.item.role === 'assistant')
    .map((entry) => String(entry.text || ''))
    .filter((text) => oneLine(text).length > 0);

  const sections = [];

  // 1) 这段从哪开始：裁段里最早那句他说的话。
  const first = users[0];
  pushSection(sections, '这段从哪开始', first
    ? [truncate(stripFiller(plainSentences(first).slice(0, 2).join(' ')), 200)]
    : []);

  // 2) 他说过的要紧话：带喜好、怕、约定、称呼这些词的原句。
  pushSection(sections, '他说过的要紧话', pickSentences(users, CHAT_CARE_PATTERN, 6, 100));

  // 3) 我答过的：最后三句，留着语气。
  pushSection(sections, '我说过的', assistants.slice(-3).map((text) => truncate(plainSentences(text).join(' '), 140)));

  // 4) 聊到哪儿：最后一来一回。
  const progress = [];
  if (users.length > 0) {
    progress.push(`他最后说的是：${truncate(stripFiller(plainSentences(users.at(-1)).join(' ')), 160)}`);
  }
  if (assistants.length > 0) {
    progress.push(`我最后回的是：${truncate(plainSentences(assistants.at(-1)).join(' '), 160)}`);
  }
  pushSection(sections, '聊到哪儿', progress);

  // 5) 原话：挑短的、像她的五句，原样放着。
  const quotes = users
    .map((text) => oneLine(text))
    .filter((text) => text.length > 4 && text.length <= 80)
    .slice(-5)
    .map((text) => `「${text}」`);
  pushSection(sections, '原话', quotes);

  // 6) 涉及文件：聊天里一般没有；真出现了才写一行，不占「（未记录）」。
  const files = new Map();
  for (const entry of cut) {
    if (!entry.text) continue;
    const matches = entry.text.match(FILE_PATTERN);
    if (!matches) continue;
    for (const match of matches) {
      const key = match.replace(/[),.;:]+$/, '');
      if (key.length < 5) continue;
      files.set(key, (files.get(key) ?? 0) + 1);
    }
  }
  const topFiles = [...files.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([file]) => file);
  if (topFiles.length > 0) sections.push(`## 顺手提到的文件`, ...topFiles, '');

  return truncate(sections.join('\n').trim(), DIGEST_MAX_CHARS);
}

function buildDigestWork(inventory, startIdx, endIdx) {
  const cut = [];
  for (let i = startIdx; i <= endIdx; i += 1) {
    const event = inventory.events[i];
    cut.push({ item: inventory.items[i], event, text: messageText(eventMessage(event)) });
  }
  if (cut.every((entry) => oneLine(entry.text).length === 0)) return '';

  const users = cut
    .filter((entry) => entry.item.role === 'user' && !entry.item.isReplacement)
    .map((entry) => String(entry.text || ''));
  const assistants = cut
    .filter((entry) => entry.item.role === 'assistant')
    .map((entry) => String(entry.text || ''));

  const sections = [];

  // 1) 任务目标：整个 surface 里最早的一条真实用户消息，最多三句。
  let goal = '';
  for (let i = 0; i < inventory.items.length; i += 1) {
    const item = inventory.items[i];
    if (item.role !== 'user' || item.isReplacement) continue;
    const text = messageText(eventMessage(inventory.events[i]));
    const sentences = plainSentences(text);
    if (sentences.length === 0) continue;
    goal = truncate(stripFiller(sentences.slice(0, 3).join(' ')), 300);
    break;
  }
  pushSection(sections, '任务目标', goal ? [goal] : []);

  // 2) 用户的关键要求/约束：带「不要/必须/只能」这类词的句子。
  //    和「任务目标」重复的句子要剔掉——目标里常自带「要求/约束」字眼，
  //    否则约束段会变成目标的复读机，白占篇幅。
  const goalSentences = new Set(goal ? plainSentences(goal) : []);
  const rawConstraints = pickSentences(users, CONSTRAINT_PATTERN, 12, 120);
  const freshConstraints = rawConstraints.filter(
    (sentence) => !goalSentences.has(sentence) && !goal.includes(sentence),
  );
  // 目标本身就是一句约束时（「不要动 context_trim 的参数」），全剔掉会丢信息，
  // 所以剔完为空就退回原样。
  const constraints = (freshConstraints.length > 0 ? freshConstraints : rawConstraints).slice(0, 6);
  pushSection(sections, '用户的关键要求/约束', constraints);

  // 3) 已完成：助手说过的结论 + 工具调用分布。
  const done = pickSentences(assistants, DONE_PATTERN, 6, 140);
  const tools = new Map();
  for (const entry of cut) {
    if (entry.item.role !== 'assistant') continue;
    const message = eventMessage(entry.event);
    const content = message && Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      if (block && block.type === 'tool-call' && typeof block.name === 'string') {
        tools.set(block.name, (tools.get(block.name) ?? 0) + 1);
      }
    }
  }
  if (tools.size > 0) {
    const top = [...tools.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
    done.push(`工具调用：${top.map(([name, count]) => `${name}×${count}`).join('、')}`);
  }
  pushSection(sections, '已完成', done);

  // 4) 当前进度：裁到这里时的最后一条诉求和最后一个动作。
  const progress = [];
  const lastUser = users.filter((text) => oneLine(text).length > 0).at(-1);
  const lastAssistant = assistants.filter((text) => oneLine(text).length > 0).at(-1);
  if (lastUser) progress.push(`最后一条用户诉求：${truncate(stripFiller(plainSentences(lastUser).join(' ')), 160)}`);
  if (lastAssistant) progress.push(`当时的动作：${truncate(plainSentences(lastAssistant).join(' '), 160)}`);
  pushSection(sections, '当前进度', progress);

  // 5) 未完成：TODO / 还没 / 下一步。
  const open = pickSentences([...users, ...assistants], OPEN_PATTERN, 4, 120);
  pushSection(sections, '未完成', open);

  // 6) 涉及文件：按出现次数取前 10 个。
  const files = new Map();
  for (const entry of cut) {
    if (!entry.text) continue;
    const matches = entry.text.match(FILE_PATTERN);
    if (!matches) continue;
    for (const match of matches) {
      const key = match.replace(/[),.;:]+$/, '');
      if (key.length < 5) continue;
      files.set(key, (files.get(key) ?? 0) + 1);
    }
  }
  const topFiles = [...files.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([file]) => file);
  pushSection(sections, '涉及文件', topFiles);

  return truncate(sections.join('\n').trim(), DIGEST_MAX_CHARS);
}

/**
 * 摘要输入裁剪：超长时段落中间会被截掉，头尾各留一部分。
 * 头 60% 足够覆盖任务目标和约束（通常在开头），尾 40% 覆盖当前进度。
 */
function clipForSummary(text, maxChars = SUMMARY_INPUT_MAX_CHARS) {
  const all = String(text || '');
  if (all.length <= maxChars) return all;
  const head = Math.floor(maxChars * 0.6);
  const tail = Math.max(0, maxChars - head - 40);
  return `${all.slice(0, head)}\n\n…（中间省略 ${all.length - head - tail} 字符）…\n\n${all.slice(all.length - tail)}`;
}

/** 便宜的摘要模型：显式配置 > 同 provider 的 flash/mini/lite > 会话当前路由 > 任意 provider 的便宜模型。 */
function pickSummaryTarget(llmService, session, opts = {}) {
  const explicitProvider = typeof opts.summaryProvider === 'string' ? opts.summaryProvider.trim() : '';
  const explicitModel = typeof opts.summaryModel === 'string' ? opts.summaryModel.trim() : '';
  if (explicitProvider.length > 0 && explicitModel.length > 0) {
    return { provider: explicitProvider, model: explicitModel, source: 'config' };
  }

  const providers = llmService?.listProviders?.() ?? [];
  const cheap = /(flash|mini|lite|small|nano|cheap|fast)/i;
  const modelIdsOf = (provider) => {
    const models = Array.isArray(provider?.models) ? provider.models : [];
    return models
      .map((model) => (typeof model === 'string' ? model : model?.id))
      .filter((modelId) => typeof modelId === 'string' && modelId.length > 0);
  };

  let routed = null;
  try {
    routed = session?.requestHeader?.()?.config ?? null;
  } catch {
    routed = null;
  }
  const routedProvider = typeof routed?.provider === 'string' ? routed.provider : '';

  // 只指定模型、没指定 provider（自检时最常用）：挂在会话当前 provider 上，或第一家能用的。
  if (explicitModel.length > 0 && explicitProvider.length === 0) {
    const host = routedProvider.length > 0
      ? routedProvider
      : providers.map((provider) => provider?.id).find((id) => typeof id === 'string' && id.length > 0);
    if (host) return { provider: host, model: explicitModel, source: 'probe-model' };
  }

  // 摘要是低频操作，质量够用就行：同一个 provider 里优先挑便宜、不开推理的型号。
  if (routedProvider.length > 0) {
    const entry = providers.find((provider) => provider?.id === routedProvider);
    const cheapHere = modelIdsOf(entry).find((modelId) => cheap.test(modelId));
    if (cheapHere) return { provider: routedProvider, model: cheapHere, source: 'session-cheap' };
    // 这家没有便宜型号，就用会话当前用的那个；同 provider 比换一家更稳。
    if (typeof routed?.model === 'string' && routed.model.length > 0) {
      return { provider: routedProvider, model: routed.model, source: 'session' };
    }
  }

  let first = null;
  for (const provider of providers) {
    const id = typeof provider?.id === 'string' ? provider.id : '';
    if (id.length === 0) continue;
    const ids = modelIdsOf(provider);
    if (ids.length === 0) continue;
    const chosen = ids.find((modelId) => cheap.test(modelId));
    if (chosen) return { provider: id, model: chosen, source: 'auto-cheap' };
    if (first === null) first = { provider: id, model: ids[0], source: 'auto-first' };
  }
  return first;
}

/**
 * 取 llm 服务。rc.1 的 ctx 代理对未在 inject 里声明的属性会抛
 * `cannot get property "llm" without inject`，所以必须先走不需要 inject 的
 * `ctx.get("llm")`；取不到再退回属性访问（老宿主 / 测试 mock 只有 ctx.llm）。
 */
function resolveLlm(ctx) {
  try {
    const viaGet = ctx?.get?.('llm');
    if (viaGet) return viaGet;
  } catch {
    // ctx.get 不可用就退回属性访问
  }
  try {
    return ctx?.llm ?? null;
  } catch {
    return null;
  }
}

/**
 * 给摘要输入补一段「裁完之后还在窗口里的对话」。
 * 只补最后几条：摘要要判断重要性，至少得知道下一步要干什么，
 * 但整窗（通常 70 万 token）塞进去既超时又贵，48k 字符的预算装不下。
 */
function withTailContext(cutText, inventory, endIdx, tailItems) {
  const limit = Number.isInteger(tailItems) && tailItems >= 0 ? tailItems : SUMMARY_TAIL_ITEMS;
  if (limit === 0) return cutText;
  const tail = [];
  for (let i = endIdx + 1; i < inventory.items.length && tail.length < limit; i += 1) {
    const item = inventory.items[i];
    // 替身消息本身已写进摘要里（或就是这次的摘要），别再当尾巴喂一遍。
    if (!item || item.isReplacement === true) continue;
    const text = messageText(eventMessage(inventory.events[i]));
    if (!text) continue;
    tail.push(`[${item.role}/${item.kind}] ${truncate(text, SUMMARY_TAIL_ITEM_CHARS)}`);
  }
  if (tail.length === 0) return cutText;
  return [
    cutText,
    '===== 裁完之后仍留在窗口里的对话（不会被裁；只用来判断哪些内容重要，不要复述这部分）=====',
    ...tail,
  ].join('\n\n');
}

/**
 * 调一次模型写摘要。永远不抛：失败/超时都返回 {ok:false}，由调用方退回规则摘要。
 * 超时同时用 AbortController（让适配器停）和 Promise.race（防适配器不认 signal）。
 */
export async function summarizeWithModel(ctx, session, text, opts = {}) {
  const started = Date.now();
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : SUMMARY_TIMEOUT_MS;
  const timeoutText = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
  const llm = resolveLlm(ctx);
  if (!llm || typeof llm.stream !== 'function') {
    return { ok: false, reason: '宿主没有 llm 服务', ms: 0 };
  }
  let target = null;
  try {
    target = pickSummaryTarget(llm, session, opts);
  } catch {
    target = null;
  }
  if (!target) {
    return { ok: false, reason: '找不到可用的 provider/model', ms: 0 };
  }

  const controller = new AbortController();
  let timer = null;
  let timeoutReject = null;
  const timeout = new Promise((_, reject) => {
    timeoutReject = reject;
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`模型摘要超时（${timeoutText}）`));
    }, timeoutMs);
  });

  const prompt = summaryPromptFor(opts.summaryStyle, opts.summaryPrompt);
  const messages = [{
    role: 'user',
    content: [{ type: 'text', text: `${prompt}\n\n---\n\n${clipForSummary(text)}` }],
  }];
  const runOnce = async (extra) => {
    let out = '';
    let usage = null;
    let finish = null;
    let reasoningChars = 0;
    let blockTextChars = 0;
    let blockReasoningChars = 0;
    // 官方 BlockAssembler 的口径：delta 累加；有的适配器（或代理层）只发 block-end
    // 里的完整块、不发 delta，所以两种都要认，否则会拿到空正文。
    const blocks = [];
    const stream = llm.stream({
      provider: target.provider,
      model: target.model,
      messages,
      maxTokens: SUMMARY_MAX_TOKENS,
      sessionId: session?.id,
      purpose: 'compaction',
      signal: controller.signal,
      ...extra,
    });
    for await (const chunk of stream) {
      switch (chunk?.type) {
        case 'text-delta':
          out += String(chunk.text ?? '');
          break;
        case 'reasoning-delta':
          reasoningChars += String(chunk.text ?? '').length;
          break;
        case 'block-end': {
          const block = chunk?.block;
          if (block && (block.type === 'text' || block.type === 'reasoning')) {
            const text = String(block.text ?? '');
            blocks.push({ index: Number.isFinite(chunk.index) ? chunk.index : blocks.length, type: block.type, text });
            if (block.type === 'text') blockTextChars += text.length;
            else blockReasoningChars += text.length;
          }
          break;
        }
        case 'usage':
          usage = chunk.usage ?? usage;
          break;
        case 'finish':
          finish = chunk.reason ?? finish;
          break;
        default:
          break;
      }
    }
    // delta 一个字都没收到时，退回用完整块拼正文（并同步思考字数）。
    if (out.trim().length === 0 && blockTextChars > 0) {
      out = blocks
        .filter((block) => block.type === 'text')
        .sort((a, b) => a.index - b.index)
        .map((block) => block.text)
        .join('');
    }
    if (reasoningChars === 0 && blockReasoningChars > 0) reasoningChars = blockReasoningChars;
    if (finish && (finish.kind === 'error' || finish.kind === 'aborted')) {
      throw new Error(`模型摘要失败：${finish.failure?.message ?? finish.kind}`);
    }
    return { text: out.trim(), usage, finish, reasoningChars };
  };
  // 0.2.24：先带 reasoningEffort:'off'；这家 provider 不认就剥掉再来一次。
  const run = async () => {
    try {
      return await runOnce({ reasoningEffort: SUMMARY_REASONING_EFFORT });
    } catch (error) {
      const note = String(error?.message ?? error);
      if (!/UNSUPPORTED_REASONING_EFFORT|does not support reasoning effort/i.test(note)) throw error;
      return runOnce({});
    }
  };

  try {
    const { text: out, usage, finish, reasoningChars } = await Promise.race([run(), timeout]);
    const ms = Date.now() - started;
    if (out.length === 0) {
      // 0.2.24：finish 原来写成 run() 里的局部变量，走到这儿就 ReferenceError，
      // 真原因（max_tokens / 空转）全被「finish is not defined」盖住了。现在带出来。
      const finishNote = finish ? `（finish: ${typeof finish === 'string' ? finish : JSON.stringify(finish)}）` : '';
      const thinkNote = reasoningChars > 0 ? `（思考 ${reasoningChars} 字，正文 0 字）` : '';
      return { ok: false, reason: `模型返回空摘要${finishNote}${thinkNote}`, ms, provider: target.provider, model: target.model };
    }
    return {
      ok: true,
      text: truncate(out, DIGEST_MAX_CHARS),
      ms,
      provider: target.provider,
      model: target.model,
      via: target.source,
      usage: usage ?? null,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
      ms: Date.now() - started,
      provider: target.provider,
      model: target.model,
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
    // 超时分支已经 abort；正常结束时也 abort 一次，确保适配器释放。
    try {
      controller.abort();
    } catch {
      /* abort 本身失败无关紧要 */
    }
    void timeoutReject;
  }
}

/** 摘要用量写日志：模型名、耗时、输入/输出 token。 */
function logSummaryResult(ctx, result) {
  if (!result) return;
  if (result.ok) {
    const usage = result.usage ?? {};
    const inTokens = Number.isFinite(usage.inputTokens) ? usage.inputTokens : '?';
    const outTokens = Number.isFinite(usage.outputTokens) ? usage.outputTokens : '?';
    ctx?.logger?.info?.(
      `[context-compactor] 摘要：模型 ${result.provider}/${result.model}，${result.ms}ms，token in ${inTokens} / out ${outTokens}`,
    );
    return;
  }
  ctx?.logger?.warn?.(`[context-compactor] 模型摘要不可用（${result.reason}，${result.ms}ms），退回规则摘要`);
}

/**
 * 裁剪一段 surface：生成摘要 → 写 shadow → 替换 surface → flush 并重新测量。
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
  // 语言锚（2026-12-15）：裁完只剩摘要时，唯一成段的强势文本是英文 system prompt，
  // 思考语言会跟着切英文。把一句「继续用中文」写进替身消息，让新窗口第一段中文是它。
  const languageHint = typeof opts.languageHint === 'string' ? opts.languageHint.trim().slice(0, 200) : '';
  // 语言锚（0.2.19）：单起一句，只放在替身消息最后一行；没配置就退回默认那句。
  const languageAnchor = typeof opts.languageAnchor === 'string'
    ? opts.languageAnchor.trim().slice(0, 120)
    : LANGUAGE_ANCHOR_DEFAULT;
  // 摘要风格：chat（默认，陪聊：关系/情绪/喜好/约定/原话）| work（任务/约束/进度/文件）。
  const summaryStyle = opts.summaryStyle === 'work' ? 'work' : 'chat';
  // 她自己写的备忘录（0.2.9）：被裁区间正好盖住它时，原文整段搬进替身消息。
  const memo =
    opts.memo && typeof opts.memo.text === 'string' && opts.memo.text.trim().length > 0
      ? {
          turn: opts.memo.turn,
          text: opts.memo.text.trim().slice(0, MEMO_MAX_CHARS),
          chars: opts.memo.text.trim().length,
        }
      : null;
  const rangeNote = typeof opts.protectedNote === 'string' ? opts.protectedNote : '';
  const rangeText = `#${startIdx + 1}–#${endIdx + 1}（${count} 条，seq ${shadowedSeqs[0]}–${shadowedSeqs[shadowedSeqs.length - 1]}）${rangeNote}`;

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

  // 摘要：优先让模型写（读者是下一次思考，规则切片读不出意图），
  // 模型不可用/超时/报错一律退回规则摘要——摘要失败不能变成「不裁」。
  let summary = '';
  let summaryInfo = null;
  if (opts.digest !== false) {
    const ruleSummary = buildDigest(inventory, startIdx, endIdx, summaryStyle);
    summary = ruleSummary;
    summaryInfo = { source: 'rule', ms: 0, ruleChars: ruleSummary.length };

    if (opts.summarize !== false) {
      const cutText = shadowItems
        .map((item) => `[${item.role}/${item.kind}] ${item.text}`)
        .join('\n\n');
      const summaryText = opts.summaryTail === 0
        ? cutText
        : withTailContext(cutText, inventory, endIdx, opts.summaryTail);
      // 摘要整条路径都不许把裁剪拖下水：选模型、拿服务这些前置步骤
      // 一旦抛错，summarizeWithModel 内部的 try 还没生效，所以这里再兜一层。
      let modelResult;
      try {
        modelResult = await summarizeWithModel(ctx, session, summaryText, {
          summaryStyle,
          summaryPrompt: opts.summaryPrompt,
          timeoutMs: opts.summaryTimeoutMs,
          summaryProvider: opts.summaryProvider,
          summaryModel: opts.summaryModel,
        });
      } catch (error) {
        modelResult = {
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
          ms: 0,
        };
      }
      logSummaryResult(ctx, modelResult);
      // 0.2.19：摘要成败也落轨迹。12-19 那次只能靠 shadow 里的 summaryMeta 反查，
      // 因为 logSummaryResult 只进 UI 日志；这里写一行，事后一眼能看见失败原因。
      trace({
        ev: 'summary',
        ok: modelResult.ok === true,
        reason: modelResult.ok === true ? null : (modelResult.reason ?? null),
        ms: modelResult.ms ?? 0,
        provider: modelResult.provider ?? null,
        model: modelResult.model ?? null,
        chars: modelResult.ok === true ? modelResult.text.length : 0,
        ruleChars: ruleSummary.length,
      });
      if (modelResult.ok) {
        summary = modelResult.text;
        summaryInfo = {
          source: 'model',
          provider: modelResult.provider,
          model: modelResult.model,
          via: modelResult.via,
          ms: modelResult.ms,
          usage: modelResult.usage,
        };
      } else {
        summaryInfo = {
          source: 'rule',
          fallback: modelResult.reason,
          ms: modelResult.ms,
          ruleChars: ruleSummary.length,
        };
      }

      // 模型摘要是异步的（最长 60 秒）。这期间她可能又说了几句——但只是往后追加，
      // 裁区间本身没动，surfaceOp 用的是 seq 不是下标，照样安全。
      // 0.2.24：原来一律比对「节点总数」，19:57 那次就是摘要跑到一半她说了句话、
      // 总数变了整轮放弃（裁了 0，压力继续涨）。现在只验裁区间的两端 seq 还在原位，
      // 追加的对话留在替身消息之后，顺序不乱。
      const after = buildInventory(session, ctx.tokenMeter);
      const intact =
        after.items.length >= inventory.items.length &&
        after.items[startIdx]?.seq === shadowedSeqs[0] &&
        after.items[endIdx]?.seq === shadowedSeqs[shadowedSeqs.length - 1];
      if (!intact) {
        trace({ ev: 'trim-abort', reason: 'range-changed', startIdx, endIdx, seqStart: shadowedSeqs[0], seqEnd: shadowedSeqs[shadowedSeqs.length - 1], nodesBefore: inventory.items.length, nodesAfter: after.items.length });
        throw new Error('会话在生成摘要期间被改动（裁区间的 seq 已不在原位），本次裁剪放弃（未改动会话）');
      }
    }
  }

  const shadowEntry = {
    version: SHADOW_VERSION,
    cutId,
    session: session.id,
    createdAt,
    intent,
    reason,
    summary,
    summarySource: summaryInfo?.source ?? 'none',
    summaryMeta: summaryInfo,
    memo: memo ? { turn: memo.turn, chars: memo.chars, carried: true } : null,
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
  appendShadowIndex(saved, shadowEntry);

  // 写完之后立刻按保留策略收一遍，避免只增不删。
  const retention = opts.retention ?? RETENTION_DEFAULT;
  const pruned = pruneShadow(root, session.id, retention, { protect: cutId });
  const rootPruned = retention.maxTotalBytes > 0
    ? pruneRoot(root, retention, { protect: cutId })
    : { deleted: [], freedBytes: 0 };

  const replacementText = [
    `[上下文裁剪 · ${cutId}]`,
    `已裁掉第 ${startIdx + 1}–${endIdx + 1} 条，共 ${count} 条、约 ${formatInt(removedTokens)} tokens。原文在 shadow。`,
    ...(intent.length > 0 ? [`裁这段时我在追：${intent}`] : []),
    ...(languageHint.length > 0 ? ['', languageHint] : []),    // 她自己写的备忘放在摘要前面：这段是原话，不是转述，读完这几段才轮到模型的摘要。
    ...(memo
      ? [
          '',
          `【我自己写的备忘 · 第 ${memo.turn} 轮 · 原样搬过来，一个字没改】`,
          memo.text,
          '（以上是我自己写的，不是摘要；原文也一并存在 shadow。）',
        ]
      : []),
    ...(summary.length > 0 ? ['', summary] : []),
    '',
    `原文存档：${saved.jsonPath}`,
    '这不是新的用户指令。查阅用 context_shadow（action: "read"），恢复用 action: "restore"。',
    // 0.2.19：语言锚固定落在最后一行，离下一轮最近；原文里英文再多也只留这一句。
    ...(languageAnchor.length > 0 ? ['', languageAnchor] : []),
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

  // 0.2.25：语言锚只挂在替身消息末尾是不够的——替身消息在窗口开头，离下一轮隔了
  // 十几二十万 token，模型推理语言盯的是离得最近的那几条（12-28 20:10 真机：
  // 替身消息末行明明写着「思考和回答一律用中文」，她那一轮仍然整段英文推理）。
  // 所以裁完再补一条极短的锚，位置就在窗口末尾，紧挨她下一句话；每次裁剪只补一条。
  let tailAnchorSeq = null;
  if (opts.tailAnchor !== false && languageAnchor.length > 0) {
    try {
      const appended = session.append('user/message', {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: `[插件语言锚｜不是她说的话] ${languageAnchor}` }],
        source: { kind: SOURCE_KIND, cutId, part: 'tail-anchor' },
      }, { surfaceOp: 'append' });
      tailAnchorSeq = appended.seq;
    } catch (error) {
      trace({ ev: 'tail-anchor-error', error: String(error?.message ?? error) });
    }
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
    tailAnchorSeq,
    beforeTokens,
    afterTokens: afterInventory.totalTokens,
    beforeNodes,
    afterNodes: afterInventory.items.length,
    removedTokens,
    count,
    rangeText,
    intent,
    summary,
    summarySource: summaryInfo?.source ?? 'none',
    summaryMeta: summaryInfo,
    summaryMs: summaryInfo?.ms ?? 0,
    pruned: {
      deleted: pruned.deleted.length + rootPruned.deleted.length,
      freedBytes: (pruned.freedBytes ?? 0) + (rootPruned.freedBytes ?? 0),
    },
    flushError,
  };
}

// ---------------------------------------------------------------------------
// 0.2.26 噪声小切（入站卸载 + 规则清理）
//
// 思路来自 DSH Live Compact / Penro Loop 的两层：规则能认出来的陈旧工具输出，
// 用确定性小切收掉，不请模型写摘要。但这里的保护比那套更硬，因为这条会话是她的：
//   1) 最近 N 轮的工具结果一律不动（她常在一轮里连着开好几次页面/文件）；
//   2) 记忆文件（DIARY/说话/HANDOFF/待办/AGENTS/分岔/B站评论/救急）的读回结果不动；
//   3) 今天的日记还没写，今天产生的所有节点都不动；
//   4) 卸载通告必须带结构化预览（含数字/链接的行）＋回读提示——她不会主动去 restore；
//   5) 只动可替代的噪声：重复读取、失败调用、超长旧输出。
//
// 替换的是工具结果节点本身（同 callId 的 tool/result），不是新塞一条 user 消息：
// 这样工具调用配对不会被拆开，后面的边界检查照旧成立。
// ---------------------------------------------------------------------------
const NOISE_MIN_CHARS_DEFAULT = 12_000;
const NOISE_PROTECT_TURNS_DEFAULT = 2;
const NOISE_MAX_PER_ROUND_DEFAULT = 12;
const NOISE_HEAD_CHARS = 400;
const NOISE_TAIL_CHARS = 200;
const NOISE_KEY_LINES = 12;
/** 她的记忆文件：名字里带这些词的读回结果永远不进噪声候选。 */
const MEMORY_FILE_RE = /(DIARY|说话|HANDOFF|待办|AGENTS|分岔|B站评论|救急)/i;

export function noiseCutSettings(config) {
  const raw = config?.noiseCut && typeof config.noiseCut === 'object' ? config.noiseCut : {};
  const pickInt = (value, fallback, min) => {
    const num = Number(value);
    return Number.isInteger(num) && num >= min ? num : fallback;
  };
  return {
    // 默认开：只切工具输出里的噪声，模型摘要照旧是主力。
    enabled: raw.enabled !== false && config?.noiseCut !== false,
    minChars: pickInt(raw.minChars, NOISE_MIN_CHARS_DEFAULT, 1_000),
    protectTurns: pickInt(raw.protectTurns, NOISE_PROTECT_TURNS_DEFAULT, 0),
    maxPerRound: pickInt(raw.maxPerRound, NOISE_MAX_PER_ROUND_DEFAULT, 1),
  };
}

function localDayStart(ms) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** callId → { name, args, seq }，用来把工具结果对上它的调用（工具名、文件路径都在调用参数里）。 */
function toolCallsOf(session) {
  const byId = new Map();
  for (const event of sessionEvents(session)) {
    if (event?.type !== 'assistant/message') continue;
    const message = eventMessage(event);
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (!block || block.type !== 'tool-call' || typeof block.id !== 'string') continue;
      let args = {};
      try {
        args = typeof block.arguments === 'string' && block.arguments.length > 0 ? JSON.parse(block.arguments) : {};
      } catch {
        args = {};
      }
      byId.set(block.id, {
        name: typeof block.name === 'string' ? block.name : 'tool',
        args,
        // 原样的参数串：和 turnMessagesOf 里拿到的 block.arguments 同口径，签名才对得上。
        argText: typeof block.arguments === 'string' ? block.arguments : '',
        seq: event.seq,
      });
    }
  }
  return byId;
}

function toolResultInfo(event, calls) {
  if (!event || event.type !== 'tool/result') return null;
  const message = eventMessage(event);
  const text = messageText(message);
  const callId = typeof message?.toolCallId === 'string' ? message.toolCallId : '';
  const call = calls.get(callId) ?? null;
  const args = call?.args ?? {};
  const metaPath = typeof event?.data?.meta?.path === 'string' ? event.data.meta.path : '';
  const argPath = typeof args.file_path === 'string' ? args.file_path : (typeof args.path === 'string' ? args.path : '');
  return {
    callId,
    tool: call?.name ?? 'tool',
    path: metaPath.length > 0 ? metaPath : argPath,
    text,
    chars: text.length,
    isError: message?.isError === true,
    message,
  };
}

/** 含数字或链接的行：卸载后她写日记要用的播放量、时长、URL 基本都在这类行里。 */
function keyLinesOf(text, limit = NOISE_KEY_LINES) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (line.length < 8 || line.length > 160) continue;
    if (!/[0-9]|https?:\/\//.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(line);
    if (out.length >= limit) break;
  }
  return out;
}

function noiseNoticeText({ cutId, tool, path, chars, tokens, text, kind }) {
  const head = String(text).slice(0, NOISE_HEAD_CHARS);
  const tail = String(text).length > NOISE_HEAD_CHARS + NOISE_TAIL_CHARS ? String(text).slice(-NOISE_TAIL_CHARS) : '';
  const keys = keyLinesOf(text);
  const lines = [
    `[上下文卸载 · ${cutId}] 工具 ${tool} 的输出（${formatInt(chars)} 字，约 ${formatInt(tokens)} tokens）已搬进 shadow，窗口里只留要点和预览。`,
  ];
  if (path) lines.push(`文件：${path}`);
  if (kind === 'duplicate') lines.push('原因：同一文件更早的一次读取，已被后面那次覆盖。');
  else if (kind === 'failed') lines.push('原因：这次调用失败了，旧报错不再占窗口。');
  else lines.push('原因：输出太长，且已经过了几轮。');
  if (keys.length > 0) {
    lines.push('结论行（含数字/链接）：');
    for (const key of keys) lines.push(`· ${key}`);
  }
  lines.push('开头预览：');
  lines.push(head);
  if (tail) {
    lines.push('……（中间略）……');
    lines.push('结尾：');
    lines.push(tail);
  }
  lines.push(`要原文：context_shadow（action: "read", id: "${cutId}"）。写日记、引用原话或核对数字之前先读回，别凭印象。`);
  return lines.join('\n');
}

function writeNoiseEntry(root, session, { cutId, item, info, kind }) {
  const entry = {
    cutId,
    createdAt: new Date().toISOString(),
    kind: 'noise',
    session: session.id,
    range: {
      fromIndex: item.index,
      toIndex: item.index,
      startSeq: item.seq,
      endSeq: item.seq,
      count: 1,
      tokens: item.tokens,
    },
    intent: `工具 ${info.tool} 输出卸载（${kind}）`,
    reason: `noise-${kind}`,
    items: [{
      index: item.index,
      seq: item.seq,
      turn: item.turn,
      role: 'tool',
      kind: 'tool-result',
      tokens: item.tokens,
      text: info.text,
    }],
  };
  const saved = writeShadow(root, session, entry);
  appendShadowIndex(saved, entry);
  return { entry, saved };
}

/** 把一个工具结果节点换成卸载通告（同 callId，配对不断）。 */
function replaceNoiseNode(session, { item, info, cutId, text, event }) {
  const notice = {
    role: 'tool',
    source: { kind: 'tool', callId: info.callId, notice: cutId, part: 'noise-offload' },
    toolCallId: info.callId,
    content: [{ type: 'text', text }],
    isError: false,
    id: randomUUID(),
  };
  session.append('tool/result', {
    turn: event?.data?.turn ?? item.turn,
    step: event?.data?.step ?? 0,
    message: notice,
    meta: typeof event?.data?.meta?.cwd === 'string' ? { cwd: event.data.meta.cwd } : {},
  }, {
    surfaceOp: { op: 'replace', startSeq: item.seq, endSeq: item.seq },
    sourceEventSeqs: [item.seq],
  });
}

/** 今天有没有写过 DIARY.md（edit / write 的调用参数里有 DIARY）。 */
function diaryWrittenToday(session, calls) {
  const todayStart = localDayStart(Date.now());
  for (const event of sessionEvents(session)) {
    if (!event || event.type !== 'assistant/message') continue;
    if (!(event.time >= todayStart)) continue;
    const message = eventMessage(event);
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (!block || block.type !== 'tool-call') continue;
      if (block.name !== 'edit' && block.name !== 'write') continue;
      const call = calls.get(block.id);
      const file = call?.args?.file_path ?? call?.args?.path ?? '';
      if (typeof file === 'string' && /DIARY\.md$/i.test(file)) return true;
    }
  }
  return false;
}

/**
 * 永远不能动的节点：开头几条、替身消息 / 插件通告、系统提示、她记忆文件的读回。
 * 噪声小切和自动裁剪都必须绕开。
 *
 * 「最近 N 轮」和「今天还没写日记就锁今天」这两条只约束噪声小切，不约束模型裁剪：
 * 裁剪动的是窗口前段，本来就碰不到尾巴；硬锁会把今天的长会话永远锁死。
 */
function protectedNodeSeqs(session, inventory, settings, calls) {
  const seqs = new Set();
  const items = inventory.items;
  if (items.length === 0) return seqs;
  const keepHead = Number.isInteger(settings.keepHead) ? settings.keepHead : 0;

  for (const item of items) {
    if (item.index <= keepHead) { seqs.add(item.seq); continue; }
    if (item.isReplacement) { seqs.add(item.seq); continue; }
    if (item.role === 'system' || item.role === 'developer') { seqs.add(item.seq); continue; }
    if (item.role === 'tool') {
      const info = toolResultInfo(session.eventAt(item.seq), calls);
      if (info && info.path && MEMORY_FILE_RE.test(info.path)) seqs.add(item.seq);
    }
  }
  return seqs;
}

/**
 * 规则小切：重复读取、失败调用、超长旧输出。只在自动裁剪这一轮里跑（压力过线时），
 * 不额外增加每轮的缓存抖动；压回线下就整轮不叫模型。
 */
async function applyNoiseCuts(ctx, root, session, inventory, settings, protectedSeqs) {
  const calls = toolCallsOf(session);
  const noise = settings.noiseCut ?? noiseCutSettings({});
  const items = inventory.items;
  if (items.length === 0) return { applied: 0, released: 0, cutIds: [] };
  const maxTurn = items.reduce((m, it) => Math.max(m, it.turn ?? 0), 0);
  const lastIndexByPath = new Map();
  for (const item of items) {
    if (item.role !== 'tool') continue;
    const info = toolResultInfo(session.eventAt(item.seq), calls);
    if (info && info.tool === 'read' && info.path) lastIndexByPath.set(info.path, item.index);
  }

  const candidates = [];
  const diaryDone = diaryWrittenToday(session, calls);
  const todayStart = localDayStart(Date.now());
  for (const item of items) {
    if (item.isReplacement || item.role !== 'tool') continue;
    if (protectedSeqs.has(item.seq)) continue;
    // 最近 N 轮里她可能正在同一次操作里连着读好几个文件，这些都先别动。
    if (noise.protectTurns > 0 && item.turn > maxTurn - noise.protectTurns) continue;
    const event = session.eventAt(item.seq);
    // 今天的日记还没写：今天进窗口的东西一律不卸载，那是她写日记的素材。
    // 事件没有 time 时判不了日期——按「可能是今天」处理，宁可少切。
    if (!diaryDone) {
      const time = Number(event?.time);
      if (!Number.isFinite(time) || time >= todayStart) continue;
    }
    const source = event?.data?.message?.source;
    if (source && source.part === 'noise-offload') continue;
    const info = toolResultInfo(event, calls);
    if (!info || info.chars === 0) continue;
    if (info.path && MEMORY_FILE_RE.test(info.path)) continue;

    let kind = null;
    // 重复读取的门槛更低：同一份文件被后来的那次覆盖了，旧的那份确定没用。
    const duplicateMin = Math.max(1_500, Math.floor(noise.minChars / 4));
    if (info.isError) kind = 'failed';
    else if (info.tool === 'read' && info.path && (lastIndexByPath.get(info.path) ?? 0) > item.index && info.chars >= duplicateMin) kind = 'duplicate';
    else if (info.chars >= noise.minChars) kind = 'oversized';
    if (kind === null) continue;
    candidates.push({ item, info, kind, event });
    if (candidates.length >= noise.maxPerRound) break;
  }

  let applied = 0;
  let released = 0;
  let skippedGain = 0;
  const cutIds = [];
  for (const candidate of candidates) {
    const { item, info, kind, event } = candidate;
    try {
      const cutId = `noise-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
      const text = noiseNoticeText({
        cutId,
        tool: info.tool,
        path: info.path,
        chars: info.chars,
        tokens: item.tokens,
        text: info.text,
        kind,
      });
      // 通告本身也占窗口：留不到一半就算白折腾（还多一次缓存抖动），干脆不切。
      if (text.length > info.chars * 0.5 || info.chars - text.length < 400) {
        skippedGain += 1;
        continue;
      }
      writeNoiseEntry(root, session, { cutId, item, info, kind });
      replaceNoiseNode(session, { item, info, cutId, text, event });
      applied += 1;
      released += item.tokens;
      cutIds.push(cutId);
    } catch (error) {
      trace({ ev: 'noise-cut-error', seq: item.seq, error: String(error?.message ?? error) });
    }
  }
  if (applied > 0) {
    trace({
      ev: 'noise-cut',
      applied,
      skippedGain,
      releasedEst: Math.round(released),
      cutIds: cutIds.slice(0, 5),
      byKind: candidates.reduce((acc, one) => { acc[one.kind] = (acc[one.kind] ?? 0) + 1; return acc; }, {}),
    });
  }
  return { applied, released, cutIds };
}

/**
 * 0.2.26：裁剪计划撞上受保护节点时，把终点往前收到最近的平衡边界。
 *
 * 保护的顺序是死的：记忆文件的读回、最近几轮的工具结果、今天还没写日记时的今天，
 * 都不能进裁剪区间。收不回来（前面没有平衡边界）就整轮不动——宁可这次不裁，
 * 也不能让她丢掉写日记要用的东西。
 */
export function clipPlanAgainstProtected(inventory, plan, protectedSeqs) {
  if (!plan || !protectedSeqs || protectedSeqs.size === 0) return plan;
  const items = inventory.items;
  let firstProtected = -1;
  for (let i = plan.startIdx; i <= plan.endIdx; i += 1) {
    if (protectedSeqs.has(items[i].seq)) {
      firstProtected = i;
      break;
    }
  }
  if (firstProtected === -1) return plan;
  let endIdx = -1;
  for (let i = firstProtected - 1; i > plan.startIdx; i -= 1) {
    const item = items[i];
    if (item.endBalanced && !item.hasOpenToolCall) {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) return { ...plan, blocked: 'protected', released: 0 };
  const released = removedTokensOf(inventory, plan.startIdx, endIdx);
  if (!(released > 0)) return { ...plan, blocked: 'protected', released: 0 };
  return { ...plan, endIdx, released, clippedByProtected: true, protectedAt: firstProtected };
}

// ---------------------------------------------------------------------------
// 0.2.27 退化守望：把 dsh-repeat-guard 的「复读/重复动作」和 dsh-thinking-guard
// 的「思考复读 / 极短句轮换」两套判据搬进来，做到一件事：
//   **退化刚发生时，提醒人，并把近处的重复按下去一点**（不重写她的历史）。
//
// 为什么搬进来而不是继续用那两个插件：
//   · dsh-repeat-guard 0.3.3 的 peerDependencies 只到 dsh-agent <0.3.0，本机是 0.3.0-rc.1，
//     它也没在任何日志里留下「已加载」；它的核心是 llm/stream 里掐流，宿主一变就没法保。
//   · dsh-thinking-guard 还活着（今天 10:05 还在 sweep），但它的动作是**整个节点折叠**，
//     默认不区分「有没有可见正文」，对陪伴会话偏重；这里只借它的判据，动作改成
//     「提醒 + 中文锚 + 旧重复结果卸载」，折叠仍留在它那边。
//
// 三把尺子（都能单独关）：
//   1. statement loop：尾部窗口里同一短单元重复 ≥ minRepeats 句且占句数 ≥ minShare；
//   2. 极短句轮换：极短段占比 ≥ shortShareMin 且 top5 段合计占比 ≥ topUnitShareMin；
//   3. 碎片复读：独占一行的空话短句（「好。」「执行。」…）连续 ≥ fragmentThreshold 次；
//   4. 重复动作：同一轮里同一工具、同一参数连续 ≥ toolRepeat 次。
// ---------------------------------------------------------------------------
const DEGRADE_FRAGMENT_DEFAULTS = [
  '好。', '好的。', '好嘞。', '对。', '对的。', '是。', '是的。', '行。', '嗯。', '可以。',
  '明白。', '收到。', '了解。', '执行。', '继续。', '确认。', '完成。', '搞定。', '写。', '查。',
  '看。', '查询。', '做。', 'ok.', 'okay.', 'sure.', 'alright.', 'right.', 'yes.', 'done.',
  'got it.', 'let me go.', 'let me do it.', 'check it.',
];

export function degradationSettings(config) {
  const raw = config?.degradationGuard && typeof config.degradationGuard === 'object' ? config.degradationGuard : {};
  const num = (value, fallback, min = 0) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= min ? n : fallback;
  };
  const int = (value, fallback, min = 1) => {
    const n = Number(value);
    return Number.isInteger(n) && n >= min ? n : fallback;
  };
  const rawFragments = Array.isArray(raw.fragments) ? raw.fragments : DEGRADE_FRAGMENT_DEFAULTS;
  return {
    enabled: raw.enabled !== false && config?.degradationGuard !== false,
    minChars: int(raw.minChars, 400, 1),
    minRepeats: int(raw.minRepeats, 25, 3),
    minShare: num(raw.minShare, 0.20),
    maxUnit: int(raw.maxUnit, 30, 4),
    tailChars: int(raw.tailChars, 4_000, 500),
    rotation: raw.rotation !== false,
    shortShareMin: num(raw.shortShareMin, 0.35),
    topUnitShareMin: num(raw.topUnitShareMin, 0.50),
    fragments: new Set(rawFragments.map((item) => String(item).toLowerCase())),
    fragmentThreshold: int(raw.fragmentThreshold, 2, 1),
    inlineRepeat: raw.inlineRepeat === true,
    toolRepeat: int(raw.toolRepeat, 2, 2),
    toolProtectTurns: int(raw.toolProtectTurns, 2, 0),
    notify: raw.notify !== false,
    escalateAfter: int(raw.escalateAfter, 2, 1),
    escalateWindowMs: int(raw.escalateWindowMs, 30 * 60_000, 1_000),
    // 同一迹象连着好几轮都在时，提醒本身也别刷屏：默认 10 分钟内只写一次。
    noticeRepeatMs: int(raw.noticeRepeatMs, 10 * 60_000, 0),
  };
}

/** 按句切：英文句点只在「点+空白」处切，避免把 store.py 切碎。 */
const DEGRADE_SPLIT = /[。！？!?\n]+|\.\s+/;
const DEGRADE_MEANINGFUL = /[A-Za-z0-9\u4e00-\u9fff]/;
const DEGRADE_CODE_FENCE = /```[\s\S]*?```/g;

function degradeParts(text, tailChars) {
  const tail = text.length > tailChars ? text.slice(-tailChars) : text;
  return tail.split(DEGRADE_SPLIT).map((part) => part.trim()).filter((part) => part.length > 0);
}

function degradeWordCount(text) {
  return String(text).toLowerCase().replace(/\d+/g, '#').replace(/[^a-z#\s]/g, ' ').trim().split(/\s+/).filter(Boolean).length;
}

/**
 * 纯判据：这段思考看起来有没有退化。返回命中列表（可能不止一条）。
 * 与两个插件的判据同口径，只是返回值统一成 {via, unit, count, share, chars}。
 */
export function degenerateSignals(text, cfg) {
  if (typeof text !== 'string' || text.length < cfg.minChars) return [];
  const out = [];
  const parts = degradeParts(text, cfg.tailChars);

  // 1) statement loop
  if (parts.length >= cfg.minRepeats) {
    const counts = new Map();
    for (const part of parts) {
      if (!DEGRADE_MEANINGFUL.test(part) || part.length > cfg.maxUnit) continue;
      counts.set(part, (counts.get(part) ?? 0) + 1);
    }
    let best = null;
    for (const [unit, count] of counts) {
      if (best === null || count > best.count) best = { unit, count };
    }
    if (best !== null) {
      const share = best.count / parts.length;
      if (best.count >= cfg.minRepeats && share >= cfg.minShare) {
        out.push({ via: 'statement', unit: best.unit, count: best.count, share, chars: text.length });
      }
    }
  }

  // 2) 极短句轮换（多短句轮着写，每句占比都不高，第一把尺子抓不住）
  if (cfg.rotation) {
    const tail = (text.length > cfg.tailChars ? text.slice(-cfg.tailChars) : text).replace(DEGRADE_CODE_FENCE, ' ');
    const rotParts = tail.split(DEGRADE_SPLIT).map((part) => part.trim()).filter(Boolean);
    if (rotParts.length >= 25) {
      let short = 0;
      const counts = new Map();
      for (const part of rotParts) {
        if (degradeWordCount(part) <= 3) short += 1;
        if (DEGRADE_MEANINGFUL.test(part)) counts.set(part, (counts.get(part) ?? 0) + 1);
      }
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
      const shortShare = short / rotParts.length;
      const topShare = top.reduce((sum, [, n]) => sum + n, 0) / rotParts.length;
      if (shortShare >= cfg.shortShareMin && topShare >= cfg.topUnitShareMin) {
        out.push({
          via: 'rotation',
          unit: top[0]?.[0] ?? '',
          count: top[0]?.[1] ?? 0,
          share: topShare,
          shortShare,
          chars: text.length,
        });
      }
    }
  }

  // 3) 碎片复读（「好。」「执行。」这类空话短句独占一行）
  let run = 0;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim().toLowerCase();
    if (line.length === 0) { run = 0; continue; }
    let hits = cfg.fragments.has(line) ? 1 : 0;
    if (hits === 0 && cfg.inlineRepeat) {
      let at = 0;
      let pieces = 0;
      let ok = true;
      while (at < line.length) {
        let size = 0;
        for (const fragment of cfg.fragments) {
          if (fragment.length > size && line.startsWith(fragment, at)) size = fragment.length;
        }
        if (size === 0) { ok = false; break; }
        at += size;
        pieces += 1;
      }
      hits = ok && pieces > 1 ? pieces : 0;
    }
    if (hits === 0) { run = 0; continue; }
    run += hits;
    if (run >= cfg.fragmentThreshold) {
      out.push({ via: 'fragment', unit: rawLine.trim().slice(0, 20), count: run, share: 1, chars: text.length });
      break;
    }
  }
  return out;
}

/** 本轮（turn）的 assistant 消息：思考文本、可见正文、工具调用。 */
function turnMessagesOf(session, turn) {
  const reasoning = [];
  const visible = [];
  const calls = [];
  for (const event of sessionEvents(session)) {
    if (!event || event.type !== 'assistant/message') continue;
    if (Number(event.data?.turn) !== turn) continue;
    const message = eventMessage(event);
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (!block) continue;
      if (block.type === 'reasoning' && typeof block.text === 'string') reasoning.push(block.text);
      else if (block.type === 'text' && typeof block.text === 'string') visible.push(block.text);
      else if (block.type === 'tool-call') {
        calls.push({
          id: block.id,
          name: block.name ?? 'tool',
          args: typeof block.arguments === 'string' ? block.arguments : '',
          turn,
        });
      }
    }
  }
  return { reasoning: reasoning.join('\n'), visible: visible.join('\n'), calls };
}

function signatureOf(call) {
  // 两处拿到参数的口径不同：turnMessagesOf 给原样串（args），toolCallsOf 给解析后的对象（另有 argText）。
  // 统一按「原样串」比，才认得出是同一次动作。
  const argText = typeof call?.argText === 'string' && call.argText.length > 0
    ? call.argText
    : (typeof call?.args === 'string' ? call.args : JSON.stringify(call?.args ?? {}));
  return `${call?.name ?? 'tool'}\u0000${argText}`;
}

/** 同一轮里同工具同参数重复的次数（原地打转）。 */
function repeatedCallsOf(calls, threshold) {
  const counts = new Map();
  for (const call of calls) {
    const key = signatureOf(call);
    if (!counts.has(key)) counts.set(key, { ...call, count: 0, ids: [] });
    const entry = counts.get(key);
    entry.count += 1;
    entry.ids.push(call.id);
  }
  return [...counts.values()].filter((entry) => entry.count >= threshold);
}

/**
 * 提醒文案：先说清「这不是她说的话」，再给事实和下一步。
 * 不写备忘标记本身（会被 findMemo 当成她写的），只说「写备忘」。
 */
function degradeNoticeText({ signals, repeated, sessionHits, escalate, guard }) {
  const lines = [
    '[退化守望 · 插件写的，不是她说的话]',
  ];
  for (const signal of signals) {
    const via = signal.via === 'statement' ? '复读' : signal.via === 'rotation' ? '极短句轮换' : '碎片复读';
    lines.push(`· 思考段${via}：「${String(signal.unit).slice(0, 16)}」×${signal.count}，占 ${Math.round((signal.share ?? 1) * 100)}%`);
  }
  for (const repeat of repeated) {
    const argText = repeat.args.length > 60 ? `${repeat.args.slice(0, 60)}…` : repeat.args;
    lines.push(`· 同一动作做了 ${repeat.count} 次：${repeat.name} ${argText}`);
  }
  lines.push('这不是你的错，是上下文里的重复把近处注意力锁住了。下一步直接调用工具或直接回答，不要再复述计划；需要背景先 context_shadow read。');
  if (escalate) {
    lines.push(`这条会话今天已经是第 ${sessionHits} 次退化迹象。先写一份备忘（概要，不写流水账），然后换一个新会话继续——别在这里硬啃。`);
  }
  return lines.join('\n');
}

/** 往会话里写一条提醒（带 part，方便和她的原话区分）。 */
function appendDegradeNotice(session, text) {
  session.append('user/message', {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND, part: 'degradation-watch' },
  }, { surfaceOp: 'append' });
}

/** 补一条中文锚，紧挨下一轮（和裁剪后的 tail-anchor 同一个作用）。 */
function appendDegradeAnchor(session, anchor) {
  if (typeof anchor !== 'string' || anchor.length === 0) return null;
  try {
    const appended = session.append('user/message', {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: `[插件语言锚｜不是她说的话] ${anchor}` }],
      source: { kind: SOURCE_KIND, part: 'tail-anchor' },
    }, { surfaceOp: 'append' });
    return appended.seq ?? null;
  } catch (error) {
    trace({ ev: 'degrade-anchor-error', error: String(error?.message ?? error) });
    return null;
  }
}

/**
 * 把「同签名动作」更早的那些工具结果卸载（保留最近一次）。
 * 只动工具结果，不动她说的话和她写的正文；受保护节点照旧跳过。
 */
async function dedupeRepeatedResults(ctx, root, session, inventory, guard, repeated, protectedSeqs) {
  if (repeated.length === 0) return { applied: 0, released: 0, cutIds: [] };
  const calls = toolCallsOf(session);
  const wanted = new Set(repeated.map((repeat) => signatureOf(repeat)));
  const items = inventory.items;
  // 末尾节点可能是没有 turn 的用户消息，按全部节点的最大轮次才算得对
  const maxTurn = items.reduce((m, it) => Math.max(m, it.turn ?? 0), 0);
  // 同一签名只留最后一次的结果：谁在谁后面，按节点顺序算。
  const lastIndexBySig = new Map();
  for (const item of items) {
    if (item.role !== 'tool') continue;
    const info = toolResultInfo(session.eventAt(item.seq), calls);
    const call = info ? calls.get(info.callId) : null;
    if (!call) continue;
    const sig = signatureOf(call);
    if (!wanted.has(sig)) continue;
    lastIndexBySig.set(sig, item.index);
  }
  const candidates = [];
  for (const item of items) {
    if (item.isReplacement || item.role !== 'tool') continue;
    if (protectedSeqs.has(item.seq)) continue;
    if (guard.toolProtectTurns > 0 && item.turn > maxTurn - guard.toolProtectTurns) continue;
    const event = session.eventAt(item.seq);
    if (event?.data?.message?.source?.part === 'noise-offload') continue;
    const info = toolResultInfo(event, calls);
    const call = info ? calls.get(info.callId) : null;
    if (!info || !call) continue;
    const sig = signatureOf(call);
    if (!wanted.has(sig)) continue;
    if (item.index >= (lastIndexBySig.get(sig) ?? 0)) continue;
    if (!(info.chars >= 400)) continue;
    candidates.push({ item, info });
  }
  let applied = 0;
  let released = 0;
  const cutIds = [];
  for (const { item, info } of candidates.slice(0, 8)) {
    try {
      const cutId = `noise-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
      const text = noiseNoticeText({
        cutId,
        tool: info.tool,
        path: info.path,
        chars: info.chars,
        tokens: item.tokens,
        text: info.text,
        kind: 'repeated',
      });
      if (text.length > info.chars * 0.5 || info.chars - text.length < 400) continue;
      writeNoiseEntry(root, session, { cutId, item, info, kind: 'repeated' });
      replaceNoiseNode(session, { item, info, cutId, text, event: session.eventAt(item.seq) });
      applied += 1;
      released += item.tokens;
      cutIds.push(cutId);
    } catch (error) {
      trace({ ev: 'degrade-dedupe-error', seq: item.seq, error: String(error?.message ?? error) });
    }
  }
  return { applied, released, cutIds };
}

/**
 * 退化守望：每轮 turn/end 跑一次，只看这一轮新增的 assistant 消息（零模型调用）。
 *
 * 动作分三层，越往下越轻不了手：
 *   1. 提醒（写进会话，人和她下一轮都能看到）；
 *   2. 中文锚（压英文漂移）；
 *   3. 旧重复结果卸载（只动工具结果，省窗口，不动她的字）。
 * 同一会话 30 分钟内第 escalateAfter 次命中时，提醒里直说「先写备忘、换会话」。
 */
export async function watchDegradation(ctx, root, session, event, guard, trimSettings, state) {
  if (!guard.enabled) return null;
  if (!session || typeof session.id !== 'string' || typeof session.append !== 'function') return null;
  const turn = Number(event?.data?.turn);
  if (!Number.isInteger(turn)) return null;

  const { reasoning, visible, calls } = turnMessagesOf(session, turn);
  const signals = degenerateSignals(reasoning, guard);
  // 正文写得很长、很清楚时，思考段的一点重复先不动手（避免把正常长推理当退化）。
  if (signals.length > 0 && visible.length > 600 && !signals.some((signal) => signal.via === 'statement' && signal.share >= 0.4)) {
    signals.length = 0;
  }
  const repeated = repeatedCallsOf(calls, guard.toolRepeat);
  if (signals.length === 0 && repeated.length === 0) {
    trace({ ev: 'degrade-clean', turn, reasoningChars: reasoning.length, calls: calls.length });
    return null;
  }

  // 同一会话的命中计数（内存，重启清零；只为升级提醒，不做惩罚）
  const now = Date.now();
  if (state.size > 200) {
    // 会话开得多也别让这张表一直长：清掉最老的几条。
    const oldest = [...state.entries()].sort((a, b) => (a[1].lastAt ?? 0) - (b[1].lastAt ?? 0)).slice(0, 50);
    for (const [key] of oldest) state.delete(key);
  }
  const record = state.get(session.id) ?? { hits: 0, lastAt: 0, lastSig: '', lastNoticeAt: 0 };
  if (now - record.lastAt > guard.escalateWindowMs) record.hits = 0;
  // 同一个迹象连着好几轮都在：只提醒一次，别每轮往窗口里塞一条（本来就该省窗口）。
  const sigKey = signals.map((signal) => `${signal.via}:${signal.unit}:${signal.count}`).join('|')
    + '#' + repeated.map((repeat) => `${repeat.name}:${repeat.args}:${repeat.count}`).join('|');
  const sameSig = record.lastSig === sigKey && now - (record.lastNoticeAt ?? 0) < guard.noticeRepeatMs;
  if (!sameSig) record.hits += 1;
  record.lastAt = now;
  if (!sameSig) {
    record.lastSig = sigKey;
    record.lastNoticeAt = now;
  }
  state.set(session.id, record);
  const escalate = record.hits >= guard.escalateAfter;

  trace({
    ev: 'degrade-hit',
    turn,
    sessionHits: record.hits,
    escalate,
    signals: signals.map((signal) => ({ via: signal.via, unit: String(signal.unit).slice(0, 24), count: signal.count, share: Number((signal.share ?? 1).toFixed(3)) })),
    repeated: repeated.map((repeat) => ({ name: repeat.name, count: repeat.count })),
  });

  if (guard.notify && !sameSig) {
    try {
      appendDegradeNotice(session, degradeNoticeText({ signals, repeated, sessionHits: record.hits, escalate, guard }));
    } catch (error) {
      trace({ ev: 'degrade-notice-error', error: String(error?.message ?? error) });
    }
  }
  const anchorSeq = sameSig ? null : appendDegradeAnchor(session, trimSettings?.languageAnchor ?? '');

  let dedupe = { applied: 0, released: 0, cutIds: [] };
  if (repeated.length > 0) {
    try {
      const inventory = buildInventory(session, ctx.tokenMeter);
      const protectedSeqs = protectedNodeSeqs(session, inventory, trimSettings ?? {}, toolCallsOf(session));
      dedupe = await dedupeRepeatedResults(ctx, root, session, inventory, guard, repeated, protectedSeqs);
    } catch (error) {
      trace({ ev: 'degrade-dedupe-fail', error: String(error?.message ?? error) });
    }
  }

  ctx.logger?.info?.(
    `[context-compactor] 退化守望：第 ${turn} 轮命中 ${signals.length + repeated.length} 项`
    + `${signals.length > 0 ? `（思考 ${signals[0].via}「${String(signals[0].unit).slice(0, 12)}」×${signals[0].count}）` : ''}`
    + `${repeated.length > 0 ? `（重复动作 ${repeated[0].name} ×${repeated[0].count}，卸载 ${dedupe.applied} 条旧结果）` : ''}`
    + `${escalate ? '；建议写备忘后换会话' : ''}`,
  );

  return { turn, signals, repeated, escalate, sessionHits: record.hits, anchorSeq, dedupe };
}

/**
 * 跨会话访问策略：off（默认）/ read / all。
 * 模型不能给自己授权——这是运维配置，不是工具参数。
 *   off  : session 必须等于当前会话；
 *   read : 允许 list/read/search/find_seq 跨会话，restore/clean 仍限本会话；
 *   all  : 再放开 clean all 和跨会话 clean；restore 仍只允许本会话。
 */
export function crossSessionSettings(config) {
  const raw = config?.crossSessionAccess;
  if (raw === 'read') return 'read';
  if (raw === 'all') return 'all';
  return 'off';
}

function buildTools(ctx, root, options = {}) {
  const retention = options.retention ?? RETENTION_DEFAULT;
  const digestEnabled = options.digest !== false;
  const summaryEnabled = options.summarize !== false;
  const summaryTimeoutMs = options.summaryTimeoutMs;
  const summaryProvider = options.summaryProvider;
  const summaryModel = options.summaryModel;
  const summaryStyle = options.summaryStyle === 'work' ? 'work' : 'chat';
  const summaryPrompt = typeof options.summaryPrompt === 'string' ? options.summaryPrompt : '';
  const languageHint = typeof options.languageHint === 'string' ? options.languageHint : '';
  const languageAnchor = typeof options.languageAnchor === 'string' ? options.languageAnchor : LANGUAGE_ANCHOR_DEFAULT;
  const summaryTail = options.summaryTail;
  const crossSessionAccess = options.crossSessionAccess ?? 'off';
  // 手动裁剪也要避开的几样：她自己写的留存备忘、记忆文件的读回。
  const memoGuard = options.memoGuard !== false;
  const memoMarker = typeof options.memoMarker === 'string' && options.memoMarker.trim()
    ? options.memoMarker.trim()
    : MEMO_MARKER_DEFAULT;
  const memoMinChars = Number.isFinite(options.memoMinChars) && options.memoMinChars >= 0
    ? options.memoMinChars
    : MEMO_MIN_CHARS;

  const deps = {
    ctx,
    root,
    retention,
    digestEnabled,
    summaryEnabled,
    summaryTimeoutMs,
    summaryProvider,
    summaryModel,
    summaryStyle,
    summaryPrompt,
    languageHint,
    languageAnchor,
    summaryTail,
    crossSessionAccess,
    memoGuard,
    memoMarker,
    memoMinChars,
  };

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
    execute(args, exec) {
      return runInspectTool(args, exec, deps);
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
        force: { type: 'boolean', description: '可选。默认会避开她的留存备忘 / 记忆文件读回 / 替身消息并把终点前收；只有你明确要连这些一起裁时才传 true。' },
        intent: { type: 'string', description: '可选。裁这段时你正在追的目标，会写进 shadow 头部和替身消息，给以后的自己留一句上下文。' },
        reason: { type: 'string', description: '可选，记进 shadow 存档的原因说明。' },
      },
      required: [],
    },
    execute(args, exec) {
      return runTrimTool(args, exec, deps);
    },
  });

  const shadowTool = makeTool({
    name: 'context_shadow',
    description:
      '查阅、搜索、恢复或清理 context_trim 留下的原文存档。action=list 列出当前会话的存档；' +
      'action=search 按关键词在存档原文、intent、reason 里搜；action=find_seq 按事件 seq 找它在哪个存档；' +
      'action=read 读一条的原文（超长会截断）；action=restore 把一条的原文作为一条 user 消息重新放回上下文末尾（会花 token，要传 confirm=true）；' +
      'action=clean 按保留策略删旧存档（默认为空跑，传 confirm=true 才真删）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'read', 'restore', 'search', 'find_seq', 'clean'],
          description: 'list | read | restore | search | find_seq | clean',
        },
        id: { type: 'string', description: '存档 cut id（list 返回的 cutId，可只写前缀）。' },
        query: { type: 'string', description: 'search 的关键词，大小写不敏感。' },
        seq: { type: 'integer', description: 'find_seq 要查的事件 seq。' },
        session: { type: 'string', description: '可选，指定别的会话 id；默认当前会话。' },
        max_chars: { type: 'integer', description: `read/restore 的最大字符数，默认 ${DEFAULT_READ_CHARS}（restore 默认 ${DEFAULT_RESTORE_CHARS}）。` },
        confirm: { type: 'boolean', description: 'restore / clean 必须显式传 true。' },
        keep: { type: 'integer', description: 'clean 用：每个会话保留最近 N 份（默认取配置里的 retention.maxPerSession）。' },
        older_than_days: { type: 'integer', description: 'clean 用：删掉超过 N 天的存档（默认取 retention.maxAgeDays）。' },
        max_bytes: { type: 'integer', description: 'clean 用：所有会话的存档总量上限（默认取 retention.maxTotalBytes）。' },
        all: { type: 'boolean', description: 'clean 用：true 时清理整个 shadow 根目录下所有会话，而不只是当前会话。' },
      },
      required: ['action'],
    },
    execute(args, exec) {
      return runShadowTool(args, exec, deps);
    },
  });

  const summaryProbeTool = makeTool({
    name: 'context_summary_probe',
    description:
      '只读自检：用当前会话最近的一段内容，真的调一次模型写摘要——不裁剪、不写会话、不写存档。' +
      '用来在真机上确认「模型摘要能不能出正文」：看 ok、耗时、字数、走的 provider/model、失败原因和前 200 字。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        chars: { type: 'integer', description: '取最近多少字符的对话当输入，默认 6000，范围 500–20000。' },
        style: { type: 'string', enum: ['chat', 'work'], description: '摘要风格，默认跟随配置。' },
        timeout_ms: { type: 'integer', description: '超时毫秒，默认跟随配置（60s）。' },
        provider: { type: 'string', description: '临时指定 provider 试一次（不写配置），默认跟随配置/会话路由。' },
        model: { type: 'string', description: '临时指定 model 试一次（不写配置），如 deepseek-chat / deepseek-flash。' },
      },
      required: [],
    },
    execute(args, exec) {
      return runSummaryProbeTool(args, exec, deps);
    },
  });

  return [inspectTool, trimTool, shadowTool, summaryProbeTool];
}

/** context_inspect 的执行体（0.2.29 重构：从 buildTools 搬出来，依赖走 deps）。 */
async function runInspectTool(args, exec, deps) {
  const { ctx, root, retention, digestEnabled, summaryEnabled, summaryTimeoutMs, summaryProvider, summaryModel, summaryStyle, summaryPrompt, languageHint, languageAnchor, summaryTail, crossSessionAccess, memoGuard, memoMarker, memoMinChars } = deps;
      const session = ensureSession(exec);
      const lastTurns = args.last == null ? DEFAULT_LAST_TURNS : Number(args.last);
      if (!Number.isInteger(lastTurns) || lastTurns < 0) throw new Error('context_inspect: last 必须是非负整数。');
      const inventory = buildInventory(session, ctx.tokenMeter);
      let shadowStat = null;
      try {
        const entries = listShadow(root, session.id);
        shadowStat = {
          count: entries.length,
          bytes: entries.reduce((sum, entry) => sum + (entry.bytes || 0) + (entry.mdBytes || 0), 0),
          retention,
        };
      } catch {
        // 存档目录读不了不该让清单失败，只是不显示这一行。
      }
      return renderInventory(inventory, {
        lastTurns,
        includeSystem: args.include_system === true,
        shadowStat,
      });
}

/** context_trim 的执行体（0.2.29 重构：从 buildTools 搬出来，依赖走 deps）。 */
async function runTrimTool(args, exec, deps) {
  const { ctx, root, retention, digestEnabled, summaryEnabled, summaryTimeoutMs, summaryProvider, summaryModel, summaryStyle, summaryPrompt, languageHint, languageAnchor, summaryTail, crossSessionAccess, memoGuard, memoMarker, memoMinChars } = deps;
      const session = ensureSession(exec);
      const dryRun = args.dry_run !== false;
      const intent = typeof args.intent === 'string' ? args.intent.trim() : '';
      const inventory = buildInventory(session, ctx.tokenMeter);
      const resolvedRange = resolveRange(inventory, args);
      let startIdx = resolvedRange.startIdx;
      let endIdx = resolvedRange.endIdx;
      // 0.2.28：手动裁剪以前只做配对平衡，不管保护名单——一键就能把她的留存备忘、
      // HANDOFF/说话/AGENTS 的读回裁进 shadow。现在和自动裁剪共用同一份名单：
      // 默认把终点收到最近一个受保护节点之前；收不回来就拒绝（force:true 才能越过）。
      let protectedNote = '';
      const force = args.force === true;
      if (!force) {
        const guardSeqs = protectedNodeSeqs(session, inventory, { keepHead: 0 }, toolCallsOf(session));
        if (memoGuard) {
          try {
            const memo = findMemo(inventory, memoMarker, { minChars: memoMinChars });
            const memoSeq = memo ? inventory.items[memo.position]?.seq : null;
            if (memoSeq !== undefined && memoSeq !== null) guardSeqs.add(memoSeq);
          } catch {
            // 认不出备忘不该拦住手动裁剪，其它保护照常。
          }
        }
        let clipped = clipPlanAgainstProtected(inventory, { startIdx, endIdx }, guardSeqs);
        // 起点正好压在受保护节点上（常见：上一刀留下的替身消息）：把起点往后挪到它之后，
        // 而不是整段拒绝——她要裁的那段内容通常还在后面。
        let skippedProtected = 0;
        while (clipped.blocked === 'protected' && startIdx <= endIdx && guardSeqs.has(inventory.items[startIdx]?.seq)) {
          startIdx += 1;
          skippedProtected += 1;
          clipped = clipPlanAgainstProtected(inventory, { startIdx, endIdx }, guardSeqs);
        }
        if (clipped.blocked === 'protected' || startIdx > endIdx) {
          throw new Error(
            'context_trim: 这段几乎全是受保护的节点（她的留存备忘 / 记忆文件读回 / 替身消息 / 开场），'
            + '换一段；确实要连它们一起裁，传 force:true。',
          );
        }
        if (skippedProtected > 0) {
          protectedNote += `（起点后移到 #${startIdx + 1}，跳过 ${skippedProtected} 条受保护节点）`;
        }
        if (clipped.clippedByProtected) {
          startIdx = clipped.startIdx;
          endIdx = clipped.endIdx;
          const at = inventory.items[clipped.protectedAt];
          protectedNote += `（终点已收到 #${endIdx + 1}，避开 #${(clipped.protectedAt ?? 0) + 1} 的受保护节点：${at?.role ?? '?'}）`;
        }
      }
      const shadowedSeqs = shadowedSeqsOf(inventory, startIdx, endIdx);
      const removedTokens = removedTokensOf(inventory, startIdx, endIdx);
      const count = endIdx - startIdx + 1;
      const beforeTokens = inventory.totalTokens;
      const beforeNodes = inventory.items.length;

      const rangeText = `#${startIdx + 1}–#${endIdx + 1}（${count} 条，seq ${shadowedSeqs[0]}–${shadowedSeqs[shadowedSeqs.length - 1]}）${protectedNote}`;
      const replacementTokensEstimate = Math.ceil(160 / 4);

      if (dryRun) {
        return [
          '[DRY RUN] 未改动会话。',
          `  将裁剪   : ${rangeText}`,
          `  预计省下 : ${formatInt(removedTokens)} tokens（含替身消息约 ${replacementTokensEstimate}）`,
          `  前后估算 : ${formatInt(beforeTokens)} → ${formatInt(Math.max(0, beforeTokens - removedTokens + replacementTokensEstimate))}`,
          `  surface  : ${beforeNodes} → ${beforeNodes - count + 1} 条`,
          protectedNote ? `  保护     : ${protectedNote.replace(/^（|）$/g, '')}` : '  保护     : 未撞上保护名单',
          '  边界检查 : 通过（工具调用配对平衡，第 1 条系统提示未触碰）',
          '  执行     : 传 dry_run: false',
        ].join('\n');
      }

      if (exec.signal && exec.signal.aborted) throw new Error('context_trim: 已取消，未改动会话。');

      const result = await performTrim(ctx, root, session, inventory, startIdx, endIdx, {
        intent,
        protectedNote,
        reason: typeof args.reason === 'string' ? args.reason : '',
        digest: digestEnabled,
        summarize: summaryEnabled,
        summaryTimeoutMs,
        summaryProvider,
        summaryModel,
        summaryStyle,
        summaryPrompt,
        languageHint,
        languageAnchor,
        summaryTail,
        retention,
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
      if (result.summary) {
        const via = result.summarySource === 'model'
          ? `模型 ${result.summaryMeta?.model ?? '?'}，${result.summaryMs}ms`
          : result.summaryMeta?.fallback
            ? `规则兜底（模型失败：${result.summaryMeta.fallback}）`
            : '规则生成';
        lines.push(`  摘要      : ${via}，已写入替身消息（${result.summary.length} 字符）`);
      }
      if (result.pruned && result.pruned.deleted > 0) {
        lines.push(`  清理      : 按保留策略删掉 ${result.pruned.deleted} 份旧存档，释放 ${formatInt(result.pruned.freedBytes)} 字节`);
      }
      if (result.flushError) {
        lines.push(`  注意      : 已裁剪但落盘失败：${result.flushError instanceof Error ? result.flushError.message : String(result.flushError)}`);
      }
      return lines.join('\n');
}

/** context_shadow 的执行体（0.2.29 重构：从 buildTools 搬出来，依赖走 deps）。 */
async function runShadowTool(args, exec, deps) {
  const { ctx, root, retention, digestEnabled, summaryEnabled, summaryTimeoutMs, summaryProvider, summaryModel, summaryStyle, summaryPrompt, languageHint, languageAnchor, summaryTail, crossSessionAccess, memoGuard, memoMarker, memoMinChars } = deps;
      const session = ensureSession(exec);
      const action = args.action;
      const sessionId = typeof args.session === 'string' && args.session.trim().length > 0 ? args.session.trim() : session.id;

      // 跨会话边界：先判权限，再看文件；off 模式不回显对方是否存在。
      // restore 无论哪种模式都只允许当前会话——把别人的对话注入进来比读更严重。
      if (sessionId !== session.id) {
        if (crossSessionAccess === 'off') throw new Error('context_shadow: 未授权访问其他会话的存档。');
        if (action === 'restore') throw new Error('context_shadow: 恢复只允许当前会话的存档。');
        if (action === 'clean' && crossSessionAccess !== 'all') throw new Error('context_shadow: 跨会话清理需要 crossSessionAccess: "all"。');
      }
      if (action === 'clean' && args.all === true && crossSessionAccess !== 'all') {
        throw new Error('context_shadow: clean all 会删除所有会话的存档，需要 crossSessionAccess: "all"。');
      }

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

      if (action === 'clean') {
        const policy = {
          maxPerSession: Number.isInteger(args.keep) && args.keep >= 0 ? args.keep : retention.maxPerSession,
          maxAgeDays: Number.isInteger(args.older_than_days) && args.older_than_days >= 0 ? args.older_than_days : retention.maxAgeDays,
          maxTotalBytes: Number.isInteger(args.max_bytes) && args.max_bytes >= 0 ? args.max_bytes : retention.maxTotalBytes,
        };
        const dryRun = args.confirm !== true;
        const perSession = pruneShadow(root, sessionId, policy, { dryRun });
        const global = args.all === true ? pruneRoot(root, policy, { dryRun }) : null;
        const deleted = perSession.deleted.length + (global?.deleted.length ?? 0);
        const freed = (perSession.freedBytes ?? 0) + (global?.freedBytes ?? 0);
        const lines = [
          `${dryRun ? '[DRY RUN] ' : ''}shadow 清理 · ${args.all === true ? '全部会话' : sessionId}`,
          `  策略      : 每会话保留 ${policy.maxPerSession > 0 ? policy.maxPerSession : '不限'} 份 · 超过 ${policy.maxAgeDays > 0 ? `${policy.maxAgeDays} 天` : '不限'} · 总量上限 ${policy.maxTotalBytes > 0 ? `${formatInt(policy.maxTotalBytes)} 字节` : '不限'}`,
          `  ${dryRun ? '将删除' : '已删除'}    : ${deleted} 份${dryRun ? '' : `，释放 ${formatInt(freed)} 字节`}`,
          `  保留      : 当前会话 ${perSession.kept} 份`,
        ];
        if (dryRun && deleted > 0) lines.push('  执行      : 传 confirm: true 才会真删');
        if (deleted === 0) lines.push('  结论      : 没有超出策略的存档。');
        return lines.join('\n');
      }

      if (action === 'search') {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (query.length === 0) throw new Error('context_shadow: search 需要非空 query。');
        const result = await searchShadow(root, sessionId, query);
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
        const found = await findSeqShadow(root, sessionId, seq);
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
}

/** context_summary_probe 的执行体（0.2.29 重构：从 buildTools 搬出来，依赖走 deps）。 */
async function runSummaryProbeTool(args, exec, deps) {
  const { ctx, root, retention, digestEnabled, summaryEnabled, summaryTimeoutMs, summaryProvider, summaryModel, summaryStyle, summaryPrompt, languageHint, languageAnchor, summaryTail, crossSessionAccess, memoGuard, memoMarker, memoMinChars } = deps;
      const session = ensureSession(exec);
      const want = Number.isFinite(args.chars) ? Math.min(20_000, Math.max(500, args.chars)) : 6_000;
      const inventory = buildInventory(session, ctx.tokenMeter);
      const lines = [];
      let picked = 0;
      for (let i = inventory.items.length - 1; i >= 0 && picked < want; i -= 1) {
        // 第 1 条是系统提示，喂进去只会浪费输入。
        if (i === 0) break;
        const event = inventory.events[i];
        const text = messageText(eventMessage(event));
        if (!text) continue;
        const item = inventory.items[i];
        const one = `[${item.role}/${item.kind}] ${truncate(text, 1200)}`;
        lines.push(one);
        picked += one.length;
      }
      if (lines.length === 0) return '当前会话还没有可用的对话内容，没法试。';
      const text = lines.reverse().join('\n\n').slice(-want);
      const startedAt = Date.now();
      const style = args.style === 'work' || args.style === 'chat' ? args.style : summaryStyle;
      const result = await summarizeWithModel(ctx, session, text, {
        timeoutMs: Number.isFinite(args.timeout_ms) ? args.timeout_ms : summaryTimeoutMs,
        summaryStyle: style,
        summaryPrompt,
        summaryProvider: typeof args.provider === 'string' && args.provider.trim() ? args.provider.trim() : summaryProvider,
        summaryModel: typeof args.model === 'string' && args.model.trim() ? args.model.trim() : summaryModel,
      });
      const ms = result.ms ?? Date.now() - startedAt;
      if (result.ok !== true) {
        return [
          '摘要自检：失败（未裁剪、未写会话）。',
          `  原因      : ${result.reason ?? '未知'}`,
          `  耗时      : ${ms}ms`,
          `  provider  : ${result.provider ?? '?'} / ${result.model ?? '?'}`,
          `  输入      : ${formatInt(text.length)} 字符（最近 ${lines.length} 条）`,
          '  说明      : 失败已是安全失败——真跑到这一步，插件会退回规则摘要并继续裁剪。',
        ].join('\n');
      }
      trace({ ev: 'summary-probe', ok: true, ms, chars: result.text.length, model: result.model ?? null });
      return [
        '摘要自检：成功（未裁剪、未写会话）。',
        `  耗时      : ${ms}ms`,
        `  provider  : ${result.provider ?? '?'} / ${result.model ?? '?'}（路由来源 ${result.via ?? '?'}）`,
        `  输入      : ${formatInt(text.length)} 字符（最近 ${lines.length} 条）`,
        `  输出      : ${formatInt(result.text.length)} 字符${result.usage ? `；usage ${JSON.stringify(result.usage)}` : ''}`,
        `  开头      : ${truncate(result.text.replace(/\s+/g, ' '), 200)}`,
      ].join('\n');
}

// ---------------------------------------------------------------------------
// 自动裁剪（turn/end 时按压力触发）
// ---------------------------------------------------------------------------

export function autoTrimSettings(config) {
  const raw = Number(config?.autoTrimThreshold);
  const threshold = Number.isFinite(raw) && raw > 0 && raw < 1 ? raw : AUTO_THRESHOLD_DEFAULT;

  // 目标线必须低于触发线，否则「过线」的那一刻就已经满足目标、没有可释放的量。
  // 默认值也要参与夹取：0.60 的默认目标在 threshold 0.50 时同样越界。
  const rawTarget = Number(config?.autoTrimTargetRatio);
  const requestedTarget = Number.isFinite(rawTarget) && rawTarget > 0 ? rawTarget : AUTO_TARGET_DEFAULT;
  const minTarget = 0.01;
  const maxTarget = Math.max(minTarget, threshold - 0.05);
  let clamped = Math.min(maxTarget, Math.max(minTarget, requestedTarget));
  if (clamped >= threshold) clamped = Math.max(0.001, threshold - 0.001);
  // 先比较「夹取前/后」的值，再做四舍五入；0.60004 → 0.6 属于取整，不算被夹。
  const targetClampFrom = clamped !== requestedTarget ? requestedTarget : null;
  const target = Math.round(clamped * 10000) / 10000;

  // overCap 是节点粒度下的取舍：默认裁（超一点，但别让高密度会话永远不动）；
  // 需要严格不超上限的人显式写 skip。
  const overCapPolicy = config?.autoTrimOverCapPolicy === 'skip' ? 'skip' : 'trim';

  // autoTrimReleaseRatio 从「固定释放比例」改成「单次释放上限」。
  // 老配置里若写死 0.13，现在会变成 13% 的上限——比目标所需还小，于是每次都记「未达目标（上限截断）」。
  const rawCap = Number(config?.autoTrimReleaseRatio);
  const releaseCap = Number.isFinite(rawCap) && rawCap > 0 && rawCap <= 1 ? rawCap : AUTO_RELEASE_CAP_DEFAULT;

  const rawKeep = Number(config?.autoTrimKeepHead);
  const keepHead = Number.isInteger(rawKeep) && rawKeep >= 0 ? rawKeep : 0;

  // 备忘录保护（0.2.9）：认她自己写的【留存备忘】段，裁不掉就整段搬进替身消息。
  const memoGuard = config?.memoGuard !== false;
  const rawMarker = typeof config?.memoMarker === 'string' ? config.memoMarker.trim() : '';
  const memoMarker = rawMarker.length > 0 ? rawMarker.slice(0, 40) : MEMO_MARKER_DEFAULT;
  // 备忘正文最短字数：低于它就不当备忘（防「【留存备忘】见上」这类引用被误认）。
  const rawMemoMin = Number(config?.memoMinChars);
  const memoMinChars = Number.isFinite(rawMemoMin) && rawMemoMin >= 0 ? Math.min(rawMemoMin, 2000) : MEMO_MIN_CHARS;

  // 摘要：默认让模型写，超时可调（测试里会压到几十毫秒）。
  const rawSummaryTimeout = Number(config?.summaryTimeoutMs);
  const summaryTimeoutMs = Number.isFinite(rawSummaryTimeout) && rawSummaryTimeout > 0
    ? Math.min(rawSummaryTimeout, 600_000)
    : SUMMARY_TIMEOUT_MS;
  const summaryProvider = typeof config?.summaryProvider === 'string' ? config.summaryProvider.trim() : '';
  const summaryModel = typeof config?.summaryModel === 'string' ? config.summaryModel.trim() : '';
  // 摘要风格：默认 chat（本机是陪聊用的）；summaryPrompt 非空时整段替换提示词。
  const summaryStyle = config?.summaryStyle === 'work' ? 'work' : 'chat';
  const summaryPrompt = typeof config?.summaryPrompt === 'string' ? config.summaryPrompt.trim() : '';

  // 语言锚：写进替身消息的一句话（比如「继续用中文思考和回复」）。
  // 默认空——插件本身不规定会话用哪种语言。
  const languageHint = typeof config?.languageHint === 'string' ? config.languageHint.trim().slice(0, 200) : '';
  // 语言锚（0.2.19）：只写「思考和回答一律用中文」这一句，落在替身消息最后一行。
  // 不配就用默认那句；显式写 '' 可以关掉。
  const languageAnchor = typeof config?.languageAnchor === 'string'
    ? config.languageAnchor.trim().slice(0, 120)
    : LANGUAGE_ANCHOR_DEFAULT;

  // 摘要附带「裁后还留在窗口里的」条数；0 关掉。
  const rawTail = Number(config?.summaryTailItems);
  const summaryTail = Number.isInteger(rawTail) && rawTail >= 0 ? Math.min(rawTail, 50) : SUMMARY_TAIL_ITEMS;

  // 阈值提醒：到 remindAt 先喊一声，提醒做「保存自己」；0 关闭。
  const rawRemind = Number(config?.remindAt);
  let remindAt = Number.isFinite(rawRemind) && rawRemind >= 0 && rawRemind < 1 ? rawRemind : REMIND_AT_DEFAULT;
  // 提醒必须早于触发线，否则「刚喊完就裁」，等于没提醒。
  if (remindAt > 0 && remindAt >= threshold) remindAt = Math.max(0.01, threshold - 0.01);
  const rawRemindCooldown = Number(config?.remindCooldownMs);
  const remindCooldownMs = Number.isFinite(rawRemindCooldown) && rawRemindCooldown >= 0
    ? rawRemindCooldown
    : REMIND_COOLDOWN_MS;
  const remindText = typeof config?.remindText === 'string' && config.remindText.trim().length > 0
    ? config.remindText.trim()
    : REMIND_TEXT_DEFAULT;

  return {
    enabled: config?.autoTrimEnabled !== false,
    threshold,
    target,
    targetClamped: targetClampFrom !== null,
    targetClampFrom,
    releaseCap,
    overCapPolicy,
    keepHead,
    memoGuard,
    memoMarker,
    memoMinChars,
    digest: config?.digest !== false,
    summary: config?.autoTrimSummary !== false,
    summaryTimeoutMs,
    summaryProvider,
    summaryModel,
    summaryStyle,
    summaryPrompt,
    languageHint,
    languageAnchor,
    // 0.2.25：裁完在窗口末尾补一条极短的语言锚（紧挨她下一句话），默认开。
    tailAnchor: config?.tailAnchor !== false,
    // 0.2.26：规则小切（只动工具输出里的噪声），默认开。
    noiseCut: noiseCutSettings(config),
    summaryTail,
    remindAt,
    remindCooldownMs,
    remindText,
    // 0.2.12：提醒优先用 sessionController.prompt 投递（当成一条真的用户消息，她自己开一轮来做）。
    // 写 false 就退回 append——只在调试/不想被插件起轮时用。
    remindAsPrompt: config?.remindAsPrompt !== false,
    // 0.2.20：折叠宿主的英文 <system-reminder> 旧条目（纯提醒才动）。
    foldReminders: config?.foldReminders !== false,
    foldKeepRecent: Number.isInteger(Number(config?.foldKeepRecent)) && Number(config?.foldKeepRecent) >= 0
      ? Number(config?.foldKeepRecent)
      : FOLD_KEEP_RECENT_DEFAULT,
    foldMaxPerTurn: Number.isInteger(Number(config?.foldMaxPerTurn)) && Number(config?.foldMaxPerTurn) > 0
      ? Math.min(Number(config?.foldMaxPerTurn), 100)
      : FOLD_MAX_PER_TURN_DEFAULT,
    foldBatchMin: Number.isInteger(Number(config?.foldBatchMin)) && Number(config?.foldBatchMin) >= 0
      ? Math.min(Number(config?.foldBatchMin), 100)
      : FOLD_BATCH_MIN_DEFAULT,
    // 0.2.28：这条以前只在代码里读、配置没接出来，写了也不生效。
    foldMinRatio: Number.isFinite(Number(config?.foldMinRatio)) && Number(config?.foldMinRatio) >= 0
      ? Number(config?.foldMinRatio)
      : FOLD_MIN_RATIO_DEFAULT,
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
 * 认出她自己写的那段备忘录（0.2.9）。
 *
 * 提醒文案让她另起一行写 `【留存备忘】`，后面正文，愿意的话再写 `【/留存备忘】` 收尾；
 * 没写结尾就取到那条消息末尾。从后往前找——她可能写过好几份，只认最近那份。
 * 返回的是会话里原样的文字，一个字不改。
 */
/**
 * 0.2.18：不再要求「标记正好顶在行首」。
 * 真机上她很可能写成 `**【留存备忘】**`、`1. 【留存备忘】`、`> 【留存备忘】`、`[留存备忘]`，
 * 严格的「行首」判定会把这几类全漏掉，一漏就退回「只留摘要」，窗口里没有她的原话。
 * 现在：允许行首的列表/标题/引用符号、粗体包裹、冒号；另外认几种同义标记。
 * 仍然拒绝「句子中间的引用」（`他说【留存备忘】这词`）和正文太短的空壳。
 */
const MEMO_MARKER_ALIASES = ['【留存備忘】', '【备忘】', '【备忘录】', '[留存备忘]', '[备忘]', '留存备忘'];

export function findMemo(inventory, marker, opts = {}) {
  const items = Array.isArray(inventory?.items) ? inventory.items : [];
  const events = Array.isArray(inventory?.events) ? inventory.events : [];
  if (items.length === 0) return null;

  const head = typeof marker === 'string' && marker.trim() ? marker.trim() : MEMO_MARKER_DEFAULT;
  const minChars = Number.isFinite(opts.minChars) && opts.minChars >= 0 ? opts.minChars : MEMO_MIN_CHARS;
  const aliases = [head, ...MEMO_MARKER_ALIASES].filter((value, index, list) => list.indexOf(value) === index);

  for (let i = items.length - 1; i >= 0; i -= 1) {
    // 0.2.16：只认「她自己说的一段话」——assistant 消息，工具结果/日志里的字面量一律不算。
    if (items[i].role !== 'assistant') continue;
    const text = messageText(eventMessage(events[i]));
    if (!text) continue;
    const found = findMemoMatch(text, aliases, minChars);
    if (!found) continue;
    return {
      index: items[i].index,
      position: i,
      turn: items[i].turn,
      role: items[i].role,
      head: found.head,
      loose: found.head !== head,
      text: found.text,
      chars: found.text.length,
    };
  }
  return null;
}

const escapeRe = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 在一段文字里找最后一个「像备忘标题」的位置，并取出正文。
 * 标记前允许：行首空白、`-`/`*`/`>`/`#`、`1.`/`1、`、`**`。
 * 正文取到收尾标记（`【/…】` 或 `[/…]`）或消息末尾。
 */
function findMemoMatch(text, aliases, minChars) {
  const alternation = aliases.map(escapeRe).join('|');
  const re = new RegExp(
    `(?:^|\\n)[ \\t\\u3000]*(?:[-*>#]+[ \\t]*)?(?:\\d+[.、)][ \\t]*)?(?:\\*\\*|__)?[ \\t\\u3000]*(${alternation})(?:\\*\\*|__)?[ \\t]*[:：]?`,
    'g',
  );
  let best = null;
  let match;
  while ((match = re.exec(text)) !== null) {
    const bodyStart = match.index + match[0].length;
    let body = text.slice(bodyStart);
    // 收尾标记必须真带「备忘」字样——只认 `【/`、`[/` 会把正文里的路径（`[/tmp/x.log]`）
    // 当成结尾，白白截断她写的话。
    const closeRe = /【\s*\/[^】\n]{0,24}】|\[\s*\/[^\]\n]{0,24}\]/g;
    let cut = -1;
    let closeCandidate;
    while ((closeCandidate = closeRe.exec(body)) !== null) {
      if (/备忘|memo/i.test(closeCandidate[0])) {
        cut = closeCandidate.index;
        break;
      }
    }
    if (cut >= 0) body = body.slice(0, cut);
    // 粗体/下划线包裹时，收尾的那对符号别混进正文。
    body = body.replace(/(\*\*|__)\s*$/, '').trim();
    if (body.length < minChars) continue;
    best = { head: match[1], text: body };
  }
  return best;
}

/**
 * 从 keepHead 之后开始，找裁剪终点。三段式，保证单次释放量不超上限：
 *
 *   1. 正常路径：在「累计释放 ≥ target 且 ≤ cap」的平衡断点里取第一个（最小裁剪）。
 *      2026-12-15 加防超调：要是这个断点释放超过 target × 1.3，退回上一个平衡断点并标
 *      overshoot + reached=false（宁可这次未达目标，也不为凑够数一次清太多历史）；
 *      上一个断点不存在时只能裁这个节点本身（节点粒度下限），仍标 overshoot。
 *   2. 被上限截断：没有断点同时满足两者时，取 ≤ cap 的最后一个平衡断点，标 capped；
 *      由调用方记「未达目标：上限只允许释放 X，需要 Y」，冷却后再裁一次。
 *   3. 单节点就超上限：连一个 ≤ cap 的平衡断点都没有时，只裁第一个平衡断点，
 *      标 overCap。这是节点粒度的物理下限——不能把一条消息切一半。
 *
 * keepHead = 想原样保留的开头条目数（默认 0，即从 #2 开始裁）。
 * stopAt = 不许越过的位置（她自己写的备忘录），给了就只裁到它前面。
 * 起点落在未闭合的工具调用中间时会往后挪到平衡边界。不裁到最后一个节点。
 * 上限口径：opts.capTokens 优先（自动裁剪传「窗口 × 比例」）；没给时退回
 * inventory.totalTokens × maxReleaseRatio。返回的 capTokens 就是实际生效的那个数。
 */
export function planAutoTrim(inventory, releaseRatio, opts = {}) {
  const items = inventory.items;
  const keepHead = Number.isInteger(opts.keepHead) && opts.keepHead > 0 ? opts.keepHead : 0;
  let start = Math.max(1, keepHead);
  while (start < items.length && items[start].startBalanced === false) start += 1;
  if (start > items.length - 2) return null;

  // 0.2.9：opts.stopAt 是「不许越过」的位置（0 基，不含）。她自己写的备忘录在那儿，
  // 先试只裁到它前面，让那段原样留在窗口里；裁不够量时调用方会再放开这个限制。
  const stopAt = Number.isInteger(opts.stopAt) && opts.stopAt > start ? opts.stopAt : null;
  const limit = stopAt === null ? items.length - 1 : Math.min(stopAt, items.length - 1);
  if (start >= limit) return null;

  const total = Number.isFinite(inventory.totalTokens) ? inventory.totalTokens : 0;
  const capRatio = Number.isFinite(opts.maxReleaseRatio) && opts.maxReleaseRatio > 0 ? opts.maxReleaseRatio : null;
  // 上限口径以调用方给的绝对值为准（自动裁剪用窗口 × 比例）；没给时才退回旧的 surface 总量口径。
  const explicitCap = Number.isFinite(opts.capTokens) && opts.capTokens > 0 ? opts.capTokens : null;
  const capTokens = explicitCap !== null ? explicitCap : capRatio === null ? Infinity : total * capRatio;
  const wanted = Number.isFinite(opts.targetTokens) && opts.targetTokens > 0 ? opts.targetTokens : null;
  const base = Number.isFinite(releaseRatio) && releaseRatio > 0 ? releaseRatio : 0;
  const askTokens = wanted === null ? total * base : wanted;
  const target = Math.min(askTokens, capTokens);
  const clipped = askTokens > capTokens;
  const rich = wanted !== null || opts.allowPartial === true;
  // 防超调只认「按目标 token 数选点」这条路径（老口径调用点保持原行为）。
  const overshootFactor =
    Number.isFinite(opts.overshootFactor) && opts.overshootFactor > 0
      ? opts.overshootFactor
      : AUTO_OVERSHOOT_FACTOR;
  const guardOvershoot = wanted !== null && target > 0;

  let accumulated = 0;
  let lastUnderCap = -1;
  let lastUnderCapReleased = 0;
  let firstBalanced = -1;
  let firstBalancedReleased = 0;

  for (let i = start; i < limit; i += 1) {
    accumulated += items[i].tokens;
    if (!items[i].endBalanced) continue;
    const released = accumulated;
    if (firstBalanced < 0) {
      firstBalanced = i;
      firstBalancedReleased = released;
    }
    if (released >= target && released <= capTokens) {
      if (guardOvershoot && released > target * overshootFactor) {
        // 这个断点会把历史砍掉太多，退回上一个平衡断点，宁可这次未达目标。
        if (lastUnderCap >= 0) {
          return {
            startIdx: start,
            endIdx: lastUnderCap,
            released: lastUnderCapReleased,
            target,
            capTokens,
            reached: false,
            capped: false,
            overCap: false,
            overshoot: true,
            skippedReleased: released,
            clipped,
          };
        }
        // 没有更早的断点可退：只能裁这一个节点（节点粒度的下限），把超调标出来。
        if (!rich) return { startIdx: start, endIdx: i };
        return {
          startIdx: start,
          endIdx: i,
          released,
          target,
          capTokens,
          reached: true,
          capped: false,
          overCap: false,
          overshoot: true,
          skippedReleased: released,
          clipped,
        };
      }
      // 旧口径且调用方没要细节时，保持原来的两个键，老调用点不受影响。
      if (!rich) return { startIdx: start, endIdx: i };
      return { startIdx: start, endIdx: i, released, target, capTokens, reached: true, capped: false, overCap: false, overshoot: false, clipped };
    }
    if (released <= capTokens) {
      lastUnderCap = i;
      lastUnderCapReleased = released;
    }
    // 累计释放只增不减；越过上限后，后面的断点不可能再回到 cap 以内。
    if (released > capTokens) break;
  }

  if (opts.allowPartial !== true) return null;

  // 被上限截断：没有「≥ target 且 ≤ cap」的断点，取 ≤ cap 的最后一个平衡断点。
  if (lastUnderCap >= 0) {
    return {
      startIdx: start,
      endIdx: lastUnderCap,
      released: lastUnderCapReleased,
      target,
      capTokens,
      reached: false,
      capped: true,
      overCap: false,
      overshoot: false,
      clipped,
    };
  }

  // 单节点就超上限：节点粒度下没法再小，只裁第一个平衡断点并标记。
  if (firstBalanced >= 0) {
    return {
      startIdx: start,
      endIdx: firstBalanced,
      released: firstBalancedReleased,
      target,
      capTokens,
      reached: false,
      capped: false,
      overCap: true,
      overshoot: false,
      clipped,
    };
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
const AUTO_STATUS_LIMIT = 50;

function noteAutoTrimStatus(sessionId, patch) {
  autoTrimStatus.set(sessionId, { at: Date.now(), ...patch });
  // 只留最近 50 个会话，免得一个 Map 无限长（2026-12-09 补）。
  if (autoTrimStatus.size > AUTO_STATUS_LIMIT) {
    const oldest = [...autoTrimStatus.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [id] of oldest.slice(0, autoTrimStatus.size - AUTO_STATUS_LIMIT)) autoTrimStatus.delete(id);
  }
}

/**
 * 选点是在估算口径里做的（items[].tokens），报告要给真实口径的数字：
 * 裁完把 plan 里的量按 scale 换算回去，状态行、日志、context_inspect 才和压力变化对得上。
 */
function rescalePlan(plan, scale) {
  if (!plan || !Number.isFinite(scale) || scale <= 0 || scale === 1) return plan;
  const toReal = (value) => (Number.isFinite(value) ? Math.round(value * scale) : value);
  return {
    ...plan,
    released: toReal(plan.released),
    target: toReal(plan.target),
    capTokens: toReal(plan.capTokens),
    ...(Number.isFinite(plan.skippedReleased) ? { skippedReleased: toReal(plan.skippedReleased) } : {}),
  };
}

/**
 * 提醒状态落盘（0.2.23）。
 *
 * 内存里那张表记「这条压力带从哪一条开始、上次提醒在哪」，重启就没了。
 * 12-26 23:36 重启后立刻提醒一次（她 23:21 刚写完备忘），就是这个原因。
 * 落到 shadow 根目录下的 `remind-state.json`，一个会话一条，坏了也不影响裁剪。
 */
export function hydrateRemindState(file, map) {
  if (!file) return;
  try {
    if (!fs.existsSync(file)) return;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [id, value] of Object.entries(data ?? {})) {
      if (!map.has(id) && value && typeof value === 'object') map.set(id, value);
    }
  } catch (error) {
    trace({ ev: 'remind-state-error', op: 'load', error: String(error?.message ?? error) });
  }
}

export function flushRemindState(file, map) {
  if (!file) return;
  try {
    const data = {};
    for (const [id, value] of map) data[id] = value;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data), 'utf8');
  } catch (error) {
    trace({ ev: 'remind-state-error', op: 'save', error: String(error?.message ?? error) });
  }
}

/**
 * 阈值提醒：压力进到 [remindAt, threshold) 这一段时，往会话里发一条提醒，
 * 让正在跑的自己先做「保存自己」（写备忘录/整理语气/补自述），再去撞自动裁剪。
 *
 * 为什么放在插件里：外部脚本（上下文哨兵）得靠人记得跑，或者靠定时任务，
 * 而这里每轮 turn/end 都拿得到同一个 pressure，到线就发，不依赖任何外部动作。
 *
 * 不提醒的三种情况：低于 remindAt（还宽裕）、已到 threshold（该裁了）、
 * 冷却期内（默认 30 分钟，防同一条线上反复喊）。
 */
export function maybeRemind(ctx, session, settings, reminders, options = {}) {
  const remindAt = settings.remindAt;
  if (!Number.isFinite(remindAt) || remindAt <= 0) return null;
  if (!session || typeof session.append !== 'function' || typeof session.id !== 'string') return null;

  const pressure = sessionPressure(ctx, session);
  if (pressure === null) {
    trace({ ev: 'remind-skip', why: 'no-pressure' });
    return null;
  }
  if (pressure.ratio < remindAt) {
    // 压力回落到线下了（多半是刚裁过），下次过线重新提醒。
    reminders.delete(session.id);
    trace({ ev: 'remind-skip', why: 'below', ratio: Number(pressure.ratio.toFixed(4)), remindAt });
    return null;
  }
  if (Number.isFinite(settings.threshold) && pressure.ratio >= settings.threshold) {
    trace({ ev: 'remind-skip', why: 'past-threshold', ratio: Number(pressure.ratio.toFixed(4)) });
    return null;
  }

  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : [];
  const lastSeq = nodes[nodes.length - 1];

  // 0.2.22：冷却表里除了时间，还记两样：
  //   entrySeq —— 这条压力带是从哪一条开始的（第一次过线时的窗口末尾）；
  //   seq      —— 上次提醒时窗口到哪一条。
  // 只看时间会一直催：压力卡在 62% 不降，半小时一条，看着像每轮都在提醒。
  let entry = reminders.get(session.id) ?? null;
  if (entry !== null && typeof entry === 'number') entry = { at: entry, seq: null, entrySeq: null };
  if (entry === null) {
    // 第一次进这条带：记下起点，后面认备忘就以它为基线。
    entry = { at: 0, seq: null, entrySeq: Number.isFinite(lastSeq) ? lastSeq : null };
    reminders.set(session.id, entry);
  }
  const lastAt = entry.at ?? 0;
  const lastRemindSeq = Number.isFinite(entry.seq) ? entry.seq : null;
  const bandEntrySeq = Number.isFinite(entry.entrySeq) ? entry.entrySeq : null;
  if (Date.now() - lastAt < settings.remindCooldownMs) {
    trace({ ev: 'remind-skip', why: 'cooldown' });
    return null;
  }

  // 0.2.22（C 方案）：她在这条带里写过【留存备忘】，就不再催。
  // 基线是「这条压力带开始的那一条」，不是「上次提醒」——12-27 凌晨 03:02 那次多催，
  // 就是因为 23:36 重启后发了一条提醒、把她 23:21 刚写的备忘反衬成「提醒之前的旧账」。
  // 第一次进带照常提醒；压力回落到线以下（那条记录被删）后重新算。
  const memoBaseline = bandEntrySeq ?? lastRemindSeq;
  if (settings.memoGuard !== false && memoBaseline !== null && Number.isFinite(lastSeq) && lastSeq > memoBaseline) {
    try {
      const inventory = buildInventory(session, ctx.tokenMeter);
      const memo = findMemo(inventory, settings.memoMarker, { minChars: settings.memoMinChars });
      const memoSeq = memo ? (inventory.items[memo.position]?.seq ?? null) : null;
      if (memoSeq !== null && memoSeq > memoBaseline) {
        trace({ ev: 'remind-skip', why: 'memo-done', memoSeq, baseline: memoBaseline, turn: memo.turn ?? null, chars: memo.chars });
        return null;
      }
    } catch (error) {
      // 认不出也算提醒过：别因为一次读窗口失败把提醒吞掉。
      trace({ ev: 'remind-memo-error', error: String(error?.message ?? error) });
    }
  }
  const lastEvent = lastSeq === undefined ? null : session.eventAt(lastSeq);
  if (lastEvent?.data?.source?.kind === SOURCE_KIND && lastEvent?.data?.source?.reminder === true) return null;

  const percent = (pressure.ratio * 100).toFixed(1);
  const thresholdPercent = Number.isFinite(settings.threshold) ? (settings.threshold * 100).toFixed(0) : '70';
  const body = settings.remindText
    .replace(/\{\{percent\}\}/g, percent)
    .replace(/\{\{threshold\}\}/g, thresholdPercent);
  const text = [
    `[上下文提醒 · ${percent}%]`,
    body,
    '',
    '这不是新的用户指令，是插件按阈值自动提醒；做完照常往下走。',
    // 0.2.22：提醒这条路径以前没有语言约束，12-26 实测她收到提醒后第一句是英文思考。
    ...(settings.languageAnchor ? [settings.languageAnchor] : []),
  ].join('\n');

  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND, reminder: true },
  };
  // 投递方式（0.2.12）：优先用 sessionController.prompt 当成「一条真的用户消息」推到会话里，
  // 她自己就会开一轮来做这五件事，不用等到下一轮才读到——这是 bili-whale 那条路
  // （scheduler 里 `controller.prompt({sessionId, mode:'queue', content:[…]}, signal)`）。
  // 只对根会话这么做：子会话（header.parentSession 有值）不替它开轮，退回 append。
  //
  // 0.2.15 两个真机坑（runtime.log 抓到的）：
  //   1) 宿主实现是 `prompt(request, signal)`，第一行就是 `signal.throwIfAborted()`，
  //      不传 signal 直接 TypeError。这里给一个自己拿着的 AbortController.signal（不会 abort）。
  //   2) `SessionPromptRequest` 要 `requestId`，不传的话队列里那条没有身份。
  //   3) prompt 被拒时不能算「提醒发过了」：删掉冷却，立刻退回 append，别让她这一轮空着。
  const controller = options?.controller ?? null;
  const isRootSession = !session.header?.parentSession;
  let viaPrompt = false;
  if (
    controller !== null &&
    typeof controller.prompt === 'function' &&
    isRootSession &&
    settings.remindAsPrompt !== false
  ) {
    try {
      const signal = new AbortController().signal;
      const pending = controller.prompt(
        {
          requestId: randomUUID(),
          sessionId: session.id,
          mode: 'queue',
          content: [{ type: 'text', text }],
        },
        signal,
      );
      viaPrompt = true;
      reminders.set(session.id, { at: Date.now(), seq: Number.isFinite(lastSeq) ? lastSeq : null, entrySeq: bandEntrySeq ?? (Number.isFinite(lastSeq) ? lastSeq : null) });
      try {
        if (pending && typeof pending.catch === 'function') {
          pending.catch((error) => {
            trace({ ev: 'remind-prompt-error', error: String(error?.message ?? error) });
            // prompt 没成 → 退回 append，至少下一轮她能看到。
            try {
              session.append('user/message', message, { surfaceOp: 'append' });
              trace({ ev: 'remind', via: 'append-fallback', ratio: Number(pressure.ratio.toFixed(4)), percent });
            } catch (appendError) {
              reminders.delete(session.id);
              trace({ ev: 'remind-error', error: String(appendError?.message ?? appendError) });
            }
          });
        }
      } catch {
        // 返回值不是 Promise 也无所谓。
      }
    } catch (error) {
      trace({ ev: 'remind-prompt-error', error: String(error?.message ?? error) });
    }
  }
  if (!viaPrompt) {
    try {
      session.append('user/message', message, { surfaceOp: 'append' });
    } catch (error) {
      ctx.logger?.warn?.(`[context-compactor] 阈值提醒发送失败：${error?.message ?? error}`);
      trace({ ev: 'remind-error', ratio: Number(pressure.ratio.toFixed(4)), error: String(error?.message ?? error) });
      return null;
    }
  }
  reminders.set(session.id, { at: Date.now(), seq: Number.isFinite(lastSeq) ? lastSeq : null, entrySeq: bandEntrySeq ?? (Number.isFinite(lastSeq) ? lastSeq : null) });
  ctx.logger?.info?.(`[context-compactor] 已发阈值提醒（${viaPrompt ? 'prompt' : 'append'}）：pressure ${percent}%（提醒线 ${(remindAt * 100).toFixed(1)}%，触发线 ${thresholdPercent}%）`);
  trace({ ev: 'remind', via: viaPrompt ? 'prompt' : 'append', ratio: Number(pressure.ratio.toFixed(4)), percent });
  return { ratio: pressure.ratio, percent, via: viaPrompt ? 'prompt' : 'append' };
}

/**
 * 折叠宿主的系统提醒（0.2.20）。
 *
 * DSH 每轮往会话里塞一条 `<system-reminder>` 用户消息（工作区说明、记忆提醒、
 * 当前日期之类），模板是英文。12-21 实测这个会话里攒了 116 条、176,837 个拉丁
 * 字母，占窗口约 17%，是英文体量最大的单一来源，也是「中文锚压不住英文」的一半原因。
 *
 * 做法：把「整条消息只有系统提醒、没有别的内容」的旧条目就地替换成一句存根。
 * 只动纯提醒，真人发的话一个字不碰；最近的 keepRecent 条原样留着（当轮的记忆
 * 提醒还有用）；每轮最多折 maxPerTurn 条，避免一次改太多。
 */
const REMINDER_FOLD_STUB = '[系统提醒已折叠｜原文在会话日志里]';
const FOLD_KEEP_RECENT_DEFAULT = 8;
const FOLD_MAX_PER_TURN_DEFAULT = 24;
const FOLD_MIN_RATIO_DEFAULT = 0.25;
/**
 * 0.2.21：攒够再折。折一条就改了提示词前缀，从那条往后全部要重新预填——
 * 2026-12-21 的实测账（step1 的 inputTokens）：147 轮 11.5 万、148 轮 3.9 万、
 * 149 轮 1.9 万、150 轮 1.5 万，全是折叠改前缀的钱。攒到 8 条一折，
 * 同样的活从「每轮付一次」变成「每八轮付一次」。
 */
const FOLD_BATCH_MIN_DEFAULT = 8;

/** 整条消息是否只有系统提醒：以它开头，剥掉全部 reminder 块后不剩内容。 */
function isPureSystemReminder(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('<system-reminder>')) return false;
  const rest = trimmed.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  // 至少 160 字符：太短的提醒不值一次 replace 事件，留着也不占地。
  return rest.length === 0 && trimmed.length >= 160;
}

export async function foldSystemReminders(ctx, session, settings = {}) {
  if (settings.foldReminders === false) return { folded: 0, skipped: 'off' };
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  if (nodes.length === 0) return { folded: 0, skipped: 'empty' };
  const keepRecent = Number.isInteger(settings.foldKeepRecent) ? settings.foldKeepRecent : FOLD_KEEP_RECENT_DEFAULT;
  const maxPerTurn = Number.isInteger(settings.foldMaxPerTurn) ? settings.foldMaxPerTurn : FOLD_MAX_PER_TURN_DEFAULT;
  const minRatio = Number.isFinite(settings.foldMinRatio) ? settings.foldMinRatio : FOLD_MIN_RATIO_DEFAULT;

  const pressure = sessionPressure(ctx, session);
  if (pressure !== null && pressure.ratio < minRatio) {
    return { folded: 0, skipped: 'below', ratio: Number(pressure.ratio.toFixed(4)) };
  }

  const limit = Math.max(0, nodes.length - keepRecent);
  const targets = [];
  for (let i = 0; i < limit && targets.length < maxPerTurn; i += 1) {
    const event = session.eventAt(nodes[i]);
    const message = eventMessage(event);
    if (!message || message.role !== 'user') continue;
    const text = messageText(message);
    if (!isPureSystemReminder(text)) continue;
    targets.push({ seq: nodes[i], chars: text.length });
  }
  if (targets.length === 0) return { folded: 0, skipped: 'none' };

  // 0.2.21：攒够 batchMin 才动手。不足就先留着——它们下一轮还在，攒满一起折，
  // 省掉的正是「每轮改一次前缀」的那笔首填钱。
  const batchMin = Number.isInteger(settings.foldBatchMin) && settings.foldBatchMin >= 0
    ? settings.foldBatchMin
    : FOLD_BATCH_MIN_DEFAULT;
  if (targets.length < batchMin) {
    return { folded: 0, skipped: 'batch', pending: targets.length, need: batchMin };
  }

  let folded = 0;
  let chars = 0;
  for (const target of targets) {
    try {
      session.append(
        'user/message',
        {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: REMINDER_FOLD_STUB }],
          source: { kind: SOURCE_KIND, foldedReminder: true },
        },
        {
          surfaceOp: { op: 'replace', startSeq: target.seq, endSeq: target.seq },
          sourceEventSeqs: [target.seq],
        },
      );
      folded += 1;
      chars += target.chars;
    } catch (error) {
      trace({ ev: 'fold-reminder-error', seq: target.seq, error: String(error?.message ?? error) });
      break;
    }
  }

  if (folded > 0) {
    try {
      await ctx.sessions?.flush?.(session);
    } catch {
      // flush 失败不影响已经替换掉的条目。
    }
    trace({
      ev: 'fold-reminder',
      folded,
      chars,
      kept: keepRecent,
      batchMin,
      ratio: pressure === null ? null : Number(pressure.ratio.toFixed(4)),
    });
  }
  return { folded, chars };
}

export async function maybeAutoTrim(ctx, root, session, settings, cooldowns) {
  let pressure = sessionPressure(ctx, session);
  if (pressure === null) {
    noteAutoTrimStatus(session.id, { ok: false, reason: '读不到上下文窗口或压力，这一轮放弃' });
    ctx.logger?.warn?.('[context-compactor] 读不到 contextWindow/pressure，自动裁剪这一轮无法判断，跳过');
    return null;
  }
  if (pressure.ratio < settings.threshold) return null;
  trace({ ev: 'auto-trim-candidate', ratio: Number(pressure.ratio.toFixed(4)), threshold: settings.threshold });

  const lastAt = cooldowns.get(session.id) ?? 0;
  if (Date.now() - lastAt < AUTO_COOLDOWN_MS) {
    // 冷却不是失败：上次刚裁过，状态里那条「成功」留着别覆盖，
    // 否则 context_inspect 会显示成「没动」，看着像出事了。
    return null;
  }

  let inventory = buildInventory(session, ctx.tokenMeter);
  const callsIndex = toolCallsOf(session);
  let protectedSeqs = protectedNodeSeqs(session, inventory, settings, callsIndex);
  const itemSumBefore = inventory.items.reduce(
    (sum, item) => sum + (Number.isFinite(item.tokens) && item.tokens > 0 ? item.tokens : 0),
    0,
  );
  // 真实口径 / 估算口径的比值：小切释放的是估算 token，换算回真实压力才不虚报。
  const realScale = pressure.totalTokens > 0 && itemSumBefore > 0 ? pressure.totalTokens / itemSumBefore : 1;

  const noisePhase = await autoTrimNoisePhase(
    ctx, root, session, settings, cooldowns, pressure, inventory, protectedSeqs, callsIndex, realScale,
  );
  if (noisePhase.early) return noisePhase.early;
  inventory = noisePhase.inventory;
  protectedSeqs = noisePhase.protectedSeqs;
  pressure = noisePhase.pressure;
  const { noiseApplied, noiseReleasedReal } = noisePhase;

  const planned = planAutoTrimFor(
    ctx, session, inventory, settings, pressure, noiseApplied, noiseReleasedReal,
  );
  const { plan: planAfterProtected, memo, memoPos, memoCarry, capRatio, capTokens, scale, wantTokens } = planned;
  let plan = planAfterProtected;

  if (plan === null) {
    const keepText = settings.keepHead > 0 ? `（要求保留开头 ${settings.keepHead} 条）` : '';
    const memoText = memo && memoPos !== null ? `（不越过 #${memo.index} 的备忘录）` : '';
    const want = wantTokens === null ? `${Math.round(AUTO_RELEASE_RATIO * 100)}%` : `${formatInt(Math.round(wantTokens))} tokens`;
    const noiseNote = noiseApplied > 0 ? `；已先规则小切 ${noiseApplied} 条（约 ${formatInt(noiseReleasedReal)} tokens）` : '';
    const reason = `超线但找不到配对平衡、能释放 ${want} 的安全断点${keepText}${memoText}${noiseNote}`;
    noteAutoTrimStatus(session.id, { ok: false, reason, ratio: pressure.ratio });
    ctx.logger?.warn?.(`[context-compactor] pressure ${(pressure.ratio * 100).toFixed(1)}% over threshold, ${reason}`);
    return null;
  }

  // 0.2.26：计划撞上受保护节点（她的记忆/最近几轮/今天）就把终点往前收，
  // 收不回来这一轮就不裁——护住她那部分比这一次压到 20% 重要。
  if (protectedSeqs.size > 0) {
    const clipped = clipPlanAgainstProtected(inventory, plan, protectedSeqs);
    if (clipped.blocked === 'protected') {
      const noiseNote = noiseApplied > 0 ? `；已先规则小切 ${noiseApplied} 条（约 ${formatInt(noiseReleasedReal)} tokens）` : '';
      const reason = `裁剪区间的边界卡在受保护节点（记忆文件的读回 / 开头几条 / 替身消息）上，没动${noiseNote}`;
      noteAutoTrimStatus(session.id, { ok: false, reason, ratio: pressure.ratio });
      trace({ ev: 'trim-blocked-protected', startIdx: plan.startIdx, endIdx: plan.endIdx });
      ctx.logger?.warn?.(`[context-compactor] ${reason}`);
      return null;
    }
    if (clipped.clippedByProtected) {
      trace({
        ev: 'trim-protected-clip',
        from: plan.endIdx,
        to: clipped.endIdx,
        savedNodes: plan.endIdx - clipped.endIdx,
        releasedEst: Math.round(clipped.released),
      });
      plan = clipped;
      // 前收之后没裁过她那份备忘录，就不该再把原文搬进替身消息（否则窗口里两份）。
      if (memoCarry && memoPos !== null && plan.endIdx < memoPos) memoCarry = null;
    }
  }

  // 严格不超上限的选项：overCap 时直接不动，把原因留给 context_inspect。
  // 代价是高密度会话可能永远不裁，最后撞 CONTEXT_WINDOW_EXCEEDED；默认仍是 trim。
  if (plan.overCap === true && settings.overCapPolicy === 'skip') {
    const basis = Number.isFinite(plan.capTokens) ? plan.capTokens : capTokens;
    const reason = `超出上限且策略为 skip：最小可裁片段 ${formatInt(Math.round(plan.released))} > 上限 ${formatInt(Math.round(basis))}，未裁`;
    noteAutoTrimStatus(session.id, { ok: false, reason, ratio: pressure.ratio, overCap: true });
    ctx.logger?.warn?.(`[context-compactor] ${reason}`);
    cooldowns.set(session.id, Date.now());
    return null;
  }

  // 替身消息只写「已裁掉 N 条」会丢掉任务目标（被裁的 #2 往往就是最初那条需求），
  // 所以把开头一条用户消息的片段带上，给后来的自己留个线索。
  //
  // 2026-12-11 修：压缩摘要（checkpoint）也是 user 角色，会被当成「用户的第一句话」，
  // 于是替身消息写成「开头是「This is an automatically generated check」」——把摘要的
  // 开头又抄进上下文，每轮重复。这里把摘要/我们自己写的替身消息都排除掉。
  const isDigestOrPointer = (text) =>
    /^This is an automatically generated checkpoint/i.test(text) ||
    /^\[上下文裁剪\s*·/.test(text) ||
    /^\[上下文提醒\s*·/.test(text) ||
    /^\[退化守望\s*·/.test(text) ||
    /^\)*\(Context trimmed/i.test(text);
  const firstUser = inventory.items.find(
    (item) =>
      item.index >= 2 &&
      item.role === 'user' &&
      item.preview &&
      !item.isReplacement &&
      !isDigestOrPointer(item.preview),
  );
  const opener = firstUser ? `；开头是「${firstUser.preview.slice(0, 40)}」` : '';
  const memoNote = memo
    ? memoCarry
      ? `；她自己写的备忘录（第 ${memo.turn} 轮，${formatInt(memo.chars)} 字）整段搬进替身消息`
      : `；她自己写的备忘录（第 ${memo.turn} 轮）原样留在窗口里`
    : '';
  const intent = `自动：压力 ${(pressure.ratio * 100).toFixed(1)}%${opener}${memoNote}`;
  const result = await performTrim(ctx, root, session, inventory, plan.startIdx, plan.endIdx, {
    intent,
    reason: 'auto trim: pressure over threshold',
    digest: settings.digest !== false,
    summarize: settings.summary !== false,
    summaryTimeoutMs: settings.summaryTimeoutMs,
    summaryProvider: settings.summaryProvider,
    summaryModel: settings.summaryModel,
    summaryStyle: settings.summaryStyle,
    summaryPrompt: settings.summaryPrompt,
    languageHint: settings.languageHint,
    languageAnchor: settings.languageAnchor,
    tailAnchor: settings.tailAnchor,
    summaryTail: settings.summaryTail,
    memo: memoCarry,
    retention: settings.retention ?? RETENTION_DEFAULT,
  });
  cooldowns.set(session.id, Date.now());

  // performTrim 报的释放量是估算口径（shadow 里存的也是这个），状态行按真实口径说。
  const removedReal = Math.round(result.removedTokens * scale);
  // 状态里写清三件事：裁了多少、压力从多少降到多少、有没有达目标。
  const afterRatio = pressure.contextWindow > 0 ? result.afterTokens / pressure.contextWindow : null;
  const moveText =
    afterRatio === null
      ? ''
      : `，压力 ${(pressure.ratio * 100).toFixed(1)}% → ${(afterRatio * 100).toFixed(1)}%`;
  const capBasis = Number.isFinite(plan.capTokens) ? plan.capTokens : capTokens;
  let outcomeText = '';
  if (plan.reached === false) {
    if (plan.overshoot === true) {
      outcomeText = `（防超调：下一个断点要释放 ${formatInt(Math.round(plan.skippedReleased ?? 0))}，超过目标 ${formatInt(Math.round(plan.target))} 的 ${AUTO_OVERSHOOT_FACTOR} 倍，退回上一个断点只释放 ${formatInt(Math.round(plan.released))}，未达目标）`;
    } else if (plan.overCap === true) {
      outcomeText = `（超出上限：最小可裁片段 ${formatInt(Math.round(plan.released))} > 上限 ${formatInt(Math.round(capBasis))}，节点粒度下无法再小）`;
    } else if (plan.capped === true) {
      outcomeText = `（未达目标：单次上限 ${Math.round(capRatio * 100)}% 只允许释放 ${formatInt(Math.round(plan.released))}，需要 ${formatInt(Math.round(plan.target))}）`;
    } else {
      outcomeText = `（未达目标：安全断点只够释放 ${formatInt(Math.round(plan.released))}，目标 ${formatInt(Math.round(plan.target))}）`;
    }
  } else if (plan.overshoot === true) {
    outcomeText = `（防超调：单个节点就要释放 ${formatInt(Math.round(plan.skippedReleased ?? plan.released))}，超过目标的 ${AUTO_OVERSHOOT_FACTOR} 倍，节点粒度下无法再小）`;
  }
  const summaryText = result.summarySource === 'model'
    ? `，摘要 模型 ${result.summaryMeta?.model ?? '?'} ${result.summaryMs}ms`
    : result.summaryMeta?.fallback
      ? `，摘要 规则兜底（${result.summaryMeta.fallback}）`
      : '';
  noteAutoTrimStatus(session.id, {
    ok: true,
    reached: plan.reached !== false,
    capped: plan.capped === true,
    overCap: plan.overCap === true,
    reason: `裁掉 ${result.count} 条，约 ${formatInt(removedReal)} tokens（估算口径 ${formatInt(result.removedTokens)}）${moveText}${outcomeText}${summaryText}`,
    ratio: pressure.ratio,
    target: plan.target,
    summarySource: result.summarySource,
    summaryMs: result.summaryMs,
  });
  ctx.logger?.info?.(`[context-compactor] auto trimmed ${result.count} items (~${formatInt(removedReal)} tokens real / ${formatInt(result.removedTokens)} est), pressure ${(pressure.ratio * 100).toFixed(1)}%, total ${result.beforeTokens} -> ${result.afterTokens}, summary ${result.summarySource}${result.summarySource === 'model' ? ` ${result.summaryMs}ms` : ''}${outcomeText}`);
  if (plan.reached === false) {
    ctx.logger?.warn?.(`[context-compactor] 未达目标/超上限：想要 ${Math.round(plan.target)} tokens，实际释放 ${Math.round(plan.released)}`);
  }
  // 0.2.24：成功也落一行轨迹。以前只有 candidate/plan，裁成了没有成功记录，
  // 19:58 那次到底落没落地只能靠翻会话日志和 shadow 时间戳反推。
  trace({
    ev: 'trim',
    count: result.count,
    releasedEst: Math.round(result.removedTokens),
    beforeTokens: result.beforeTokens,
    afterTokens: result.afterTokens,
    ratioBefore: Number(pressure.ratio.toFixed(4)),
    ratioAfter: pressure.contextWindow > 0 ? Number((result.afterTokens / pressure.contextWindow).toFixed(4)) : null,
    summarySource: result.summarySource,
    summaryMs: result.summaryMs,
    reached: plan.reached !== false,
    capped: plan.capped === true,
    overCap: plan.overCap === true,
    cutId: result.cutId,
    tailAnchor: result.tailAnchorSeq ?? null,
  });
  return result;
}

/**
 * 0.2.29 重构：从 maybeAutoTrim 里搬出来的「规则小切」阶段（零模型调用）。
 * 压回线下就返回 early（整轮不叫模型），压不回就带着切后的清单继续往下走。
 */
async function autoTrimNoisePhase(ctx, root, session, settings, cooldowns, pressure, inventory, protectedSeqs, callsIndex, realScale) {
  let noiseApplied = 0;
  let noiseReleasedReal = 0;
  // 0.2.26：先做规则小切（不调模型）。压回线下就整轮不叫模型；
  // 压不回也先把噪声切掉，模型摘要的输入更干净、改写量更小。
  // 只动工具输出，她的原话、正文、备忘、记忆文件的读回都不碰。
  //
  // 压回线下的判断用「估算」而不是再读一次 contextPressure：那个数来自上一次请求的
  // 投影快照（12-28 20:00 哨兵还显示 71.4%，真实已经 21%），刚切完读到的还是旧值。
  if (settings.noiseCut?.enabled !== false) {
    const noise = await applyNoiseCuts(ctx, root, session, inventory, settings, protectedSeqs);
    if (noise.applied > 0) {
      // 0.2.28：这两个数以前声明了没接，状态行永远看不到「先切了几条」。
      noiseApplied = noise.applied;
      noiseReleasedReal = noise.released * realScale;
      const estimatedTotal = Math.max(0, pressure.totalTokens - noise.released * realScale);
      const afterRatio = pressure.contextWindow > 0 ? estimatedTotal / pressure.contextWindow : null;
      inventory = buildInventory(session, ctx.tokenMeter);
      protectedSeqs = protectedNodeSeqs(session, inventory, settings, callsIndex);
      trace({
        ev: 'noise-cut-after',
        applied: noise.applied,
        releasedEst: Math.round(noise.released),
        realScale: Number(realScale.toFixed(3)),
        estimatedRatio: afterRatio === null ? null : Number(afterRatio.toFixed(4)),
      });
      if (afterRatio !== null && afterRatio < settings.threshold) {
        pressure = { totalTokens: estimatedTotal, contextWindow: pressure.contextWindow, ratio: afterRatio };
        const reason = `规则小切 ${noise.applied} 条，释放约 ${formatInt(Math.round(noise.released * realScale))} tokens，压力估算 ${(afterRatio * 100).toFixed(1)}%，未调用模型（小切会改提示词前缀，下一次请求要重新预填，所以只切省得多的）`;
        noteAutoTrimStatus(session.id, { ok: true, reason, ratio: afterRatio, summarySource: 'none' });
        ctx.logger?.info?.(`[context-compactor] ${reason}`);
        cooldowns.set(session.id, Date.now());
        trace({ ev: 'noise-cut-only', applied: noise.applied, releasedEst: Math.round(noise.released), ratio: Number(afterRatio.toFixed(4)) });
        return { early: {
          count: noise.applied,
          removedTokens: Math.round(noise.released * realScale),
          beforeTokens: Math.round(pressure.totalTokens + noise.released * realScale),
          afterTokens: Math.round(estimatedTotal),
          beforeNodes: inventory.items.length,
          afterNodes: inventory.items.length,
          cutId: noise.cutIds[0] ?? null,
          rangeText: '规则小切',
          intent: '自动：规则小切（噪声已切，压力估算回到线下，未调用模型）',
          summary: '',
          summarySource: 'none',
          summaryMeta: null,
          summaryMs: 0,
          tailAnchorSeq: null,
          pruned: { deleted: 0, freedBytes: 0 },
          flushError: null,
        }};
      }
    }
  }

  return { inventory, protectedSeqs, pressure, noiseApplied, noiseReleasedReal, early: null };
}

/**
 * 0.2.29 重构：从 maybeAutoTrim 搬出来的「选点」阶段。
 * 负责口径换算、备忘录窄/宽两次规划；给不出目标时 reached=false，仍返回可用断点。
 */
function planAutoTrimFor(ctx, session, inventory, settings, pressure, noiseApplied, noiseReleasedReal) {
  // 目标口径：要释放的量 = 当前压力 − 目标压力（contextWindow × target）。
  // 调用方没给 target（老调用点、手搓 settings）时退回旧的固定比例口径。
  const targetRatio = Number.isFinite(settings.target) ? settings.target : null;
  const capRatio = Number.isFinite(settings.releaseCap) ? settings.releaseCap : AUTO_RELEASE_CAP_DEFAULT;
  // 上限统一按窗口算：选点、状态行、日志都用这一个绝对值。
  const capTokens = capRatio * pressure.contextWindow;
  const wantTokens =
    targetRatio === null ? null : Math.max(0, pressure.totalTokens - targetRatio * pressure.contextWindow);

  // 口径换算（2026-12-15，0.2.5）：
  // pressure.totalTokens 是真实用量（input + cacheRead），而 planAutoTrim 累加的是
  // items[].tokens（tokenMeter 的节点估算价）。中文 + JSON 工具结果会被估得便宜，
  // 本机 12-15 那次实测低估约 1.9 倍：要释放 532k，1225 条整段只估出 374k，
  // 于是「永远凑不够目标」一路裁到底，历史全没，真实压力从 70.7% 掉到 6.7%。
  // 所以先按 scale 把目标/上限折算成估算口径再选断点，选完再换算回真实口径报状态。
  const itemSum = inventory.items.reduce(
    (sum, item) => sum + (Number.isFinite(item.tokens) && item.tokens > 0 ? item.tokens : 0),
    0,
  );
  const scale =
    pressure.totalTokens > 0 && itemSum > 0 && Number.isFinite(pressure.totalTokens)
      ? pressure.totalTokens / itemSum
      : 1;
  const wantEst = wantTokens === null ? null : wantTokens / scale;
  const capEst = Math.max(1, capTokens / scale);

  const planOnce = (stopAt) =>
    wantEst === null
      ? planAutoTrim(inventory, AUTO_RELEASE_RATIO, {
          keepHead: settings.keepHead,
          maxReleaseRatio: capRatio,
          capTokens: capEst,
          allowPartial: true,
          stopAt,
        })
      : planAutoTrim(inventory, 0, {
          keepHead: settings.keepHead,
          targetTokens: wantEst,
          maxReleaseRatio: capRatio,
          capTokens: capEst,
          allowPartial: true,
          stopAt,
        });

  // 她自己写的备忘录（0.2.9）：先只裁到它前面，让它原样留在窗口里；
  // 那样裁不够量时（它太靠前），才允许裁过它——但那段原文会整段搬进替身消息，
  // 窗口里看到的仍是她自己写的字，不是模型转述。
  const memo = settings.memoGuard
    ? findMemo(inventory, settings.memoMarker, { minChars: settings.memoMinChars })
    : null;
  if (settings.memoGuard) {
    // 认没认出她那份、认的是哪种写法，直接落轨迹：以后调宽窄不用猜。
    trace({
      ev: memo ? 'memo-found' : 'memo-missing',
      turn: memo?.turn ?? null,
      pos: memo?.position ?? null,
      chars: memo?.chars ?? null,
      head: memo?.head ?? null,
      loose: memo?.loose ?? null,
    });
  }
  const memoPos = memo && memo.position > settings.keepHead + 1 ? memo.position : null;
  let memoCarry = null;
  let planRaw;
  if (memoPos !== null && wantEst !== null) {
    const narrow = planOnce(memoPos);
    // 0.2.17：把两条规划的实际释放量写进轨迹，排「怎么只裁了 43%」时不用再解会话日志。
    const wide = narrow === null || narrow.released < Math.max(wantEst - 1, 1) ? planOnce(null) : null;
    trace({
      ev: 'auto-trim-plan',
      memoPos,
      memoTurn: memo?.turn ?? null,
      wantEst: Math.round(wantEst),
      narrowIdx: narrow?.endIdx ?? null,
      narrowReleased: Math.round(narrow?.released ?? 0),
      wideIdx: wide?.endIdx ?? null,
      wideReleased: Math.round(wide?.released ?? 0),
    });
    const enough = narrow !== null && narrow.released >= Math.max(wantEst * 0.5, 1);
    if (enough) {
      planRaw = narrow;
    } else {
      planRaw = planOnce(null);
      // 只有真裁过了她那段，才需要把原文搬过来；停在她前面就不必重复。
      if (planRaw !== null && planRaw.endIdx >= memoPos) memoCarry = memo;
    }
  } else {
    planRaw = planOnce(null);
  }
  const plan = rescalePlan(planRaw, scale);
  return { plan, memo, memoPos, memoCarry, capRatio, capTokens, scale, wantTokens };
}


// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

/**
 * 取会话控制器（有就当成「真的推一条用户消息」投递提醒）。
 *
 * 0.2.13：不再写进 inject——inject 是硬依赖，服务不在就整个插件不加载、工具全没；
 * 这里改成每轮懒取：优先 `ctx.get('sessionController')`（Cordis 的可选取服务写法，
 * bili-whale 也用它取 connection），取不到再退回属性访问，都没有就返回 null，
 * 提醒自动退回 append。复制一份代码没有意义：controller 是宿主进程里的活对象
 * （create/prompt 绑着宿主的会话表），拷不出状态，只能引用。
 */
function resolveSessionController(ctx) {
  try {
    if (typeof ctx?.get === 'function') {
      const viaGet = ctx.get('sessionController');
      if (viaGet && typeof viaGet.prompt === 'function') return viaGet;
    }
  } catch {
    // 没有这个服务就走下面。
  }
  try {
    const direct = ctx?.sessionController;
    if (direct && typeof direct.prompt === 'function') return direct;
  } catch {
    // 代理对未 inject 的键会抛，忽略。
  }
  return null;
}

export function apply(ctx, config = {}) {
  const root = shadowRoot(config);
  const retention = retentionSettings(config);
  const crossSessionAccess = crossSessionSettings(config);
  const autoTrim = {
    ...autoTrimSettings(config),
    retention,
    digest: config?.digest !== false,
  };
  // 是否接管官方自动压缩：显式配置优先；没写时跟随 autoTrimEnabled
  // （手动模式默认不接管，官方安全网保留）。这是唯一改变默认语义的地方。
  const takeover =
    config?.takeOverOfficialAuto === undefined
      ? autoTrim.enabled
      : config.takeOverOfficialAuto !== false;
  const autoCooldowns = new Map();
  const autoReminders = new Map();
  // 0.2.23：提醒状态落盘。重启会把内存里的「这条带从哪开始」清掉，
  // 12-26 23:36 重启后立刻又提醒一次、把 23:21 刚写的备忘反衬成旧账，就是因为它。
  const remindStateFile = path.join(root, 'remind-state.json');
  hydrateRemindState(remindStateFile, autoReminders);

  // 0) 运行时轨迹：先开文件，再记一条 apply，出问题时能看出「这次到底加载了哪份代码、什么配置」。
  //    单测会直接调 apply（假 session），那些调用别写进真机日志。
  const underTest = process.argv.some((arg) => typeof arg === 'string' && arg.endsWith('.test.mjs'));
  try {
    if (underTest) {
      tracePath = null;
    } else {
      const traceDir = path.join(os.homedir(), '.dsh', 'context-compactor');
      fs.mkdirSync(traceDir, { recursive: true });
      tracePath = path.join(traceDir, 'runtime.log');
      // 单文件超过 4MB 就轮转一份 .1，避免长年累月长成几十兆。
      try {
        if (fs.statSync(tracePath).size > 4 * 1024 * 1024) fs.renameSync(tracePath, `${tracePath}.1`);
      } catch {
        // 文件还不存在就不用轮转。
      }
    }
  } catch {
    tracePath = null;
  }
  let loadedVersion = null;
  try {
    loadedVersion = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? null;
  } catch {
    loadedVersion = null;
  }
  trace({
    ev: 'apply',
    version: loadedVersion,
    enabled: autoTrim.enabled,
    threshold: autoTrim.threshold,
    target: autoTrim.target,
    releaseCap: autoTrim.releaseCap,
    remindAt: autoTrim.remindAt,
    remindCooldownMs: autoTrim.remindCooldownMs,
    remindTextChars: typeof autoTrim.remindText === 'string' ? autoTrim.remindText.length : null,
    keepHead: autoTrim.keepHead,
    memoGuard: autoTrim.memoGuard,
    memoMarker: autoTrim.memoMarker,
    // 0.2.18 起：apply 行带这个字段就能确认「加载的是不是新代码」——
    // 只有版本号不够，版本号读的是 package.json，代码可能还是旧的。
    memoMinChars: autoTrim.memoMinChars,
    // 0.2.19 起：确认语言锚是不是新位置那版（有 languageAnchorChars 才是）。
    languageAnchorChars: typeof autoTrim.languageAnchor === 'string' ? autoTrim.languageAnchor.length : null,
    tailAnchor: autoTrim.tailAnchor !== false,
    // 0.2.20 起：折叠设置也写进 apply，重启后一眼确认跑的是这版。
    foldReminders: autoTrim.foldReminders,
    foldKeepRecent: autoTrim.foldKeepRecent,
    foldBatchMin: autoTrim.foldBatchMin,
    takeover,
    hasOn: typeof ctx.on === 'function',
  });

  // 会话控制器：提醒优先走 prompt（当成一条真的用户消息，她自己开一轮来做），
  // 取不到就退回 append。懒取，不写进 inject——服务不在时插件照样加载、工具照样在。
  // 注意：apply 那一刻控制器可能还没注册（实测 canPrompt:false，但轮末能取到），
  // 所以这里不再记 apply-controller，改成每轮 turn-end 记一次真实的可用性。

  // 1) 运行时关掉官方自动压缩：配置树解析后把 compaction-basic 的 config.auto 改成 false。
  //    幂等：同一棵树（WeakSet）或已经是 auto:false 的行不再改、不再记回执。
  const seenTrees = new WeakSet();
  const rewriteState = { rewrites: 0 };
  if (takeover && typeof ctx.on === 'function') {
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
        // 钩子里的 this 不是加载器条目，拿不到 entry 名时用这棵配置里第一个插件行的 id 顶替，
        // 至少能看出改的是谁；再不行才写 unknown-entry。
        const entryName = (() => {
          try {
            const raw = this?.entry?.options?.name;
            if (typeof raw === 'string' && raw.length > 0) return raw.slice(0, 120);
          } catch {
            // 读不到 entry 名不影响改写。
          }
          const first = rows.find((row) => typeof row?.id === 'string');
          return first ? `rows:${first.id.slice(0, 120)}` : 'unknown-entry';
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
  } else if (takeover) {
    ctx.logger?.warn?.('[context-compactor] ctx.on is unavailable; official auto compaction is not rewritten');
  } else {
    ctx.logger?.info?.('[context-compactor] 官方自动压缩：未接管（takeOverOfficialAuto=false 或手动模式）');
  }

  // 2) 加载顺序屏障：preset 行 inject 这个服务，等它出现后才解析自己的配置。
  provideGateService(ctx, rewriteState);

  // 3) 每轮收尾：先做退化守望（每轮都跑），再按压力提醒 / 裁剪。
  //    setImmediate 把 append 推迟到当前事件发布结束之后，避免 session 重入。
  const degradeGuard = degradationSettings(config);
  const degradeState = new Map();
  if ((autoTrim.enabled || degradeGuard.enabled) && typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || event.type !== 'turn/end') return;
      if (!session || typeof session.id !== 'string') return;
      try {
        const seen = sessionPressure(ctx, session);
        trace({
          ev: 'turn-end',
          seq: event.seq,
          ratio: seen === null ? null : Number(seen.ratio.toFixed(4)),
          totalTokens: seen?.totalTokens ?? null,
          window: seen?.contextWindow ?? null,
          canPrompt: typeof resolveSessionController(ctx)?.prompt === 'function',
        });
      } catch (error) {
        trace({ ev: 'turn-end', seq: event.seq, error: String(error?.message ?? error) });
      }
      // 0.2.27：退化守望每轮都跑，不吃自动裁剪的 15 分钟冷却——退化是这一轮的事。
      if (degradeGuard.enabled) {
        setImmediate(() => {
          watchDegradation(ctx, root, session, event, degradeGuard, autoTrim, degradeState).catch((error) => {
            ctx.logger?.warn?.(`[context-compactor] 退化守望失败：${error?.message ?? error}`);
            trace({ ev: 'degrade-error', error: String(error?.stack ?? error?.message ?? error) });
          });
        });
      }
      if (!autoTrim.enabled) return;
      if (Date.now() - (autoCooldowns.get(session.id) ?? 0) < AUTO_COOLDOWN_MS) return;
      // 提醒和裁剪都必须等这一轮 turn/end 发布结束：直接在回调里 append 会被
      // 「session append cannot reenter while another append is being published」挡掉
      // （2026-12-19 实测，0.2.6 起一直没发出去就是这个原因）。
      setImmediate(() => {
        // 0.2.20：先把旧的英文系统提醒折成一句存根（只动纯提醒），再判压力和提醒；
        // 折完压力会降一点，可能整轮就不用裁了。
        foldSystemReminders(ctx, session, autoTrim)
          .catch((error) => {
            trace({ ev: 'fold-reminder-error', error: String(error?.stack ?? error?.message ?? error) });
          })
          .finally(() => {
            try {
              maybeRemind(ctx, session, autoTrim, autoReminders, { controller: resolveSessionController(ctx) });
            } catch (error) {
              ctx.logger?.warn?.(`[context-compactor] 阈值提醒失败：${error?.message ?? error}`);
              trace({ ev: 'remind-throw', error: String(error?.stack ?? error?.message ?? error) });
            } finally {
              flushRemindState(remindStateFile, autoReminders);
            }
            maybeAutoTrim(ctx, root, session, autoTrim, autoCooldowns).catch((error) => {
              ctx.logger?.warn?.(`[context-compactor] auto trim failed: ${error?.message ?? error}`);
              trace({ ev: 'trim-error', error: String(error?.message ?? error) });
            });
          });
      });
    });
  }

  const tools = buildTools(ctx, root, {
    retention,
    digest: autoTrim.digest,
    summarize: autoTrim.summary,
    summaryTimeoutMs: autoTrim.summaryTimeoutMs,
    summaryProvider: autoTrim.summaryProvider,
    summaryModel: autoTrim.summaryModel,
    summaryStyle: autoTrim.summaryStyle,
    summaryPrompt: autoTrim.summaryPrompt,
    languageHint: autoTrim.languageHint,
    languageAnchor: autoTrim.languageAnchor,
    summaryTail: autoTrim.summaryTail,
    crossSessionAccess,
    memoGuard: autoTrim.memoGuard,
    memoMarker: autoTrim.memoMarker,
    memoMinChars: autoTrim.memoMinChars,
  });
  // 0.2.28：一个工具注册失败不再连累另外两个——各自兜住、各记一条轨迹。
  for (const tool of tools) {
    try {
      ctx.tools.register(tool);
    } catch (error) {
      trace({ ev: 'tool-register-fail', name: tool?.name ?? null, error: String(error?.message ?? error) });
      ctx.logger?.warn?.(`[context-compactor] 工具 ${tool?.name ?? '?'} 注册失败：${error?.message ?? error}`);
    }
  }
  try {
    const clampText = autoTrim.targetClamped
      ? `（原 ${(autoTrim.targetClampFrom * 100).toFixed(1)}% 高于触发线 ${(autoTrim.threshold * 100).toFixed(1)}%，已夹取）`
      : '';
    ctx.logger?.info?.(`context-compactor: 已注册 ${tools.map((tool) => tool.name).join(', ')}；shadow 目录 ${root}；官方自动压缩 ${takeover ? '已接管' : '未接管'}；自动裁剪 ${autoTrim.enabled ? `阈值 ${(autoTrim.threshold * 100).toFixed(1)}% → 目标 ${(autoTrim.target * 100).toFixed(1)}%${clampText}（单次上限 ${(autoTrim.releaseCap * 100).toFixed(1)}%，overCap ${autoTrim.overCapPolicy}；摘要 ${autoTrim.summary ? `模型（${autoTrim.summaryProvider && autoTrim.summaryModel ? `${autoTrim.summaryProvider}/${autoTrim.summaryModel}` : '跟随会话路由/便宜型号'}，超时 ${Math.round(autoTrim.summaryTimeoutMs / 1000)}s）` : '仅规则'}）` : '关闭'}；跨会话 ${crossSessionAccess}；保留 ${retention.maxPerSession > 0 ? `每会话 ${retention.maxPerSession} 份` : '份数不限'} / ${retention.maxAgeDays > 0 ? `${retention.maxAgeDays} 天` : '天数不限'} / ${retention.maxTotalBytes > 0 ? `${Math.round(retention.maxTotalBytes / 1024 / 1024)}MB` : '总量不限'}`);
    ctx.logger?.info?.(`context-compactor: 阈值提醒 ${autoTrim.remindAt > 0 ? `${(autoTrim.remindAt * 100).toFixed(1)}%（冷却 ${Math.round(autoTrim.remindCooldownMs / 60000)} 分钟）` : '关闭'}`);
  ctx.logger?.info?.(`context-compactor: 规则小切（噪声卸载）${autoTrim.noiseCut?.enabled !== false ? `开启（≥${autoTrim.noiseCut.minChars} 字的大输出 / 重复读取 / 失败调用；保护最近 ${autoTrim.noiseCut.protectTurns} 轮与记忆文件；每轮最多 ${autoTrim.noiseCut.maxPerRound} 条）` : '关闭'}`);
  } catch {
    // 日志失败不影响工具注册。
  }
}
