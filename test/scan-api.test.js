'use strict';

// The archetype decides who a person is matched with, so the server scores the
// 11 answers itself and ignores whatever archetype or scores the request claims.

const assert = require('assert');
const { startServer } = require('./helpers/server-harness');

const { ready, createUser, login, call, check, finish } = startServer({ port: 9881, name: 'scan-api' });

(async () => {
  const db = await ready();

  await check('stored archetype comes from the answers, not the request', async () => {
    const id = createUser({ name: 'Ria', email: 'scan-a@test.example', college: 'Uni One', archetype: null });
    db.prepare('UPDATE users SET archetype = NULL, scores = NULL WHERE id = ?').run(id);
    const ria = await login('scan-a@test.example');
    // Low openness, high guard: a protector, whatever the request says.
    const answers = [1, 1, 1, 4, 4, 4, 7, 7, 7, 4, 4];
    const res = await call(ria, 'POST', '/api/scan', {
      answers,
      archetype: 'connector',
      scores: { openness: 99, awareness: 99, guard: 0, reciprocity: 99 }
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const row = db.prepare('SELECT archetype, scores FROM users WHERE id = ?').get(id);
    assert.strictEqual(row.archetype, 'protector');
    assert.strictEqual(JSON.parse(row.scores).guard, 100);
    assert.strictEqual(res.body.archetype, 'protector', 'response tells the app the stored archetype');
  });

  await check('incomplete answers are still refused', async () => {
    createUser({ name: 'Sia', email: 'scan-b@test.example', college: 'Uni Two', archetype: null });
    const sia = await login('scan-b@test.example');
    const res = await call(sia, 'POST', '/api/scan', { answers: [4, 4, 4], archetype: 'connector', scores: {} });
    assert.strictEqual(res.status, 400);
  });

  finish();
})().catch((e) => { console.error(e); process.exit(1); });
