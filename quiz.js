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
const record = (room, b) => ({
  name: str(b.name, 20), avatar: str(b.avatar, 24), at: Date.now(), aid: str(b.run, 40),
  answers: usable(room, b.answers).map(([q, a]) => ({ qid: q.id, t: q.type, choice: +a.choice, text: str(a.text, 100),
    pick: str(a.pick, 100), n: +a.n || 0, ms: Math.max(+a.ms || 0, 0), lim: q.time * 1000 })),
});
const score = (room, rec, done) => {
  const { answers, aid, ...row } = rec;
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

async function handle(method, path, query, b, db) {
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
    id, title: r.title, host: r.host, created: r.created, rev, claimable: !r.key, plays: (await db.attempts(id)).length,
    questions: r.questions.map(q => ({ id: q.id, type: q.type, q: q.q, time: q.time,
      options: q.type === 'tf' || q.type === 'mtf' ? ['True', 'False'] : q.options || [] })),
  }];
  if (action === 'leaderboard' && !post) {
    const all = await db.attempts(id), best = new Map(), first = new Map();
    // Attempts are stored in the order they were finished, so the earliest one per nickname is the first attempt.
    for (const a of all) {
      const s = score(r, a, true), k = s.name.toLowerCase(), cur = best.get(k);
      const n = (cur ? cur.attempts : 0) + 1;
      if (!first.has(k)) first.set(k, { ...s, attempts: n });
      // bestAt is which attempt (1st, 2nd, ...) produced the highest score. A tie keeps the earlier attempt.
      best.set(k, !cur || s.points > cur.points ? { ...s, attempts: n, bestAt: n } : { ...cur, attempts: n });
    }
    for (const a of await db.live(id)) {
      const s = score(r, a, false), k = s.name.toLowerCase(), cur = best.get(k);
      const done = cur ? cur.attempts : 0;
      const state = Date.now() - s.at < 120000 ? 'live' : 'idle';
      // A player who has not finished any attempt yet is still on their first one.
      if (!first.has(k)) first.set(k, { ...s, attempts: 0, bestAt: 1, state });
      if (!cur || s.points > cur.points) best.set(k, { ...s, attempts: done, bestAt: done + 1, state });
    }
    const byPoints = (a, c) => c.points - a.points || c.score - a.score || a.at - c.at;
    const board = [...best.values()].sort(byPoints), firsts = [...first.values()].sort(byPoints);
    const mine = query.aid && all.find(a => a.aid === query.aid);
    return [200, { board, firsts, plays: all.length, mine: mine ? { ...score(r, mine, true), aid: mine.aid } : null }];
  }
  if (!post) return fail(404, 'Not found');

  // Rooms made before host keys existed have no owner. The first person to claim one becomes its host.
  if (action === 'claim') {
    if (r.key) return fail(403, 'This quiz already has a host.');
    const key = rand(32);
    return (await db.update({ ...r, key: await hash(key) }, found.raw)) ? [200, { key }] : fail(409, 'Someone just claimed this quiz.');
  }

  if (action === 'source' || action === 'edit' || action === 'delete') {
    if (!r.key || (await hash(str(b.key, 64))) !== r.key) return fail(403, 'Only the host can ' + (action === 'delete' ? 'delete' : 'edit') + ' this quiz.');
    if (action === 'delete') return (await db.remove(id), [200, { ok: true }]);
    if (action === 'source') return [200, { title: r.title, host: r.host, rev, questions: r.questions }];
    const p = parse(b), stale = 'This quiz was changed somewhere else. Discard your changes and try again.';
    if (p.error) return fail(400, p.error);
    if (+b.rev !== rev) return fail(409, stale);
    const used = new Set();
    p.questions.forEach((q, i) => {
      const old = p.raw[i].id;
      q.id = r.questions.some(x => x.id === old) && !used.has(old) ? old : rand(8);
      used.add(q.id);
    });
    const next = { ...r, title: p.title, host: p.host, questions: p.questions, rev: rev + 1 };
    return (await db.update(next, found.raw)) ? [200, { id }] : fail(409, stale);
  }

  // A player holding an older copy of the quiz has to reload it before answering or submitting.
  if ((action === 'check' || action === 'submit') && +b.rev !== rev) {
    if (!(action === 'submit' && (await db.attempts(id)).some(a => a.aid === b.run))) return fail(409, 'The host updated this quiz.');
  }
  const rec = record(r, b);
  if (!rec.name) return fail(400, 'Name required');
  if (action === 'progress' || action === 'check') await db.setLive(id, rec);
  if (action === 'progress') return [200, { ok: true }];
  if (action === 'check') {
    const q = r.questions.find(x => x.id === b.qid), a = rec.answers.find(x => x.qid === b.qid);
    if (!q || !a) return fail(409, 'The host updated this quiz.');
    return [200, { ok: grade(q, a), correct: q.type === 'id' ? -1 : q.correct, answers: q.answers || [], points: score(r, rec).points }];
  }
  if (action === 'submit') {
    // The same run sent twice (for example after a reload) is only counted once.
    let saved = rec.aid && (await db.attempts(id)).find(a => a.aid === rec.aid);
    if (!saved) await db.addAttempt(id, (saved = rec));
    await db.delLive(id, rec.name);
    return [200, { ...score(r, saved, true), aid: saved.aid }];
  }
  return fail(404, 'Not found');
}

module.exports = { handle };
