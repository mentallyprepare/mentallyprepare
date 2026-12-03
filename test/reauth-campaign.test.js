'use strict';

const assert = require('assert');
const entryCrypto = require('../lib/entry-crypto');
// Run with encryption on, as production does, so archived copies are checked.
process.env.ENTRIES_ENCRYPTION_KEY = entryCrypto.generateKey();
const express = require('express');
const Database = require('better-sqlite3');
const { registerAdminRoutes } = require('../routes/admin');
const { signInAgainEmail } = require('../email-templates');

async function main() {
  const db = new Database(':memory:');
  entryCrypto.installEncryption(db); // as server.js does
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, college TEXT, year TEXT, created_at TEXT DEFAULT (datetime('now')), account_status TEXT DEFAULT 'active', auth_version INTEGER DEFAULT 0, auth_reset_at INTEGER DEFAULT 0, archetype TEXT, scores TEXT, switch_count INTEGER DEFAULT 0, last_active_date TEXT, last_login_at TEXT, push_preferences TEXT);
    CREATE TABLE analytics_events (id INTEGER PRIMARY KEY, user_id INTEGER, event_name TEXT, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE matches (id INTEGER PRIMARY KEY, user1_id INTEGER, user2_id INTEGER, started_at TEXT, archived_at TEXT);
    CREATE TABLE entries (id INTEGER PRIMARY KEY, user_id INTEGER, match_id INTEGER, day INTEGER, text TEXT, mood TEXT, prompt TEXT, created_at TEXT);
    CREATE TABLE waiting_entries (id INTEGER PRIMARY KEY, user_id INTEGER, text TEXT);
    CREATE TABLE tonights_question_entries (id INTEGER PRIMARY KEY, user_id INTEGER, text TEXT);
    CREATE TABLE daily_notes (id INTEGER PRIMARY KEY, user_id INTEGER, landed TEXT);
    CREATE TABLE archived_user_records (id INTEGER PRIMARY KEY, user_id INTEGER, source TEXT, content_json TEXT, archived_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE reauth_campaigns (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT DEFAULT (datetime('now')), started_by TEXT, status TEXT DEFAULT 'sending', total INTEGER DEFAULT 0, sent INTEGER DEFAULT 0, failed INTEGER DEFAULT 0, pause_until TEXT);
    CREATE TABLE reauth_campaign_deliveries (campaign_id INTEGER, user_id INTEGER, email TEXT, name TEXT, status TEXT DEFAULT 'pending', attempted_at TEXT, PRIMARY KEY(campaign_id, user_id));
    CREATE TABLE reauth_followup_deliveries (user_id INTEGER PRIMARY KEY, campaign_id INTEGER, email TEXT, name TEXT, status TEXT DEFAULT 'pending', attempted_at TEXT, next_attempt_at TEXT, created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE admin_audit (actor_admin_id INTEGER, actor_label TEXT, action TEXT, target_type TEXT, target_id TEXT, metadata TEXT);
  `);
  db.prepare('INSERT INTO users (id, name, email) VALUES (1, ?, ?)').run('<script>bad</script>', 'a@example.test');
  db.prepare('INSERT INTO users (id, name, email) VALUES (2, ?, ?)').run('B', 'bad address');
  db.prepare("INSERT INTO users (id, name, email, account_status) VALUES (3, 'C', 'c@example.test', 'deleted')").run();
  db.prepare("UPDATE users SET archetype = 'connector', scores = '{}', switch_count = 2, push_preferences = '{\"enabled\":false,\"emailReminders\":false}' WHERE id IN (1, 2)").run();
  db.prepare("INSERT INTO matches (id, user1_id, user2_id, started_at) VALUES (1, 1, 2, datetime('now'))").run();
  db.prepare("INSERT INTO entries (user_id, match_id, day, text) VALUES (1, 1, 1, 'private note')").run();
  db.prepare("INSERT INTO waiting_entries (user_id, text) VALUES (2, 'older waiting note')").run();

  const delivered = [];
  const followUps = [];
  let quotaHit = false;
  const app = express();
  app.use(express.json());
  const pass = (req, res, next) => next();
  const admin = (req, res, next) => { req.admin = { id: 1, email: 'founder@example.test', role: req.headers['x-role'] || 'admin', legacy: req.headers['x-legacy'] === '1' }; next(); };
  registerAdminRoutes(app, { db, rootDir: __dirname, authLimiter: pass, requireAdmin: admin,
    emailServiceEnabled: true, sendSignInFollowUp: async (email, name) => followUps.push({ email, name }), sendSignInAgain: async (email, name) => {
      if (!quotaHit) {
        quotaHit = true;
        const error = new Error('Daily limit reached');
        error.statusCode = 429;
        error.providerCode = 'daily_quota_exceeded';
        throw error;
      }
      delivered.push({ email, name });
    } });
  const server = await new Promise(resolve => { const started = app.listen(0, '127.0.0.1', () => resolve(started)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const preview = await fetch(`${base}/admin/reauth-campaign/preview`).then(r => r.json());
    assert.strictEqual(preview.totalAccounts, 2);
    assert.strictEqual(preview.recipientCount, 1);
    assert.strictEqual(preview.skippedCount, 1);
    assert.deepStrictEqual(preview.recipients, [{ userId: 1, email: 'a@example.test' }]);
    assert.strictEqual(preview.canStart, true);
    assert.deepStrictEqual(preview.freshStart, { activeMatches: 1, matchEntries: 1, standaloneReflections: 1 });
    assert.ok(preview.sampleHtml.includes('Sign in to your space'));
    assert.ok(!signInAgainEmail('<script>bad</script>').includes('Hi <script>'));

    const denied = await fetch(`${base}/admin/reauth-campaign/start`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-role': 'support' }, body: JSON.stringify({ confirmation: 'REQUIRE SIGN-IN' }) });
    assert.strictEqual(denied.status, 403);
    const legacy = await fetch(`${base}/admin/reauth-campaign/start`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-legacy': '1' }, body: JSON.stringify({ confirmation: 'REQUIRE SIGN-IN' }) });
    assert.strictEqual(legacy.status, 403);
    const missing = await fetch(`${base}/admin/reauth-campaign/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
    assert.strictEqual(missing.status, 400);
    assert.strictEqual(db.prepare('SELECT SUM(auth_version) AS value FROM users').get().value, 0);

    const started = await fetch(`${base}/admin/reauth-campaign/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirmation: 'REQUIRE SIGN-IN' }) });
    assert.strictEqual(started.status, 202);
    assert.strictEqual((await started.json()).queued, 1);
    assert.deepStrictEqual(db.prepare('SELECT id, auth_version FROM users ORDER BY id').all(), [{ id: 1, auth_version: 1 }, { id: 2, auth_version: 1 }, { id: 3, auth_version: 0 }]);
    assert.ok(db.prepare('SELECT archived_at FROM matches WHERE id = 1').get().archived_at);
    const activeMatchDebug = await fetch(`${base}/admin/matches-debug`).then(r => r.json());
    assert.deepStrictEqual(activeMatchDebug.matches, [], 'archived partners stay out of active match diagnostics');
    const reengagement = await fetch(`${base}/api/admin/reengagement-users`).then(r => r.json());
    const restartedUser = reengagement.users.find(user => user.id === 1);
    assert.strictEqual(restartedUser.matchId, null, 'archived partner is not an active match');
    assert.strictEqual(restartedUser.totalEntries, 0, 'archived journal entries are not current activity');
    assert.strictEqual(db.prepare('SELECT text FROM entries WHERE id = 1').get().text, 'private note', 'matched writing preserved');
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM waiting_entries').get().n, 0);
    assert.strictEqual(JSON.parse(db.prepare("SELECT content_json FROM archived_user_records WHERE source = 'waiting'").get().content_json).text, 'older waiting note');
    const storedArchive = Object.getPrototypeOf(db).prepare.call(db, "SELECT content_json FROM archived_user_records WHERE source = 'waiting'").get().content_json;
    assert.ok(entryCrypto.isEncrypted(storedArchive) && !storedArchive.includes('older waiting note'), 'archived copy is stored encrypted');
    assert.strictEqual(db.prepare('SELECT archetype FROM users WHERE id = 1').get().archetype, null);
    assert.strictEqual(JSON.parse(db.prepare('SELECT push_preferences FROM users WHERE id = 2').get().push_preferences).emailReminders, true);
    assert.strictEqual(JSON.parse(db.prepare('SELECT push_preferences FROM users WHERE id = 2').get().push_preferences).enabled, false, 'existing push choice preserved');
    for (let i = 0; i < 20 && !db.prepare('SELECT pause_until FROM reauth_campaigns').get().pause_until; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.strictEqual(db.prepare('SELECT status FROM reauth_campaign_deliveries').get().status, 'pending');
    assert.ok(db.prepare('SELECT pause_until FROM reauth_campaigns').get().pause_until, 'provider limit pauses remaining deliveries');
    assert.strictEqual(delivered.length, 0);
    db.prepare("UPDATE reauth_campaigns SET pause_until = datetime('now', '-1 minute')").run();
    for (let i = 0; i < 120 && delivered.length < 1; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepStrictEqual(delivered, [{ email: 'a@example.test', name: '<script>bad</script>' }]);
    assert.strictEqual(db.prepare('SELECT status FROM reauth_campaigns').get().status, 'completed');
    const after = await fetch(`${base}/admin/reauth-campaign/preview`).then(r => r.json());
    assert.strictEqual(after.deliveries[0].status, 'sent');
    assert.strictEqual(after.canStart, false);
    db.prepare("UPDATE reauth_campaign_deliveries SET attempted_at = datetime('now', '-4 days') WHERE user_id = 1").run();
    const followUpPreview = await fetch(`${base}/admin/reauth-campaign/follow-up/preview`).then(r => r.json());
    assert.strictEqual(followUpPreview.eligible, 1);
    const followUpStart = await fetch(`${base}/admin/reauth-campaign/follow-up/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirmation: 'SEND FOLLOWUP' }) });
    assert.strictEqual(followUpStart.status, 202);
    for (let i = 0; i < 120 && followUps.length < 1; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepStrictEqual(followUps, [{ email: 'a@example.test', name: '<script>bad</script>' }]);
    assert.strictEqual(db.prepare('SELECT status FROM reauth_followup_deliveries WHERE user_id = 1').get().status, 'sent');
    assert.strictEqual((await fetch(`${base}/admin/reauth-campaign/follow-up/preview`).then(r => r.json())).eligible, 0);
    assert.strictEqual((await fetch(`${base}/admin/reauth-campaign/follow-up/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirmation: 'SEND FOLLOWUP' }) })).status, 409);
    const emptyProgress = await fetch(`${base}/admin/reauth-campaign/progress`).then(r => r.json());
    assert.deepStrictEqual(emptyProgress.counts, { invited: 1, signedIn: 0, firstNote: 0, wroteOnTwoDays: 0, testStarted: 0, testCompleted: 0 });
    const progressDenied = await fetch(`${base}/admin/reauth-campaign/progress`, { headers: { 'x-role': 'support' } });
    assert.strictEqual(progressDenied.status, 403);
    db.prepare("INSERT INTO analytics_events (user_id, event_name) VALUES (1, 'login'), (1, 'scan_started')").run();
    let progress = await fetch(`${base}/admin/reauth-campaign/progress`).then(r => r.json());
    assert.deepStrictEqual(progress.counts, { invited: 1, signedIn: 1, firstNote: 0, wroteOnTwoDays: 0, testStarted: 1, testCompleted: 0 });
    db.prepare("INSERT INTO analytics_events (user_id, event_name) VALUES (1, 'day_1_written')").run();
    progress = await fetch(`${base}/admin/reauth-campaign/progress`).then(r => r.json());
    assert.deepStrictEqual(progress.counts, { invited: 1, signedIn: 1, firstNote: 1, wroteOnTwoDays: 0, testStarted: 1, testCompleted: 0 });
    db.prepare("UPDATE users SET auth_reset_at = strftime('%s', 'now', '-2 days') WHERE id = 1").run();
    db.prepare("INSERT INTO analytics_events (user_id, event_name, created_at) VALUES (1, 'day_written', datetime('now', '-1 day'))").run();
    progress = await fetch(`${base}/admin/reauth-campaign/progress`).then(r => r.json());
    assert.deepStrictEqual(progress.counts, { invited: 1, signedIn: 1, firstNote: 1, wroteOnTwoDays: 1, testStarted: 1, testCompleted: 0 });
    db.prepare("UPDATE users SET archetype = 'connector' WHERE id = 1").run();
    progress = await fetch(`${base}/admin/reauth-campaign/progress`).then(r => r.json());
    assert.deepStrictEqual(progress.counts, { invited: 1, signedIn: 1, firstNote: 1, wroteOnTwoDays: 1, testStarted: 1, testCompleted: 1 });
    const duplicate = await fetch(`${base}/admin/reauth-campaign/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirmation: 'REQUIRE SIGN-IN' }) });
    assert.strictEqual(duplicate.status, 409);
    assert.strictEqual(delivered.length, 1);
    const interrupted = db.prepare("INSERT INTO reauth_campaigns (started_by, total) VALUES ('founder@example.test', 1)").run().lastInsertRowid;
    db.prepare("INSERT INTO reauth_campaign_deliveries (campaign_id, user_id, email, name, status, attempted_at) VALUES (?, 1, 'a@example.test', 'A', 'sending', datetime('now', '-11 minutes'))").run(interrupted);
    await new Promise(resolve => setTimeout(resolve, 2100));
    assert.strictEqual(db.prepare('SELECT status FROM reauth_campaign_deliveries WHERE campaign_id = ?').get(interrupted).status, 'uncertain');
    assert.strictEqual(db.prepare('SELECT status FROM reauth_campaigns WHERE id = ?').get(interrupted).status, 'completed_with_errors');
    assert.strictEqual(delivered.length, 1, 'uncertain delivery must not be resent automatically');
    console.log('Re-sign-in campaign preview, permission, dedupe and delivery checks passed.');
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
