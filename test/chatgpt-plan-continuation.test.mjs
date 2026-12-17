import test from 'node:test';
import assert from 'node:assert/strict';
import { planContinuation } from '../src/desktop/chatgpt-plan-continuation.mjs';

const url = 'https://api.openai.com/v1/responses';
const first = { role: 'user', content: 'a'.repeat(17000) };
const reply = { role: 'assistant', content: 'one' };
const next = { role: 'user', content: 'again' };
const options = (input, account = 'test', session = 'one') => ({
  method: 'POST', headers: { Authorization: account, 'session-id': session },
  signal: AbortSignal.timeout(5000), body: JSON.stringify({ input, model: 'gpt-6.3-astra', store: false, stream: true }),
});
function fixture(t, mode) {
  const sent = [], full = [];
  function open() {
    const socket = { readyState: 1, close() { this.readyState = 3; },
      send(frame) {
        sent.push(JSON.parse(frame));
        queueMicrotask(() => {
          if (mode === 'reset') return this.onclose();
          this.onmessage({ data: JSON.stringify({ type: 'response.completed', response: { id: 'r1' } }) });
        });
      } };
    queueMicrotask(() => mode === 'upgrade' ? socket.onerror() : socket.onopen());
    return socket;
  }
  const chain = planContinuation('http://127.0.0.1:1', (_, init) => {
    full.push(JSON.parse(init.body)); return new Response('full');
  }, open);
  t.after(() => chain.close());
  return { sent, full, call: async args => {
    const res = await chain.send(url, args);
    await res.text();
    res.settlePlan?.([reply]);
  } };
}
test('a verified identical prefix uses just new input', async t => {
  const { call, sent, full } = fixture(t);
  await call(options([first])); await call(options([first, reply, next]));
  assert.equal(full.length, 0);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].previous_response_id, 'r1');
  assert.deepEqual(sent[1].input, [next]);
  assert.equal(sent[1].stream, undefined);
});
for (const [label, args] of [
  ['account', options([first, reply, next], 'changed')],
  ['conversation', options([first, reply, next], 'test', 'other')],
  ['prefix', options([next, reply, next])],
]) test('do not share a continuation after changed ' + label, async t => {
  const { call, sent, full } = fixture(t);
  await call(options([first])); await call(args);
  assert.equal(sent.length, 1);
  assert.deepEqual(full, [JSON.parse(args.body)]);
});
test('only an unsuccessful upgrade can fall back before send', async t => {
  const { call, sent, full } = fixture(t, 'upgrade');
  await call(options([first]));
  assert.deepEqual([sent.length, full.length], [0, 1]);
});
test('a socket reset after send never replays', async t => {
  const { call, sent, full } = fixture(t, 'reset');
  await assert.rejects(call(options([first])));
  assert.deepEqual([sent.length, full.length], [1, 0]);
});
