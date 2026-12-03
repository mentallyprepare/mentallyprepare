'use strict';

// Runs the real server with ENTRIES_ENCRYPTION_KEY set: what people write is
// stored encrypted in every column, while the writer, their partner and the
// data export all get the words back unchanged. Rows written before the key
// existed still read correctly.

const assert = require('assert');
const entryCrypto = require('../lib/entry-crypto');

process.env.ENTRIES_ENCRYPTION_KEY = entryCrypto.generateKey();
const { startServer } = require('./helpers/server-harness');

const { ready, createUser, login, call, check, finish } = startServer({ port: 9881, name: 'entry-encryption' });

(async () => {
  const db = await ready();
  const stored = (sql, ...args) => db.prepare(sql).get(...args);

  const waiting = createUser({ name: 'Ira', email: 'enc-wait@test.example', college: 'Uni Three', archetype: 'protector' });
  const a = createUser({ name: 'Tara', email: 'enc-a@test.example', college: 'Uni One', archetype: 'protector' });
  const b = createUser({ name: 'Uma', email: 'enc-b@test.example', college: 'Uni Two', archetype: 'connector' });
  const matchId = db.prepare("INSERT INTO matches (user1_id, user2_id, started_at) VALUES (?, ?, datetime('now', '-1 days'))").run(a, b).lastInsertRowid;
  // Written before encryption was switched on: plain text in the database.
  db.prepare("INSERT INTO entries (user_id, match_id, day, text, mood, prompt) VALUES (?, ?, 1, 'uma wrote this before the key', 'x', 'p')").run(b, matchId);

  const tara = await login('enc-a@test.example');
  const uma = await login('enc-b@test.example');
  const ira = await login('enc-wait@test.example');

  await check('a journal entry is stored encrypted and read back unchanged', async () => {
    const text = 'आज मैं थोड़ा डरी हुई थी, but I wrote anyway.';
    const res = await call(tara, 'POST', '/api/entry', { text, mood: '🌓' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const row = stored('SELECT text FROM entries WHERE user_id = ? AND match_id = ?', a, matchId);
    assert.ok(entryCrypto.isEncrypted(row.text), 'stored as ciphertext');
    assert.ok(!row.text.includes('wrote anyway'));
    const me = await call(tara, 'GET', '/api/me');
    assert.ok(JSON.stringify(me.body).includes(text), 'writer sees their entry');
  });

  await check('the partner reads entries from before and after the key', async () => {
    db.prepare("UPDATE matches SET started_at = datetime('now', '-3 days') WHERE id = ?").run(matchId);
    db.prepare("UPDATE entries SET day = 1 WHERE user_id = ? AND match_id = ?").run(a, matchId);
    const me = await call(uma, 'GET', '/api/me');
    const body = JSON.stringify(me.body);
    assert.ok(body.includes('wrote anyway'), 'partner sees the new entry');
    assert.ok(!body.includes('v1:'), 'no ciphertext reaches the browser');
    const own = await call(uma, 'GET', '/api/me');
    assert.ok(JSON.stringify(own.body).includes('uma wrote this before the key'), 'old plain row still readable');
  });

  await check('a reply is stored encrypted and the partner reads it', async () => {
    const res = await call(tara, 'POST', '/api/comment', { day: 1, text: 'this stayed with me all day' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(entryCrypto.isEncrypted(stored('SELECT text FROM comments WHERE user_id = ?', a).text));
    const me = await call(uma, 'GET', '/api/me');
    assert.ok(JSON.stringify(me.body).includes('this stayed with me all day'));
  });

  await check('a waiting-room entry and Tonight\'s Question answer are stored encrypted', async () => {
    const w = await call(ira, 'POST', '/api/waiting-entry', { text: 'waiting for someone to write with', mood: '🌓' });
    assert.strictEqual(w.status, 200, JSON.stringify(w.body));
    assert.ok(entryCrypto.isEncrypted(stored('SELECT text FROM waiting_entries WHERE user_id = ?', waiting).text));
    const t = await call(ira, 'POST', '/api/tonights-question', { text: 'a small honest answer', mood: '🌓' });
    assert.strictEqual(t.status, 200, JSON.stringify(t.body));
    assert.ok(entryCrypto.isEncrypted(stored('SELECT text FROM tonights_question_entries WHERE user_id = ?', waiting).text));
    const history = await call(ira, 'GET', '/api/tonights-question/history');
    assert.ok(JSON.stringify(history.body).includes('a small honest answer'));
  });

  await check('the data export returns plain text', async () => {
    const res = await call(tara, 'GET', '/api/my-data');
    assert.strictEqual(res.status, 200);
    const body = JSON.stringify(res.body);
    assert.ok(body.includes('wrote anyway') && body.includes('this stayed with me all day'));
    assert.ok(!body.includes('v1:'));
  });

  await check('rows written before the key are encrypted by the startup conversion', async () => {
    const { counts } = entryCrypto.encryptExistingRows(db);
    assert.strictEqual(counts.entries.encrypted, 1, JSON.stringify(counts));
    assert.ok(entryCrypto.isEncrypted(stored('SELECT text FROM entries WHERE user_id = ?', b).text));
    const me = await call(uma, 'GET', '/api/me');
    assert.ok(JSON.stringify(me.body).includes('uma wrote this before the key'));
  });

  finish();
})().catch((e) => { console.error(e); process.exit(1); });
