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
