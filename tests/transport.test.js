import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { createServer } from 'node:http';
import { startService } from '../service.js';

async function freePort() {
  const socket = createServer();
  await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

test('record, compare, stream and replay through the local gateway', async () => {
  const received = [];
  const mock = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    received.push({ body, headers: req.headers });
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"delta":"first"}\n\n');
      await Bun.sleep(300);
      return res.end('data: {"usage":{"input_tokens":27}}\n\ndata: [DONE]\n\n');
    }
    res.writeHead(body.status || 200, {
      'content-type': 'application/json',
      'set-cookie': 'mock-private',
    });
    res.end('{"usage":{"prompt_tokens":13},"result":"ok"}');
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const folder = mkdtempSync(join(tmpdir(), 'inspector-test-'));
  const uiKey = crypto.randomUUID();
  const port = await freePort();
  const capturePort = await freePort();
  const service = startService({ port, uiKey, folder, capturePort, gatewayPort: mock.address().port });
  const ui = 'http://127.0.0.1:' + port + '/api/';
  const base = 'http://127.0.0.1:' + capturePort + '/v1/';
  async function api(path, body) {
    const response = await fetch(ui + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + uiKey },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw Error(JSON.stringify(data));
    return data;
  }
  const send = (endpoint, body) =>
    fetch(base + endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Magpie-Session': 's1' },
      body: JSON.stringify(body),
    });
  try {
    expect((await fetch(ui + 'status')).status).toBe(401);
    expect((await api('status')).recording).toBe(false);
    const probe = { model: 'demo', input: 'probe' };
    expect((await send('responses', probe)).status).toBe(200);
    expect((await api('list')).rows).toEqual([]);
    await api('config', { recording: true });
    const direct = await fetch('http://127.0.0.1:' + mock.address().port + '/v1/responses', {
      method: 'POST',
      body: JSON.stringify(probe),
    });
    expect(direct.status).toBe(200);
    expect((await api('list')).rows).toEqual([]);
    expect(received).toHaveLength(2);
    const request = JSON.stringify({
      model: 'demo',
      messages: [{ role: 'system', content: 'alpha' }],
      secret: 'mock-private',
      unknown: 'a'.repeat(280000) + '尾',
    });
    const raw = [
      'POST /v1/chat/completions?api_key=mock-private HTTP/1.1',
      'Host: 127.0.0.1:' + capturePort,
      'Content-Type: application/json',
      'X-demo: one',
      'x-DemO: two',
      'Authorization: ' + ['Bearer', 'mock-private'].join(' '),
      'Content-Length: ' + Buffer.byteLength(request),
      'Connection: close',
      '',
      request,
    ].join('\r\n');
    const wire = await new Promise((resolve, reject) => {
      let result = '';
      const socket = connect(capturePort, '127.0.0.1', () => socket.write(raw));
      socket.on('data', (chunk) => {
        result += chunk;
      });
      socket.on('error', reject);
      socket.on('end', () => resolve(result));
    });
    expect(wire).toContain('200 OK');
    expect(received.at(-1).body.unknown.endsWith('尾')).toBe(true);
    const first = (await api('list')).rows[0];
    const detail = await api('detail?id=' + first.id);
    expect(JSON.stringify(detail).includes('mock-private')).toBe(false);
    expect(detail.record.request.headers.slice(2, 4)).toEqual([
      ['X-demo', 'one'],
      ['x-DemO', 'two'],
    ]);
    expect(detail.record.request.body.unknown.length).toBe(280001);
    expect(detail.record.usage.input).toBe(13);
    const stream = await send('responses', {
      model: 'demo',
      instructions: 'beta',
      input: 'test',
      stream: true,
    });
    const reader = stream.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('first');
    expect((await api('list')).rows[0].state).toBe('pending');
    while (!(await reader.read()).done) {}
    const second = (await api('list')).rows[0];
    expect(second.usage.input).toBe(27);
    expect((await api('detail?id=' + second.id + '&base=' + first.id)).analysis.systemChanged).toBe(
      true,
    );
    const anthropic = {
      model: 'demo',
      system: 'brief',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] },
      ],
      status: 429,
    };
    expect((await send('messages', anthropic)).status).toBe(429);
    const third = (await api('list')).rows[0];
    expect((await api('detail?id=' + third.id)).analysis.calls[0].result.content).toBe('done');
    const replay = await api('replay', {
      id: third.id,
      body: { ...anthropic, status: 200, system: 'edited' },
      headers: [['x-change', 'yes']],
    });
    expect(received.at(-1).headers['x-change']).toBe('yes');
    expect((await api('detail?id=' + replay.id)).previous.request.body.system).toBe('brief');
    await api('config', { recording: false });
    expect((await send('messages', anthropic)).status).toBe(429);
    expect((await api('list')).rows.length).toBe(4);
    await api('delete', { clear: true });
    expect((await api('list')).rows.length).toBe(0);
    await api('config', { recording: true, extra: ['x-private-note'] });
    const ongoing = await send('responses', { model: 'demo', input: 'hello', stream: true });
    const pending = (await api('list')).rows[0];
    expect(pending.state).toBe('pending');
    await api('delete', { id: pending.id });
    await ongoing.text();
    expect((await api('list')).rows).toEqual([]);
    const cancelled = await send('responses', { model: 'demo', input: 'cancel me', stream: true });
    const streamReader = cancelled.body.getReader();
    await streamReader.read();
    await streamReader.cancel();
    await Bun.sleep(120);
    expect((await api('list')).rows[0].state).toBe('cancelled');
    const parallel = await Promise.all(
      ['one', 'two', 'three'].map((name) =>
        send('messages', { ...anthropic, model: name, status: 500 }),
      ),
    );
    expect(parallel.map((res) => res.status)).toEqual([500, 500, 500]);
    expect((await api('list')).rows.length).toBe(4);
  } finally {
    service.stop();
    mock.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 12000);
