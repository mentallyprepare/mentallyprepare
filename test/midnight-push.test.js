'use strict';

// The midnight "a new prompt is ready" push: unmatched users have a new
// Tonight's Question and matched users a new night, but a finished journey has
// nothing new to open. Runs the real sendMidnightUnseals with stub data.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const start = source.indexOf('function sendMidnightUnseals() {');
const end = source.indexOf('\n}\n', start) + 3;
assert.ok(start >= 0, 'sendMidnightUnseals exists');

const pushed = [];
const matches = {
  1: null,                       // unmatched: Tonight's Question
  2: { started_at: 'day-5' },    // mid-journey
  3: { started_at: 'day-21' },   // last night still to come
  4: { started_at: 'day-30' }    // finished
};
const context = {
  console: { log() {} },
  generateDailyNotesForAll() {},
  PUSH_COPY: { daily_prompt_unlocked: 'x' },
  parsePushPreferences: () => ({ enabled: true, dailyReflection: true }),
  getUncappedMatchDay: (startedAt) => Number(startedAt.split('-')[1]),
  sendGentlePush: async (row) => { pushed.push(row.id); return true; },
  stmts: {
    getAllPushUsers: { all: () => [1, 2, 3, 4].map(id => ({ id })) },
    getMatch: { get: (id) => matches[id] }
  }
};
vm.createContext(context);
vm.runInContext(source.slice(start, end) + '\nsendMidnightUnseals();', context);

assert.deepStrictEqual(pushed, [1, 2, 3], 'finished journeys get no midnight prompt push');
console.log('  PASS: midnight prompt push skips finished journeys only');
