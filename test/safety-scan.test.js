// The personal-information check runs on every nightly entry. A false positive
// blocks the core action of the product, so ordinary writing must pass, while
// contact details and identifying handles must still be caught.
const assert = require('assert');
const { scanForSafety } = require('../lib/safety-scan');

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`  PASS: ${name}`); }
  catch (e) { failed++; console.log(`  FAIL: ${name} - ${e.message}`); }
}

const ordinaryWriting = [
  'I feel anxious tonight.',
  'I was scared at school today.',
  'Everything feels heavy right now.',
  'I ignored everyone today.',
  'Anything I say comes out wrong.',
  'Six months since I left home.',
  'My exams start next week and I am excited and scared.',
  'There is no room for me in this family.',
  'I blocked out the noise and slept.',
  'I deleted instagram tonight and it felt good.',
  'I keep scrolling whatsapp groups I never reply to.',
  'College has been hard in my 1st year.',
  'My university feels so big in 2nd semester.',
  'The thoughts follow me everywhere.',
  'It is a big day tomorrow.',
  'Sometimes I snap at people I love.',
  'I walked down the road alone after class.',
  'I could not stop thinking about it at 3 am.',
  'My anxiety was a 7 out of 10 today.',
  'I explained it to my mom and she listened.',
  // Platform name followed by a colon or dash in ordinary prose.
  'I scrolled instagram: nothing helped',
  'I deleted instagram - much better now',
  'My x-ray came back fine.',
  'instagram: 200 likes and still empty',
  'I watched tiktok until 3 am again.',
  'I need to cope better. So.. yeah.',
  'I was so tired.tomorrow will be better.',
  'I spent 2.5 hours online today.',
  'instagram: gone.',
  'Day 3 without instagram: still hard',
  'twitter: exhausting, as always',
  'instagram: worth it?',
  'My friends DM me every day and I never answer.',
  'Nobody dms me anymore.',
  'This is my instagram detox week.',
  'Music is my escape.',
  'My Instagram username is annoying to change.',
  'My insta handle is embarrassing, honestly.',
  'My snapchat id was hacked last year',
  'My instagram is private.',
  'My insta is full of reels I never watch.',
  'My instagram is dead.',
  'My phone number changed last year.',
  'My username on instagram is so old.',
  'My instagram handle is pretty dumb.',
  // Run-together sentences, "x" meaning "ex", short reactions, room numbers.
  'I was so tired.So I slept',
  'Bad day.today I cried',
  'i miss him.one day maybe',
  'My x is back.',
  'I miss my x: rahul',
  'Snap: bored.',
  'Day 4 off insta: proud',
  'my insta is back.',
  'Room 4 was empty during the exam',
  'I asked him not to message me on Instagram',
  'My Instagram handle: the app makes me anxious',
  'Version 2.5.1 finally fixed it.'
];

for (const text of ordinaryWriting) {
  check(`does not flag: "${text}"`, () => {
    const result = scanForSafety(text);
    assert.strictEqual(result.pii, false, `flagged as ${JSON.stringify(result.piiFlags)}`);
  });
}

const identifyingWriting = [
  ['email', 'email me at anu.k@gmail.com'],
  ['phone_or_whatsapp', 'call me on 98765 43210'],
  ['phone_or_whatsapp', 'my number is 9876543210'],
  ['phone_or_whatsapp', 'call 415.555.2671'],
  ['phone_or_whatsapp', '98765.43210'],
  ['personal_identifier_keyword', 'message me on insta tonight'],
  ['social_or_messaging_handle', 'insta: anu_23'],
  ['social_or_messaging_handle', 'my instagram id is anu_23'],
  ['social_or_messaging_handle', 'snap: anu.k'],
  ['social_or_messaging_handle', 'insta: @anushka'],
  ['social_or_messaging_handle', 'ig - kavya_22'],
  ['social_or_messaging_handle', 'tiktok: ana_23'],
  ['social_or_messaging_handle', 'instagram: anushka'],
  ['social_or_messaging_handle', 'my insta: anushka.'],
  ['social_or_messaging_handle', 'instagram: anushka?'],
  ['social_or_messaging_handle', 'instagram: anushka is my handle'],
  ['social_or_messaging_handle', 'kavya is my insta id'],
  ['social_or_messaging_handle', 'my instagram username is anushka'],
  ['social_or_messaging_handle', 'fb id: kavya'],
  ['social_or_messaging_handle', 'my instagram is anushka'],
  ['social_or_messaging_handle', 'My username on Instagram is ana_23'],
  ['social_or_messaging_handle', 'my username on insta is kavya'],
  ['social_or_messaging_handle', 'My Instagram handle is Kavya Sharma'],
  ['personal_identifier_keyword', 'my phone number is nine eight seven'],
  ['social_or_messaging_handle', 'my insta is anu_23 btw'],
  ['social_or_messaging_handle', 'instagram handle: kavya sharma'],
  ['social_or_messaging_handle', 'anushka is my username there'],
  ['social_or_messaging_handle', 'add me, insta: "anushka"'],
  ['social_or_messaging_handle', 'snap: kavya, insta: kavya'],
  ['social_or_messaging_handle', 'tiktok.com/@ana_23'],
  ['external_link', 'my site is ana.co'],
  ['external_link', 'check out anuwrites.ai'],
  ['external_link', 'my site is ana.online'],
  ['external_link', 'my shop is anucrafts.store'],
  ['external_link', 'find me at ana.whatever/me'],
  ['social_or_messaging_handle', 'add me on snapchat'],
  ['social_or_messaging_handle', 'find me @anushka_k'],
  ['social_or_messaging_handle', 'instagram.com/anu_23'],
  ['social_or_messaging_handle', 'text me on wa.me/919876543210'],
  ['personal_identifier_keyword', 'dm me tonight'],
  ['personal_identifier_keyword', 'If you want to talk, just DM me.'],
  ['personal_identifier_keyword', 'Loved this. DM me?'],
  ['personal_identifier_keyword', 'feel free to dm me'],
  ['personal_identifier_keyword', 'Would you DM me?'],
  ['external_link', 'my blog is www.anuwrites.com'],
  ['address_or_hostel', 'I live in hostel 4, room 212'],
  ['address_or_hostel', 'meet me at my room 212'],
  ['external_link', 'find me at ana.life/me'],
  ['address_or_hostel', 'come to flat no. 12'],
  ['college_department_batch_combo', 'I am in the 2025 batch'],
  ['college_department_batch_combo', 'CSE department is brutal']
];

for (const [flag, text] of identifyingWriting) {
  check(`flags ${flag}: "${text}"`, () => {
    const result = scanForSafety(text);
    assert.strictEqual(result.pii, true, 'not flagged');
    assert.ok(result.piiFlags.includes(flag), `expected ${flag}, got ${JSON.stringify(result.piiFlags)}`);
  });
}

check('crisis language is still detected', () => {
  assert.strictEqual(scanForSafety('I want to die tonight').crisis, true);
  assert.strictEqual(scanForSafety('I feel anxious tonight').crisis, false);
});

console.log(failed ? `\n  ${failed} failed` : '\n  All safety scan checks passed');
process.exit(failed ? 1 : 0);
