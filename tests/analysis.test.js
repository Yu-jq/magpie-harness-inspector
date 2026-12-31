import { test, expect } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { inspect } from '../analysis.js';
import { safeHeaders, cleanTarget, collector, masked } from '../privacy.js';
import { writeEntry, requestEntries } from '../vendor/protocols.js';

test('compare system instructions across the three native endpoints', () => {
  const message = { role: 'user', content: 'hello' };
  const samples = {
    chat: { messages: [{ role: 'system', content: 'before' }, message] },
    responses: { instructions: 'before', input: [message] },
    anthropic: { system: 'before', messages: [message] },
  };
  for (const [protocol, body] of Object.entries(samples)) {
    const first = requestEntries(protocol, body)[0];
    const updated = writeEntry(
      body,
      first,
      protocol === 'chat' ? { role: 'system', content: 'after' } : 'after',
    );
    const before = { protocol, request: { body } };
    const after = { protocol, request: { body: updated } };
    const delta = inspect(after, before);
    expect(delta.systemChanged).toBe(true);
    expect(delta.toolsChanged).toBe(false);
    expect(JSON.stringify(body)).toContain('before');
  }
});
test('extra masking rules apply to ordered headers, query and compressed JSON', () => {
  const extra = ['x-private-note'];
  expect(safeHeaders(['X-PRIVATE-note', 'demo', 'Cookie', 'demo', 'X-Count', '2'], extra)).toEqual([
    ['X-PRIVATE-note', masked],
    ['Cookie', masked],
    ['X-Count', '2'],
  ]);
  expect(cleanTarget('/v1/messages?X-private-note=demo&mode=debug', extra)).not.toContain('demo');
  const body = collector([['Content-Encoding', 'gzip']], extra);
  body.append(gzipSync(JSON.stringify({ 'x-private-note': 'demo', max_tokens: 2048 })));
  expect(body.finish().body).toEqual({ 'x-private-note': masked, max_tokens: 2048 });
});
