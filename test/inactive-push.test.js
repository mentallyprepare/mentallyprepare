'use strict';

// The 11am "inactive" reminders. Someone quiet for a week used to get both
// the 24h and the 48h push, together, every single day. Each push now covers
// one day of quiet, then stops. Runs the real functions with stub data.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
function block(signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, signature);
  return source.slice(start, source.indexOf('\n}\n', start) + 3);
}

// 11:00 IST on 10 Dec 2026, when the job runs.
const NOW = Date.parse('2026-12-10T05:30:00Z');
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(NOW); }
  static now() { return NOW; }
}

const users = {
  1: '2026-12-10', // active today
  2: '2026-12-09', // quiet since yesterday
  3: '2026-12-08', // quiet two days
  4: '2026-12-03', // quiet a week
  5: null,         // never recorded
  // Full timestamps, as written on every entry today.
  6: '2026-12-10T02:00:00.000Z', // 7:30am IST today
  7: '2026-12-09T03:00:00.000Z', // yesterday morning: 26.5h
  8: '2026-12-08T03:00:00.000Z', // two days ago: 50.5h
  9: '2026-12-01T03:00:00.000Z', // nine days ago
  10: '2026-12-09 03:00:00'      // SQLite-style UTC time, yesterday
};
const pushed = [];
const context = {
  Date: FixedDate, Number, Math, Infinity, NaN, String,
  console: { log() {} },
  PUSH_COPY: { inactive_24: 'a', inactive_48: 'b' },
  parsePushPreferences: () => ({ enabled: true, streakReminder: true }),
  sendGentlePush: async (row, type) => { pushed.push(`${row.id}:${type}`); return true; },
  stmts: { getAllPushUsers: { all: () => Object.entries(users).map(([id, d]) => ({ id: Number(id), last_active_date: d })) } }
};
vm.createContext(context);
vm.runInContext(block('function sqliteDateToMs(value) {') + block('function lastActiveHours(row) {') + block('async function sendInactivePushReminders('), context);

(async () => {
  await context.sendInactivePushReminders(24, 'inactive_24');
  await context.sendInactivePushReminders(48, 'inactive_48');
  assert.deepStrictEqual(pushed.sort(), ['10:inactive_24', '2:inactive_24', '3:inactive_48', '7:inactive_24', '8:inactive_48'],
    'one push per person: 24h the day after, 48h the day after that, then none');
  console.log('  PASS: each inactive reminder is sent once, on its own day, then stops');
})().catch((e) => { console.error(e); process.exit(1); });
