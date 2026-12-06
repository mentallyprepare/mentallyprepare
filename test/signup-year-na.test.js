'use strict';

// The email sign-up form offers "N/A" as a year. Registration used to reject it
// with "Please choose your year." on the last screen, so people who picked N/A
// could not create an account by email (seen in production on 3 Dec 2026).

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { startServer } = require('./helpers/server-harness');

const { ready, check, finish } = startServer({ port: 9891, name: 'signup-year-na' });
const base = 'http://127.0.0.1:9891';

async function register(fields) {
  const res = await fetch(`${base}/api/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Asha', password: 'password123', college: 'Test University', year: '2nd',
      matchYearPref: 'any', ageConfirmed: true, consentGiven: true, ...fields
    })
  });
  return { status: res.status, body: await res.json() };
}

(async () => {
  const db = await ready();
  const stored = (email) => db.prepare('SELECT year, match_year_pref FROM users WHERE email = ?').get(email);

  await check('every year button on the sign-up form is accepted', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
    const row = html.slice(html.indexOf('id="year-row"'), html.indexOf('</div>', html.indexOf('id="year-row"')));
    const years = [...row.matchAll(/pickYear\(this\)">([^<]+)</g)].map(m => m[1]);
    assert.ok(years.includes('N/A'), 'form still offers N/A');
    for (const [i, year] of years.entries()) {
      const res = await register({ email: `year${i}@test.example`, year });
      assert.strictEqual(res.status, 200, `${year}: ${JSON.stringify(res.body)}`);
    }
  });

  await check('N/A with "Same year" is stored as any year', async () => {
    const res = await register({ email: 'na-same@test.example', year: 'N/A', matchYearPref: 'N/A' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual({ ...stored('na-same@test.example') }, { year: 'N/A', match_year_pref: 'any' });
  });

  await check('field errors come back by field so the app can show them on the right screen', async () => {
    const res = await register({ email: 'bad-year@test.example', year: 'sixth' });
    assert.strictEqual(res.status, 400);
    assert.ok(res.body.errors && res.body.errors.year, JSON.stringify(res.body));
  });

  finish();
})().catch((e) => { console.error(e); process.exit(1); });
