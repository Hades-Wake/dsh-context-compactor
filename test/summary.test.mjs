import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeWithModel } from '../index.js';

/** 最小 llm 服务替身：listProviders 给出一个便宜型号，stream 由用例决定吐什么。 */
function mockCtx(stream) {
  const calls = [];
  const llm = {
    listProviders: () => [{ id: 'deepseek-account', models: [{ id: 'deepseek-flash' }] }],
    stream: (options) => {
      calls.push(options);
      return stream(options, calls.length);
    },
  };
  return { ctx: { get: (key) => (key === 'llm' ? llm : undefined) }, calls };
}

async function* chunks(list) {
  for (const chunk of list) yield chunk;
}

const session = { id: 'session-test' };

test('模型摘要：空输出不再抛 ReferenceError，原因里带 finish', async () => {
  const { ctx } = mockCtx(() => chunks([
    { type: 'finish', reason: { kind: 'stop' } },
  ]));
  const result = await summarizeWithModel(ctx, session, '一段被裁掉的对话', {});
  assert.equal(result.ok, false);
  assert.match(result.reason, /模型返回空摘要/);
  assert.doesNotMatch(result.reason, /finish is not defined/);
  assert.match(result.reason, /stop/);
});

test('模型摘要：只有思考没有正文时，原因里写清思考字数', async () => {
  const { ctx } = mockCtx(() => chunks([
    { type: 'reasoning-delta', text: '想了一堆' },
    { type: 'reasoning-delta', text: '但没写正文' },
    { type: 'finish', reason: { kind: 'max_tokens' } },
  ]));
  const result = await summarizeWithModel(ctx, session, '一段被裁掉的对话', {});
  assert.equal(result.ok, false);
  assert.match(result.reason, /max_tokens/);
  assert.match(result.reason, /思考 9 字/);
});

test('模型摘要：默认带 reasoningEffort=off，正常出正文', async () => {
  const { ctx, calls } = mockCtx(() => chunks([
    { type: 'text-delta', text: '她当时在说 B 站客服' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]));
  const result = await summarizeWithModel(ctx, session, '一段被裁掉的对话', {});
  assert.equal(result.ok, true);
  assert.equal(result.text, '她当时在说 B 站客服');
  assert.equal(calls[0].reasoningEffort, 'off');
});

test('模型摘要：provider 不认 off 时去掉参数重试一次', async () => {
  const { ctx, calls } = mockCtx((options, nth) => {
    if (nth === 1) {
      return (async function* () {
        throw new Error('UNSUPPORTED_REASONING_EFFORT: model does not support reasoning effort "off"');
      })();
    }
    return chunks([
      { type: 'text-delta', text: '重试之后有正文了' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]);
  });
  const result = await summarizeWithModel(ctx, session, '一段被裁掉的对话', {});
  assert.equal(result.ok, true);
  assert.equal(result.text, '重试之后有正文了');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].reasoningEffort, 'off');
  assert.equal('reasoningEffort' in calls[1], false);
});

test('模型摘要：适配器只发 block-end（不发 delta）时，用完整块拼正文', async () => {
  const { ctx } = mockCtx(() => chunks([
    { type: 'block-end', index: 1, block: { type: 'text', text: '第二段' } },
    { type: 'block-end', index: 0, block: { type: 'text', text: '第一段' } },
    { type: 'block-end', index: 2, block: { type: 'reasoning', text: '内部思考' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]));
  const result = await summarizeWithModel(ctx, session, '一段被裁掉的对话', {});
  assert.equal(result.ok, true);
  // 按块序号还原顺序，思考块不混进正文。
  assert.equal(result.text, '第一段第二段');
});

test('模型摘要：usage 透传到结果里，供日志记 token', async () => {
  const { ctx } = mockCtx(() => chunks([
    { type: 'text-delta', text: '有正文' },
    { type: 'usage', usage: { inputTokens: 1200, outputTokens: 88 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]));
  const result = await summarizeWithModel(ctx, session, '一段被裁掉的对话', {});
  assert.equal(result.ok, true);
  assert.deepEqual(result.usage, { inputTokens: 1200, outputTokens: 88 });
});

test('模型摘要：finish.error 带出失败原因，不当成空摘要', async () => {
  const { ctx } = mockCtx(() => chunks([
    { type: 'finish', reason: { kind: 'error', failure: { message: 'upstream 529 overloaded' } } },
  ]));
  const result = await summarizeWithModel(ctx, session, '一段被裁掉的对话', {});
  assert.equal(result.ok, false);
  assert.match(result.reason, /upstream 529 overloaded/);
});

test('模型摘要：迟迟不返回时按配置超时，不拖着裁剪', async () => {
  const { ctx } = mockCtx(() => (async function* () {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    yield { type: 'text-delta', text: '来晚了' };
  })());
  const result = await summarizeWithModel(ctx, session, '一段被裁掉的对话', { timeoutMs: 80 });
  assert.equal(result.ok, false);
  assert.match(result.reason, /超时/);
  assert.ok(result.ms < 2_000, `应该很快返回，实际 ${result.ms}ms`);
});

test('模型摘要：max-tokens 但已有正文时保留正文（截断也照用）', async () => {
  const { ctx } = mockCtx(() => chunks([
    { type: 'text-delta', text: '写到一半的交接条' },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ]));
  const result = await summarizeWithModel(ctx, session, '一段被裁掉的对话', {});
  assert.equal(result.ok, true);
  assert.equal(result.text, '写到一半的交接条');
});
