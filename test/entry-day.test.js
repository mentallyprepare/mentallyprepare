'use strict';

// A note is saved to the night the writer's screen showed. Before this, a note
// sealed just after midnight was saved to the new day: the night it was
// written for stayed empty, and the next evening's note replaced it.

const assert = require('assert');

// The server runs in this process, so a shifted Date moves its clock too.
const RealDate = Date;
let offsetMs = 0;
global.Date = class extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(RealDate.now() + offsetMs); }
  static now() { return RealDate.now() + offsetMs; }
};

const { startServer } = require('./helpers/server-harness');

const { ready, createUser, login, call, check, finish } = startServer({ port: 9879, name: 'entry-day' });

const IST = 330 * 60 * 1000;
const DAY = 86400000;

// Moves the clock forward to the next moment that is `minutesPastMidnight`
// past an IST midnight, and returns a match start that makes it journey day `day`.
function at(day, minutesPastMidnight) {
  offsetMs = 0;
  const real = RealDate.now();
  const sinceMidnight = (real + IST) % DAY;
  offsetMs = ((minutesPastMidnight * 60000 - sinceMidnight) % DAY + DAY) % DAY;
  const now = real + offsetMs;
  const todayMidnight = Math.floor((now + IST) / DAY) * DAY - IST;
  const start = todayMidnight - (day - 1) * DAY + 3600000; // 1am IST on day 1
  return new RealDate(start).toISOString().replace('T', ' ').slice(0, 19);
}

(async () => {
  const db = await ready();
  const a = createUser({ name: 'Mira', email: 'day-a@test.example', college: 'Uni One', archetype: 'protector' });
  const b = createUser({ name: 'Noor', email: 'day-b@test.example', college: 'Uni Two', archetype: 'connector' });

  function freshMatch(startedAt) {
    db.prepare('DELETE FROM entries').run();
    db.prepare('DELETE FROM quiet_nights').run();
    db.prepare('DELETE FROM matches').run();
    return db.prepare('INSERT INTO matches (user1_id, user2_id, started_at) VALUES (?, ?, ?)').run(a, b, startedAt).lastInsertRowid;
  }
  const entryFor = (matchId, day) => db.prepare('SELECT text FROM entries WHERE user_id = ? AND match_id = ? AND day = ?').get(a, matchId, day);

  await check('sealing just after midnight saves to the night on screen', async () => {
    // 30 minutes into day 5: the screen opened on day 4.
    const matchId = freshMatch(at(5, 30));
    const mira = await login('day-a@test.example');
    const res = await call(mira, 'POST', '/api/entry', { text: 'written for night four', mood: 'x', day: 4 });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.day, 4);
    assert.ok(entryFor(matchId, 4), 'saved to night 4');
    assert.ok(!entryFor(matchId, 5), 'night 5 is still open');

    // That evening's note goes to night 5 and leaves night 4 alone.
    const tonight = await call(mira, 'POST', '/api/entry', { text: 'night five', mood: 'x', day: 5 });
    assert.strictEqual(tonight.status, 200, JSON.stringify(tonight.body));
    assert.ok(entryFor(matchId, 4), 'night 4 kept');
  });

  await check('a late note cannot replace one that already exists', async () => {
    const matchId = freshMatch(at(5, 30));
    db.prepare("INSERT INTO entries (user_id, match_id, day, text, mood, prompt) VALUES (?, ?, 4, 'original', 'x', 'p')").run(a, matchId);
    const mira = await login('day-a@test.example');
    const res = await call(mira, 'POST', '/api/entry', { text: 'replacement', mood: 'x', day: 4 });
    assert.strictEqual(res.status, 409, JSON.stringify(res.body));
    assert.strictEqual(res.body.code, 'day_changed');
    assert.strictEqual(res.body.day, 5);
    assert.strictEqual(entryFor(matchId, 4).text, 'original');
  });

  await check('after 3am last night is closed and nothing is saved', async () => {
    const matchId = freshMatch(at(5, 4 * 60));
    const mira = await login('day-a@test.example');
    const res = await call(mira, 'POST', '/api/entry', { text: 'too late', mood: 'x', day: 4 });
    assert.strictEqual(res.status, 409, JSON.stringify(res.body));
    assert.strictEqual(res.body.code, 'day_changed');
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE match_id = ?').get(matchId).n, 0);
  });

  await check('an out-of-date page from days ago saves nothing', async () => {
    const matchId = freshMatch(at(8, 60));
    const mira = await login('day-a@test.example');
    const res = await call(mira, 'POST', '/api/entry', { text: 'stale tab', mood: 'x', day: 3 });
    assert.strictEqual(res.status, 409, JSON.stringify(res.body));
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE match_id = ?').get(matchId).n, 0);
  });

  await check('tonight can still be edited before midnight', async () => {
    const matchId = freshMatch(at(6, 20 * 60));
    const mira = await login('day-a@test.example');
    assert.strictEqual((await call(mira, 'POST', '/api/entry', { text: 'first', mood: 'x', day: 6 })).status, 200);
    assert.strictEqual((await call(mira, 'POST', '/api/entry', { text: 'second', mood: 'x', day: 6 })).status, 200);
    assert.strictEqual(entryFor(matchId, 6).text, 'second');
  });

  await check('the final night can be sealed just after midnight', async () => {
    const matchId = freshMatch(at(22, 45));
    const mira = await login('day-a@test.example');
    const res = await call(mira, 'POST', '/api/entry', { text: 'last letter', mood: 'x', day: 21 });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(entryFor(matchId, 21));
  });

  await check('a request without a day still writes tonight', async () => {
    const matchId = freshMatch(at(3, 30));
    const mira = await login('day-a@test.example');
    const res = await call(mira, 'POST', '/api/entry', { text: 'old client', mood: 'x' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.day, 3);
    assert.ok(entryFor(matchId, 3));
  });

  await check('a nonsense day is refused', async () => {
    freshMatch(at(3, 30));
    const mira = await login('day-a@test.example');
    const res = await call(mira, 'POST', '/api/entry', { text: 'x', mood: 'x', day: 'abc' });
    assert.strictEqual(res.status, 400, JSON.stringify(res.body));
  });

  await check('special nights store their own prompt when none is chosen', async () => {
    const matchId = freshMatch(at(7, 20 * 60));
    const mira = await login('day-a@test.example');
    const me = await call(mira, 'GET', '/api/me');
    const res = await call(mira, 'POST', '/api/entry', { text: 'week one', mood: 'x', day: 7 });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const stored = db.prepare('SELECT prompt FROM entries WHERE user_id = ? AND match_id = ? AND day = 7').get(a, matchId).prompt;
    assert.strictEqual(stored, me.body.match.currentPrompt);
  });

  await check('a night off chosen on last night\'s page does not mark the new night', async () => {
    const matchId = freshMatch(at(5, 30));
    const mira = await login('day-a@test.example');
    const quiet = (day) => db.prepare('SELECT 1 FROM quiet_nights WHERE user_id = ? AND match_id = ? AND day = ?').get(a, matchId, day);
    const stale = await call(mira, 'POST', '/api/quiet-night', { action: 'take', day: 4 });
    assert.strictEqual(stale.status, 409, JSON.stringify(stale.body));
    assert.strictEqual(stale.body.code, 'day_changed');
    assert.strictEqual(stale.body.day, 5);
    assert.ok(!quiet(5), 'the new night is not marked as a night off');

    const tonight = await call(mira, 'POST', '/api/quiet-night', { action: 'take', day: 5 });
    assert.strictEqual(tonight.status, 200, JSON.stringify(tonight.body));
    assert.ok(quiet(5));
    // Undo from last night's page does not clear tonight's choice either.
    assert.strictEqual((await call(mira, 'POST', '/api/quiet-night', { action: 'undo', day: 4 })).status, 409);
    assert.ok(quiet(5), 'tonight\'s night off is kept');
    // Older clients that send no day keep working.
    assert.strictEqual((await call(mira, 'POST', '/api/quiet-night', { action: 'undo' })).status, 200);
    assert.ok(!quiet(5));
    assert.strictEqual((await call(mira, 'POST', '/api/quiet-night', { action: 'take', day: 'x' })).status, 400);
  });

  finish();
})().catch((e) => { console.error(e); process.exit(1); });
