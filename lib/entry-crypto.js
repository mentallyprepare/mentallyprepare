'use strict';

// Encryption at rest for the text people write.
//
// Encrypted columns: entries.text, waiting_entries.text,
// tonights_question_entries.text, comments.text, crisis_review.content and
// archived_user_records.content_json (copies of the first two).
// A copy of the database file (a stolen backup, a provider incident) then holds
// ciphertext instead of journal entries. Text is still plain in memory while a
// request runs and over TLS to the reader; this is not end-to-end encryption.
//
// Not encrypted on purpose: Silent Room lines and Rooms cards/comments, which
// are public walls.
//
// Format, stored in the existing TEXT columns:
//   v1:<base64url iv, 12 bytes>:<base64url tag, 16 bytes>:<base64url ciphertext>
//
// How it is wired (installEncryption):
// - Writes: the SQL that stores these columns wraps the value in
//   encrypt_text(?), a SQLite function registered here, so every caller of
//   those statements is covered.
// - Reads: every row returned by db.prepare(...).get/all/iterate has its v1
//   values decrypted, so no read path can hand ciphertext to a user, including
//   ones added later.
// - Rows written before the key was set stay readable (plain text passes
//   through) and encryptExistingRows converts them at startup.
//
// Key: ENTRIES_ENCRYPTION_KEY, 32 random bytes in base64. Production refuses
// to start without it (server.js). Without a key (local development, tests)
// encryption is off and text is stored as written. Losing the key makes every
// encrypted entry unreadable, so keep a copy outside Railway.

const crypto = require('crypto');

const VERSION = 'v1';
const ALGO = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

// iv is 12 bytes (16 base64url chars), tag 16 bytes (22 chars). The exact
// lengths keep ordinary writing that happens to start with "v1:" from being
// mistaken for ciphertext.
const PAYLOAD_PATTERN = /^v1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]*$/;

const ENCRYPTED_COLUMNS = [
  { table: 'entries', column: 'text' },
  { table: 'waiting_entries', column: 'text' },
  { table: 'tonights_question_entries', column: 'text' },
  { table: 'comments', column: 'text' },
  { table: 'crisis_review', column: 'content' },
  // Waiting-room and Tonight's Question rows copied aside by the admin
  // sign-in-again campaign, as JSON.
  { table: 'archived_user_records', column: 'content_json' }
];

let cachedKey = null;
let cachedKeyRaw;

function loadKey() {
  const raw = process.env.ENTRIES_ENCRYPTION_KEY;
  if (raw === cachedKeyRaw) return cachedKey;
  // Cached only once validated, so a malformed key throws on every call
  // rather than being remembered as "no key".
  if (!raw) {
    cachedKeyRaw = raw;
    cachedKey = null;
    return null;
  }
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    throw new Error('ENTRIES_ENCRYPTION_KEY is set but is not base64');
  }
  const buf = Buffer.from(trimmed, 'base64');
  if (buf.length !== KEY_BYTES) {
    throw new Error(`ENTRIES_ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes; got ${buf.length}`);
  }
  cachedKey = buf;
  cachedKeyRaw = raw;
  return buf;
}

function hasKey() {
  return loadKey() !== null;
}

function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith('v1:') && PAYLOAD_PATTERN.test(value);
}

// Plain text in, v1 payload out. Every string is encrypted, even one that
// already looks like a payload: it came from a person, and leaving it as is
// would store it unencrypted and make it unreadable. Without a key, or for a
// non-string, the value is returned unchanged.
function encrypt(plaintext) {
  if (typeof plaintext !== 'string') return plaintext;
  const key = loadKey();
  if (!key) return plaintext;
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGO, key, iv, { authTagLength: TAG_BYTES });
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${VERSION}:${iv.toString('base64url')}:${tag.toString('base64url')}:${ct.toString('base64url')}`;
}

// v1 payload in, plain text out. Anything else is returned unchanged. A
// payload that fails authentication (wrong key, altered data) throws rather
// than showing garbage.
function decrypt(payload) {
  if (!isEncrypted(payload)) return payload;
  const key = loadKey();
  if (!key) throw new Error('Encrypted text found but ENTRIES_ENCRYPTION_KEY is not set');
  const [, ivB64, tagB64, ctB64] = payload.split(':');
  const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(ivB64, 'base64url'), { authTagLength: TAG_BYTES });
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()]).toString('utf8');
}

// Read path. Without a key nothing has been encrypted by this server (and
// production cannot start without one), so values are returned as stored.
function decryptValue(value) {
  if (!hasKey()) return value;
  return decryptDeep(value);
}

// Lenient: a payload-shaped value that does not authenticate is returned as
// stored. Used for values that do not come from an encrypted column, such as
// a profile name that happens to look like a payload.
function decryptLenient(value) {
  if (!hasKey() || !isEncrypted(value)) return value;
  try { return decrypt(value); } catch { return value; }
}

// Strict: used for values read from an encrypted column. The startup key
// check proves the key, so a failure there means the stored value was altered
// or damaged, and the read fails rather than showing scrambled text.
// A value that starts like a payload but is not a whole one is damaged
// ciphertext (plain text written before the key was converted at startup).
// Without a key a whole payload still throws (decrypt needs the key), so
// ciphertext is never served as text; anything else is pre-key plain text.
function decryptStrict(value) {
  if (isEncrypted(value)) return decrypt(value);
  if (hasKey() && typeof value === 'string' && value.startsWith(VERSION + ':')) {
    throw new Error('Malformed encrypted value in an encrypted column');
  }
  return value;
}

function decryptDeep(value, strictKeys) {
  if (typeof value === 'string') return decryptLenient(value);
  if (Array.isArray(value)) return value.map(v => decryptDeep(v));
  if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
    let copy = null;
    for (const k of Object.keys(value)) {
      const v = value[k];
      let d = v;
      if (typeof v === 'string') d = strictKeys && strictKeys.has(k) ? decryptStrict(v) : decryptLenient(v);
      else if (v && typeof v === 'object') d = decryptDeep(v);
      if (d !== v) {
        if (!copy) copy = { ...value };
        copy[k] = d;
      }
    }
    return copy || value;
  }
  return value;
}

const ENCRYPTED_SOURCES = new Set(ENCRYPTED_COLUMNS.map(c => `${c.table}.${c.column}`));

// Statement methods that switch the statement's mode and return the statement
// itself; the wrapper returns itself instead so later calls stay wrapped.
const CHAINING_METHODS = new Set(['pluck', 'raw', 'expand', 'safeIntegers', 'bind']);

function wrapStatement(stmt) {
  let mode = 'object'; // pluck, raw and expand are mutually exclusive
  let strictIndexes = null;
  let strictKeys = null;
  let strictExpand = null;
  // Which result columns come straight from an encrypted column (SQLite
  // reports the source table and column, aliases included).
  function strictColumns() {
    if (!strictIndexes) {
      strictIndexes = stmt.columns().map(c => !!(c.table && c.column && ENCRYPTED_SOURCES.has(`${c.table}.${c.column}`)));
    }
    return strictIndexes;
  }
  function decryptRow(row) {
    if (row === undefined || row === null) return row;
    const strict = strictColumns();
    if (mode === 'pluck') return typeof row === 'string' ? (strict[0] ? decryptStrict(row) : decryptLenient(row)) : row;
    if (mode === 'raw') return row.map((v, i) => (typeof v === 'string' ? (strict[i] ? decryptStrict(v) : decryptLenient(v)) : v));
    if (mode === 'expand') {
      // Expanded rows are grouped by source table: { entries: { text } }.
      if (!strictExpand) {
        strictExpand = new Map();
        stmt.columns().forEach((c, i) => {
          if (!strict[i]) return;
          if (!strictExpand.has(c.table)) strictExpand.set(c.table, new Set());
          strictExpand.get(c.table).add(c.name);
        });
      }
      const out = {};
      for (const t of Object.keys(row)) out[t] = decryptDeep(row[t], strictExpand.get(t));
      return out;
    }
    if (!strictKeys) {
      const names = stmt.columns().map(c => c.name);
      strictKeys = new Set(names.filter((n, i) => strict[i]));
    }
    return decryptDeep(row, strictKeys);
  }
  const proxy = new Proxy(stmt, {
    get(target, prop) {
      if (prop === 'get') return (...args) => decryptRow(target.get(...args));
      if (prop === 'all') return (...args) => target.all(...args).map(decryptRow);
      if (prop === 'iterate') {
        return function* iterate(...args) {
          for (const row of target.iterate(...args)) yield decryptRow(row);
        };
      }
      if (CHAINING_METHODS.has(prop)) {
        return (...args) => {
          target[prop](...args);
          if (prop === 'pluck' || prop === 'raw' || prop === 'expand') {
            const on = args.length === 0 || args[0] !== false;
            if (on) mode = prop; else if (mode === prop) mode = 'object';
          }
          return proxy;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  return proxy;
}

// Registers encrypt_text() for writes and decrypts every row read through
// db.prepare. Call once, right after opening the database and before any
// statement is prepared.
function installEncryption(db) {
  if (db.__entryEncryptionInstalled) return db;
  loadKey(); // fail at startup, not on first write, if the key is malformed
  db.function('encrypt_text', { deterministic: false }, value => encrypt(value));
  const prepare = db.prepare.bind(db);
  db.prepare = sql => wrapStatement(prepare(sql));
  Object.defineProperty(db, '__entryEncryptionInstalled', { value: true });
  return db;
}

const KEY_CHECK_TEXT = 'mentally-prepare entry encryption key check';

// Encrypts every row still stored as plain text. Safe to run repeatedly; does
// nothing without a key. secure_delete makes SQLite overwrite the old plain
// text in the file instead of leaving it in free pages.
//
// Key check: the first run stores a known text encrypted with the key. Every
// later run must decrypt it, or it throws and changes nothing, so a wrong key
// can never re-encrypt (and so bury) entries written with the right one.
// A whole payload the key cannot open is never rewritten: it is altered
// ciphertext or belongs to another key, so startup stops and changes nothing.
function encryptExistingRows(db, { dryRun = false } = {}) {
  const counts = {};
  const tableExists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").pluck();
  if (!hasKey()) {
    // An encrypted database never runs without its key, in any environment:
    // entries could not be read, and new ones would be stored unencrypted.
    if (tableExists.get('entry_encryption_check')) {
      throw new Error('This database is encrypted but ENTRIES_ENCRYPTION_KEY is not set. Set the key it was encrypted with.');
    }
    return { skipped: 'no key', counts };
  }
  const checkTablePresent = Boolean(tableExists.get('entry_encryption_check'));
  const storedCheck = checkTablePresent
    ? rawPrepare(db, 'SELECT canary FROM entry_encryption_check WHERE id = 1').pluck().get()
    : undefined;
  // The table only ever exists with its row, so a missing row means the key
  // check was deleted. Starting over would let any key re-encrypt entries.
  if (checkTablePresent && storedCheck === undefined) {
    throw new Error(
      'entry_encryption_check exists but its key check row is missing. ' +
      'Nothing was changed. Restore the row from a backup before starting.'
    );
  }
  if (storedCheck !== undefined && !keyCheckPasses(storedCheck)) {
    throw new Error(
      'ENTRIES_ENCRYPTION_KEY does not match the key this database was encrypted with. ' +
      'Nothing was changed. Set the original key.'
    );
  }
  // Checked before anything is written, for every run: the first run (or a
  // dropped key check) cannot tell another key's ciphertext from plain text,
  // and later runs must not wrap altered ciphertext in a fresh payload.
  const shaped = [];
  for (const { table, column } of ENCRYPTED_COLUMNS) {
    if (!tableExists.get(table)) continue;
    for (const r of rawPrepare(db, `SELECT id, ${column} AS body FROM ${table} WHERE ${column} LIKE 'v1:%'`).all()) {
      shaped.push({ table, column, id: r.id, body: r.body, opens: isEncrypted(r.body) && decryptsWithKey(r.body) });
    }
  }
  // Once the database holds ciphertext (a key check, or a row this key opens)
  // every write has been encrypted, so a v1: value that is not a whole
  // payload is damaged ciphertext too.
  const alreadyEncrypted = checkTablePresent || shaped.some(r => r.opens);
  const unreadable = shaped.find(r => !r.opens && (isEncrypted(r.body) || alreadyEncrypted));
  if (unreadable) {
    throw new Error(
      `${unreadable.table}.${unreadable.column} (id ${unreadable.id}) holds encrypted-looking text that ENTRIES_ENCRYPTION_KEY ` +
      'cannot open: it was altered or written with a different key. ' +
      'Nothing was changed. Set the original key, or restore the row from a backup.'
    );
  }
  const previousSecureDelete = db.pragma('secure_delete', { simple: true });
  if (!dryRun) db.pragma('secure_delete = ON');
  try {
    db.transaction(() => {
      if (!dryRun && !checkTablePresent) {
        db.exec(`CREATE TABLE IF NOT EXISTS entry_encryption_check (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          canary TEXT NOT NULL,
          scrub_pending INTEGER NOT NULL DEFAULT 0,
          created_at TEXT DEFAULT (datetime('now'))
        )`);
        rawPrepare(db, 'INSERT INTO entry_encryption_check (id, canary) VALUES (1, ?)').run(encrypt(KEY_CHECK_TEXT));
      }
      for (const { table, column } of ENCRYPTED_COLUMNS) {
        if (!tableExists.get(table)) continue;
        // Raw statements: rows here must be read exactly as stored.
        const rows = rawPrepare(db, `SELECT id, ${column} AS body FROM ${table}`).all();
        const update = rawPrepare(db, `UPDATE ${table} SET ${column} = ? WHERE id = ?`);
        let encrypted = 0;
        let already = 0;
        for (const row of rows) {
          if (typeof row.body !== 'string' || row.body === '') continue;
          if (isEncrypted(row.body)) { already++; continue; } // opened by the check above
          if (!dryRun) update.run(encrypt(row.body), row.id);
          encrypted++;
        }
        counts[table] = { rows: rows.length, encrypted, already };
      }
      // Recorded in the same transaction as the rewrite, so a crash before
      // the VACUUM below still leaves the cleanup to do on the next start.
      // A key check rebuilt over existing ciphertext may follow a conversion
      // whose cleanup never ran, so the cleanup is scheduled then too.
      const rebuiltOverCiphertext = !checkTablePresent && Object.values(counts).some(c => c.already > 0);
      if (!dryRun && (rebuiltOverCiphertext || Object.values(counts).some(c => c.encrypted > 0))) {
        rawPrepare(db, 'UPDATE entry_encryption_check SET scrub_pending = 1 WHERE id = 1').run();
      }
    })();
  } finally {
    if (!dryRun) db.pragma(`secure_delete = ${previousSecureDelete ? 'ON' : 'OFF'}`);
  }
  if (!dryRun && rawPrepare(db, 'SELECT scrub_pending FROM entry_encryption_check WHERE id = 1').pluck().get()) {
    // secure_delete misses copies SQLite leaves behind when it reorganises a
    // page during the rewrite. VACUUM rebuilds the file, so no plain text
    // remains anywhere in it. Retried on every start until it succeeds.
    db.exec('VACUUM');
    // The write-ahead log can still hold old pages until a checkpoint
    // empties it. It reports busy (without throwing) while another
    // connection is reading; then the cleanup stays due for the next start.
    let walEmptied = db.pragma('journal_mode', { simple: true }) !== 'wal';
    if (!walEmptied) {
      try {
        const checkpoint = db.pragma('wal_checkpoint(TRUNCATE)')[0];
        walEmptied = !!checkpoint && checkpoint.busy === 0;
      } catch {
        walEmptied = false; // an error leaves the cleanup due
      }
    }
    if (walEmptied) {
      rawPrepare(db, 'UPDATE entry_encryption_check SET scrub_pending = 0 WHERE id = 1').run();
    }
  }
  return { counts };
}

// Tells real ciphertext from plain text someone wrote in the same shape
// before the key existed; the latter still needs encrypting.
function decryptsWithKey(value) {
  try { decrypt(value); return true; } catch { return false; }
}

// The stored check must be real ciphertext that decrypts to the known text;
// a missing, altered or plain-text check fails.
function keyCheckPasses(value) {
  if (!isEncrypted(value)) return false;
  try { return decrypt(value) === KEY_CHECK_TEXT; } catch { return false; }
}

function rawPrepare(db, sql) {
  return Object.getPrototypeOf(db).prepare.call(db, sql);
}

function generateKey() {
  return crypto.randomBytes(KEY_BYTES).toString('base64');
}

function _resetKeyCacheForTests() {
  cachedKey = null;
  cachedKeyRaw = undefined;
}

module.exports = {
  VERSION,
  ENCRYPTED_COLUMNS,
  encrypt,
  decrypt,
  decryptValue,
  isEncrypted,
  hasKey,
  generateKey,
  installEncryption,
  encryptExistingRows,
  _resetKeyCacheForTests
};
