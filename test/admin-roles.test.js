'use strict';

// Named admin access: no shared password, role limits, and an audit trail.
// Boots the real server, creates one admin of each role, and checks what
// each can reach.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { startServer } = require('./helpers/server-harness');

// Set the old shared password to prove it no longer opens anything.
process.env.ADMIN_PASSWORD = 'old-shared-password';
process.env.ROOMS_ENABLED = 'true';

const adminAuth = require('../lib/admin-auth');
const { ready, createUser, check, finish } = startServer({ port: 9893, name: 'admin-roles' });

(async () => {
  const db = await ready();
  const base = `http://127.0.0.1:${process.env.PORT}`;
  let hop = 0;

  async function req(cookie, method, urlPath, body, extraHeaders = {}) {
    hop++;
    const headers = { 'content-type': 'application/json', 'x-forwarded-for': `10.7.${hop >> 8 & 255}.${hop & 255}`, ...extraHeaders };
    if (cookie) headers.cookie = cookie;
    const res = await fetch(base + urlPath, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
  }

  const people = {};
  for (const role of adminAuth.ROLES) {
    adminAuth.createAdmin(db, { email: `${role}@roles.test`, password: `${role}-password-long`, role });
    const login = await req(null, 'POST', '/admin/login', { email: `${role}@roles.test`, password: `${role}-password-long` });
    assert.strictEqual(login.status, 200, `${role} login`);
    people[role] = login.cookie;
  }

  const member = createUser({ name: 'Member', email: 'member@roles.test', college: 'Roles U', archetype: 'protector' });
  db.prepare("INSERT INTO reports (reporter_id, reason, status) VALUES (?, 'role test', 'open')").run(member);
  const reportId = db.prepare('SELECT id FROM reports ORDER BY id DESC LIMIT 1').get().id;

  await check('the shared ADMIN_PASSWORD header opens nothing', async () => {
    for (const header of ['x-admin-password', 'x-admin-key']) {
      for (const [method, p] of [['GET', '/admin/me'], ['GET', '/admin/export'], ['GET', '/admin/users']]) {
        const r = await req(null, method, p, null, { [header]: 'old-shared-password' });
        assert.strictEqual(r.status, 401, `${header} ${method} ${p} -> ${r.status}`);
      }
    }
  });

  // [method, path, body, roles allowed]
  const MATRIX = [
    ['GET', '/admin/me', null, ['admin', 'moderator', 'support']],
    ['GET', '/admin/stats', null, ['admin', 'moderator', 'support']],
    ['GET', '/admin/reports', null, ['admin', 'moderator', 'support']],
    ['POST', '/admin/report-status', { report_id: reportId, status: 'reviewed', reason: 'checked' }, ['admin', 'moderator']],
    ['GET', '/admin/silent-pending', null, ['admin', 'moderator']],
    ['GET', '/admin/rooms-reports', null, ['admin', 'moderator']],
    ['GET', '/admin/users', null, ['admin', 'support']],
    ['GET', '/admin/export', null, ['admin']],
    ['GET', '/admin/logs', null, ['admin']],
    ['GET', '/admin/activity', null, ['admin']],
    ['GET', '/admin/matches-debug', null, ['admin']],
    ['GET', '/admin/prompt-list', null, ['admin']],
    ['GET', '/api/admin/reengagement-users', null, ['admin']],
  ];

  for (const role of adminAuth.ROLES) {
    await check(`${role} reaches exactly the routes its role allows`, async () => {
      const wrong = [];
      for (const [method, p, body, allowed] of MATRIX) {
        const r = await req(people[role], method, p, body);
        const ok = allowed.includes(role) ? r.status < 400 : r.status === 403;
        if (!ok) wrong.push(`${method} ${p} -> ${r.status}`);
      }
      assert.deepStrictEqual(wrong, []);
    });
  }

  await check('the dashboard loads only routes the role may read, so refreshes never hit 403 or 429', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'admin.html'), 'utf8');
    const loaders = [...html.matchAll(/\['(GET [^']+)',load\w+\]/g)].map((m) => m[1]);
    assert.ok(loaders.length >= 9, `dashboard loaders found: ${loaders}`);
    for (const role of ['moderator', 'support']) {
      const me = await req(people[role], 'GET', '/admin/me');
      assert.ok(Array.isArray(me.body.can), `${role} /admin/me lists what it can do`);
      const may = (route) => me.body.can.includes(route);
      // Three refreshes from one IP, as an operator's browser would send.
      const bad = [];
      for (let i = 0; i < 3; i++) {
        for (const route of ['GET /admin/reports', 'GET /admin/stats', ...loaders.filter(may)]) {
          const r = await req(people[role], 'GET', route.slice(4), null, { 'x-forwarded-for': `10.8.0.${role.length}` });
          if (r.status >= 400) bad.push(`${route} -> ${r.status}`);
        }
      }
      assert.deepStrictEqual(bad, [], role);
      for (const route of loaders.filter((r) => !may(r))) {
        assert.ok(!adminAuth.isAllowed(role, 'GET', route.slice(4)), `${role} skips ${route} it may read`);
      }
    }
    assert.strictEqual((await req(people.admin, 'GET', '/admin/me')).body.can, '*');
  });

  await check('a moderator sees who is waiting without member contact details', async () => {
    createUser({ name: 'Waiting Person', email: 'waiting@roles.test', college: 'Waiting U', archetype: 'performer' });
    const mod = await req(people.moderator, 'GET', '/admin/stats');
    assert.strictEqual(mod.status, 200);
    assert.ok(mod.body.waitingUsers.length > 0, 'control: someone is waiting');
    const text = JSON.stringify(mod.body);
    assert.ok(!/@roles\.test|Waiting Person|Waiting U/.test(text), text);
    assert.ok(mod.body.waitingUsers.every((u) => !('id' in u)), 'moderator gets no member ids');
    for (const role of ['admin', 'support']) {
      const r = await req(people[role], 'GET', '/admin/stats');
      assert.ok(JSON.stringify(r.body).includes('waiting@roles.test'), `${role} still sees waiting members`);
    }
  });

  await check('a cross-site form cannot drive an admin write with the admin cookie', async () => {
    for (const headers of [{ origin: 'https://evil.example' }, { 'sec-fetch-site': 'cross-site' }]) {
      const r = await req(people.admin, 'POST', '/admin/run-matching', null, headers);
      assert.strictEqual(r.status, 403, JSON.stringify(headers));
      const login = await req(null, 'POST', '/admin/login', { email: 'admin@roles.test', password: 'admin-password-long' }, headers);
      assert.strictEqual(login.status, 403, `login ${JSON.stringify(headers)}`);
    }
    const same = await req(people.admin, 'POST', '/admin/run-matching', null, { origin: base, 'sec-fetch-site': 'same-origin' });
    assert.strictEqual(same.status, 200, 'control: a same-origin write still works');
  });

  await check('only an admin can remove a member', async () => {
    for (const role of ['moderator', 'support']) {
      const r = await req(people[role], 'POST', '/admin/remove-user', { user_id: 'member@roles.test' });
      assert.strictEqual(r.status, 403, `${role} -> ${r.status}`);
    }
    assert.ok(db.prepare('SELECT id FROM users WHERE id = ?').get(member), 'member still exists');
  });

  await check('admin writes are audited with the named actor; emails are hashed', async () => {
    const r = await req(people.admin, 'POST', '/admin/remove-user', { user_id: 'member@roles.test' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const row = db.prepare("SELECT * FROM admin_audit WHERE action = 'POST /admin/remove-user' ORDER BY id DESC LIMIT 1").get();
    assert.ok(row, 'audit row written');
    assert.strictEqual(row.actor_label, 'admin@roles.test (admin)');
    assert.match(row.target_id, /^sha256:[0-9a-f]{16}$/);
    assert.ok(!JSON.stringify(row).includes('member@roles.test'), 'audit keeps no member email');
    assert.strictEqual(JSON.parse(row.metadata).status, 200);

    await req(people.admin, 'POST', '/admin/manual-match', { user1_id: 'nobody-one@roles.test', user2_id: 'nobody-two@roles.test' });
    const match = db.prepare("SELECT * FROM admin_audit WHERE action = 'POST /admin/manual-match' ORDER BY id DESC LIMIT 1").get();
    assert.ok(match, 'manual-match audited');
    assert.ok(!JSON.stringify(match).includes('nobody-'), `manual-match audit keeps no email: ${JSON.stringify(match)}`);

    const status = db.prepare("SELECT * FROM admin_audit WHERE action = 'POST /admin/report-status' AND actor_label LIKE 'moderator@%'").get();
    assert.ok(status, 'moderator report decision audited');
    assert.strictEqual(status.target_id, String(reportId));
    const history = db.prepare('SELECT actor FROM report_status_history WHERE report_id = ? ORDER BY id').all(reportId).map((h) => h.actor);
    assert.ok(history.includes('moderator@roles.test'), `report history names the moderator: ${history}`);
  });

  await check('refused admin requests are audited', async () => {
    const row = db.prepare("SELECT * FROM admin_audit WHERE action = 'admin.forbidden' AND actor_label LIKE 'support@%'").get();
    assert.ok(row, 'forbidden attempt recorded');
    assert.ok(JSON.parse(row.metadata).route, 'route recorded');
  });

  await check('a deactivated admin is signed out at the next request', async () => {
    db.prepare("UPDATE admin_users SET active = 0 WHERE email = 'support@roles.test'").run();
    const r = await req(people.support, 'GET', '/admin/me');
    assert.strictEqual(r.status, 401);
    const login = await req(null, 'POST', '/admin/login', { email: 'support@roles.test', password: 'support-password-long' });
    assert.strictEqual(login.status, 401);
  });

  await check('a member session is not an admin session', async () => {
    createUser({ name: 'Other', email: 'other@roles.test', college: 'Roles U', archetype: 'connector' });
    const signedIn = await req(null, 'POST', '/api/login', { email: 'other@roles.test', password: 'password123' });
    assert.strictEqual(signedIn.status, 200);
    assert.strictEqual((await req(signedIn.cookie, 'GET', '/admin/me')).status, 401);
  });

  await check('scripts/admin-users.js manages accounts and keeps one active admin', async () => {
    const { run } = require('../scripts/admin-users');
    const quiet = { db, out: () => {} };
    run(['add', 'new@roles.test', 'support'], { ...quiet, env: { ADMIN_USER_PASSWORD: 'a-long-new-password' } });
    run(['role', 'new@roles.test', 'moderator'], quiet);
    assert.strictEqual(db.prepare("SELECT role FROM admin_users WHERE email = 'new@roles.test'").get().role, 'moderator');
    assert.throws(() => run(['add', 'short@roles.test', 'support'], { ...quiet, env: { ADMIN_USER_PASSWORD: 'short' } }));
    assert.throws(() => run(['role', 'admin@roles.test', 'support'], quiet), /last active admin/);
    assert.throws(() => run(['deactivate', 'admin@roles.test'], quiet), /last active admin/);
    run(['deactivate', 'new@roles.test'], quiet);
    assert.strictEqual(db.prepare("SELECT active FROM admin_users WHERE email = 'new@roles.test'").get().active, 0);
    assert.ok(db.prepare("SELECT id FROM admin_audit WHERE actor_label = 'cli' AND action = 'admin_user.role'").get());
  });

  await check('every ROUTE_ROLES entry names a real admin route', async () => {
    const root = path.join(__dirname, '..');
    const sources = ['server.js', ...fs.readdirSync(path.join(root, 'routes')).map((f) => path.join('routes', f))]
      .map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
    const registered = new Set();
    for (const m of sources.matchAll(/app\.(get|post|put|delete)\(\s*['"`]([^'"`]+)['"`]/g)) {
      registered.add(`${m[1].toUpperCase()} ${m[2]}`);
    }
    const unknown = Object.keys(adminAuth.ROUTE_ROLES).filter((k) => !registered.has(k));
    assert.deepStrictEqual(unknown, []);
  });

  finish();
})().catch((e) => { console.error(e); process.exit(1); });
