import { createServer, request, validateHeaderName, validateHeaderValue } from 'node:http';
import { randomUUID } from 'node:crypto';
import { cleanTarget, collector, safeHeaders, sensitive, masked } from './privacy.js';
import { protocol, usage } from './analysis.js';
import { validRequest } from './vendor/protocols.js';

const endpoint =
  /^(?:\/agent\/[a-zA-Z0-9_-]+)?\/(?:v1\/(?:messages|chat\/completions|responses)|backend-api\/codex\/responses)$/;
const hop = [
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'expect',
];
function forwardHeaders(headers) {
  const omitted = new Set([...hop, ...(headers.connection || '').toLowerCase().split(/,\s*/)]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !omitted.has(name)));
}
function headerPairs(headers) {
  return Object.entries(headers).flatMap(([k, v]) => [k, String(v)]);
}
function allowedPath(method, path) {
  return (method === 'POST' && endpoint.test(path)) || (method === 'GET' && path === '/v1/models');
}
function exchange(store, gatewayPort, source, client, recorded, run) {
  const { url, method, headers, rawHeaders } = source;
  const id = randomUUID();
  const epoch = store.generation;
  const extra = store.extra;
  const started = Date.now();
  const record = {
    id,
    started,
    parent: run?.parent,
    method,
    path: cleanTarget(url, extra),
    protocol: protocol(url.split('?')[0]),
    status: 0,
    state: 'pending',
    request: { headers: recorded ? safeHeaders(rawHeaders, extra) : [] },
  };
  const incoming = recorded && collector(record.request.headers, extra);
  let outgoing;
  let upstream;
  let response;
  let finished = false;
  let requestReady = false;
  function finishRequest() {
    if (!recorded || requestReady) return;
    requestReady = true;
    Object.assign(record.request, incoming.finish());
    store.save(record, epoch);
  }
  function finish(state) {
    if (finished) return;
    finished = true;
    if (recorded) {
      finishRequest();
      record.duration = Date.now() - started;
      record.state = state;
      if (outgoing) {
        Object.assign(record.reply, outgoing.finish());
        record.usage = usage(record.reply);
        const events = record.reply.events;
        if (
          state === 'done' &&
          events &&
          !events.some(
            ({ data }) =>
              data === '[DONE]' || ['response.completed', 'message_stop'].includes(data?.type),
          )
        )
          record.state = 'incomplete';
      }
      store.save(record, epoch);
    }
    run?.resolve(record);
  }
  function abort(state) {
    if (finished) return;
    finish(state);
    upstream?.destroy();
    response?.destroy();
    if (client && !client.destroyed) {
      if (!client.headersSent) {
        client.writeHead(502, { 'content-type': 'application/json' });
        client.end(JSON.stringify({ error: { message: '本机 Magpie 网关连接失败' } }));
      } else client.destroy();
    }
  }
  try {
    upstream = request(
      {
        hostname: '127.0.0.1',
        port: gatewayPort,
        method,
        path: url,
        headers: forwardHeaders(headers),
        agent: false,
      },
      (res) => {
        response = res;
        record.status = res.statusCode;
        if (recorded) {
          record.reply = { headers: safeHeaders(res.rawHeaders, extra) };
          outgoing = collector(record.reply.headers, extra);
        }
        client?.writeHead(res.statusCode, forwardHeaders(res.headers));
        res.on('error', () => abort('incomplete'));
        res.on('aborted', () => abort('incomplete'));
        res.on('data', (chunk) => {
          if (record.firstByte == null) record.firstByte = Date.now() - started;
          outgoing?.append(chunk);
        });
        res.on('end', () => finish('done'));
        if (client) res.pipe(client);
        else res.resume();
      },
    );
    upstream.on('error', () => abort('failed'));
    if (run) {
      run.cancel = () => abort('cancelled');
      incoming.append(run.buffer);
      finishRequest();
      upstream.end(run.buffer);
    } else {
      client.on('close', () => {
        if (!client.writableFinished) abort('cancelled');
      });
      source.on('error', () => abort('cancelled'));
      source.on('aborted', () => abort('cancelled'));
      if (recorded) source.on('data', (chunk) => incoming.append(chunk));
      source.on('end', finishRequest);
      source.pipe(upstream);
    }
  } catch {
    abort('failed');
  }
}
export function captureServer(store, gatewayPort, port) {
  return createServer((req, res) => {
    const path = req.url.split('?')[0];
    const local = ['localhost:' + port, '127.0.0.1:' + port].includes(req.headers.host);
    if (!local || req.headers.origin || !allowedPath(req.method, path)) {
      res.writeHead(403);
      res.end('Use the local model API endpoint.');
      return;
    }
    exchange(store, gatewayPort, req, res, store.recording && req.method === 'POST');
  });
}
export function replay(store, gatewayPort, input, signal) {
  const parent = store.get(input.id);
  if (!parent || !validRequest(parent.protocol, input.body)) throw Error('请检查原请求和协议字段');
  if (JSON.stringify(input.body).includes(masked)) throw Error('请先移除或替换正文中的遮盖字段');
  const url = parent.path.split('?')[0];
  if (!endpoint.test(url)) throw Error('端点不支持重放');
  const headers = Object.create(null);
  for (const [key, value] of input.headers) {
    const name = key.toLowerCase();
    validateHeaderName(name);
    validateHeaderValue(name, value);
    if (
      sensitive(name, store.extra) ||
      hop.includes(name) ||
      value.includes(masked) ||
      /^(content-|proxy-|sec-|forwarded|origin|accept-encoding|x-forwarded)/.test(name)
    )
      throw Error('请移除受限的请求头');
    headers[name] = headers[name] ? headers[name] + ', ' + value : value;
  }
  const buffer = Buffer.from(JSON.stringify(input.body));
  headers['content-type'] = 'application/json';
  headers['content-length'] = String(buffer.length);
  // Magpie's local client label. Historical authorization is never copied.
  headers.authorization = 'Bearer magpie-harness-inspector';
  return new Promise((resolve) => {
    const run = { parent: parent.id, buffer, resolve };
    exchange(
      store,
      gatewayPort,
      { method: 'POST', url, headers, rawHeaders: headerPairs(headers) },
      null,
      true,
      run,
    );
    signal.addEventListener('abort', () => run.cancel?.(), { once: true });
  });
}
