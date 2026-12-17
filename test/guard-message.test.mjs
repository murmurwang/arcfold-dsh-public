import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatGPTPlanAdapter } from '../src/desktop/chatgpt-plan-adapter.mjs';
for (const stale of [true, false])
  test('no dispatch, localized message, stale=' + stale, async () => {
    let count = 0;
    const adapter = new ChatGPTPlanAdapter({
      session: { request: (_a, _m, send) => send('synthetic', AbortSignal.timeout(5000)) },
      assertRequest() {
        throw Object.assign(
          new Error(stale ? '目标背景在发送前又有更新，本轮未发送。请点继续以重新准备。' : 'internal value'),
          { code: 'MAIN_INPUT_GUARD' },
        );
      },
      fetcher() {
        count++;
      },
    });
    await assert.rejects(
      async () => {
        for await (const e of adapter.stream({
          provider: 'chatgpt-plan-test',
          model: 'gpt-6.3-astra',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'synthetic' }] }],
        }))
          assert.fail(e.type);
      },
      (e) =>
        e.code === 'CHATGPT_LOCAL_REQUEST_REJECTED' &&
        e.message.includes(stale ? '使用最新背景' : '请确认当前目标') &&
        !e.message.includes('internal value'),
    );
    assert.equal(count, 0);
  });
