'use strict';

// Ending a match deletes its row, so the matcher must remember the pair some
// other way. Without that, blocking someone put the blocker straight back with
// them, and switching away from a quiet partner could return the same partner.
// Boots the real server on a throwaway database and drives the public API.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-matching-'));
const PORT = 9877;
Object.assign(process.env, {
  PORT: String(PORT),
  NODE_ENV: 'test',
  SESSION_SECRET: 'matching-exclusions-test',
  DATA_DIR: DIR,
  DB_PATH: path.join(DIR, 'test.db')
});

const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
require('../server');

const base = `http://127.0.0.1:${PORT}`;
let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  PASS: ${name}`); }
  catch (e) { failed++; console.log(`  FAIL: ${name} - ${e.message}`); }
}

async function login(email) {
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123' })
  });
  assert.strictEqual(res.status, 200, `login for ${email}`);
  return { cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}

async function call(session, method, urlPath, body) {
  const res = await fetch(base + urlPath, {
    method,
    headers: { 'content-type': 'application/json', cookie: session.cookie },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, body: await res.json() };
}

function waitForServer() {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    (function poll() {
      fetch(`${base}/health`).then(resolve).catch(() => {
        if (Date.now() - started > 15000) return reject(new Error('server did not start'));
        setTimeout(poll, 100);
      });
    })();
  });
}

(async () => {
  await waitForServer();
  const db = new Database(process.env.DB_PATH);
  const hash = bcrypt.hashSync('password123', 4);
  const insertUser = db.prepare(`INSERT INTO users
    (name, email, password, college, college_normalized, year, gender, match_gender_pref, match_year_pref,
     archetype, scores, consent_given, consent_date, email_verified, last_active_date, switch_count, created_at)
    VALUES (?, ?, ?, ?, ?, '2nd', 'female', 'any', 'any', ?, '{}', 1, datetime('now'), 1, ?, 0, datetime('now'))`);
  const activeMatchBetween = (a, b) => db.prepare(`SELECT id FROM matches WHERE archived_at IS NULL
    AND ((user1_id = ? AND user2_id = ?) OR (user1_id = ? AND user2_id = ?))`).get(a, b, b, a);

  await check('a blocked partner is never matched with the blocker again', async () => {
    const a = insertUser.run('Asha', 'block-a@test.example', hash, 'Uni One', 'uni one', 'protector', new Date().toISOString().slice(0, 10)).lastInsertRowid;
    const b = insertUser.run('Bina', 'block-b@test.example', hash, 'Uni Two', 'uni two', 'connector', new Date().toISOString().slice(0, 10)).lastInsertRowid;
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
    const c = insertUser.run('Chitra', 'switch-c@test.example', hash, 'Uni Three', 'uni three', 'performer', new Date().toISOString().slice(0, 10)).lastInsertRowid;
    const d = insertUser.run('Devi', 'switch-d@test.example', hash, 'Uni Four', 'uni four', 'disconnector', tenDaysAgo).lastInsertRowid;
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

  db.close();
  fs.rmSync(DIR, { recursive: true, force: true });
  console.log(failed ? `\n  ${failed} failed` : '\n  All matching exclusion checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
