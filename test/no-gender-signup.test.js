'use strict';

// Sign-up no longer asks for gender or a gender matching preference. New
// accounts are stored as 'prefer_not_to_say' / 'any', including when an older
// cached sign-up page still sends the old fields.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { startServer } = require('./helpers/server-harness');

const { ready, check, finish } = startServer({ port: 9883, name: 'no-gender-signup' });
const base = 'http://127.0.0.1:9883';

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
  const stored = (email) => db.prepare('SELECT gender, match_gender_pref FROM users WHERE email = ?').get(email);

  await check('sign-up works without any gender fields', async () => {
    const res = await register({ email: 'plain@test.example' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual({ ...stored('plain@test.example') }, { gender: 'prefer_not_to_say', match_gender_pref: 'any' });
  });

  await check('gender sent by an older cached page is not stored', async () => {
    const res = await register({ email: 'old-page@test.example', gender: 'female', matchGenderPref: 'female' });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual({ ...stored('old-page@test.example') }, { gender: 'prefer_not_to_say', match_gender_pref: 'any' });
  });

  await check('the sign-up page no longer asks', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.ok(!html.includes('gender-grid'), 'no gender question on the page');
    assert.ok(!/gender:\s*prefGender|matchGenderPref/.test(js), 'the app does not send gender');
  });

  finish();
})().catch((e) => { console.error(e); process.exit(1); });
