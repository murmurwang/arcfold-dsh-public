import { createHash } from 'node:crypto';
import { WebSocket, ProxyAgent } from 'undici';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const endpoint = 'https://api.openai.com/v1/responses';

// One conversation per connection. Remember only hashes of the verified prefix,
// never attach another conversation to a pending request or replay after send.
export function planContinuation(uri, fallback, open = (url, options) => new WebSocket(url, options)) {
  const dispatcher = new ProxyAgent({ uri, allowH2: false });
  let idle, closed = false;
  const connections = new Set();
  // Only new calls may take the alternate transport. Never replay a sent frame.
  const interruptedUntil = new Map();
  function pause(key) {
    interruptedUntil.delete(key);
    interruptedUntil.set(key, performance.now() + 600_000);
    if (interruptedUntil.size > 128) interruptedUntil.delete(interruptedUntil.keys().next().value);
  }
  function drop(row) {
    if (!row || !connections.delete(row)) return;
    clearTimeout(row.timer);
    if (idle === row) idle = undefined;
    row.socket.close();
  }
  function close() {
    closed = true;
    for (const row of connections) drop(row);
    void dispatcher.destroy().catch(() => {});
  }
  async function send(url, init) {
    const { signal, headers } = init;
    signal.throwIfAborted();
    if (closed) throw new Error('Transport closed');
    if (url !== endpoint || !headers['session-id'] || !headers.Authorization || init.method !== 'POST')
      return fallback(url, init);
    const { input, stream, ...body } = JSON.parse(init.body);
    if (!stream || body.store !== false || !Array.isArray(input)) return fallback(url, init);
    const route = hash(headers['session-id']);
    if (interruptedUntil.get(route) > performance.now()) return fallback(url, init);
    interruptedUntil.delete(route);
    const key = hash([headers.Authorization, headers['session-id'], body]);
    let row = idle;
    if (row) {
      idle = undefined;
      clearTimeout(row.timer);
      if (key !== row.key || row.socket.readyState !== 1 || input.length <= row.prefix.length ||
          !row.prefix.every((item, i) => hash(input[i]) === item)) {
        drop(row);
        return fallback(url, init);
      }
    } else {
      // Start a chain only for an explicitly enabled long request.
      if (Buffer.byteLength(init.body) < 16384) return fallback(url, init);
      const requestHeaders = { ...headers };
      delete requestHeaders.Accept;
      delete requestHeaders['Content-Type'];
      try {
        const socket = open('wss://api.openai.com/v1/responses', { dispatcher, headers: requestHeaders });
        row = { key, socket, prefix: [] };
        connections.add(row);
        await new Promise((resolve, reject) => {
          const stop = () => reject(new Error('Upgrade failed'));
          const timer = setTimeout(stop, 8000);
          signal.addEventListener('abort', stop, { once: true });
          socket.onopen = resolve;
          socket.onerror = socket.onclose = stop;
          row.cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', stop); };
        }).finally(() => row.cleanup());
        delete row.cleanup;
      } catch {
        drop(row);
        signal.throwIfAborted();
        if (closed) throw new Error('Transport closed');
        return fallback(url, init);
      }
    }
    const { socket } = row;
    if (signal.aborted || closed) { drop(row); throw new Error('Transport stopped'); }
    // WebSocket.send silently discards frames in CLOSING/CLOSED.
    if (socket.readyState !== 1) {
      drop(row);
      pause(route);
      return fallback(url, init);
    }
    const frame = JSON.stringify({ ...body, type: 'response.create', input: input.slice(row.prefix.length),
      ...(row.id ? { previous_response_id: row.id } : {}) });
    let completed, bytes = 0, ended = false;
    const response = new Response(new ReadableStream({
      start(controller) {
        function finish(error) {
          if (ended) return;
          ended = true;
          signal.removeEventListener('abort', fail);
          socket.onclose = socket.onerror = socket.onmessage = null;
          if (error) { drop(row); controller.error(error); }
          else controller.close();
        }
        const fail = event => {
          if (ended) return;
          if (!signal.aborted && !closed) pause(route);
          const error = new Error('Continuation interrupted');
          error.planStage = bytes ? 'socket-data' : 'socket-empty';
          error.planEvent = event?.type === 'close' ? 'close' : event?.type === 'error' ? 'error' : 'frame';
          finish(error);
        };
        signal.addEventListener('abort', fail, { once: true });
        socket.onclose = socket.onerror = fail;
        socket.onmessage = ({ data }) => {
          try {
            if (typeof data !== 'string' || (bytes += Buffer.byteLength(data)) > 32 * 1024 * 1024) return fail();
            const event = JSON.parse(data);
            controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
            if (event.type === 'response.completed') { completed = event.response?.id; finish(); }
            else if (['response.failed', 'response.incomplete', 'error'].includes(event.type)) finish();
          } catch { fail(); }
        };
        try { socket.send(frame); init.onSent?.(); } catch { fail(); }
      },
      cancel() { drop(row); },
    }), { headers: { 'content-type': 'text/event-stream' } });
    // Adapter validates model, replay, usage and tool calls before permitting reuse.
    response.settlePlan = output => {
      if (!Array.isArray(output) || !completed || closed || signal.aborted || idle || socket.readyState !== 1)
        return drop(row);
      row.id = completed;
      row.prefix = [...input, ...output].map(hash);
      idle = row;
      row.timer = setTimeout(() => drop(row), 30000);
      row.timer.unref();
    };
    return response;
  }
  return { send, close };
}
