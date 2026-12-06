'use strict';

// The Silent Room allows three lines per Indian day. The app used to count
// "today" by UTC date, so after midnight IST it still counted the previous
// evening's lines and showed "Come back tomorrow" when a write was allowed.
// The server now reports the count on the same day it enforces, and a refusal
// carries a readable sentence instead of the bare code "rate_limit".

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { startServer } = require('./helpers/server-harness');

delete process.env.OPENAI_API_KEY;
const { ready, createUser, login, call, check, finish } = startServer({ port: 9884, name: 'silent-daily-limit' });

const IST_DAY_START = "datetime('now', '+5 hours', '+30 minutes', 'start of day', '-5 hours', '-30 minutes')";

(async () => {
  const db = await ready();
  const userId = createUser({ name: 'Mira', email: 'silent-a@test.example', college: 'Uni One', archetype: 'protector' });
  const insert = (id, when) => db.prepare(
    `INSERT INTO silent_lines (id, user_id, content, status, created_at, approved_at, expires_at)
     VALUES (?, ?, 'a quiet line', 'approved', ${when}, ${when}, datetime('now', '+7 days'))`
  ).run(id, userId);

  await check('lines from before IST midnight do not count toward today', async () => {
    for (let i = 0; i < 3; i++) insert(`sl_old${i}`, `datetime(${IST_DAY_START}, '-${i + 1} minutes')`);
    const mira = await login('silent-a@test.example');
    const mine = await call(mira, 'GET', '/api/silent/mine');
    assert.strictEqual(mine.status, 200, JSON.stringify(mine.body));
    assert.strictEqual(mine.body.today_count, 0);
    assert.strictEqual(mine.body.daily_limit, 3);
    assert.strictEqual(mine.body.lines.length, 3, 'older lines are still listed');
  });

  await check('three lines today reach the limit, and the refusal is readable', async () => {
    const mira = await login('silent-a@test.example');
    for (let i = 0; i < 3; i++) {
      const res = await call(mira, 'POST', '/api/silent', { content: `tonight felt long ${i}` });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    }
    const mine = await call(mira, 'GET', '/api/silent/mine');
    assert.strictEqual(mine.body.today_count, 3);
    const refused = await call(mira, 'POST', '/api/silent', { content: 'one more line' });
    assert.strictEqual(refused.status, 429);
    assert.strictEqual(refused.body.code, 'rate_limit');
    assert.match(refused.body.error, /three lines today/);
  });

  await check('the app reads the server count, not the UTC date', async () => {
    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.ok(js.includes('mineData.today_count'));
    assert.ok(js.includes("e.status === 429 && e.code === 'rate_limit'"), 'only the daily quota locks the button');
    assert.ok(!/toISOString\(\)\.slice\(0, 10\);\s*silentPostsToday/.test(js));
  });

  finish();
})().catch((e) => { console.error(e); process.exit(1); });
