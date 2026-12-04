'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { decryptBackup, readKey } = require('../scripts/backup-crypto');
const { restoreBackup } = require('../scripts/restore-backup');
const { checkBackupHealth } = require('../scripts/check-backup-health');
const entryCrypto = require('../lib/entry-crypto');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-backup-test-'));
  const originalFetch = global.fetch;
  try {
    const sourcePath = path.join(dir, 'source.db');
    const source = new Database(sourcePath);
    source.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO users VALUES (1, \'private-test-marker\')');
    // A journal note encrypted with the entry key, as production stores it.
    const entryKey = crypto.randomBytes(32).toString('base64');
    process.env.ENTRIES_ENCRYPTION_KEY = entryKey;
    source.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY, text TEXT)');
    source.prepare('INSERT INTO entries (text) VALUES (?)').run(entryCrypto.encrypt('a private note'));
    source.close();
    process.env.DB_PATH = sourcePath;
    process.env.BACKUP_DIR = path.join(dir, 'backups');
    process.env.BACKUP_S3_BUCKET = 'test-bucket';
    process.env.BACKUP_S3_REGION = 'us-west-004';
    process.env.BACKUP_S3_ENDPOINT = 'https://s3.us-west-004.backblazeb2.com';
    process.env.BACKUP_S3_ACCESS_KEY = 'test-access-key';
    process.env.BACKUP_S3_SECRET_KEY = 'test-secret-key';
    process.env.BACKUP_S3_KEY_PREFIX = 'mentally prepare/backups';
    process.env.BACKUP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
    const { runBackup } = require('../scripts/backup');

    let uploaded;
    global.fetch = async (url, options) => {
      assert.match(url, /\.db\.enc$/);
      assert.match(url, /\/mentally%20prepare\/backups\//);
      uploaded = Buffer.from(options.body);
      assert.equal(uploaded.includes(Buffer.from('private-test-marker')), false);
      assert.equal(options.headers['x-amz-content-sha256'], crypto.createHash('sha256').update(uploaded).digest('hex'));
      // Verify the signer independently using the AWS SigV4 date → region → service → terminator order.
      const hmac = (key, value) => crypto.createHmac('sha256', key).update(value).digest();
      const stamp = options.headers['x-amz-date'];
      const date = stamp.slice(0, 8);
      const region = process.env.BACKUP_S3_REGION;
      const scope = `${date}/${region}/s3/aws4_request`;
      const payloadHash = options.headers['x-amz-content-sha256'];
      const canonical = [
        'PUT', new URL(url).pathname, '',
        `host:${new URL(url).host}`,
        `x-amz-content-sha256:${payloadHash}`,
        `x-amz-date:${stamp}`,
        '',
        'host;x-amz-content-sha256;x-amz-date',
        payloadHash
      ].join('\n');
      const toSign = ['AWS4-HMAC-SHA256', stamp, scope, crypto.createHash('sha256').update(canonical).digest('hex')].join('\n');
      const dateKey = hmac(Buffer.from('AWS4' + process.env.BACKUP_S3_SECRET_KEY), date);
      const regionKey = hmac(dateKey, region);
      const serviceKey = hmac(regionKey, 's3');
      const signingKey = hmac(serviceKey, 'aws4_request');
      const expectedSignature = hmac(signingKey, toSign).toString('hex');
      assert.ok(options.headers.Authorization.endsWith(`Signature=${expectedSignature}`), 'AWS SigV4 signature must match date/region/service key derivation');
      return { ok: true };
    };
    const result = await runBackup();
    assert.equal(result.ok, true);
    assert.equal(result.s3, true);
    assert.ok(uploaded);
    assert.ok(decryptBackup(uploaded, readKey()).equals(fs.readFileSync(result.local)));
    const { readStatus } = require('../scripts/backup-status');
    assert.equal(readStatus().lastAttemptOk, true);
    assert.match(readStatus().lastOffsiteKey, /^mentally prepare\/backups\/mentally-prepare-.*\.db\.enc$/);

    global.fetch = async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.match(url, /mentally%20prepare\/backups/);
      assert.equal(options.headers['x-amz-content-sha256'], crypto.createHash('sha256').update('').digest('hex'));
      return { ok: true, headers: new Map([['content-length', String(uploaded.length)]]), arrayBuffer: async () => uploaded };
    };
    const { verifyOffsiteBackup } = require('../scripts/verify-offsite-backup');
    const verified = await verifyOffsiteBackup();
    assert.equal(verified.ok, true);
    assert.deepEqual(verified.encryptedText.counts.entries, { encrypted: 1, plain: 0 }, 'the restored note was decrypted');
    assert.ok(readStatus().lastRestoreSuccessAt);

    // A restore whose notes cannot be read is a failed restore.
    process.env.ENTRIES_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    assert.equal((await verifyOffsiteBackup()).ok, false, 'wrong entry key fails the drill');
    assert.deepEqual(checkBackupHealth(readStatus()), ['last_restore_check_failed']);
    delete process.env.ENTRIES_ENCRYPTION_KEY;
    assert.equal((await verifyOffsiteBackup()).ok, false, 'missing entry key fails the drill');
    process.env.ENTRIES_ENCRYPTION_KEY = entryKey;
    assert.equal((await verifyOffsiteBackup()).ok, true, 'the right key passes again');

    // A damaged payload is unreadable, never counted as plain text.
    const { checkEncryptedText } = require('../scripts/verify-offsite-backup');
    const scratch = new Database(':memory:');
    scratch.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY, text TEXT)');
    const good = entryCrypto.encrypt('another note');
    scratch.prepare('INSERT INTO entries (text) VALUES (?), (?)').run(good, 'an old plain note');
    assert.deepEqual(checkEncryptedText(scratch).counts.entries, { encrypted: 1, plain: 1 });
    for (const damaged of [good.slice(0, 20), good.replace(/:[^:]*$/, ':bad*chars')]) {
      scratch.prepare('UPDATE entries SET text = ? WHERE id = 1').run(damaged);
      assert.throws(() => checkEncryptedText(scratch), /Damaged encrypted text in entries\.text/);
    }
    scratch.close();
    assert.deepEqual(checkBackupHealth(readStatus()), []);
    assert.deepEqual(checkBackupHealth({}, Date.now()), ['offsite_upload_stale', 'restore_check_stale']);
    assert.ok(checkBackupHealth({ ...readStatus(), lastOffsiteSuccessAt: '2020-01-01T00:00:00.000Z' }).includes('offsite_upload_stale'));

    global.fetch = async () => ({ ok: false, status: 403 });
    assert.equal((await verifyOffsiteBackup()).ok, false);
    assert.deepEqual(checkBackupHealth(readStatus()), ['last_restore_check_failed']);

    const encryptedFile = path.join(dir, 'downloaded.db.enc');
    fs.writeFileSync(encryptedFile, uploaded);
    const restored = restoreBackup(encryptedFile, path.join(dir, 'restored.db'));
    const db = new Database(restored, { readonly: true });
    assert.equal(db.prepare('SELECT count(*) AS count FROM users').get().count, 1);
    db.close();
    assert.throws(() => restoreBackup(encryptedFile, restored), /already exists/);

    const damaged = Buffer.from(uploaded);
    damaged[damaged.length - 1] ^= 1;
    fs.writeFileSync(encryptedFile, damaged);
    assert.throws(() => restoreBackup(encryptedFile, path.join(dir, 'tampered.db')), /authenticate/);
    assert.equal(fs.existsSync(path.join(dir, 'tampered.db')), false);

    delete process.env.BACKUP_ENCRYPTION_KEY;
    global.fetch = async () => { throw new Error('Upload must not happen without encryption'); };
    const missingKey = await runBackup();
    assert.equal(missingKey.ok, false);
    assert.equal(missingKey.s3, false);
    assert.equal(readStatus().lastAttemptOk, false);
    assert.ok(checkBackupHealth(readStatus()).includes('last_backup_attempt_failed'));
    console.log('Encrypted backup and restore tests passed');
  } finally {
    global.fetch = originalFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
