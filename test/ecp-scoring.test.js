'use strict';

// The server scores the ECP-11 itself. This keeps it identical to the app's
// own scoring: same question axes, and the same result for many answer sets.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { AXES, scoreEcp11 } = require('../lib/ecp-scoring');

const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
function slice(start, end) {
  const from = appJs.indexOf(start);
  const to = appJs.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `could not find ${start}`);
  return appJs.slice(from, to);
}

const context = { scanAnswers: [], localScores: null, localArchetype: null };
vm.createContext(context);
vm.runInContext(slice('const questions = [', '\n];') + '\n];\nthis.questions = questions;', context);
vm.runInContext(slice('function calculateScoresLocal() {', 'function trackScanCompleted()'), context);

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`  PASS: ${name}`); }
  catch (e) { failed++; console.log(`  FAIL: ${name} - ${e.message}`); }
}

check('server axes match the app questions', () => {
  // JSON keeps the comparison independent of the sandbox's own Array type.
  assert.strictEqual(
    JSON.stringify(AXES.map(q => [q.axis, q.reverse])),
    JSON.stringify(context.questions.map(q => [q.axis, !!q.reverse]))
  );
});

check('server and app agree on scores and archetype for 2,000 answer sets', () => {
  let seed = 7;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return 1 + (seed % 7); };
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const answers = Array.from({ length: 11 }, next);
    context.scanAnswers = answers;
    vm.runInContext('calculateScoresLocal()', context);
    const server = scoreEcp11(answers);
    assert.deepStrictEqual(server.scores, { ...context.localScores }, `scores for ${answers}`);
    assert.strictEqual(server.archetype, context.localArchetype, `archetype for ${answers}`);
    seen.add(server.archetype);
  }
  assert.strictEqual(seen.size, 4, 'all four archetypes were exercised');
});

check('invalid answers are rejected', () => {
  assert.throws(() => scoreEcp11([1, 2, 3]));
  assert.throws(() => scoreEcp11(Array(11).fill(8)));
});

console.log(failed ? `\n  ${failed} failed` : '\n  All ECP-11 scoring checks passed');
process.exit(failed ? 1 : 0);
