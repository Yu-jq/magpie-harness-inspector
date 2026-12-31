import { join } from 'node:path';
import { openStore } from './store.js';
import { inspect } from './analysis.js';
import { captureServer, replay } from './transport.js';

const host = '127.0.0.1';
const assets = new Map([
  ['/', 'web/index.html'],
  ['/app.js', 'web/app.js'],
  ['/style.css', 'web/style.css'],
  ['/protocols.js', 'vendor/protocols.js'],
]);
function portNumber(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('端口设置无效');
  return port;
}
export function startService(options) {
  const { uiKey, primary = true } = options;
  if (!uiKey || uiKey.length < 32) throw Error('请从 Magpie 打开插件');
  const port = portNumber(options.port || 34961);
  const addr = process.env.MAGPIE_ADDR || '127.0.0.1:3425';
  const gatewayPort = portNumber(
    options.gatewayPort || new URL(addr.includes('://') ? addr : 'http://' + addr).port || 3425,
  );
  const capturePort = portNumber(options.capturePort || 34962);
  if (new Set([port, capturePort, gatewayPort]).size !== 3) throw Error('三个端口必须不同');
  let store;
  let proxy;
  let issue = primary ? '入口启动中' : '请打开 Magpie 桌面端插件页面';
  const server = Bun.serve({
    hostname: host,
    port,
    idleTimeout: 120,
    maxRequestBodySize: 40 * 1024 * 1024,
    async fetch(req, server) {
      const url = new URL(req.url);
      const origin = req.headers.get('origin');
      const headers = {
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      };
      const json = (value, status = 200) => Response.json(value, { status, headers });
      if (
        ![host + ':' + port, 'localhost:' + port].includes(req.headers.get('host')) ||
        (origin && origin !== 'null' && origin !== url.origin)
      )
        return json({}, 403);
      if (origin)
        Object.assign(headers, {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        });
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
      const path = url.pathname;
      if (req.method === 'GET' && assets.has(path)) {
        headers['Content-Security-Policy'] =
          "default-src 'none'; script-src 'self' " +
          url.origin +
          "; style-src 'self' " +
          url.origin +
          "; connect-src 'self' " +
          url.origin +
          "; base-uri 'none'; form-action 'none'";
        return new Response(Bun.file(join(import.meta.dir, assets.get(path))), { headers });
      }
      if (req.headers.get('authorization') !== 'Bearer ' + uiKey)
        return json({ error: '请从 Magpie 侧栏重新打开检查器' }, 401);
      if (!store) return json({ error: issue }, 503);
      try {
        const params = url.searchParams;
        if (req.method === 'GET') {
          if (path === '/api/status')
            return json({
              ...store.status(),
              issue,
              capturePort,
              gatewayPort,
              folder: store.folder,
              runtime: Bun.version,
            });
          if (path === '/api/list')
            return json(
              store.list(params.get('q') || '', Math.max(0, Number(params.get('offset')) || 0)),
            );
          if (path === '/api/detail') {
            const record = store.get(params.get('id') || '');
            if (!record) return json({ error: '记录已删除' }, 404);
            const base = params.get('base') || record.parent;
            const previous = base ? store.get(base) : null;
            let analysis;
            try {
              analysis = inspect(record, previous);
            } catch {
              analysis = null;
            }
            return json({ record, previous, analysis });
          }
        } else if (req.method === 'POST') {
          const input = await req.json();
          if (path === '/api/config') {
            store.configure(input.recording === true, input.extra);
            return json(store.status());
          }
          if (path === '/api/delete' && (input.id || input.clear === true)) {
            store.remove(input.id);
            return json({ ok: true });
          }
          if (path === '/api/replay') {
            server.timeout(req, 0);
            const result = await replay(store, gatewayPort, input, req.signal);
            return json({ id: result.id, state: result.state });
          }
        }
        return json({ error: '找不到接口' }, 404);
      } catch (error) {
        return json(
          { error: error.message?.startsWith('请') ? error.message : '操作失败，请检查输入或本地存储' },
          400,
        );
      }
    },
  });
  if (primary) {
    try {
      store = openStore(options.folder);
      proxy = captureServer(store, gatewayPort, capturePort);
      proxy.on('error', (error) => {
        issue = '本地入口 ' + host + ':' + capturePort + ' 启动失败（' + error.code + '）';
      });
      proxy.listen(capturePort, host, () => {
        issue = '';
      });
    } catch {
      issue = '本地存储或调试入口启动失败';
    }
  }
  return {
    stop() {
      proxy?.close();
      server.stop(true);
      store?.close();
    },
  };
}
