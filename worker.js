// Cloudflare Worker version of server.js. Data is stored in a D1 database.
const str = (s, n) =>
  String(s || '')
    .trim()
    .slice(0, n);
const newCode = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(6)), b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join(
    '',
  );
const pub = (r, plays) => ({
  id: r.id,
  title: r.title,
  host: r.host,
  created: r.created,
  plays,
  questions: r.questions.map(q => ({
    type: q.type || 'mcq',
    q: q.q,
    time: q.time,
    options: q.type === 'tf' || q.type === 'mtf' ? ['True', 'False'] : q.options || [],
  })),
});

const TYPES = ['mcq', 'tf', 'mtf', 'id']; // multiple choice, true/false, modified true/false, identification
// Ignore case, accents, punctuation and extra spaces, so "Jose" matches "José".
const norm = s =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[-_]/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
const list = a =>
  (Array.isArray(a) ? a : [])
    .map(x => str(x, 100))
    .filter(Boolean)
    .slice(0, 10);
const clean = x => {
  x = x || {};
  const type = TYPES.includes(x.type) ? x.type : 'mcq',
    q = str(x.q, 300);
  if (!q) return null;
  const o = { type, q, time: Math.min(90, Math.max(5, +x.time || 20)) };
  if (type === 'mcq') {
    o.options = (x.options || []).slice(0, 4).map(t => str(t, 100));
    o.correct = +x.correct;
    if (
      o.options.length < 2 ||
      !o.options.every(Boolean) ||
      !(o.correct >= 0 && o.correct < o.options.length)
    )
      return null;
  } else if (type === 'tf' || type === 'mtf') {
    if (![0, 1].includes(+x.correct)) return null; // 0 = True, 1 = False
    o.correct = +x.correct;
    if (type === 'mtf' && o.correct === 1) {
      o.answers = list(x.answers);
      if (!o.answers.length) return null;
    }
  } else {
    o.answers = list(x.answers);
    if (!o.answers.length) return null;
  }
  return o;
};
const grade = (q, a = {}) => {
  const t = q.type || 'mcq',
    hit = () => (q.answers || []).some(s => norm(s) === norm(a.text));
  if (t === 'id') return hit();
  if (+a.choice !== q.correct) return false;
  return t === 'mtf' && q.correct === 1 ? hit() : true;
};

// score of an unfinished run, computed on the server from the answers so far
const tally = (r, b) => {
  const answers = (Array.isArray(b.answers) ? b.answers : []).slice(0, r.questions.length);
  let points = 0,
    correct = 0;
  answers.forEach((a, i) => {
    const q = r.questions[i];
    if (grade(q, a || {})) {
      const lim = q.time * 1000,
        ms = Math.min(Math.max(+a.ms || 0, 0), lim);
      points += Math.round(500 + 500 * (1 - ms / lim));
      correct++;
    }
  });
  return {
    name: str(b.name, 20),
    avatar: str(b.avatar, 24),
    points,
    correct,
    answered: answers.length,
    total: r.questions.length,
    score: Math.round((correct / r.questions.length) * 100),
    at: Date.now(),
  };
};
// one row per nickname: an unfinished run shows if it has no finished attempt or is beating it
const addLive = (best, live) => {
  for (const a of live) {
    const k = a.name.toLowerCase(),
      cur = best.get(k);
    if (!cur || a.points > cur.points)
      best.set(k, {
        ...a,
        attempts: cur ? cur.attempts : 0,
        state: Date.now() - a.at < 120000 ? 'live' : 'idle',
      });
  }
};
const saveLive = (db, id, e) =>
  db
    .prepare('INSERT OR REPLACE INTO live (room, name, data) VALUES (?, ?, ?)')
    .bind(id, e.name.toLowerCase(), JSON.stringify(e))
    .run();
const json = (d, status = 200) => Response.json(d, { status });
let ready;
const init = db =>
  (ready =
    ready ||
    db
      .batch([
        db.prepare('CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, data TEXT NOT NULL)'),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS attempts (n INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, data TEXT NOT NULL)',
        ),
        db.prepare('CREATE INDEX IF NOT EXISTS attempts_room ON attempts (room)'),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS live (room TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (room, name))',
        ),
      ])
      .catch(e => {
        ready = null;
        throw e;
      }));
const attemptsOf = async (db, id) =>
  (await db.prepare('SELECT data FROM attempts WHERE room = ? ORDER BY n').bind(id).all()).results.map(x =>
    JSON.parse(x.data),
  );

async function handle(req, db) {
  const m = new URL(req.url).pathname.match(
    /^\/api\/rooms(?:\/([^/]+)(?:\/(check|progress|submit|leaderboard))?)?$/,
  );
  if (!m) return json({ error: 'Not found' }, 404);
  const [, rawId, action] = m,
    post = req.method === 'POST';
  let b = {};
  if (post) b = (await req.json().catch(() => ({}))) || {};
  await init(db);

  if (!rawId) {
    if (!post) return json({ error: 'Not found' }, 404);
    const raw = (Array.isArray(b.questions) ? b.questions : []).slice(0, 100);
    const questions = raw.map(clean),
      bad = questions.findIndex(x => !x);
    if (!str(b.title, 80) || !raw.length)
      return json({ error: 'Add a title and at least one question first.' }, 400);
    if (bad >= 0) return json({ error: `Question ${bad + 1} is incomplete.` }, 400);
    const room = {
      title: str(b.title, 80),
      host: str(b.host, 20) || 'Anonymous',
      created: Date.now(),
      questions,
    };
    for (let t = 0; t < 5; t++) {
      const id = newCode();
      const res = await db
        .prepare('INSERT OR IGNORE INTO rooms (id, data) VALUES (?, ?)')
        .bind(id, JSON.stringify({ id, ...room }))
        .run();
      if (res.meta.changes) return json({ id });
    }
    return json({ error: 'Could not create a room. Try again.' }, 500);
  }

  const id = rawId.toUpperCase();
  const row = await db.prepare('SELECT data FROM rooms WHERE id = ?').bind(id).first();
  if (!row) return json({ error: 'Room not found. Please check the code.' }, 404);
  const r = JSON.parse(row.data);

  if (!action && !post) {
    const c = await db.prepare('SELECT COUNT(*) AS c FROM attempts WHERE room = ?').bind(id).first();
    return json(pub(r, c.c));
  }
  if (action === 'progress' && post) {
    if (!str(b.name, 20)) return json({ error: 'Name required' }, 400);
    await saveLive(db, id, tally(r, b));
    return json({ ok: true });
  }
  if (action === 'check' && post) {
    const q = r.questions[+b.i];
    if (!q) return json({ error: 'Bad question' }, 400);
    if (str(b.name, 20)) await saveLive(db, id, tally(r, b));
    return json({
      ok: grade(q, b),
      correct: (q.type || 'mcq') === 'id' ? -1 : q.correct,
      answers: q.answers || [],
    });
  }
  if (action === 'submit' && post) {
    const n = str(b.name, 20);
    if (!n) return json({ error: 'Name required' }, 400);
    let points = 0,
      correct = 0;
    r.questions.forEach((q, i) => {
      const a = (b.answers || [])[i] || {};
      if (grade(q, a)) {
        const lim = q.time * 1000,
          ms = Math.min(Math.max(+a.ms || 0, 0), lim);
        points += Math.round(500 + 500 * (1 - ms / lim));
        correct++;
      }
    });
    const at = {
      name: n,
      avatar: str(b.avatar, 24),
      points,
      correct,
      total: r.questions.length,
      score: Math.round((correct / r.questions.length) * 100),
      at: Date.now(),
    };
    await db.prepare('INSERT INTO attempts (room, data) VALUES (?, ?)').bind(id, JSON.stringify(at)).run();
    await db.prepare('DELETE FROM live WHERE room = ? AND name = ?').bind(id, n.toLowerCase()).run();
    return json(at);
  }
  if (action === 'leaderboard' && !post) {
    // One row per nickname (ignoring case), showing that player’s highest-scoring attempt.
    const all = await attemptsOf(db, id),
      best = new Map();
    for (const a of all) {
      const k = a.name.toLowerCase(),
        cur = best.get(k);
      if (!cur) best.set(k, { ...a, attempts: 1 });
      else {
        cur.attempts++;
        if (a.points > cur.points) Object.assign(cur, a, { attempts: cur.attempts });
      }
    }
    addLive(
      best,
      (await db.prepare('SELECT data FROM live WHERE room = ?').bind(id).all()).results.map(x =>
        JSON.parse(x.data),
      ),
    );
    const board = [...best.values()].sort((a, b) => b.points - a.points || b.score - a.score || a.at - b.at);
    return json({ board, plays: all.length });
  }
  return json({ error: 'Not found' }, 404);
}

export default {
  fetch: (req, env) =>
    handle(req, env.DB).catch(e => {
      console.error(e);
      return json({ error: 'Something went wrong' }, 500);
    }),
};
