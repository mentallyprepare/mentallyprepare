'use strict';

// Behavioural ownership (IDOR) tests.
//
// test/idor.test.js scans the source for body-carried user ids. This file
// checks the behaviour instead: it boots the real server, seeds two matched
// pairs plus an unmatched user with unique marker text in every private
// table, then signs in as each user and confirms that
//   1. no read endpoint returns another user's private writing,
//   2. no write endpoint acts on a row that belongs to someone else, even when
//      the caller supplies that row's id or the other user's id,
//   3. every user-data endpoint refuses a request with no session, and
//   4. a signed-in member cannot reach admin endpoints.
//
// Pair A+B and pair C+D are both on day 4. E has no match. A positive control
// (A can see B's unsealed day-1 entry) proves the marker check would catch a
// leak rather than passing because nothing is returned at all.
//
// When a new endpoint reads or writes user data, add it to READ_ENDPOINTS or
// to the write checks below.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { startServer } = require('./helpers/server-harness');
const entryCrypto = require('../lib/entry-crypto');

// Run with journal encryption on, as production does. Private writing is
// seeded as ciphertext, and the leak checks look for the decrypted text.
process.env.ENTRIES_ENCRYPTION_KEY = entryCrypto.generateKey();
const enc = (t) => entryCrypto.encrypt(t);
const dec = (t) => entryCrypto.decrypt(t);

process.env.WALL_ENABLED = 'true';
process.env.ROOMS_ENABLED = 'true';
process.env.RAZORPAY_KEY_ID = 'rzp_test_ownership';
process.env.RAZORPAY_KEY_SECRET = 'ownership-test-secret';

const { ready, createUser, login, call, check, finish } = startServer({ port: 9891, name: 'ownership' });

// Every GET endpoint that returns data about the signed-in member.
const READ_ENDPOINTS = [
  '/api/me',
  '/api/partner-status',
  '/api/partner-wrote-today',
  '/api/journey/archive',
  '/api/my-data',
  '/api/consent',
  '/api/push/preferences',
  '/api/tonights-question',
  '/api/tonights-question/history',
  '/api/shelf',
  '/api/silent/mine',
  '/api/silent/feed',
  '/api/pay/history',
  '/api/daily-note',
  '/api/daily-notes/archive',
  '/api/sealed-room',
  '/api/presence',
  '/api/wall/feed',
  '/api/wall/match-requests',
  '/api/rooms',
];

// Endpoints that must refuse a request with no session. Bodies are irrelevant:
// the session check runs first.
const AUTH_REQUIRED_LISTED = [
  // /api/presence is a public "someone wrote recently" signal with no user data.
  ...READ_ENDPOINTS.filter((p) => p !== '/api/presence').map((p) => ['GET', p]),
  ['POST', '/api/entry'], ['POST', '/api/comment'], ['POST', '/api/react'],
  ['POST', '/api/report'], ['POST', '/api/block-partner'], ['POST', '/api/switch-partner'],
  ['POST', '/api/rematch-request'], ['POST', '/api/reveal'], ['POST', '/api/quiet-night'],
  ['POST', '/api/continue-solo'], ['POST', '/api/partner-reminder'], ['POST', '/api/nudge/dismiss'],
  ['POST', '/api/profile'], ['POST', '/api/profile/basics'], ['POST', '/api/consent/withdraw'],
  ['POST', '/api/scan'], ['POST', '/api/scan/start'], ['POST', '/api/waiting-entry'],
  ['POST', '/api/tonights-question'], ['POST', '/api/push/subscribe'], ['POST', '/api/push/unsubscribe'],
  ['POST', '/api/push/preferences'], ['POST', '/api/push/native/subscribe'], ['POST', '/api/push/native/unsubscribe'],
  ['PUT', '/api/shelf/film'], ['DELETE', '/api/shelf/film'], ['GET', '/api/shelf/user/1'],
  ['POST', '/api/silent'], ['DELETE', '/api/silent/x'], ['POST', '/api/silent/x/resonate'],
  ['POST', '/api/pay/razorpay/create'], ['POST', '/api/pay/razorpay/verify'], ['POST', '/api/pay/stripe/create'],
  ['POST', '/api/daily-note/open'], ['POST', '/api/daily-note/feedback'], ['POST', '/api/sealed-room/pick'],
  ['POST', '/api/wall/post'], ['POST', '/api/wall/react'], ['POST', '/api/wall/match-request'], ['POST', '/api/wall/match-respond'],
  ['GET', '/api/rooms/ownership/cards'], ['POST', '/api/rooms/ownership/cards'], ['GET', '/api/cards/1/comments'],
  ['POST', '/api/cards/1/comments'], ['POST', '/api/cards/1/react'], ['POST', '/api/comments/1/report'],
  ['DELETE', '/api/account'], ['GET', '/api/silent/presence'],
];
const AUTH_REQUIRED = withRoutes(AUTH_REQUIRED_LISTED, 'requireAuth');

// Every route registered with a given guard in server.js and routes/*.js,
// with path parameters filled in, so a new route is covered as soon as it
// exists. The hand lists below stay as a floor in case a registration spans
// lines the scan cannot read.
function routesGuardedBy(guard, pathPattern) {
  const root = path.join(__dirname, '..');
  const files = ['server.js', ...fs.readdirSync(path.join(root, 'routes')).filter((f) => f.endsWith('.js')).map((f) => path.join('routes', f))];
  const sample = { slug: 'ownership', id: '1', cardId: '1', commentId: '1', userId: '1' };
  const found = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    for (const m of src.matchAll(/app\.(get|post|put|delete|patch)\(\s*['"`]([^'"`]+)['"`]([^\n]*)/g)) {
      if (!new RegExp(`\\b${guard}\\b`).test(m[3]) && !(pathPattern && pathPattern.test(m[2]))) continue;
      found.push([m[1].toUpperCase(), m[2].replace(/:(\w+)/g, (_, k) => sample[k] || 'x')]);
    }
  }
  return found;
}
function withRoutes(list, guard, pathPattern) {
  const seen = new Set(list.map(([m, p]) => `${m} ${p}`));
  return [...list, ...routesGuardedBy(guard, pathPattern).filter(([m, p]) => !seen.has(`${m} ${p}`) && seen.add(`${m} ${p}`))];
}

// Admin endpoints a member session must not reach.
const ADMIN_ENDPOINTS_LISTED = [
  ['GET', '/admin/me'], ['GET', '/admin/users'], ['GET', '/admin/reports'], ['GET', '/admin/stats'],
  ['GET', '/admin/export'], ['GET', '/admin/logs'], ['GET', '/admin/activity'], ['GET', '/admin/matches-debug'],
  ['GET', '/admin/return-prompt/preview'], ['GET', '/admin/silent-pending'],
  ['GET', '/admin/silent-flagged'], ['GET', '/admin/waitlist'], ['GET', '/admin/reauth-campaign/progress'],
  ['GET', '/api/admin/reengagement-users'], ['POST', '/admin/remove-user'], ['POST', '/admin/unmatch-user'],
  ['POST', '/admin/end-match'], ['POST', '/admin/manual-match'], ['POST', '/admin/run-matching'],
  ['POST', '/admin/create-verification-link'], ['POST', '/admin/dismiss-report'], ['POST', '/admin/report-status'],
  ['POST', '/admin/silent/approve/silent-A'], ['POST', '/admin/silent/reject/silent-A'], ['POST', '/admin/silent/cleanup'],
  ['POST', '/admin/reauth-campaign/start'], ['POST', '/admin/return-prompt/start'], ['POST', '/api/admin/invite'],
  ['POST', '/api/push/send-all'],
];
// Every /admin/* and /api/admin/* route counts as admin even if its guard is
// removed, except signing in and out and the two static HTML shells, which
// hold no data and load it through the guarded routes.
const ADMIN_ENDPOINTS = withRoutes(ADMIN_ENDPOINTS_LISTED, 'requireAdmin',
  /^\/(api\/)?admin\/(?!(login|logout|reminders|return-prompt)$)/);

const PEOPLE = ['A', 'B', 'C', 'D', 'E'];
const marker = (who, what) => `zq${who}${what}marker`.toLowerCase();

// Shared by design, and only on these endpoints: Tonight's Question shows
// other members' answers as anonymous "whispers", and Rooms is an anonymous
// public wall. Each is checked separately for identity fields. Anywhere else,
// these markers count as a leak.
// A partner's journal entries and replies are shown on /api/me (sealed until
// midnight). No other endpoint may return a partner's private writing.
const PARTNER_SHARED = {
  '/api/me': new Set(['entry', 'reply']),
};
const partnerOf = { A: 'B', B: 'A', C: 'D', D: 'C' };

const SHARED_BY_DESIGN = {
  '/api/tonights-question': new Set(['question']),
  '/api/rooms': new Set(['roomcard', 'roomcomment']),
};

(async () => {
  const db = await ready();
  const base = `http://127.0.0.1:${process.env.PORT}`;

  const ids = {};
  for (const who of PEOPLE) {
    ids[who] = createUser({
      name: `Person ${who}`,
      email: `owner-${who.toLowerCase()}@test.example`,
      college: `College ${who}`,
      archetype: who === 'A' || who === 'C' ? 'protector' : 'connector',
    });
  }
  const startMatch = (u1, u2) => db.prepare(
    "INSERT INTO matches (user1_id, user2_id, started_at) VALUES (?, ?, datetime('now', '-3 days'))",
  ).run(u1, u2).lastInsertRowid;
  const matchAB = startMatch(ids.A, ids.B);
  const matchCD = startMatch(ids.C, ids.D);
  const matchOf = { A: matchAB, B: matchAB, C: matchCD, D: matchCD };

  // Seed every private table with text unique to its owner.
  const seed = {
    entry: db.prepare('INSERT INTO entries (user_id, match_id, day, text, mood, prompt) VALUES (?, ?, 1, ?, ?, ?)'),
    comment: db.prepare('INSERT INTO comments (user_id, match_id, day, text) VALUES (?, ?, 1, ?)'),
    tq: db.prepare('INSERT INTO tonights_question_entries (user_id, prompt_index, text) VALUES (?, 0, ?)'),
    waiting: db.prepare('INSERT INTO waiting_entries (user_id, text) VALUES (?, ?)'),
    shelf: db.prepare("INSERT INTO shelf_items (user_id, kind, title, detail) VALUES (?, 'film', ?, ?)"),
    silent: db.prepare("INSERT INTO silent_lines (id, user_id, content, status, expires_at) VALUES (?, ?, ?, 'pending', datetime('now', '+1 day'))"),
    nudge: db.prepare("INSERT INTO nudges (user_id, match_id, type, message) VALUES (?, ?, 'test', ?)"),
    payment: db.prepare("INSERT INTO payments (user_id, provider, provider_order_id, amount, product, status) VALUES (?, 'razorpay', ?, 49900, ?, 'created')"),
  };
  const rowIds = { silent: {}, nudge: {}, order: {} };
  for (const who of PEOPLE) {
    const id = ids[who];
    if (matchOf[who]) {
      seed.entry.run(id, matchOf[who], enc(marker(who, 'entry')), 'x', marker(who, 'prompt'));
      seed.comment.run(id, matchOf[who], enc(marker(who, 'reply')));
      rowIds.nudge[who] = seed.nudge.run(id, matchOf[who], marker(who, 'nudge')).lastInsertRowid;
    } else {
      seed.waiting.run(id, enc(marker(who, 'waiting')));
    }
    seed.tq.run(id, enc(marker(who, 'question')));
    seed.shelf.run(id, marker(who, 'shelf'), marker(who, 'shelfdetail'));
    rowIds.silent[who] = `silent-${who}`;
    seed.silent.run(rowIds.silent[who], id, marker(who, 'silent'));
    rowIds.order[who] = `order_${who}`;
    seed.payment.run(id, rowIds.order[who], marker(who, 'product'));
  }

  const roomId = db.prepare("INSERT INTO rooms (slug, name) VALUES ('ownership', 'Ownership room')").run().lastInsertRowid;
  const cardA = db.prepare("INSERT INTO room_cards (room_id, author_id, support_need, body, expires_at) VALUES (?, ?, 'listen', ?, datetime('now', '+1 day'))")
    .run(roomId, ids.A, marker('A', 'roomcard')).lastInsertRowid;
  db.prepare('INSERT INTO room_comments (card_id, author_id, body) VALUES (?, ?, ?)').run(cardA, ids.B, marker('B', 'roomcomment'));

  const strangersOf = (who) => {
    if (who === 'A' || who === 'B') return ['C', 'D', 'E'];
    if (who === 'C' || who === 'D') return ['A', 'B', 'E'];
    return ['A', 'B', 'C', 'D'];
  };
  const leakedMarkers = (body, owners, endpoint) => {
    const text = JSON.stringify(body).toLowerCase();
    const shared = SHARED_BY_DESIGN[endpoint] || new Set();
    const found = [];
    for (const o of owners) {
      const re = new RegExp(`zq${o.toLowerCase()}([a-z]+)marker`, 'g');
      for (const m of text.matchAll(re)) if (!shared.has(m[1])) found.push(m[0]);
    }
    return [...new Set(found)];
  };

  const sessions = {};
  for (const who of PEOPLE) sessions[who] = await login(`owner-${who.toLowerCase()}@test.example`);

  // Some endpoints answer HTML or empty bodies; read text and parse when possible.
  // The server trusts one proxy hop, so a distinct X-Forwarded-For per request
  // keeps the per-IP rate limiters from answering 429 instead of the real check.
  let hop = 0;
  async function raw(session, method, urlPath, body) {
    hop++;
    const headers = { 'content-type': 'application/json', 'x-forwarded-for': `10.9.${hop >> 8 & 255}.${hop & 255}` };
    if (session) headers.cookie = session.cookie;
    const res = await fetch(base + urlPath, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json === null ? text : json };
  }

  // Whispers are tonight's answers only, and tonight's prompt rotates daily.
  // Move the seeded answers onto whatever prompt the server shows today.
  {
    const tq = await raw(sessions.E, 'GET', '/api/tonights-question');
    assert.strictEqual(tq.status, 200, JSON.stringify(tq.body));
    db.prepare('UPDATE tonights_question_entries SET prompt_index = ?').run(tq.body.promptIndex);
  }

  // ── Positive control ─────────────────────────────────────────────────────
  await check('control: A can read partner B\'s unsealed day-1 entry', async () => {
    const res = await call(sessions.A, 'GET', '/api/me');
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(JSON.stringify(res.body).toLowerCase().includes(marker('B', 'entry')),
      'B\'s entry should be visible to A, otherwise the leak checks below prove nothing');
  });

  // ── 1. Reads ─────────────────────────────────────────────────────────────
  for (const who of PEOPLE) {
    await check(`reads: ${who} sees no stranger's private writing on any endpoint`, async () => {
      const leaks = [];
      for (const p of READ_ENDPOINTS) {
        const res = await raw(sessions[who], 'GET', p);
        if (res.status !== 200) { leaks.push(`${p}: status ${res.status}, so the endpoint was not exercised`); continue; }
        const found = leakedMarkers(res.body, strangersOf(who), p);
        if (found.length) leaks.push(`${p}: ${found.join(', ')}`);
        const partner = partnerOf[who];
        if (partner) {
          const allowed = PARTNER_SHARED[p] || new Set();
          const fromPartner = leakedMarkers(res.body, [partner], p).filter((m) => !allowed.has(m.slice(3, -6)));
          if (fromPartner.length) leaks.push(`${p}: partner ${fromPartner.join(', ')}`);
        }
        if (/v1:[A-Za-z0-9_-]{8,}:/.test(JSON.stringify(res.body))) leaks.push(`${p}: returned ciphertext`);
      }
      assert.deepStrictEqual(leaks, []);
    });
  }

  await check('reads: Tonight\'s Question whispers carry no identity', async () => {
    const res = await raw(sessions.E, 'GET', '/api/tonights-question');
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(Array.isArray(res.body.whispers) && res.body.whispers.length > 0, 'control: whispers are returned');
    for (const w of res.body.whispers) {
      assert.deepStrictEqual(Object.keys(w).sort(), ['created_at', 'mood', 'text']);
    }
    const text = JSON.stringify(res.body);
    for (const who of ['A', 'B', 'C', 'D']) {
      assert.ok(!text.includes(`Person ${who}`) && !text.includes(`College ${who}`) && !text.includes(`owner-${who.toLowerCase()}@`));
    }
  });

  await check('reads: Rooms cards and comments carry no author identity', async () => {
    const cards = await raw(sessions.C, 'GET', '/api/rooms/ownership/cards');
    assert.strictEqual(cards.status, 200, JSON.stringify(cards.body));
    assert.ok(JSON.stringify(cards.body).includes(marker('A', 'roomcard')), 'control: the card is listed');
    const comments = await raw(sessions.C, 'GET', `/api/cards/${cardA}/comments`);
    assert.strictEqual(comments.status, 200, JSON.stringify(comments.body));
    for (const body of [cards.body, comments.body]) {
      const text = JSON.stringify(body);
      assert.ok(!/author_?id|user_?id|"email"|person [a-e]|college [a-e]/i.test(text), text);
    }
  });

  await check('reads: a partner\'s pre-match waiting entry, shelf memory and silent lines stay private', async () => {
    // E has no partner; A and B never see E's waiting entry. Covered above,
    // but assert the specific tables so a regression names itself.
    for (const who of ['A', 'B', 'C', 'D']) {
      const res = await raw(sessions[who], 'GET', '/api/my-data');
      const text = JSON.stringify(res.body).toLowerCase();
      assert.ok(!text.includes(marker('E', 'waiting')), `${who} export includes E's waiting entry`);
    }
  });

  await check('reads: /api/shelf/user/:id returns 404 for anyone but the partner', async () => {
    for (const [viewer, target] of [['C', 'A'], ['E', 'A'], ['A', 'C'], ['A', 'E'], ['E', 'E']]) {
      const res = await raw(sessions[viewer], 'GET', `/api/shelf/user/${ids[target]}`);
      if (viewer === target) continue;
      assert.strictEqual(res.status, 404, `${viewer} -> ${target}: ${res.status}`);
      assert.deepStrictEqual(leakedMarkers(res.body, [target]), []);
    }
    // Control: the partner sees what has unlocked (song_a on day 3), and not
    // the film (day 21) or the memory (never shown to a partner).
    db.prepare("INSERT INTO shelf_items (user_id, kind, title, detail) VALUES (?, 'song_a', ?, '')").run(ids.B, marker('B', 'song'));
    db.prepare("INSERT INTO shelf_items (user_id, kind, title, detail) VALUES (?, 'memory', ?, '')").run(ids.B, marker('B', 'memory'));
    const partner = await raw(sessions.A, 'GET', `/api/shelf/user/${ids.B}`);
    assert.strictEqual(partner.status, 200, JSON.stringify(partner.body));
    const kinds = partner.body.items.map((i) => i.kind);
    assert.deepStrictEqual(kinds, ['song_a'], JSON.stringify(partner.body));
    assert.deepStrictEqual(leakedMarkers(partner.body, ['B']), ['zqbsongmarker']);
    const missing = await raw(sessions.A, 'GET', '/api/shelf/user/999999');
    assert.strictEqual(missing.status, 404);
  });

  // ── 2. Writes that carry someone else's row id ──────────────────────────
  await check('writes: C cannot delete A\'s silent line by id', async () => {
    const res = await raw(sessions.C, 'DELETE', `/api/silent/${rowIds.silent.A}`);
    assert.ok([403, 404].includes(res.status), `status ${res.status}`);
    const row = db.prepare('SELECT status, deleted_at FROM silent_lines WHERE id = ?').get(rowIds.silent.A);
    assert.strictEqual(row.status, 'pending');
    assert.strictEqual(row.deleted_at, null);
  });

  await check('writes: C cannot dismiss A\'s nudge by id', async () => {
    await raw(sessions.C, 'POST', '/api/nudge/dismiss', { nudgeId: rowIds.nudge.A });
    const row = db.prepare('SELECT dismissed FROM nudges WHERE id = ?').get(rowIds.nudge.A);
    assert.strictEqual(row.dismissed, 0);
    // Control: C can dismiss C's own nudge.
    const own = await raw(sessions.C, 'POST', '/api/nudge/dismiss', { nudgeId: rowIds.nudge.C });
    assert.strictEqual(own.status, 200, JSON.stringify(own.body));
    assert.strictEqual(db.prepare('SELECT dismissed FROM nudges WHERE id = ?').get(rowIds.nudge.C).dismissed, 1);
  });

  await check('writes: C cannot verify A\'s payment order, even with a valid signature', async () => {
    const paymentId = 'pay_ownership';
    const signature = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${rowIds.order.A}|${paymentId}`).digest('hex');
    const res = await raw(sessions.C, 'POST', '/api/pay/razorpay/verify', {
      razorpay_order_id: rowIds.order.A, razorpay_payment_id: paymentId, razorpay_signature: signature,
    });
    assert.strictEqual(res.status, 404, JSON.stringify(res.body));
    const row = db.prepare('SELECT status, provider_payment_id FROM payments WHERE provider_order_id = ?').get(rowIds.order.A);
    assert.strictEqual(row.status, 'created');
    assert.strictEqual(row.provider_payment_id, null);
  });

  await check('writes: C cannot answer a wall match request addressed to A', async () => {
    const q = db.prepare("INSERT INTO wall_questions (prompt) VALUES ('ownership question')").run().lastInsertRowid;
    const post = db.prepare("INSERT INTO wall_posts (question_id, user_id, content, expire_at) VALUES (?, ?, 'post', datetime('now', '+1 day'))")
      .run(q, ids.A).lastInsertRowid;
    const reqId = db.prepare('INSERT INTO wall_match_requests (post_id, reactor_id, poster_id) VALUES (?, ?, ?)')
      .run(post, ids.E, ids.A).lastInsertRowid;
    const res = await raw(sessions.C, 'POST', '/api/wall/match-respond', { request_id: reqId, accept: true });
    assert.strictEqual(res.status, 404, JSON.stringify(res.body));
    assert.strictEqual(db.prepare('SELECT status FROM wall_match_requests WHERE id = ?').get(reqId).status, 'pending');
  });

  // ── 2b. Writes that smuggle another user's id or match id in the body ────
  const countOn = (table, matchId, userId) =>
    db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE match_id = ? AND user_id = ?`).get(matchId, userId).c;

  await check('writes: C\'s entry, reply and reaction land on C\'s own match only', async () => {
    const smuggle = { user_id: ids.A, userId: ids.A, match_id: matchAB, matchId: matchAB };
    await raw(sessions.C, 'POST', '/api/entry', { ...smuggle, text: 'an ordinary night, nothing much', mood: 'x' });
    const comment = await raw(sessions.C, 'POST', '/api/comment', { ...smuggle, day: 1, text: 'thank you for this' });
    assert.strictEqual(comment.status, 200, JSON.stringify(comment.body));
    await raw(sessions.C, 'POST', '/api/react', { ...smuggle, day: 1, emoji: '🤍' });
    for (const table of ['entries', 'comments', 'reactions']) {
      assert.strictEqual(countOn(table, matchAB, ids.C), 0, `${table} row written on A+B's match`);
      assert.strictEqual(db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE user_id IN (?, ?) AND match_id = ?`)
        .get(ids.A, ids.B, matchCD).c, 0, `${table} row attributed to A/B on C+D's match`);
    }
    // Control: the writes themselves succeeded, on C's own match.
    assert.strictEqual(countOn('entries', matchCD, ids.C), 2, 'C\'s new entry was not saved on C+D');
    assert.strictEqual(countOn('reactions', matchCD, ids.C), 1, 'C\'s reaction was not saved on C+D');
    assert.strictEqual(
      dec(db.prepare('SELECT text FROM comments WHERE user_id = ? AND match_id = ? AND day = 1').get(ids.C, matchCD).text),
      'thank you for this', 'C\'s reply was not saved on C+D');
    assert.strictEqual(
      dec(db.prepare('SELECT text FROM comments WHERE user_id = ? AND match_id = ? AND day = 1').get(ids.A, matchAB).text),
      marker('A', 'reply'), 'A\'s reply was overwritten');
  });

  await check('writes: C\'s report names C\'s own partner, never A', async () => {
    const res = await raw(sessions.C, 'POST', '/api/report', {
      day: 1, reason: 'ownership test', category: 'entry', reported_user_id: ids.A, match_id: matchAB,
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const rows = db.prepare('SELECT reported_user_id, match_id FROM reports WHERE reporter_id = ?').all(ids.C);
    assert.strictEqual(rows.length, 1, 'exactly one report saved for C');
    assert.strictEqual(rows[0].reported_user_id, ids.D);
    assert.strictEqual(rows[0].match_id, matchCD);
  });

  await check('writes: profile updates ignore a smuggled user id', async () => {
    // Profile edits are only open before matching, so E (unmatched) is the caller.
    const smuggle = { id: ids.A, user_id: ids.A, userId: ids.A };
    const profile = await raw(sessions.E, 'POST', '/api/profile', { ...smuggle, name: 'Renamed E', college: 'Second College', year: '3rd' });
    assert.strictEqual(profile.status, 200, JSON.stringify(profile.body));
    db.prepare("UPDATE users SET college = 'not provided' WHERE id = ?").run(ids.E);
    const basics = await raw(sessions.E, 'POST', '/api/profile/basics', { ...smuggle, college: 'Third College', year: '4th' });
    assert.strictEqual(basics.status, 200, JSON.stringify(basics.body));
    const prefs = await raw(sessions.E, 'POST', '/api/push/preferences', { ...smuggle, preferences: { enabled: false } });
    assert.strictEqual(prefs.status, 200, JSON.stringify(prefs.body));
    const e = db.prepare('SELECT name, college, year, push_preferences FROM users WHERE id = ?').get(ids.E);
    assert.deepStrictEqual([e.name, e.college, e.year], ['Renamed E', 'Third College', '4th'], 'control: E\'s own profile changed');
    assert.ok(String(e.push_preferences).includes('"enabled":false'), 'control: E\'s own preferences changed');
    const a = db.prepare('SELECT name, college, year, push_preferences FROM users WHERE id = ?').get(ids.A);
    assert.strictEqual(a.name, 'Person A');
    assert.strictEqual(a.college, 'College A');
    assert.strictEqual(a.year, '2nd');
    assert.ok(!String(a.push_preferences || '').includes('"enabled":false'), 'A\'s push preferences changed');
  });

  await check('writes: shelf writes go to the caller even with a smuggled user id', async () => {
    const put = await raw(sessions.C, 'PUT', '/api/shelf/film', { user_id: ids.A, title: 'C film' });
    assert.strictEqual(put.status, 200, JSON.stringify(put.body));
    assert.strictEqual(db.prepare("SELECT title FROM shelf_items WHERE user_id = ? AND kind = 'film'").get(ids.C).title, 'C film',
      'control: C\'s own film changed');
    const del = await raw(sessions.C, 'DELETE', '/api/shelf/film', { user_id: ids.A });
    assert.strictEqual(del.status, 200, JSON.stringify(del.body));
    assert.strictEqual(db.prepare("SELECT COUNT(*) AS c FROM shelf_items WHERE user_id = ? AND kind = 'film'").get(ids.C).c, 0,
      'control: C\'s own film was deleted');
    assert.strictEqual(db.prepare("SELECT title FROM shelf_items WHERE user_id = ? AND kind = 'film'").get(ids.A).title, marker('A', 'shelf'));
  });

  await check('writes: blocking with smuggled ids blocks the caller\'s own partner only', async () => {
    const before = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchAB);
    const res = await raw(sessions.C, 'POST', '/api/block-partner', { match_id: matchAB, user_id: ids.A, reason: 'ownership test' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(db.prepare('SELECT id FROM blocked_users WHERE blocker_id = ? AND blocked_user_id = ?').get(ids.C, ids.D),
      'control: C blocked D');
    assert.deepStrictEqual(db.prepare('SELECT * FROM matches WHERE id = ?').get(matchAB), before);
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM blocked_users WHERE blocker_id = ? AND blocked_user_id IN (?, ?)')
      .get(ids.C, ids.A, ids.B).c, 0);
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM entries WHERE match_id = ?').get(matchAB).c, 2,
      'A+B\'s entries changed');
  });

  await check('writes: switching with smuggled ids ends the caller\'s own match only', async () => {
    // F's partner G has been quiet for ten days, so F may switch.
    const f = createUser({ name: 'Person F', email: 'owner-f@test.example', college: 'College F', archetype: 'protector' });
    const g = createUser({ name: 'Person G', email: 'owner-g@test.example', college: 'College G', archetype: 'connector',
      lastActive: new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10) });
    const matchFG = db.prepare("INSERT INTO matches (user1_id, user2_id, started_at) VALUES (?, ?, datetime('now', '-10 days'))")
      .run(f, g).lastInsertRowid;
    const fSession = await login('owner-f@test.example');
    const before = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchAB);
    const res = await raw(fSession, 'POST', '/api/switch-partner', { match_id: matchAB, matchId: matchAB, user_id: ids.A, reason: 'ownership test' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(db.prepare('SELECT id FROM matches WHERE id = ?').get(matchFG), undefined, 'control: F\'s match ended');
    assert.deepStrictEqual(db.prepare('SELECT * FROM matches WHERE id = ?').get(matchAB), before);
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM entries WHERE match_id = ?').get(matchAB).c, 2,
      'A+B\'s entries changed');
    assert.strictEqual(db.prepare('SELECT switch_count FROM users WHERE id = ?').get(ids.A).switch_count, 0, 'A\'s switch count changed');
  });

  // ── Email unsubscribe link is bound to its user ──────────────────────────
  await check('email unsubscribe: E\'s valid token cannot switch off A\'s reminders', async () => {
    const tokenFor = (id) => crypto.createHmac('sha256', process.env.SESSION_SECRET).update(`daily-email:${id}`).digest('hex');
    const before = db.prepare('SELECT push_preferences FROM users WHERE id = ?').get(ids.A).push_preferences;
    const res = await raw(null, 'POST', `/email/reminders/unsubscribe/${ids.A}/${tokenFor(ids.E)}`);
    assert.strictEqual(res.status, 404);
    assert.strictEqual(db.prepare('SELECT push_preferences FROM users WHERE id = ?').get(ids.A).push_preferences, before);
    const own = await raw(null, 'POST', `/email/reminders/unsubscribe/${ids.E}/${tokenFor(ids.E)}`);
    assert.strictEqual(own.status, 200, 'control: E\'s own link works');
  });

  // ── 3. No session ────────────────────────────────────────────────────────
  await check('no session: every user-data endpoint refuses', async () => {
    const open = [];
    for (const [method, p] of AUTH_REQUIRED) {
      const res = await raw(null, method, p, method === 'GET' ? undefined : {});
      if (res.status !== 401) open.push(`${method} ${p} -> ${res.status}`);
      const found = leakedMarkers(res.body, PEOPLE);
      if (found.length) open.push(`${method} ${p} leaked ${found.join(', ')}`);
    }
    assert.deepStrictEqual(open, []);
    assert.ok(AUTH_REQUIRED.some(([m, p]) => m === 'GET' && p === '/api/silent/presence'), 'control: the route scan found member routes');
  });

  await check('no session: a forged session cookie is refused', async () => {
    const forged = { cookie: 'connect.sid=s%3Aforged.invalidsignature' };
    const res = await raw(forged, 'GET', '/api/me');
    assert.strictEqual(res.status, 401);
  });

  // ── 4. Members cannot reach admin endpoints ──────────────────────────────
  await check('admin: a member session is refused on every admin endpoint', async () => {
    const open = [];
    for (const [method, p] of ADMIN_ENDPOINTS) {
      const res = await raw(sessions.A, method, p, method === 'GET' ? undefined : { user_id: ids.C });
      if (![401, 403].includes(res.status)) open.push(`${method} ${p} -> ${res.status}`);
    }
    assert.deepStrictEqual(open, []);
    assert.ok(ADMIN_ENDPOINTS.length > ADMIN_ENDPOINTS_LISTED.length, 'control: the route scan found admin routes');
    assert.ok(db.prepare('SELECT id FROM users WHERE id = ?').get(ids.C), 'C still exists');
  });

  // ── Account deletion removes only the caller ─────────────────────────────
  await check('delete account: E deleting their account leaves everyone else intact', async () => {
    const res = await raw(sessions.E, 'DELETE', '/api/account', { password: 'password123', user_id: ids.A });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const e = db.prepare('SELECT account_status FROM users WHERE id = ?').get(ids.E);
    assert.ok(!e || e.account_status === 'deleted', `E was not deleted: ${JSON.stringify(e)}`);
    for (const who of ['A', 'B', 'C', 'D']) {
      const u = db.prepare('SELECT account_status FROM users WHERE id = ?').get(ids[who]);
      assert.ok(u && u.account_status !== 'deleted', `${who} was affected`);
    }
    assert.strictEqual(
      dec(db.prepare('SELECT text FROM entries WHERE user_id = ? AND match_id = ?').get(ids.A, matchAB).text),
      marker('A', 'entry'));
  });

  finish();
})().catch((e) => { console.error(e); process.exit(1); });
