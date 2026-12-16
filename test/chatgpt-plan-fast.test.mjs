import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { ChatGPTPlanSettings } from '../packages/method-ui/src/ChatGPTPlan.mjs';

test('speed has its own save action and only shows advertised multipliers', async t => {
  const page = new JSDOM('<div id="root"></div>');
  const globals = { window: page.window, document: page.window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const prior = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.getElementById('root'));
  t.after(async () => {
    await act(() => root.unmount());
    page.window.close();
    for (const key of Object.keys(globals)) {
      if (prior[key]) Object.defineProperty(globalThis, key, prior[key]);
      else delete globalThis[key];
    }
  });
  const calls = [];
  const rpc = { async call(_, name, { args: { request } }) {
    if (name.endsWith('/planStatus')) return { ok: true, value: {
      activeAccount: 'demo', selected: 'demo', accounts: [{ id: 'demo', planAuthorized: true }],
    } };
    if (name.endsWith('/planModels')) return { ok: true, value: [
      { id: 'a', label: 'A', speed: '1.5' }, { id: 'b', label: 'B', speed: '2' },
      { id: 'c', label: 'C' }, { id: 'd', label: 'D', speed: 'fast' },
    ] };
    calls.push([name, request]);
    return { ok: calls.length === 1 };
  } };
  await act(() => root.render(React.createElement(ChatGPTPlanSettings, { rpc })));
  const change = (node, value) => act(async () => {
    node.value = value;
    node.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  const [model, speed] = document.querySelectorAll('select');
  assert.equal(speed.value, 'standard');
  assert.match(speed.textContent, /1\.5 倍速/);
  assert.match(document.body.textContent, /更多 Codex 额度/);
  await change(speed, 'fast');
  assert.deepEqual(calls, [['arcfoldDesktop/planSpeed', { accountId: 'demo', model: 'a', fast: true, speed: '1.5' }]]);
  await change(speed, 'standard');
  assert.equal(speed.value, 'fast');
  assert.match(document.body.textContent, /未完成/);
  await change(model, 'b');
  assert.match(speed.textContent, /2 倍速/);
  assert.equal(speed.value, 'standard');
  await change(model, 'd');
  assert.equal(speed.textContent, '标准快速');
  await change(model, 'c');
  assert.doesNotMatch(document.body.textContent, /快速模式/);
});
