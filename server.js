const express = require('express'),
  fs = require('fs'),
  path = require('path'),
  quiz = require('./quiz');
globalThis.crypto = globalThis.crypto || require('crypto').webcrypto;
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

const lower = n => '_' + n.toLowerCase();
const store = {
  get: id => db.rooms[id] && { room: structuredClone(db.rooms[id]), raw: db.rooms[id].rev },
  insert: r => !db.rooms[r.id] && ((db.rooms[r.id] = { ...r, attempts: [] }), save(), true),
  update: (r, rev) => db.rooms[r.id].rev === rev && ((db.rooms[r.id] = { ...db.rooms[r.id], ...r, attempts: db.rooms[r.id].attempts, live: db.rooms[r.id].live }), save(), true),
  remove: id => (delete db.rooms[id], save()),
  attempts: id => db.rooms[id].attempts,
  addAttempt: (id, a) => (db.rooms[id].attempts.push(a), save()),
  live: id => Object.values(db.rooms[id].live || {}),
  setLive: (id, a) => (((db.rooms[id].live = db.rooms[id].live || {})[lower(a.name)] = a), save()),
  delLive: (id, n) => (delete (db.rooms[id].live || {})[lower(n)], save()),
};

app.use('/api', async (req, res) => {
  const [status, data] = await quiz.handle(req.method, '/api' + req.path, req.query, req.body || {}, store);
  res.status(status).json(data);
});

app.listen(process.env.PORT || 3000, () => console.log('KwickQuizz running on port ' + (process.env.PORT || 3000)));
