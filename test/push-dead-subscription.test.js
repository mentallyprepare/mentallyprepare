'use strict';

// A web push subscription made with different VAPID keys fails every send
// with 403. It used to be kept, so that person got no notifications and the
// failure repeated forever. Runs the real sendGentlePush with stub data.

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

async function sendWithStatus(statusCode) {
  const cleared = [];
  const context = {
    console: { log() {}, warn() {}, error() {} },
    Date, JSON, Number,
    vapidKeys: { publicKey: 'p' },
    recentlySent: () => false,
    selectNotificationCopy: () => ({ title: 't', body: 'b', route: '/' }),
    sendExpoPush: async () => ({ ok: false }),
    webpush: { sendNotification: async () => { const e = new Error('push failed'); e.statusCode = statusCode; throw e; } },
    stmts: {
      getNativePushDevicesByUser: { all: () => [] },
      updatePushSub: { run: (sub, id) => cleared.push(id) },
      markPushSent: { run() {} }
    }
  };
  vm.createContext(context);
  vm.runInContext(block('function isDeadPushSubscription(e) {') + block('async function sendGentlePush('), context);
  const sent = await context.sendGentlePush({ id: 59, push_subscription: '{"endpoint":"https://push.example/x"}' }, 'morning', 'x');
  return { sent, cleared };
}

(async () => {
  for (const code of [403, 404, 410]) {
    const { sent, cleared } = await sendWithStatus(code);
    assert.strictEqual(sent, false);
    assert.deepStrictEqual(cleared, [59], `${code} clears the dead subscription`);
  }
  for (const code of [429, 500, 503]) {
    const { cleared } = await sendWithStatus(code);
    assert.deepStrictEqual(cleared, [], `${code} is temporary and keeps the subscription`);
  }
  console.log('  PASS: dead push subscriptions (403/404/410) are cleared, temporary failures are kept');

  // The app replaces a browser subscription made with an older server key.
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const start = appSource.indexOf('function subscriptionUsesKey(');
  assert.ok(start >= 0, 'subscriptionUsesKey exists');
  const app = vm.createContext({ Uint8Array });
  vm.runInContext(appSource.slice(start, appSource.indexOf('\n}\n', start) + 3), app);
  const key = new Uint8Array([4, 1, 2, 3]);
  const subWith = (bytes) => ({ options: { applicationServerKey: bytes && new Uint8Array(bytes).buffer } });
  assert.strictEqual(app.subscriptionUsesKey(subWith([4, 1, 2, 3]), key), true, 'same key is kept');
  assert.strictEqual(app.subscriptionUsesKey(subWith([4, 9, 9, 9]), key), false, 'old key is replaced');
  assert.strictEqual(app.subscriptionUsesKey(subWith([4, 1]), key), false, 'different length is replaced');
  assert.strictEqual(app.subscriptionUsesKey(subWith(null), key), true, 'unknown key is kept');
  console.log('  PASS: a subscription made with an older server key is replaced');
})().catch((e) => { console.error(e); process.exit(1); });
