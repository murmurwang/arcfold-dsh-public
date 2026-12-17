import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatGPTPlanAdapter, chatGPTPlanProvider } from '../src/desktop/chatgpt-plan-adapter.mjs';
import { inductionPrompt } from '../src/tree/induction-prompt.mjs';

const model = 'gpt-6.3-astra';
const frame = event => Buffer.from('data: ' + JSON.stringify(event) + '\n\n');
async function run(t, steps, { role = 'consolidation', prompt = inductionPrompt, expected } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  t.mock.method(performance, 'now', () => Date.now());
  t.mock.method(AbortSignal, 'timeout', ms => {
    const timeout = new AbortController();
    setTimeout(() => timeout.abort(new DOMException('elapsed', 'TimeoutError')), ms);
    return timeout.signal;
  });
  const caller = new AbortController();
  let sends = 0;
  const adapter = new ChatGPTPlanAdapter({
    assertRequest: () => role,
    session: { request: (_a, _m, send, signal) => send('test', signal) },
    fetcher: async (_, { signal }) => {
      sends++;
      const response = { id: 'resp_test', model };
      async function* body() {
        yield frame({ type: 'response.created', response });
        let text = '';
        for (const [delay, token] of steps) {
          t.mock.timers.tick(delay);
          if (token === 'cancel') caller.abort();
          signal.throwIfAborted();
          if (token === null) yield Buffer.from(': heartbeat\n\n');
          else {
            text += token;
            yield frame({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: token });
          }
        }
        yield frame({ type: 'response.completed', response: { ...response, status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
          usage: { input_tokens: 6, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2,
            output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 8 } } });
      }
      return { ok: true, headers: new Headers(), body: body() };
    },
  });
  const chunks = [];
  const consume = async () => {
    for await (const chunk of adapter.stream({ provider: chatGPTPlanProvider('test'), model,
      signal: caller.signal, messages: [{ role: 'system', content: [{type:'text', text:prompt}] },
      { role: 'user', content: [{ type: 'text', text: 'synthetic' }] }] })) chunks.push(chunk.type);
  };
  if (expected) {
    await assert.rejects(consume, { code: expected });
    assert.ok(!chunks.includes('finish') && !chunks.includes('block-end'));
  } else {
    await consume();
    assert.equal(chunks.at(-1), 'finish');
  }
  assert.equal(sends, 1);
}
const timeout = 'CHATGPT_RESPONSE_TIMEOUT';
test('induction can finish past five minutes with continuing text', t =>
  run(t, [[270000,'a'],[40000,'b'],[50000,'c']]));
test('early text retains the original five minutes', t => run(t, [[1,'a'],[299990,'b']]));
test('comments and empty deltas cannot extend the initial deadline', t =>
  run(t, [[299900,null],[50,''],[51,'x']], {expected:timeout}));
test('silence after progress ends the extension after one minute', t =>
  run(t, [[280000,'a'],[30000,null],[30001,'b']], {expected:timeout}));
test('continuous progress has a hard ten minute limit', t =>
  run(t, Array.from({length:13}, () => [49000,'a']), {expected:timeout}));
test('caller cancellation wins while receiving extended output', t =>
  run(t, [[275000,'a'],[40000,'cancel']], {expected:'CHATGPT_STREAM_INTERRUPTED'}));
for (const role of ['main','learning','history-compression','consolidation'])
  test(role+' outside induction retains the total deadline', t =>
    run(t, [[270000,'a'],[40000,'b']], {role, prompt:'ordinary', expected:timeout}));
