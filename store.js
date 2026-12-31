import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { field } from './privacy.js';

export function openStore(folder) {
  folder ||= join(
    process.env.XDG_DATA_HOME || process.env.LOCALAPPDATA || join(homedir(), '.local', 'share'),
    'HarnessInspector',
  );
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const db = new Database(join(folder, 'inspector.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1500; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY, started INTEGER, session TEXT, parent TEXT, summary TEXT, snapshot TEXT
    );
    CREATE INDEX IF NOT EXISTS timeline ON calls(started DESC);
    CREATE TABLE IF NOT EXISTS prefs (id INTEGER PRIMARY KEY, extra TEXT);`);
  const config = db.query('SELECT extra FROM prefs WHERE id=1').get();
  let extra = JSON.parse(config?.extra || '[]');
  let revision = 0;
  let dropped = 0;
  let generation = 0;
  let recording = false;
  const pending = new Set();
  db.exec(`UPDATE calls SET summary=json_set(summary,'$.state','incomplete'),
    snapshot=json_set(snapshot,'$.state','incomplete') WHERE json_extract(summary,'$.state')='pending'`);
  const trim = db.transaction(() => {
    db.run('DELETE FROM calls WHERE started < ?', [Date.now() - 14 * 86400000]);
    db.exec(`DELETE FROM calls WHERE id IN (SELECT id FROM (
      SELECT id, sum(length(cast(snapshot AS BLOB))) OVER (ORDER BY started DESC,rowid DESC) AS bytes FROM calls
    ) WHERE bytes>536870912)`);
  });
  trim();
  function get(id) {
    const row = db.query('SELECT snapshot FROM calls WHERE id=?').get(id);
    return row ? JSON.parse(row.snapshot) : null;
  }
  function save(record, epoch) {
    if (epoch !== generation) return;
    if (record.state === 'pending') pending.add(record.id);
    else if (!pending.delete(record.id)) return;
    try {
      const { id, started, parent, request, reply, ...summary } = record;
      const model = request.body?.model;
      const session =
        field(request.headers, 'x-magpie-session') ||
        field(request.headers, 'session_id') ||
        field(request.headers, 'x-session-id') ||
        field(request.headers, 'x-session') ||
        request.body?.metadata?.session_id;
      const group = typeof session === 'string' ? session.slice(0, 200) : '';
      Object.assign(summary, {
        id,
        started,
        parent,
        session: group,
        bytes: request.bytes,
        model: typeof model === 'string' ? model : '—',
        client: field(request.headers, 'user-agent') || 'Harness',
      });
      const last = reply?.events?.at(-1)?.data;
      summary.responseId = reply?.body?.id || last?.response?.id;
      summary.previousId = request.body?.previous_response_id;
      db.run('INSERT OR REPLACE INTO calls VALUES (?,?,?,?,?,?)', [
        id,
        started,
        group,
        parent || null,
        JSON.stringify(summary),
        JSON.stringify(record),
      ]);
      revision++;
      if (revision % 40 === 0 || (request.bytes || 0) + (reply?.bytes || 0) > 4 * 1024 * 1024) trim();
    } catch {
      dropped++;
    }
  }
  return {
    get,
    save,
    folder,
    get extra() {
      return extra;
    },
    get generation() {
      return generation;
    },
    get recording() {
      return recording;
    },
    status() {
      return { revision, recording, extra, dropped };
    },
    configure(enabled, names) {
      if (names) {
        const values = names.map((v) => v.trim().toLowerCase()).filter(Boolean);
        db.run('INSERT OR REPLACE INTO prefs VALUES(1,?)', [JSON.stringify(values)]);
        extra = values;
      }
      recording = enabled;
      revision++;
    },
    list(q = '', offset = 0) {
      const where = q ? 'WHERE instr(lower(snapshot), lower(?)) > 0' : '';
      const rows = db
        .query(
          'SELECT summary FROM calls ' + where + ' ORDER BY started DESC,rowid DESC LIMIT 201 OFFSET ?',
        )
        .all(...(q ? [q, offset] : [offset]));
      return { more: rows.length > 200, rows: rows.slice(0, 200).map((row) => JSON.parse(row.summary)) };
    },
    remove(id) {
      if (id) {
        db.run('DELETE FROM calls WHERE id=?', [id]);
        pending.delete(id);
      } else {
        generation++;
        pending.clear();
        db.exec('DELETE FROM calls; PRAGMA wal_checkpoint(TRUNCATE)');
      }
      revision++;
    },
    close() {
      db.close();
    },
  };
}
