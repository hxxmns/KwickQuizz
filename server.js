const express = require('express'),
  fs = require('fs'),
  path = require('path'),
  crypto = require('crypto');
const FILE = path.join(process.env.DATA_DIR || __dirname, 'data.json');
let db = { rooms: {} };
try {
  db = JSON.parse(fs.readFileSync(FILE));
} catch {}
// Write to a temp file, then rename, so a crash mid-write cannot leave a half-written data.json.
const save = () =>
  fs.writeFile(FILE + '.tmp', JSON.stringify(db), e => !e && fs.rename(FILE + '.tmp', FILE, () => {}));

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const str = (s, n) =>
  String(s || '')
    .trim()
    .slice(0, n);
const newCode = () => {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s;
  do {
    s = Array.from({ length: 6 }, () => c[crypto.randomInt(c.length)]).join('');
  } while (db.rooms[s]);
  return s;
};
const getRoom = req => db.rooms[String(req.params.id).toUpperCase()];
const pub = r => ({
  id: r.id,
  title: r.title,
  host: r.host,
  created: r.created,
  plays: r.attempts.length,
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
const saveLive = (r, b) => {
  if (!str(b.name, 20)) return;
  const e = tally(r, b);
  (r.live = r.live || {})['_' + e.name.toLowerCase()] = e;
  save();
};

app.post('/api/rooms', (req, res) => {
  const b = req.body || {},
    raw = (Array.isArray(b.questions) ? b.questions : []).slice(0, 100);
  const questions = raw.map(clean),
    bad = questions.findIndex(x => !x);
  if (!str(b.title, 80) || !raw.length)
    return res.status(400).json({ error: 'Add a title and at least one question first.' });
  if (bad >= 0) return res.status(400).json({ error: `Question ${bad + 1} is incomplete.` });
  const id = newCode();
  db.rooms[id] = {
    id,
    title: str(b.title, 80),
    host: str(b.host, 20) || 'Anonymous',
    created: Date.now(),
    questions,
    attempts: [],
  };
  save();
  res.json({ id });
});

app.get('/api/rooms/:id', (req, res) => {
  const r = getRoom(req);
  r ? res.json(pub(r)) : res.status(404).json({ error: 'Room not found. Please check the code.' });
});

app.post('/api/rooms/:id/progress', (req, res) => {
  const r = getRoom(req);
  if (!r) return res.status(404).json({ error: 'Room not found' });
  saveLive(r, req.body || {});
  res.json({ ok: true });
});

// Feedback only. The real score is worked out again in /submit, so the browser cannot fake it.
app.post('/api/rooms/:id/check', (req, res) => {
  const r = getRoom(req);
  if (!r) return res.status(404).json({ error: 'Room not found' });
  const q = r.questions[+req.body.i];
  if (!q) return res.status(400).json({ error: 'Bad question' });
  saveLive(r, req.body);
  res.json({
    ok: grade(q, req.body),
    correct: (q.type || 'mcq') === 'id' ? -1 : q.correct,
    answers: q.answers || [],
  });
});

app.post('/api/rooms/:id/submit', (req, res) => {
  const r = getRoom(req);
  if (!r) return res.status(404).json({ error: 'Room not found' });
  const { name, avatar, answers } = req.body || {};
  const n = str(name, 20);
  if (!n) return res.status(400).json({ error: 'Name required' });
  let points = 0,
    correct = 0;
  r.questions.forEach((q, i) => {
    const a = (answers || [])[i] || {};
    if (grade(q, a)) {
      const lim = q.time * 1000,
        ms = Math.min(Math.max(+a.ms || 0, 0), lim);
      points += Math.round(500 + 500 * (1 - ms / lim));
      correct++;
    }
  });
  const at = {
    name: n,
    avatar: str(avatar, 24),
    points,
    correct,
    total: r.questions.length,
    score: Math.round((correct / r.questions.length) * 100),
    at: Date.now(),
  };
  r.attempts.push(at);
  if (r.live) delete r.live['_' + n.toLowerCase()];
  save();
  res.json(at);
});

app.get('/api/rooms/:id/leaderboard', (req, res) => {
  const r = getRoom(req);
  if (!r) return res.status(404).json({ error: 'Room not found' });
  // One row per nickname (ignoring case), showing that player’s highest-scoring attempt.
  const best = new Map();
  for (const a of r.attempts) {
    const k = a.name.toLowerCase(),
      cur = best.get(k);
    if (!cur) best.set(k, { ...a, attempts: 1 });
    else {
      cur.attempts++;
      if (a.points > cur.points) Object.assign(cur, a, { attempts: cur.attempts });
    }
  }
  addLive(best, Object.values(r.live || {}));
  const board = [...best.values()].sort((a, b) => b.points - a.points || b.score - a.score || a.at - b.at);
  res.json({ board, plays: r.attempts.length });
});

app.listen(process.env.PORT || 3000, () =>
  console.log('KwickQuizz running on port ' + (process.env.PORT || 3000)),
);
