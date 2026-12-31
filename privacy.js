import { gunzipSync, inflateSync, brotliDecompressSync, zstdDecompressSync } from 'node:zlib';

export const limit = 16 * 1024 * 1024;
export const masked = '[已遮盖]';
const privateName =
  /authorization|authenticate|cookie|password|passwd|secret|credential|signature|session[-_]?key|api[-_]?key|access[-_]?key|(^|[-_])(key|auth|jwt|token|sig|bearer|privatekey)$|(?:access|refresh|id|security)token$/i;
export function sensitive(name, extra = []) {
  return privateName.test(name) || extra.includes(name.toLowerCase());
}
function cleanString(value) {
  return value.replace(/\bBearer\s+[^\s,;"']+|\bsk-[a-z0-9_-]{16,}/gi, masked);
}
export function scrub(value, extra = []) {
  if (typeof value === 'string') return cleanString(value);
  if (Array.isArray(value)) return value.map((item) => scrub(item, extra));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, sensitive(k, extra) ? masked : scrub(v, extra)]),
    );
  }
  return value;
}
export function cleanTarget(target, extra) {
  const index = target.indexOf('?');
  if (index < 0) return target;
  const pairs = [...new URLSearchParams(target.slice(index + 1))];
  return (
    target.slice(0, index) +
    '?' +
    new URLSearchParams(pairs.map(([k, v]) => [k, sensitive(k, extra) ? masked : cleanString(v)]))
  );
}
export function safeHeaders(raw, extra) {
  const pairs = [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i];
    pairs.push([name, sensitive(name, extra) ? masked : cleanString(raw[i + 1])]);
  }
  return pairs;
}
export function field(pairs, name) {
  return pairs.find(([key]) => key.toLowerCase() === name)?.[1];
}
function cleanEvents(text, extra) {
  const events = [];
  for (const frame of text.split(/\r?\n\r?\n/)) {
    const lines = frame.split(/\r?\n/);
    const data = lines
      .filter((s) => s.startsWith('data:'))
      .map((s) => s.slice(5).trimStart())
      .join('\n');
    if (!data) continue;
    const eventName = lines
      .find((s) => s.startsWith('event:'))
      ?.slice(6)
      .trim();
    const event = eventName && cleanString(eventName);
    try {
      events.push({ event, data: data === '[DONE]' ? data : scrub(JSON.parse(data), extra) });
    } catch {
      events.push({ event, data: '[非 JSON 事件，已省略]' });
    }
  }
  return { events };
}
const decompress = {
  gzip: gunzipSync,
  deflate: inflateSync,
  br: brotliDecompressSync,
  zstd: zstdDecompressSync,
};
export function collector(headers, extra) {
  const parts = [];
  let bytes = 0;
  return {
    append(chunk) {
      bytes += chunk.length;
      if (bytes <= limit) parts.push(Buffer.from(chunk));
      else parts.length = 0;
    },
    finish() {
      if (bytes > limit) return { bytes, note: '超过 16 MiB，正文未保存' };
      if (!bytes) return { bytes, note: '空正文' };
      try {
        let buf = Buffer.concat(parts);
        parts.length = 0;
        const coding = field(headers, 'content-encoding')?.toLowerCase();
        if (coding && coding !== 'identity') buf = decompress[coding](buf, { maxOutputLength: limit });
        const text = buf.toString('utf8');
        if (field(headers, 'content-type')?.includes('text/event-stream')) {
          return { bytes, ...cleanEvents(text, extra) };
        }
        return { bytes, body: scrub(JSON.parse(text), extra) };
      } catch {
        return { bytes, note: '无法安全解析 JSON 或压缩正文，已省略' };
      }
    },
  };
}
