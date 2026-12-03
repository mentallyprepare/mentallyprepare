'use strict';

// Withdrawing consent used to answer "Consent withdrawn" and change nothing:
// the user stayed matchable and their writing stayed visible to their partner.

const assert = require('assert');
const { startServer } = require('./helpers/server-harness');

const { ready, createUser, login, call, check, finish } = startServer({ port: 9880, name: 'consent-withdrawal' });

(async () => {
  const db = await ready();
  const a = createUser({ name: 'Mira', email: 'consent-a@test.example', college: 'Uni One', archetype: 'protector' });
  const b = createUser({ name: 'Nila', email: 'consent-b@test.example', college: 'Uni Two', archetype: 'connector' });
  const matchId = db.prepare("INSERT INTO matches (user1_id, user2_id, started_at) VALUES (?, ?, datetime('now', '-3 days'))").run(a, b).lastInsertRowid;
  db.prepare("INSERT INTO entries (user_id, match_id, day, text, mood, prompt) VALUES (?, ?, 1, 'nila day one', 'x', 'p')").run(b, matchId);
  db.prepare("INSERT INTO entries (user_id, match_id, day, text, mood, prompt) VALUES (?, ?, 1, 'mira day one', 'x', 'p')").run(a, matchId);
  db.prepare("INSERT INTO comments (user_id, match_id, day, text) VALUES (?, ?, 1, 'nila reply')").run(b, matchId);
  db.prepare("INSERT INTO reactions (user_id, match_id, day, emoji) VALUES (?, ?, 1, '🤍')").run(b, matchId);

  const mira = await login('consent-a@test.example');
  const nila = await login('consent-b@test.example');

  await check('before withdrawal the partner sees the writing', async () => {
    const me = await call(mira, 'GET', '/api/me');
    assert.strictEqual(me.body.partnerEntries.length, 1, JSON.stringify(me.body.partnerEntries));
  });

  await check('after withdrawal the partner no longer sees their entries, replies or reactions', async () => {
    const res = await call(nila, 'POST', '/api/consent/withdraw');
    assert.strictEqual(res.status, 200);
    const me = await call(mira, 'GET', '/api/me');
    assert.strictEqual(me.body.partnerEntries.length, 0);
    assert.strictEqual(me.body.comments.filter(c => c.from === 'partner').length, 0);
    assert.strictEqual(me.body.reactions.filter(r => r.from === 'partner').length, 0);
  });

  await check('partner status no longer shows when or whether they wrote', async () => {
    db.prepare("UPDATE users SET last_active_date = date('now') WHERE id = ?").run(b);
    const status = await call(mira, 'GET', '/api/partner-status');
    assert.strictEqual(status.status, 200, JSON.stringify(status.body));
    assert.strictEqual(status.body.partnerTotalEntries, 0);
    assert.strictEqual(status.body.partnerLastEntryDay, null);
    assert.strictEqual(status.body.daysSincePartnerActive, null);
    assert.strictEqual(status.body.friendlyTitle, 'Your partner has paused sharing.');
    assert.strictEqual(status.body.canSwitch, true);
  });

  await check('reminders to a partner who withdrew are refused', async () => {
    const res = await call(mira, 'POST', '/api/partner-reminder');
    assert.strictEqual(res.status, 409, JSON.stringify(res.body));
  });

  await check('the person who withdrew can still read their own writing and export it', async () => {
    const me = await call(nila, 'GET', '/api/me');
    assert.strictEqual(me.status, 200);
    assert.ok(me.body.entries.some(e => e.text === 'nila day one'));
    const exported = await call(nila, 'GET', '/api/my-data');
    assert.strictEqual(exported.status, 200);
  });

  await check('a user who withdrew consent is never matched', async () => {
    const c = createUser({ name: 'Oja', email: 'consent-c@test.example', college: 'Uni Three', archetype: 'performer' });
    const d = createUser({ name: 'Pia', email: 'consent-d@test.example', college: 'Uni Four', archetype: 'disconnector' });
    const oja = await login('consent-c@test.example');
    await call(oja, 'POST', '/api/consent/withdraw');
    const pia = await login('consent-d@test.example');
    await call(pia, 'GET', '/api/partner-status');
    await call(oja, 'GET', '/api/partner-status');
    const paired = db.prepare('SELECT 1 FROM matches WHERE (user1_id = ? AND user2_id = ?) OR (user1_id = ? AND user2_id = ?)').get(c, d, d, c);
    assert.ok(!paired, 'withdrawn user was matched');
  });

  finish();
})().catch((e) => { console.error(e); process.exit(1); });
