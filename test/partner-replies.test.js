'use strict';

// Replies go straight to the matched partner, so they are the easiest place to
// swap handles before the Day 21 reveal. Unmistakable contact details are
// refused outright; looser matches can be confirmed, as with entries.
// Crisis wording is saved and answered with helplines, never refused.

const assert = require('assert');
const { startServer } = require('./helpers/server-harness');
const { decrypt } = require('../lib/entry-crypto');

const { ready, createUser, login, call, check, finish } = startServer({ port: 9879, name: 'partner-replies' });

(async () => {
  const db = await ready();
  const a = createUser({ name: 'Kavya', email: 'reply-a@test.example', college: 'Uni One', archetype: 'protector' });
  const b = createUser({ name: 'Lata', email: 'reply-b@test.example', college: 'Uni Two', archetype: 'connector' });
  const matchId = db.prepare("INSERT INTO matches (user1_id, user2_id, started_at) VALUES (?, ?, datetime('now', '-3 days'))").run(a, b).lastInsertRowid;
  db.prepare("INSERT INTO entries (user_id, match_id, day, text, mood, prompt) VALUES (?, ?, 1, 'partner note', 'x', 'p')").run(b, matchId);
  const replyText = () => decrypt((db.prepare('SELECT text FROM comments WHERE user_id = ? AND day = 1').get(a) || {}).text);
  let kavya;

  await check('a reply with an Instagram handle is refused and not saved', async () => {
    kavya = await login('reply-a@test.example');
    const res = await call(kavya, 'POST', '/api/comment', { day: 1, text: 'this helped, add me on insta: kavya_22', piiConfirmed: true });
    assert.strictEqual(res.status, 422, JSON.stringify(res.body));
    assert.strictEqual(res.body.code, 'contact_in_reply');
    assert.strictEqual(replyText(), undefined);
  });

  await check('an ordinary reply is saved', async () => {
    const res = await call(kavya, 'POST', '/api/comment', { day: 1, text: 'I felt anxious reading this, in a good way.' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(replyText(), 'I felt anxious reading this, in a good way.');
  });

  await check('a reply with crisis wording is saved and returns helplines', async () => {
    const res = await call(kavya, 'POST', '/api/comment', { day: 1, text: 'some nights I want to die too' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.safety.crisis, true);
    assert.ok(res.body.safety.helplines, 'helplines returned');
  });

  await check('a refused reply with crisis wording still returns helplines', async () => {
    const res = await call(kavya, 'POST', '/api/comment', { day: 1, text: 'I want to die, call me at 9876543210' });
    assert.strictEqual(res.status, 422, JSON.stringify(res.body));
    assert.strictEqual(res.body.code, 'contact_in_reply');
    assert.strictEqual(res.body.safety.crisis, true);
    assert.ok(res.body.safety.helplines, 'helplines returned');
  });

  await check('a looser match asks for confirmation, then saves', async () => {
    const first = await call(kavya, 'POST', '/api/comment', { day: 1, text: 'instagram: anushka' });
    assert.strictEqual(first.status, 422, JSON.stringify(first.body));
    assert.strictEqual(first.body.code, 'pii_detected');
    const confirmed = await call(kavya, 'POST', '/api/comment', { day: 1, text: 'instagram: anushka', piiConfirmed: true });
    assert.strictEqual(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.strictEqual(replyText(), 'instagram: anushka');
  });

  await check('replies and reactions pause when the partner withdrew consent', async () => {
    db.prepare("UPDATE users SET consent_withdrawn_at = datetime('now') WHERE id = ?").run(b);
    const reply = await call(kavya, 'POST', '/api/comment', { day: 1, text: 'still thinking about this' });
    assert.strictEqual(reply.status, 409, JSON.stringify(reply.body));
    const reaction = await call(kavya, 'POST', '/api/react', { day: 1, emoji: '🤍' });
    assert.strictEqual(reaction.status, 409, JSON.stringify(reaction.body));
    db.prepare('UPDATE users SET consent_withdrawn_at = NULL WHERE id = ?').run(b);
  });

  finish();
})().catch((e) => { console.error(e); process.exit(1); });
