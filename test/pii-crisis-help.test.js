'use strict';

// A note that mentions a personal detail is sent back once for the writer to
// confirm. If the same note also holds crisis wording, the helplines must come
// back with that first answer: the writer may cancel the confirm, and then the
// save that would have returned them never happens.

const assert = require('assert');
const { startServer } = require('./helpers/server-harness');

const { ready, createUser, login, call, check, finish } = startServer({ port: 9882, name: 'pii-crisis-help' });

const TEXT = 'I want to die, my instagram: kavya_22';

function assertHelp(res) {
  assert.strictEqual(res.status, 422, JSON.stringify(res.body));
  assert.strictEqual(res.body.code, 'pii_detected');
  assert.strictEqual(res.body.safety && res.body.safety.crisis, true, 'crisis flagged before confirming');
  assert.ok(res.body.safety.helplines, 'helplines returned before confirming');
}

(async () => {
  const db = await ready();
  const a = createUser({ name: 'Kavya', email: 'help-a@test.example', college: 'Uni One', archetype: 'protector' });
  const b = createUser({ name: 'Lata', email: 'help-b@test.example', college: 'Uni Two', archetype: 'connector' });
  createUser({ name: 'Ira', email: 'help-c@test.example', college: 'Uni Three', archetype: 'protector' });

  await check('unmatched notes return helplines with the confirm step', async () => {
    const ira = await login('help-c@test.example');
    assertHelp(await call(ira, 'POST', '/api/waiting-entry', { text: TEXT, mood: 'x' }));
    assertHelp(await call(ira, 'POST', '/api/tonights-question', { text: TEXT, mood: 'x' }));
  });

  await check('a journal note returns helplines with the confirm step', async () => {
    db.prepare("INSERT INTO matches (user1_id, user2_id, started_at) VALUES (?, ?, datetime('now', '-2 days'))").run(a, b);
    const kavya = await login('help-a@test.example');
    assertHelp(await call(kavya, 'POST', '/api/entry', { text: TEXT, mood: 'x' }));
  });

  await check('a note with personal details but no crisis wording is unchanged', async () => {
    const kavya = await login('help-a@test.example');
    const res = await call(kavya, 'POST', '/api/entry', { text: 'my instagram: kavya_22', mood: 'x' });
    assert.strictEqual(res.status, 422, JSON.stringify(res.body));
    assert.strictEqual(res.body.safety.crisis, false);
    assert.strictEqual(res.body.safety.helplines, null);
  });

  finish();
})().catch((e) => { console.error(e); process.exit(1); });
