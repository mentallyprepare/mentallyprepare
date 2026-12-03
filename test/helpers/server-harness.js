'use strict';

// Boots the real server on a throwaway database so a test can drive the public
// API. One server per process: call startServer once, at the top of a test file.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function startServer({ port, name }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mp-${name}-`));
  Object.assign(process.env, {
    PORT: String(port),
    NODE_ENV: 'test',
    SESSION_SECRET: `${name}-test`,
    DATA_DIR: dir,
    DB_PATH: path.join(dir, 'test.db')
  });
  const Database = require('better-sqlite3');
  const bcrypt = require('bcryptjs');
  require('../../server');

  const base = `http://127.0.0.1:${port}`;
  const passwordHash = bcrypt.hashSync('password123', 4);
  let db = null;
  let failed = 0;

  async function ready() {
    const started = Date.now();
    for (;;) {
      try { await fetch(`${base}/health`); break; } catch {
        if (Date.now() - started > 15000) throw new Error('server did not start');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    db = new Database(process.env.DB_PATH);
    return db;
  }

  function createUser({ name: userName, email, college, archetype, lastActive }) {
    return db.prepare(`INSERT INTO users
      (name, email, password, college, college_normalized, year, gender, match_gender_pref, match_year_pref,
       archetype, scores, consent_given, consent_date, email_verified, last_active_date, switch_count, created_at)
      VALUES (?, ?, ?, ?, ?, '2nd', 'female', 'any', 'any', ?, '{}', 1, datetime('now'), 1, ?, 0, datetime('now'))`)
      .run(userName, email, passwordHash, college, college.toLowerCase(), archetype,
        lastActive || new Date().toISOString().slice(0, 10)).lastInsertRowid;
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

  async function check(label, fn) {
    try { await fn(); console.log(`  PASS: ${label}`); }
    catch (e) { failed++; console.log(`  FAIL: ${label} - ${e.message}`); }
  }

  function finish() {
    if (db) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(failed ? `\n  ${failed} failed` : `\n  All ${name} checks passed`);
    process.exit(failed ? 1 : 0);
  }

  return { ready, createUser, login, call, check, finish };
}

module.exports = { startServer };
