// Cloudflare Worker: connects the shared quiz logic to the D1 database.
import quiz from './quiz.js';

let ready;
const init = db => (ready = ready || db.batch([
  db.prepare('CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, data TEXT NOT NULL)'),
  db.prepare('CREATE TABLE IF NOT EXISTS attempts (n INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, data TEXT NOT NULL)'),
  db.prepare('CREATE INDEX IF NOT EXISTS attempts_room ON attempts (room)'),
  db.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)'),
  db.prepare('CREATE TABLE IF NOT EXISTS live (room TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (room, name))'),
]).catch(e => { ready = null; throw e; }));

const store = env => {
  const db = env.DB;
  const run = (sql, ...v) => db.prepare(sql).bind(...v).run();
  const rows = async (sql, id) => (await db.prepare(sql).bind(id).all()).results.map(x => JSON.parse(x.data));
  return {
    get: async id => {
      const x = await db.prepare('SELECT data FROM rooms WHERE id = ?').bind(id).first();
      return x && { room: JSON.parse(x.data), raw: x.data };
    },
    insert: async r => (await run('INSERT OR IGNORE INTO rooms (id, data) VALUES (?, ?)', r.id, JSON.stringify(r))).meta.changes,
    // Only writes if nobody else changed the room since it was read.
    update: async (r, raw) => (await run('UPDATE rooms SET data = ? WHERE id = ? AND data = ?', JSON.stringify(r), r.id, raw)).meta.changes,
    remove: id => db.batch([
      db.prepare('DELETE FROM rooms WHERE id = ?').bind(id),
      db.prepare('DELETE FROM attempts WHERE room = ?').bind(id),
      db.prepare('DELETE FROM live WHERE room = ?').bind(id),
    ]),
    attempts: id => rows('SELECT data FROM attempts WHERE room = ? ORDER BY n', id),
    addAttempt: (id, a) => run('INSERT INTO attempts (room, data) VALUES (?, ?)', id, JSON.stringify(a)),
    live: id => rows('SELECT data FROM live WHERE room = ?', id),
    setLive: (id, key, a) => run('INSERT OR REPLACE INTO live (room, name, data) VALUES (?, ?, ?)', id, key, JSON.stringify(a)),
    delLive: (id, key) => run('DELETE FROM live WHERE room = ? AND name = ?', id, key),
    // Small key-value store for accounts, sessions and player profiles.
    googleId: env.GOOGLE_CLIENT_ID || '',
    kvGet: async k => { const x = await db.prepare('SELECT v FROM kv WHERE k = ?').bind(k).first(); return x ? JSON.parse(x.v) : null; },
    kvPut: (k, v) => run('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', k, JSON.stringify(v)),
    kvAdd: async (k, v) => (await run('INSERT OR IGNORE INTO kv (k, v) VALUES (?, ?)', k, JSON.stringify(v))).meta.changes > 0,
    kvDel: k => run('DELETE FROM kv WHERE k = ?', k),
    kvMany: async ks => {
      const out = {};
      for (let i = 0; i < ks.length; i += 50) {
        const part = ks.slice(i, i + 50);
        if (!part.length) continue;
        const { results } = await db.prepare(`SELECT k, v FROM kv WHERE k IN (${part.map(() => '?').join(',')})`).bind(...part).all();
        results.forEach(x => (out[x.k] = JSON.parse(x.v)));
      }
      return out;
    },
  };
};

export default {
  async fetch(req, env) {
    try {
      const url = new URL(req.url);
      const body = req.method === 'POST' ? (await req.json().catch(() => ({}))) || {} : {};
      await init(env.DB);
      const [status, data] = await quiz.handle(req.method, url.pathname, Object.fromEntries(url.searchParams), body, store(env));
      return Response.json(data, { status });
    } catch (e) {
      console.error(e);
      return Response.json({ error: 'Something went wrong' }, { status: 500 });
    }
  },
};
