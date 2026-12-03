'use strict';

// Ending a match deletes its row, so the matcher must remember the pair some
// other way. Without that, blocking someone put the blocker straight back with
// them, and switching away from a quiet partner could return the same partner.

const assert = require('assert');
const { startServer } = require('./helpers/server-harness');

const { ready, createUser, login, call, check, finish } = startServer({ port: 9877, name: 'matching-exclusions' });

(async () => {
  const db = await ready();
  const activeMatchBetween = (a, b) => db.prepare(`SELECT id FROM matches WHERE archived_at IS NULL
    AND ((user1_id = ? AND user2_id = ?) OR (user1_id = ? AND user2_id = ?))`).get(a, b, b, a);

  await check('a blocked partner is never matched with the blocker again', async () => {
    const a = createUser({ name: 'Asha', email: 'block-a@test.example', college: 'Uni One', archetype: 'protector' });
    const b = createUser({ name: 'Bina', email: 'block-b@test.example', college: 'Uni Two', archetype: 'connector' });
    db.prepare("INSERT INTO matches (user1_id, user2_id, started_at) VALUES (?, ?, datetime('now'))").run(a, b);

    const asha = await login('block-a@test.example');
    const blocked = await call(asha, 'POST', '/api/block-partner', { reason: 'test' });
    assert.strictEqual(blocked.status, 200);
    assert.ok(db.prepare('SELECT 1 FROM blocked_users WHERE blocker_id = ? AND blocked_user_id = ?').get(a, b),
      'block record survives the match cleanup');

    await call(asha, 'GET', '/api/partner-status');
    const bina = await login('block-b@test.example');
    await call(bina, 'GET', '/api/partner-status');
    assert.ok(!activeMatchBetween(a, b), 'blocker and blocked user were paired again');
  });

  await check('switching partners never returns the partner just left', async () => {
    const tenDaysAgo = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
    const c = createUser({ name: 'Chitra', email: 'switch-c@test.example', college: 'Uni Three', archetype: 'performer' });
    const d = createUser({ name: 'Devi', email: 'switch-d@test.example', college: 'Uni Four', archetype: 'disconnector', lastActive: tenDaysAgo });
    db.prepare("INSERT INTO matches (user1_id, user2_id, started_at) VALUES (?, ?, datetime('now', '-6 days'))").run(c, d);

    const chitra = await login('switch-c@test.example');
    const switched = await call(chitra, 'POST', '/api/switch-partner');
    assert.strictEqual(switched.status, 200, JSON.stringify(switched.body));
    assert.ok(!activeMatchBetween(c, d), 'switch put the same quiet partner back');
    assert.strictEqual(switched.body.matched, true, 'another eligible user was waiting');
  });

  await check('deleting an account removes its ended-pair history', async () => {
    const a = db.prepare("SELECT id FROM users WHERE email = 'block-a@test.example'").get().id;
    const asha = await login('block-a@test.example');
    const deleted = await call(asha, 'DELETE', '/api/account', { password: 'password123', confirm: 'DELETE' });
    assert.strictEqual(deleted.status, 200, JSON.stringify(deleted.body));
    const left = db.prepare('SELECT COUNT(*) AS c FROM ended_pairs WHERE user_low = ? OR user_high = ?').get(a, a).c;
    assert.strictEqual(left, 0);
  });

  finish();
})().catch((e) => { console.error(e); process.exit(1); });
