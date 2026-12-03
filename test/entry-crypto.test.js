'use strict';

// Unit checks for lib/entry-crypto: round trips, tamper and wrong-key
// rejection, plain text that must never be mistaken for ciphertext, and the
// database wiring (encrypt_text on write, automatic decrypt on read, and the
// one-time conversion of rows written before the key existed).

const assert = require('assert');
const Database = require('better-sqlite3');
const crypto = require('../lib/entry-crypto');

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`  PASS: ${name}`); }
  catch (e) { failed++; console.log(`  FAIL: ${name} - ${e.message}`); }
}
function withKey(key, fn) {
  const before = process.env.ENTRIES_ENCRYPTION_KEY;
  if (key == null) delete process.env.ENTRIES_ENCRYPTION_KEY; else process.env.ENTRIES_ENCRYPTION_KEY = key;
  crypto._resetKeyCacheForTests();
  try { return fn(); } finally {
    if (before == null) delete process.env.ENTRIES_ENCRYPTION_KEY; else process.env.ENTRIES_ENCRYPTION_KEY = before;
    crypto._resetKeyCacheForTests();
  }
}

const KEY = crypto.generateKey();
const OTHER_KEY = crypto.generateKey();

check('round trip keeps the exact text, including Hindi, emoji and newlines', () => withKey(KEY, () => {
  for (const text of ['I feel anxious tonight.', 'आज बहुत थका हुआ हूँ 🌓\nकल बेहतर होगा', '', ' leading and trailing ']) {
    const enc = crypto.encrypt(text);
    assert.ok(crypto.isEncrypted(enc), `encrypted form for ${JSON.stringify(text)}`);
    assert.ok(!enc.includes(text) || text === '', 'ciphertext does not contain the text');
    assert.strictEqual(crypto.decrypt(enc), text);
  }
}));

check('the same text encrypts differently each time', () => withKey(KEY, () => {
  assert.notStrictEqual(crypto.encrypt('same'), crypto.encrypt('same'));
}));

check('writing shaped exactly like a payload is still encrypted and reads back', () => withKey(KEY, () => {
  const lookalike = `v1:${'A'.repeat(16)}:${'B'.repeat(22)}:hello`;
  assert.ok(crypto.isEncrypted(lookalike), 'test input has the payload shape');
  const enc = crypto.encrypt(lookalike);
  assert.notStrictEqual(enc, lookalike);
  assert.strictEqual(crypto.decrypt(enc), lookalike);
}));

check('altered ciphertext is rejected', () => withKey(KEY, () => {
  const enc = crypto.encrypt('do not change me');
  const parts = enc.split(':');
  const ct = Buffer.from(parts[3], 'base64url');
  ct[0] ^= 1;
  parts[3] = ct.toString('base64url');
  assert.throws(() => crypto.decrypt(parts.join(':')));
}));

check('a different key cannot read it', () => {
  const enc = withKey(KEY, () => crypto.encrypt('secret'));
  withKey(OTHER_KEY, () => assert.throws(() => crypto.decrypt(enc)));
});

check('ciphertext without a key fails loudly instead of showing garbage', () => {
  const enc = withKey(KEY, () => crypto.encrypt('secret'));
  withKey(null, () => assert.throws(() => crypto.decrypt(enc), /not set/));
});

check('writing that merely looks like the format is left alone', () => withKey(KEY, () => {
  for (const text of ['v1:hello:world:x', 'v1: my first entry: day one: ok', 'v1:abc']) {
    assert.strictEqual(crypto.isEncrypted(text), false, text);
    assert.strictEqual(crypto.decrypt(text), text);
  }
}));

check('without a key, text is stored and read as written', () => withKey(null, () => {
  assert.strictEqual(crypto.hasKey(), false);
  assert.strictEqual(crypto.encrypt('plain'), 'plain');
  const lookalike = `v1:${'A'.repeat(16)}:${'B'.repeat(22)}:x`;
  assert.deepStrictEqual(crypto.decryptValue({ text: lookalike }), { text: lookalike });
}));

check('a malformed key is refused', () => {
  withKey('not base64!!', () => {
    assert.throws(() => crypto.hasKey(), /base64/);
    assert.throws(() => crypto.hasKey(), /base64/, 'still refused on the second call');
    assert.throws(() => crypto.encrypt('words'), /base64/, 'never written as plain text');
  });
  withKey(Buffer.alloc(16).toString('base64'), () => assert.throws(() => crypto.hasKey(), /32 bytes/));
});

function makeDb() {
  const db = new Database(':memory:');
  crypto.installEncryption(db);
  db.exec(`
    CREATE TABLE entries (id INTEGER PRIMARY KEY, user_id INTEGER, day INTEGER, text TEXT NOT NULL, mood TEXT);
    CREATE TABLE comments (id INTEGER PRIMARY KEY, text TEXT NOT NULL);
    CREATE TABLE crisis_review (id INTEGER PRIMARY KEY, content TEXT NOT NULL);
  `);
  return db;
}
const raw = (db, sql) => Object.getPrototypeOf(db).prepare.call(db, sql);

check('encrypt_text() stores ciphertext and every read returns plain text', () => withKey(KEY, () => {
  const db = makeDb();
  db.prepare('INSERT INTO entries (user_id, day, text, mood) VALUES (?, ?, encrypt_text(?), ?)').run(1, 1, 'day one words', '🌓');
  const stored = raw(db, 'SELECT text FROM entries').get().text;
  assert.ok(crypto.isEncrypted(stored), 'stored encrypted');
  assert.strictEqual(db.prepare('SELECT * FROM entries').get().text, 'day one words');
  assert.strictEqual(db.prepare('SELECT * FROM entries').all()[0].text, 'day one words');
  assert.strictEqual([...db.prepare('SELECT text FROM entries').iterate()][0].text, 'day one words');
  assert.strictEqual(db.prepare('SELECT text FROM entries').pluck().get(), 'day one words');
  assert.deepStrictEqual(db.prepare('SELECT day, text FROM entries').raw().get(), [1, 'day one words']);
  assert.deepStrictEqual(db.prepare('SELECT e.day, e.text AS t FROM entries e').expand().get(), { entries: { day: 1, t: 'day one words' } });
  assert.strictEqual(db.prepare('SELECT mood FROM entries').get().mood, '🌓', 'other columns untouched');
  db.close();
}));

check('upserts keep the stored value encrypted', () => withKey(KEY, () => {
  const db = makeDb();
  db.exec('CREATE UNIQUE INDEX u ON entries(user_id, day)');
  const upsert = db.prepare('INSERT INTO entries (user_id, day, text) VALUES (?, ?, encrypt_text(?)) ON CONFLICT(user_id, day) DO UPDATE SET text = excluded.text');
  upsert.run(1, 1, 'first');
  upsert.run(1, 1, 'second');
  assert.ok(crypto.isEncrypted(raw(db, 'SELECT text FROM entries').get().text));
  assert.strictEqual(db.prepare('SELECT text FROM entries').get().text, 'second');
  db.close();
}));

check('rows written before the key existed are read as-is, then converted', () => {
  const db = withKey(null, () => {
    const d = makeDb();
    d.prepare('INSERT INTO entries (user_id, day, text) VALUES (1, 1, encrypt_text(?))').run('old plain entry');
    d.prepare('INSERT INTO comments (text) VALUES (encrypt_text(?))').run('old reply');
    d.prepare('INSERT INTO crisis_review (content) VALUES (encrypt_text(?))').run('old review');
    d.prepare('INSERT INTO entries (user_id, day, text) VALUES (2, 1, encrypt_text(?))').run('v1: my first entry');
    assert.strictEqual(crypto.encryptExistingRows(d).skipped, 'no key');
    return d;
  });
  withKey(KEY, () => {
    assert.strictEqual(db.prepare('SELECT text FROM entries').get().text, 'old plain entry');
    const dry = crypto.encryptExistingRows(db, { dryRun: true });
    assert.strictEqual(dry.counts.entries.encrypted, 2, 'a plain row starting with v1: counts too');
    assert.strictEqual(raw(db, 'SELECT text FROM entries').get().text, 'old plain entry', 'dry run writes nothing');
    const first = crypto.encryptExistingRows(db);
    assert.deepStrictEqual(
      Object.fromEntries(Object.entries(first.counts).map(([t, c]) => [t, c.encrypted])),
      { entries: 2, comments: 1, crisis_review: 1 }
    );
    for (const [table, column] of [['entries', 'text'], ['comments', 'text'], ['crisis_review', 'content']]) {
      assert.ok(crypto.isEncrypted(raw(db, `SELECT ${column} AS v FROM ${table}`).get().v), `${table} encrypted`);
    }
    assert.strictEqual(db.prepare('SELECT text FROM entries').get().text, 'old plain entry');
    assert.strictEqual(db.prepare('SELECT content FROM crisis_review').get().content, 'old review');
    assert.strictEqual(db.prepare('SELECT text FROM entries WHERE user_id = 2').get().text, 'v1: my first entry');
    const second = crypto.encryptExistingRows(db);
    assert.strictEqual(second.counts.entries.encrypted, 0, 'rerun changes nothing');
    assert.strictEqual(second.counts.entries.already, 2);
  });
  db.close();
});

check('a wrong key is refused at startup and changes nothing', () => {
  const db = withKey(KEY, () => {
    const d = makeDb();
    d.prepare('INSERT INTO entries (user_id, day, text) VALUES (1, 1, encrypt_text(?))').run('written with the right key');
    crypto.encryptExistingRows(d);
    return d;
  });
  const before = raw(db, 'SELECT text FROM entries').get().text;
  withKey(OTHER_KEY, () => {
    assert.throws(() => crypto.encryptExistingRows(db), /does not match/);
    assert.throws(() => crypto.encryptExistingRows(db, { dryRun: true }), /does not match/);
  });
  assert.strictEqual(raw(db, 'SELECT text FROM entries').get().text, before, 'row untouched');
  withKey(KEY, () => {
    assert.doesNotThrow(() => crypto.encryptExistingRows(db));
    assert.strictEqual(db.prepare('SELECT text FROM entries').get().text, 'written with the right key');
  });
  db.close();
});

check('a key check that is not real ciphertext is refused', () => withKey(KEY, () => {
  const db = makeDb();
  db.prepare('INSERT INTO entries (user_id, day, text) VALUES (1, 1, encrypt_text(?))').run('keep me');
  crypto.encryptExistingRows(db);
  const before = raw(db, 'SELECT text FROM entries').get().text;
  raw(db, "UPDATE entry_encryption_check SET canary = 'plain text'").run();
  assert.throws(() => crypto.encryptExistingRows(db), /does not match/);
  raw(db, 'UPDATE entry_encryption_check SET canary = ?').run(crypto.encrypt('some other text'));
  assert.throws(() => crypto.encryptExistingRows(db), /does not match/);
  assert.strictEqual(raw(db, 'SELECT text FROM entries').get().text, before);
  db.close();
}));

check('a key check table with its row deleted is refused', () => withKey(KEY, () => {
  const db = makeDb();
  db.prepare('INSERT INTO entries (user_id, day, text) VALUES (1, 1, encrypt_text(?))').run('keep me');
  crypto.encryptExistingRows(db);
  const before = raw(db, 'SELECT text FROM entries').get().text;
  raw(db, 'DELETE FROM entry_encryption_check').run();
  withKey(crypto.generateKey(), () => {
    assert.throws(() => crypto.encryptExistingRows(db), /key check row is missing/);
  });
  assert.throws(() => crypto.encryptExistingRows(db), /key check row is missing/);
  assert.strictEqual(raw(db, 'SELECT text FROM entries').get().text, before, 'row untouched');
  assert.strictEqual(raw(db, 'SELECT COUNT(*) AS n FROM entry_encryption_check').get().n, 0, 'no new key check written');
  db.close();
}));

check('a dropped key check table with ciphertext from another key is refused', () => {
  const db = withKey(KEY, () => {
    const d = makeDb();
    d.prepare('INSERT INTO entries (user_id, day, text) VALUES (1, 1, encrypt_text(?))').run('keep me');
    crypto.encryptExistingRows(d);
    return d;
  });
  const before = raw(db, 'SELECT text FROM entries').get().text;
  raw(db, 'DROP TABLE entry_encryption_check').run();
  withKey(crypto.generateKey(), () => {
    assert.throws(() => crypto.encryptExistingRows(db), /cannot open/);
  });
  assert.strictEqual(raw(db, 'SELECT text FROM entries').get().text, before, 'row untouched');
  const damaged = before.slice(0, 25);
  raw(db, 'INSERT INTO entries (user_id, day, text) VALUES (2, 1, ?)').run(damaged);
  withKey(KEY, () => {
    assert.throws(() => crypto.encryptExistingRows(db), /entries\.text \(id 2\)/, 'a damaged row beside readable ciphertext is refused');
  });
  assert.strictEqual(raw(db, 'SELECT text FROM entries WHERE id = 2').get().text, damaged, 'damaged row untouched');
  raw(db, 'DELETE FROM entries WHERE id = 2').run();
  withKey(KEY, () => {
    const exec = db.exec.bind(db);
    let vacuumed = false;
    db.exec = (sql) => { if (/VACUUM/.test(sql)) vacuumed = true; return exec(sql); };
    assert.doesNotThrow(() => crypto.encryptExistingRows(db), 'the original key is accepted and the key check rewritten');
    db.exec = exec;
    assert.ok(vacuumed, 'cleanup runs after rebuilding the key check');
    assert.strictEqual(raw(db, 'SELECT COUNT(*) AS n FROM entry_encryption_check').get().n, 1);
    assert.strictEqual(raw(db, 'SELECT scrub_pending FROM entry_encryption_check').get().scrub_pending, 0, 'cleanup ran after the rebuild');
    assert.strictEqual(db.prepare('SELECT text FROM entries').get().text, 'keep me');
  });
  db.close();
});

check('a first run stops on payload-shaped text the key cannot open', () => {
  const db = withKey(null, () => {
    const d = makeDb();
    d.prepare('INSERT INTO entries (user_id, day, text) VALUES (1, 1, ?)').run(`v1:${'A'.repeat(16)}:${'B'.repeat(22)}:x`);
    return d;
  });
  withKey(KEY, () => {
    assert.throws(() => crypto.encryptExistingRows(db), /entries\.text \(id 1\)/);
    assert.strictEqual(raw(db, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'entry_encryption_check'").get().n, 0);
  });
  db.close();
});

check('an interrupted cleanup is finished on the next start', () => withKey(KEY, () => {
  const db = makeDb();
  crypto.encryptExistingRows(db);
  // As if the server stopped after the rewrite committed but before VACUUM.
  raw(db, 'UPDATE entry_encryption_check SET scrub_pending = 1').run();
  crypto.encryptExistingRows(db);
  assert.strictEqual(raw(db, 'SELECT scrub_pending FROM entry_encryption_check').get().scrub_pending, 0);
  db.close();
}));

check('the cleanup stays due while another connection blocks the log checkpoint', () => withKey(KEY, () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-crypto-'));
  const file = path.join(dir, 'db.sqlite');
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  crypto.installEncryption(db);
  db.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY, text TEXT NOT NULL)');
  crypto.encryptExistingRows(db);
  raw(db, 'UPDATE entry_encryption_check SET scrub_pending = 1').run();
  const reader = new Database(file);
  reader.exec('BEGIN');
  reader.prepare('SELECT COUNT(*) FROM entries').get(); // holds a read snapshot
  crypto.encryptExistingRows(db);
  assert.strictEqual(raw(db, 'SELECT scrub_pending FROM entry_encryption_check').get().scrub_pending, 1, 'still due');
  reader.exec('COMMIT');
  reader.close();
  crypto.encryptExistingRows(db);
  assert.strictEqual(raw(db, 'SELECT scrub_pending FROM entry_encryption_check').get().scrub_pending, 0, 'done once unblocked');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}));

check('an altered entry fails to read instead of showing scrambled text', () => withKey(KEY, () => {
  const db = makeDb();
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
  db.prepare('INSERT INTO entries (user_id, day, text) VALUES (1, 1, encrypt_text(?))').run('real words');
  const stored = raw(db, 'SELECT text FROM entries').get().text;
  const parts = stored.split(':');
  const ct = Buffer.from(parts[3], 'base64url'); ct[0] ^= 1; parts[3] = ct.toString('base64url');
  raw(db, 'UPDATE entries SET text = ?').run(parts.join(':'));
  assert.throws(() => db.prepare('SELECT * FROM entries').get());
  assert.throws(() => db.prepare('SELECT e.text AS t FROM entries e').all(), 'aliased column is still strict');
  assert.throws(() => db.prepare('SELECT text FROM entries').pluck().get());
  assert.throws(() => db.prepare('SELECT id, text FROM entries').raw().get());
  assert.throws(() => db.prepare('SELECT text FROM entries').expand().get(), 'expanded rows are strict too');
  db.close();
}));

check('a truncated payload in an encrypted column fails to read', () => withKey(KEY, () => {
  const db = makeDb();
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
  db.prepare('INSERT INTO entries (user_id, day, text) VALUES (1, 1, encrypt_text(?))').run('real words');
  const truncated = raw(db, 'SELECT text FROM entries').get().text.slice(0, 20);
  raw(db, 'UPDATE entries SET text = ?').run(truncated);
  assert.throws(() => db.prepare('SELECT * FROM entries').get(), /Malformed/);
  assert.throws(() => db.prepare('SELECT text FROM entries').pluck().get(), /Malformed/);
  assert.throws(() => db.prepare('SELECT id, text FROM entries').raw().get(), /Malformed/);
  assert.throws(() => db.prepare('SELECT e.text AS t FROM entries e').expand().get(), /Malformed/);
  db.prepare('INSERT INTO users (name) VALUES (?)').run(truncated);
  assert.strictEqual(db.prepare('SELECT name FROM users').get().name, truncated, 'other columns read as stored');
  db.close();
}));

check('startup stops on altered ciphertext instead of re-encrypting it', () => withKey(KEY, () => {
  const db = makeDb();
  db.prepare('INSERT INTO entries (user_id, day, text) VALUES (1, 1, encrypt_text(?))').run('real words');
  crypto.encryptExistingRows(db);
  const parts = raw(db, 'SELECT text FROM entries').get().text.split(':');
  const ct = Buffer.from(parts[3], 'base64url'); ct[0] ^= 1; parts[3] = ct.toString('base64url');
  const altered = parts.join(':');
  raw(db, 'UPDATE entries SET text = ?').run(altered);
  assert.throws(() => crypto.encryptExistingRows(db), /entries\.text \(id 1\).*cannot open/);
  assert.strictEqual(raw(db, 'SELECT text FROM entries').get().text, altered, 'row untouched');
  const truncated = altered.slice(0, 25);
  raw(db, 'UPDATE entries SET text = ?').run(truncated);
  assert.throws(() => crypto.encryptExistingRows(db), /entries\.text \(id 1\).*cannot open/, 'truncated payload refused');
  assert.strictEqual(raw(db, 'SELECT text FROM entries').get().text, truncated, 'truncated row untouched');
  db.close();
}));

check('without a key, encrypted entries fail to read instead of showing ciphertext', () => {
  const db = withKey(KEY, () => {
    const d = makeDb();
    d.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
    d.prepare('INSERT INTO entries (user_id, day, text) VALUES (1, 1, encrypt_text(?))').run('real words');
    crypto.encryptExistingRows(d);
    return d;
  });
  withKey(null, () => {
    assert.throws(() => crypto.encryptExistingRows(db), /encrypted but ENTRIES_ENCRYPTION_KEY is not set/, 'startup refuses');
    assert.throws(() => db.prepare('SELECT * FROM entries').get(), /not set/);
    assert.throws(() => db.prepare('SELECT text FROM entries').pluck().get(), /not set/);
    assert.throws(() => db.prepare('SELECT id, text FROM entries').raw().all(), /not set/);
    assert.throws(() => [...db.prepare('SELECT text FROM entries').iterate()], /not set/);
    raw(db, 'DELETE FROM entries').run();
    db.prepare('INSERT INTO entries (user_id, day, text) VALUES (1, 1, ?)').run('v1: plain words');
    assert.strictEqual(db.prepare('SELECT text FROM entries').get().text, 'v1: plain words', 'plain text still reads');
    const lookalike = `v1:${'A'.repeat(16)}:${'B'.repeat(22)}:AAAA`;
    db.prepare('INSERT INTO users (name) VALUES (?)').run(lookalike);
    assert.strictEqual(db.prepare('SELECT name FROM users').get().name, lookalike, 'other columns read as stored');
  });
  db.close();
});

check('a failed log checkpoint leaves the cleanup due', () => withKey(KEY, () => {
  const db = makeDb();
  crypto.encryptExistingRows(db);
  raw(db, 'UPDATE entry_encryption_check SET scrub_pending = 1').run();
  const pragma = db.pragma.bind(db);
  db.pragma = (q, o) => {
    if (String(q).startsWith('journal_mode')) return 'wal';
    if (String(q).startsWith('wal_checkpoint')) throw new Error('disk I/O error');
    return pragma(q, o);
  };
  crypto.encryptExistingRows(db);
  db.pragma = pragma;
  assert.strictEqual(raw(db, 'SELECT scrub_pending FROM entry_encryption_check').get().scrub_pending, 1);
  db.close();
}));

check('payload-shaped text in another column reads back as stored', () => withKey(KEY, () => {
  const db = makeDb();
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
  const lookalike = `v1:${'A'.repeat(16)}:${'B'.repeat(22)}:AAAA`;
  db.prepare('INSERT INTO users (name) VALUES (?)').run(lookalike);
  assert.strictEqual(db.prepare('SELECT * FROM users').get().name, lookalike);
  assert.strictEqual(db.prepare('SELECT name FROM users').all()[0].name, lookalike);
  db.close();
}));

console.log(failed ? `\n  ${failed} failed` : '\n  All entry encryption checks passed');
process.exit(failed ? 1 : 0);
