'use strict';

// The journey day is capped at 21 for display, so a "day > 21" check on the
// capped value can never fire. After the journey ended, a new entry silently
// replaced the Day 21 letter the partner had already read.

const assert = require('assert');
const { startServer } = require('./helpers/server-harness');

const { ready, createUser, login, call, check, finish } = startServer({ port: 9878, name: 'journey-end' });

(async () => {
  const db = await ready();
  const a = createUser({ name: 'Ira', email: 'end-a@test.example', college: 'Uni One', archetype: 'protector' });
  const b = createUser({ name: 'Jaya', email: 'end-b@test.example', college: 'Uni Two', archetype: 'connector' });

  await check('after Day 21, a new entry is refused and the Day 21 letter is kept', async () => {
    const matchId = db.prepare("INSERT INTO matches (user1_id, user2_id, started_at) VALUES (?, ?, datetime('now', '-30 days'))").run(a, b).lastInsertRowid;
    db.prepare("INSERT INTO entries (user_id, match_id, day, text, mood, prompt) VALUES (?, ?, 21, 'my day 21 letter', 'x', 'p')").run(a, matchId);

    const ira = await login('end-a@test.example');
    const res = await call(ira, 'POST', '/api/entry', { text: 'a note long after the journey', mood: 'x' });
    assert.strictEqual(res.status, 400, JSON.stringify(res.body));
    assert.strictEqual(res.body.error, 'Journey complete');
    assert.strictEqual(db.prepare('SELECT text FROM entries WHERE user_id = ? AND day = 21').get(a).text, 'my day 21 letter');

    const quiet = await call(ira, 'POST', '/api/quiet-night', { action: 'take' });
    assert.strictEqual(quiet.status, 400, 'quiet night after the journey');
    db.prepare('DELETE FROM entries WHERE match_id = ?').run(matchId);
    db.prepare('DELETE FROM matches WHERE id = ?').run(matchId);
  });

  await check('on Day 21 itself the entry still saves', async () => {
    db.prepare("INSERT INTO matches (user1_id, user2_id, started_at) VALUES (?, ?, datetime('now', '-20 days'))").run(a, b);
    const ira = await login('end-a@test.example');
    const res = await call(ira, 'POST', '/api/entry', { text: 'the last night', mood: 'x' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.day, 21);
  });

  finish();
})().catch((e) => { console.error(e); process.exit(1); });
