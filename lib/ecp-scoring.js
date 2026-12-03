// ECP-11 scoring on the server. The app computes the same result for display,
// but the archetype decides who someone is matched with, so the server works it
// out from the 11 answers instead of trusting the archetype the browser sends.
//
// Must match calculateScoresLocal and the `questions` array in public/app.js;
// test/ecp-scoring.test.js runs the browser's own function against this one.

const AXES = [
  { axis: 'openness', reverse: false },
  { axis: 'openness', reverse: false },
  { axis: 'openness', reverse: false },
  { axis: 'awareness', reverse: false },
  { axis: 'awareness', reverse: false },
  { axis: 'awareness', reverse: false },
  { axis: 'guard', reverse: false },
  { axis: 'guard', reverse: false },
  { axis: 'guard', reverse: false },
  { axis: 'reciprocity', reverse: false },
  { axis: 'reciprocity', reverse: false }
];

function isValidAnswers(answers) {
  return Array.isArray(answers) && answers.length === AXES.length
    && answers.every(answer => Number.isInteger(answer) && answer >= 1 && answer <= 7);
}

function scoreEcp11(answers) {
  if (!isValidAnswers(answers)) throw new Error('Expected 11 answers from 1 to 7');
  const totals = { openness: 0, awareness: 0, guard: 0, reciprocity: 0 };
  const counts = { openness: 0, awareness: 0, guard: 0, reciprocity: 0 };
  AXES.forEach(({ axis, reverse }, index) => {
    totals[axis] += reverse ? 8 - answers[index] : answers[index];
    counts[axis] += 7;
  });
  const percent = axis => (counts[axis] ? Math.round((totals[axis] / counts[axis]) * 100) : 50);
  const o = percent('openness');
  const a = percent('awareness');
  const g = percent('guard');
  const r = percent('reciprocity');

  let archetype;
  if (g >= 60 && o < 50) archetype = 'protector';
  else if (o >= 55 && g < 50) archetype = 'connector';
  else if (g >= 50 && a >= 55) archetype = 'performer';
  else archetype = 'disconnector';

  return { scores: { openness: o, awareness: a, guard: g, reciprocity: r, version: 'ecp11-2' }, archetype };
}

module.exports = { AXES, isValidAnswers, scoreEcp11 };
