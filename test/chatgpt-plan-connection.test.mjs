import test from 'node:test';
import assert from 'node:assert/strict';
import { createSecureServer } from 'node:http2';
import { createServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { ChatGPTPlanAdapter } from '../src/desktop/chatgpt-plan-adapter.mjs';
import net from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { once } from 'node:events';
import { planTunnelPool, proxyPlanInference } from '../src/desktop/chatgpt-plan-host.mjs';

// Trust only this test server inside the isolated test process.
const folder = mkdtempSync(join(tmpdir(), 'test-tunnel-'));
const roots = getCACertificates();
test.after(() => {
  setDefaultCACertificates(roots);
  rmSync(folder, { recursive: true, force: true });
});
execFileSync(
  'openssl',
  [
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-x509',
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-keyout',
    'local.key',
    '-out',
    'local.crt',
  ],
  { cwd: folder, stdio: 'ignore' },
);
const key = readFileSync(join(folder, 'local.key'));
const cert = readFileSync(join(folder, 'local.crt'));
setDefaultCACertificates([...roots, cert.toString()]);

async function fixture(t, mode) {
  const stats = { requests: 0, tunnels: 0, pings: 0, versions: [] };
  const srv = (mode === 'old' ? httpsServer : createSecureServer)({
    key,
    cert,
    allowHTTP1: true,
    ALPNProtocols: mode === 'old' ? ['http/1.1'] : ['h2'],
  });
  srv.on('session', (s) => {
    s.on('error', () => {});
    s.on('ping', () => stats.pings++);
  });
  srv.on('request', (req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    req.resume();
    stats.requests++;
    stats.versions.push(req.httpVersion);
    if (mode === 'stall') return;
    if (mode === 'postWait') return setTimeout(() => res.end('startend'), 5600);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      mode === 'reset'
        ? 'data: {"type":"response.created","response":{"id":"resp_1","model":"gpt-6.3-astra"}}\n\n'
        : 'start',
    );
    if (mode === 'reset') return setTimeout(() => res.destroy(), 100);
    setTimeout(() => res.end('end'), mode === 'slow' ? 14500 : 20);
  });
  const proxy = createServer();
  const sockets = new Set();
  const track = (s) => {
    s.on('error', () => s.destroy());
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  };
  proxy.on('connect', (req, s) => {
    stats.tunnels++;
    track(s);
    if (mode === 'blocked') return s.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    const index = stats.tunnels;
    if (index <= ({ resetFirst: 1, resetBoth: 2, resetAll: 9 }[mode] ?? 0)) {
      s.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      return setTimeout(() => s.resetAndDestroy(), mode === 'resetBoth' && index === 1 ? 5600 : 20);
    }
    if (['lag', 'bothSlow', 'cancelDial', 'postWait', 'badFirst'].includes(mode)) {
      s.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (mode === 'cancelDial') return;
      if (mode === 'badFirst' && index === 1) return setTimeout(() => s.destroy(), 5200);
      const wait = mode === 'bothSlow' || (mode === 'lag' && index === 1) ? 12500 : 5;
      const timer = setTimeout(() => {
        if (s.destroyed) return;
        const r = net.connect(srv.address().port, '127.0.0.1', () => s.pipe(r).pipe(s));
        track(r);
      }, wait);
      s.once('close', () => clearTimeout(timer));
      return;
    }
    const remote = net.connect(srv.address().port, '127.0.0.1', () => {
      s.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      s.pipe(remote).pipe(s);
    });
    track(remote);
  });
  for (const s of [srv, proxy]) {
    s.listen(0, '127.0.0.1');
    await once(s, 'listening');
  }
  t.after(() => {
    for (const s of sockets) s.destroy();
    srv.close();
    proxy.close();
  });
  const post = async (signal = AbortSignal.timeout(20000)) => {
    if (mode === 'reset') {
      const adapter = new ChatGPTPlanAdapter({
        session: { request: (_a, _m, send) => send('synthetic', signal) },
        assertRequest() {},
        fetcher: (_, init) =>
          proxyPlanInference(
            'http://127.0.0.1:' + proxy.address().port,
            'https://localhost:' + srv.address().port + '/v1/responses',
            init,
          ),
      });
      for await (const chunk of adapter.stream({
        provider: 'chatgpt-plan-test',
        model: 'gpt-6.3-astra',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'synthetic' }] }],
      }))
        assert.fail('unexpected output ' + chunk.type);
      return;
    }
    const r = await proxyPlanInference(
      'http://127.0.0.1:' + proxy.address().port,
      'https://localhost:' + srv.address().port + '/v1/responses',
      { method: 'POST', body: 'synthetic', signal },
    );
    return r.text();
  };
  return { stats, post, uri: "http://127.0.0.1:" + proxy.address().port, url: "https://localhost:" + srv.address().port + "/v1/responses" };
}
for (const mode of ['slow', 'parallel', 'reset', 'stall', 'blocked', 'old'])
  test(mode, { timeout: 23000 }, async (t) => {
    const { stats, post } = await fixture(t, mode);
    if (mode === 'parallel') assert.deepEqual(await Promise.all([post(), post()]), ['startend', 'startend']);
    else if (mode === 'reset')
      await assert.rejects(post(AbortSignal.timeout(3000)), { code: 'CHATGPT_STREAM_INTERRUPTED' });
    else if (['stall', 'blocked'].includes(mode))
      await assert.rejects(post(AbortSignal.timeout(mode === 'stall' ? 500 : 3000)));
    else assert.equal(await post(), 'startend');
    assert.equal(stats.tunnels, mode === 'parallel' ? 2 : 1);
    assert.equal(stats.requests, mode === 'blocked' ? 0 : stats.tunnels);
    if (mode === 'slow') assert.ok(stats.pings > 0);
    if (mode === 'old') assert.deepEqual(stats.versions, ['1.1']);
  });

for (const mode of ['lag', 'bothSlow', 'cancelDial', 'postWait', 'badFirst'])
  test(mode, { timeout: 25000, concurrency: true }, async (t) => {
    const { stats, post } = await fixture(t, mode);
    if (mode === 'cancelDial') await assert.rejects(post(AbortSignal.timeout(400)));
    else assert.equal(await post(), 'startend');
    assert.equal(stats.requests, mode === 'cancelDial' ? 0 : 1);
    assert.equal(stats.tunnels, ['cancelDial', 'postWait'].includes(mode) ? 1 : 2);
  });

// A reset during the handshake happens before any request can be sent.
for (const [mode, tunnels] of [['resetFirst', 2], ['resetBoth', 3]])
  test(mode + ' recovers and sends the request once', { timeout: 25000 }, async (t) => {
    const { stats, post } = await fixture(t, mode);
    assert.equal(await post(), 'startend');
    assert.deepEqual([stats.requests, stats.tunnels], [1, tunnels]);
  });
test('lasting handshake resets stop after one extra attempt and say nothing was sent', { timeout: 25000 }, async (t) => {
  const { stats, uri, url } = await fixture(t, 'resetAll');
  const adapter = new ChatGPTPlanAdapter({
    session: { request: (_a, _m, send) => send('synthetic', AbortSignal.timeout(15000)) },
    assertRequest() {},
    fetcher: (_, init) => proxyPlanInference(uri, url, init),
  });
  await assert.rejects(async () => {
    for await (const chunk of adapter.stream({ provider: 'chatgpt-plan-test', model: 'gpt-6.3-astra',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'synthetic' }] }] })) assert.fail(chunk.type);
  }, (e) => e.code === 'CHATGPT_NETWORK_FAILED' && e.message.includes('尚未发送'));
  assert.deepEqual([stats.requests, stats.tunnels], [0, 2]);
});

for (const mode of ['old', 'h2']) test('only completed requests share idle tunnels ' + mode, async t => {
  const { stats, uri, url } = await fixture(t, mode);
  const pool = planTunnelPool(uri);
  t.after(() => pool.close());
  let sent = 0;
  const send = async auth => {
    const r = await pool.send(url, { method: 'POST', body: 'synthetic', signal: AbortSignal.timeout(5000),
      headers: { Authorization: auth, 'session-id': 'one' }, onSent() { sent++; } });
    assert.equal(await r.text(), 'startend');
  };
  await send('a'); await send('a');
  assert.equal(stats.tunnels, 1);
  await send('b');
  assert.equal(stats.tunnels, 2);
  await Promise.all([send('b'), send('b')]);
  assert.deepEqual([sent, stats.requests, stats.tunnels], [5, 5, 3]);
});
