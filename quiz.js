// Shared by server.js (local) and worker.js (Cloudflare). Scores are recalculated from the saved
// answers on every read, so editing an answer key updates every past response at once.
const str = (s, n) => String(s || '').trim().slice(0, n);
const rand = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');
const hash = async s => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), b => b.toString(16).padStart(2, '0')).join('');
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
// Rooms saved before editing existed have no question ids, so number them by position.
const withIds = r => (r.questions.forEach((q, i) => { q.id = q.id || 'q' + i; q.type = q.type || 'mcq'; }), r);

const grade = (q, a) => {
  const typed = () => (q.answers || []).some(s => norm(s) === norm(a.text));
  if (q.type === 'id') return typed();
  let c = a.choice;
  if (q.type === 'mcq' && a.pick && q.options[c] !== a.pick) {
    // Follow the option the player picked if it moved. A reworded option keeps its position.
    const i = q.options.indexOf(a.pick);
    c = i >= 0 ? i : q.options.length === a.n ? c : -1;
  }
  if (c !== q.correct) return false;
  return q.type === 'mtf' && q.correct === 1 ? typed() : true;
};

// Keep one answer per existing question. A deleted or retyped question no longer counts.
const usable = (room, answers) => {
  const seen = new Set();
  return (Array.isArray(answers) ? answers : []).flatMap(a => {
    const q = a && room.questions.find(x => x.id === a.qid);
    if (!q || a.t !== q.type || seen.has(q.id)) return [];
    seen.add(q.id);
    return [[q, a]];
  });
};
const record = (room, b, pk) => ({
  name: str(b.name, 20), avatar: str(b.avatar, 24), at: Date.now(), aid: str(b.run, 40), pk,
  aka: list(b.aka).slice(0, 6).map(x => x.slice(0, 20)),
  answers: usable(room, b.answers).map(([q, a]) => ({ qid: q.id, t: q.type, choice: +a.choice, text: str(a.text, 100),
    pick: str(a.pick, 100), n: +a.n || 0, ms: Math.max(+a.ms || 0, 0), lim: q.time * 1000 })),
});
const score = (room, rec, done) => {
  const { answers, aid, pk, aka, ...row } = rec;
  if (!answers) return row; // saved by an older version: nothing to regrade
  let points = 0, correct = 0;
  const list = usable(room, answers);
  for (const [q, a] of list) if (grade(q, a)) {
    correct++;
    points += Math.round(500 + 500 * (1 - Math.min(a.ms, a.lim) / a.lim));
  }
  // A finished player is not penalised for questions added after they submitted.
  const total = done ? list.length : room.questions.length;
  return { ...row, points, correct, total, answered: list.length, score: total ? Math.round((correct / total) * 100) : 0 };
};

const parse = b => {
  const raw = (Array.isArray(b.questions) ? b.questions : []).slice(0, 100), questions = raw.map(clean);
  const bad = questions.findIndex(x => !x), title = str(b.title, 80);
  if (!title || !raw.length) return { error: 'Add a title and at least one question first.' };
  if (bad >= 0) return { error: `Question ${bad + 1} is incomplete.` };
  return { raw, questions, title, host: str(b.host, 20) || 'Anonymous' };
};
const fail = (status, error) => [status, { error }];
const hostName = async (db, r) => {
  if (!r.hostPk) return r.host;
  const p = await db.kvGet('P:' + ((await db.kvGet('A:' + r.hostPk)) || r.hostPk));
  return (p && p.name) || r.host;
};


const lower = s => String(s || '').toLowerCase();
const hex = buf => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
const enc = new TextEncoder();
const kdf = async (pw, salt) =>
  hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 100000 },
    await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']), 256));
const same = (a, c) => a.length === c.length && [...a].reduce((d, ch, i) => d | (ch.charCodeAt(0) ^ c.charCodeAt(i)), 0) === 0;

// ---- Who is playing? ----
// A signed-in account sends its session token. A guest sends a secret that only lives in that browser.
// Only a hash of it is stored, so a leaderboard never exposes anything that could be used to pose as someone.
const sessionOf = async (db, token) => {
  const x = token && (await db.kvGet('S:' + (await hash(str(token, 64)))));
  return x && x.exp > Date.now() ? x : null;
};
const who = async (db, b) => {
  const x = await sessionOf(db, b.token);
  if (x) return { pk: 'u' + x.uid, uid: x.uid };
  const g = str(b.guest, 64);
  return g.length >= 16 ? { pk: 'g' + (await hash(g)).slice(0, 24) } : null;
};
// What the player is currently called. Every room reads this, so a rename shows up everywhere at once.
const setProfile = async (db, pk, name, avatar, aka) => {
  const cur = await db.kvGet('P:' + pk), next = { name, avatar, aka: list(aka).slice(0, 6).map(x => x.slice(0, 20)) };
  if (!cur || JSON.stringify(cur) !== JSON.stringify(next)) await db.kvPut('P:' + pk, next);
};
const publicUser = u => ({ username: u.username || '', name: u.name, avatar: u.avatar, google: !!u.google, email: u.email || '' });
// Scores a guest earned before signing in are added to the account they sign in to.
const linkGuest = async (db, b, pk) => {
  const g = str(b.guest, 64);
  if (g.length >= 16) await db.kvAdd('A:g' + (await hash(g)).slice(0, 24), pk);
};
const newSession = async (db, uid) => {
  const token = rand(40);
  await db.kvPut('S:' + (await hash(token)), { uid, exp: Date.now() + 60 * 864e5 });
  return token;
};

async function auth(method, path, b, db) {
  if (method === 'GET' && path === '/api/config') return [200, { google: db.googleId || '' }];
  if (method !== 'POST' || !/^\/api\/(auth\/\w+|profile)$/.test(path)) return null;
  const done = async u => [200, { token: await newSession(db, u.id), user: publicUser(u) }];
  const out = fail(401, 'You are signed out. Please sign in again.');
  switch (path) {
    case '/api/auth/signup': {
      const username = str(b.username, 20), pw = String(b.password || '');
      if (!/^[A-Za-z0-9_.]{3,20}$/.test(username)) return fail(400, 'Username must be 3 to 20 characters: letters, numbers, dots or underscores.');
      if (pw.length < 8 || pw.length > 100) return fail(400, 'Password must be at least 8 characters.');
      if (b.terms !== true) return fail(400, 'Please accept the Terms and Conditions to create an account.');
      const id = rand(12);
      if (!(await db.kvAdd('N:' + lower(username), id))) return fail(409, 'That username is taken. Try another one.');
      const salt = rand(16), name = str(b.name, 20) || username, avatar = str(b.avatar, 24);
      const u = { id, username, name, avatar, pass: salt + '$' + (await kdf(pw, salt)), created: Date.now(), terms: Date.now() };
      await db.kvPut('U:' + id, u);
      await setProfile(db, 'u' + id, name, avatar, b.aka);
      await linkGuest(db, b, 'u' + id);
      return done(u);
    }
    case '/api/auth/login': {
      const id = await db.kvGet('N:' + lower(str(b.username, 20))), u = id && (await db.kvGet('U:' + id));
      const bad = fail(401, 'Wrong username or password.');
      if (!u || !u.pass) return bad;
      if (u.lock > Date.now()) return fail(429, 'Too many tries. Wait a few minutes, then try again.');
      const [salt, h] = u.pass.split('$');
      if (!same(await kdf(String(b.password || ''), salt), h)) {
        u.fails = (u.fails || 0) + 1;
        if (u.fails >= 5) [u.lock, u.fails] = [Date.now() + 5 * 60000, 0];
        await db.kvPut('U:' + id, u);
        return bad;
      }
      if (u.fails || u.lock) await db.kvPut('U:' + id, { ...u, fails: 0, lock: 0 });
      await linkGuest(db, b, 'u' + id);
      return done(u);
    }
    case '/api/auth/google': {
      if (!db.googleId) return fail(400, 'Google sign-in is not set up yet.');
      const res = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(str(b.credential, 4000)));
      const t = await res.json().catch(() => ({}));
      if (!res.ok || t.aud !== db.googleId || !/^(https:\/\/)?accounts\.google\.com$/.test(t.iss) || +t.exp * 1000 < Date.now())
        return fail(401, 'Google sign-in failed. Please try again.');
      let id = await db.kvGet('G:' + t.sub), u = id && (await db.kvGet('U:' + id));
      if (!u) {
        if (b.terms !== true) return [400, { error: 'New here? Open Sign up and accept the Terms and Conditions first.', needTerms: true }];
        id = rand(12);
        u = { id, username: '', google: true, email: str(t.email, 80), name: str(b.name || t.given_name || t.name, 20) || 'Player',
          avatar: str(b.avatar, 24), created: Date.now(), terms: Date.now() };
        await db.kvPut('U:' + id, u);
        await db.kvPut('G:' + t.sub, id);
        await setProfile(db, 'u' + id, u.name, u.avatar, b.aka);
      }
      await linkGuest(db, b, 'u' + id);
      return done(u);
    }
    case '/api/auth/me': {
      const x = await sessionOf(db, b.token), u = x && (await db.kvGet('U:' + x.uid));
      return u ? [200, { user: publicUser(u) }] : out;
    }
    case '/api/auth/logout':
      if (b.token) await db.kvDel('S:' + (await hash(str(b.token, 64))));
      return [200, { ok: true }];
    case '/api/auth/sync': {
      // Joined rooms and host keys follow the account to any device.
      const x = await sessionOf(db, b.token);
      if (!x) return out;
      if (b.data) {
        const d = b.data, keys = {};
        const mine = (Array.isArray(d.mine) ? d.mine : []).slice(0, 100)
          .map(r => ({ id: str(r && r.id, 12).toUpperCase(), title: str(r && r.title, 80), at: +(r && r.at) || 0 })).filter(r => r.id);
        Object.entries(d.keys && typeof d.keys === 'object' ? d.keys : {}).slice(0, 100).forEach(([k, v]) => (keys[str(k, 12).toUpperCase()] = str(v, 64)));
        await db.kvPut('D:' + x.uid, { mine, keys });
      }
      return [200, { data: (await db.kvGet('D:' + x.uid)) || { mine: [], keys: {} } }];
    }
    case '/api/profile': {
      const w = await who(db, b), name = str(b.name, 20), avatar = str(b.avatar, 24);
      if (!w || !name) return fail(400, 'Name required');
      await setProfile(db, w.pk, name, avatar, b.aka);
      const u = w.uid && (await db.kvGet('U:' + w.uid));
      if (u) await db.kvPut('U:' + w.uid, { ...u, name, avatar });
      return [200, { ok: true }];
    }
  }
  return null;
}

async function handle(method, path, query, b, db) {
  const hit = await auth(method, path, b, db);
  if (hit) return hit;
  // Tells a browser which of its saved rooms no longer exist, so it can drop them from its lists.
  if (method === 'POST' && path === '/api/rooms/exists') {
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).slice(0, 100).map(x => str(x, 12).toUpperCase()))];
    return [200, { gone: (await Promise.all(ids.map(async id => ((await db.get(id)) ? null : id)))).filter(Boolean) }];
  }
  const m = path.match(/^\/api\/rooms(?:\/([^/]+)(?:\/(check|progress|submit|leaderboard|source|edit|claim|delete))?)?\/?$/);
  if (!m) return fail(404, 'Not found');
  const [, rawId, action] = m, post = method === 'POST';

  if (!rawId) {
    const p = post && parse(b);
    if (!p || p.error) return fail(400, p.error || 'Bad request');
    const key = rand(32);
    p.questions.forEach(q => (q.id = rand(8)));
    const room = { title: p.title, host: p.host, questions: p.questions, created: Date.now(), rev: 1, key: await hash(key) };
    // A host who uses their own name stays linked to their profile, so renaming updates every room they made.
    const w = b.linkHost && (await who(db, b));
    if (w) room.hostPk = w.pk;
    for (let t = 0; t < 5; t++) {
      const id = rand(6);
      if (await db.insert({ id, ...room })) return [200, { id, key }];
    }
    return fail(500, 'Could not create a room. Try again.');
  }

  const id = rawId.toUpperCase(), found = await db.get(id);
  if (!found) return fail(404, 'Room not found. Please check the code.');
  const r = withIds(found.room), rev = r.rev || 1;

  if (!action && !post) return [200, {
    id, title: r.title, host: await hostName(db, r), created: r.created, rev, claimable: !r.key, plays: (await db.attempts(id)).length,
    questions: r.questions.map(q => ({ id: q.id, type: q.type, q: q.q, time: q.time,
      options: q.type === 'tf' || q.type === 'mtf' ? ['True', 'False'] : q.options || [] })),
  }];
  if (action === 'leaderboard' && !post) {
    const all = await db.attempts(id), live = await db.live(id), recs = [...all, ...live];
    // Players are told apart by who they are, not by what they are called. A guest who later signs in is the same player.
    const al = await db.kvMany([...new Set(recs.map(a => a.pk).filter(Boolean))].map(p => 'A:' + p));
    const canon = pk => al['A:' + pk] || pk;
    const pks = [...new Set(recs.filter(a => a.pk).map(a => canon(a.pk)))];
    const prof = await db.kvMany(pks.map(p => 'P:' + p));
    // Scores saved before accounts existed only have a nickname. They join the player who uses (or used) that nickname.
    const names = new Map();
    for (const a of recs) if (a.pk) for (const n of [a.name, ...(a.aka || [])]) names.has(lower(n)) || !n || names.set(lower(n), canon(a.pk));
    for (const pk of pks) { const p = prof['P:' + pk]; if (p) for (const n of [p.name, ...(p.aka || [])]) names.has(lower(n)) || !n || names.set(lower(n), pk); }
    const keyOf = a => (a.pk ? canon(a.pk) : names.get(lower(a.name)) || 'n:' + lower(a.name));
    const face = (k, s) => (prof['P:' + k] ? { name: prof['P:' + k].name, avatar: prof['P:' + k].avatar } : { name: s.name, avatar: s.avatar });
    const best = new Map(), first = new Map();
    // Attempts are stored in the order they were finished, so the earliest one per player is the first attempt.
    for (const a of all) {
      const s = score(r, a, true), k = keyOf(a), cur = best.get(k), n = (cur ? cur.attempts : 0) + 1, row = { ...s, ...face(k, s), k };
      if (!first.has(k)) first.set(k, { ...row, attempts: n });
      // bestAt is which attempt (1st, 2nd, ...) produced the highest score. A tie keeps the earlier attempt.
      best.set(k, !cur || s.points > cur.points ? { ...row, attempts: n, bestAt: n } : { ...cur, attempts: n });
    }
    for (const [k, f] of first) f.attempts = best.get(k).attempts;
    for (const a of live) {
      const s = score(r, a, false), k = keyOf(a), cur = best.get(k), done = cur ? cur.attempts : 0;
      const state = Date.now() - s.at < 120000 ? 'live' : 'idle', row = { ...s, ...face(k, s), k };
      // A player who has not finished any attempt yet is still on their first one.
      if (!first.has(k)) first.set(k, { ...row, attempts: 0, bestAt: 1, state });
      if (!cur || s.points > cur.points) best.set(k, { ...row, attempts: done, bestAt: done + 1, state });
    }
    const byPoints = (a, c) => c.points - a.points || c.score - a.score || a.at - c.at;
    const board = [...best.values()].sort(byPoints), firsts = [...first.values()].sort(byPoints);
    const m = query.aid && all.find(a => a.aid === query.aid), mk = m && keyOf(m);
    return [200, { board, firsts, plays: all.length, mine: m ? { ...score(r, m, true), ...face(mk, m), aid: m.aid, k: mk } : null }];
  }
  if (!post) return fail(404, 'Not found');

  // Rooms made before host keys existed have no owner. The first person to claim one becomes its host.
  if (action === 'claim') {
    if (r.key) return fail(403, 'This quiz already has a host.');
    const key = rand(32);
    const w = await who(db, b), next = { ...r, key: await hash(key) };
    if (w && lower(b.name) === lower(r.host)) next.hostPk = w.pk;
    return (await db.update(next, found.raw)) ? [200, { key }] : fail(409, 'Someone just claimed this quiz.');
  }

  if (action === 'source' || action === 'edit' || action === 'delete') {
    if (!r.key || (await hash(str(b.key, 64))) !== r.key) return fail(403, 'Only the host can ' + (action === 'delete' ? 'delete' : 'edit') + ' this quiz.');
    if (action === 'delete') return (await db.remove(id), [200, { ok: true }]);
    if (action === 'source') return [200, { title: r.title, host: await hostName(db, r), rev, questions: r.questions }];
    const p = parse(b), stale = 'This quiz was changed somewhere else. Discard your changes and try again.';
    if (p.error) return fail(400, p.error);
    if (+b.rev !== rev) return fail(409, stale);
    const used = new Set();
    p.questions.forEach((q, i) => {
      const old = p.raw[i].id;
      q.id = r.questions.some(x => x.id === old) && !used.has(old) ? old : rand(8);
      used.add(q.id);
    });
    const next = { ...r, title: p.title, host: p.host, questions: p.questions, rev: rev + 1 }, w = await who(db, b);
    if (w) b.linkHost ? (next.hostPk = w.pk) : delete next.hostPk;
    return (await db.update(next, found.raw)) ? [200, { id }] : fail(409, stale);
  }

  // A player holding an older copy of the quiz has to reload it before answering or submitting.
  if ((action === 'check' || action === 'submit') && +b.rev !== rev) {
    if (!(action === 'submit' && (await db.attempts(id)).some(a => a.aid === b.run))) return fail(409, 'The host updated this quiz.');
  }
  const w = await who(db, b), rec = record(r, b, w && w.pk);
  if (!rec.name) return fail(400, 'Name required');
  const lk = rec.pk || lower(rec.name); // where this player's unfinished run is kept
  if (action === 'progress' || action === 'check') await db.setLive(id, lk, rec);
  if (action === 'progress') {
    if (w) await setProfile(db, w.pk, rec.name, rec.avatar, b.aka);
    return [200, { ok: true }];
  }
  if (action === 'check') {
    const q = r.questions.find(x => x.id === b.qid), a = rec.answers.find(x => x.qid === b.qid);
    if (!q || !a) return fail(409, 'The host updated this quiz.');
    return [200, { ok: grade(q, a), correct: q.type === 'id' ? -1 : q.correct, answers: q.answers || [], points: score(r, rec).points }];
  }
  if (action === 'submit') {
    // The same run sent twice (for example after a reload) is only counted once.
    let saved = rec.aid && (await db.attempts(id)).find(a => a.aid === rec.aid);
    if (!saved) await db.addAttempt(id, (saved = rec));
    if (w) await setProfile(db, w.pk, rec.name, rec.avatar, b.aka);
    // Clear the unfinished run, including ones an older version saved under the nickname.
    for (const n of new Set([lk, lower(rec.name), ...rec.aka.map(lower)])) await db.delLive(id, n);
    return [200, { ...score(r, saved, true), aid: saved.aid }];
  }
  return fail(404, 'Not found');
}

module.exports = { handle };
