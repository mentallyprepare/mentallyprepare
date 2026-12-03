#!/usr/bin/env node
'use strict';

// Manage named admin accounts (admin_users). Run from a shell attached to the
// database volume. Passwords come from ADMIN_USER_PASSWORD so they never land
// in shell history or process listings.
//
//   node scripts/admin-users.js list
//   ADMIN_USER_PASSWORD='…' node scripts/admin-users.js add <email> <admin|moderator|support>
//   node scripts/admin-users.js role <email> <admin|moderator|support>
//   ADMIN_USER_PASSWORD='…' node scripts/admin-users.js password <email>
//   node scripts/admin-users.js deactivate <email>
//   node scripts/admin-users.js activate <email>
//   node scripts/admin-users.js audit [limit]
//
// Every change is written to admin_audit with the actor "cli".

const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');
const adminAuth = require('../lib/admin-auth');

const IS_PROD = process.env.NODE_ENV === 'production';

function resolveDbPath() {
  if (process.env.DB_PATH) return path.resolve(process.env.DB_PATH);
  const dataDir = process.env.DATA_DIR
    || process.env.RAILWAY_VOLUME_MOUNT_PATH
    || (IS_PROD ? '/data/db' : path.join(__dirname, '..'));
  return path.join(dataDir, 'mentally-prepare.db');
}

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

function run(argv, { db, env = process.env, out = console.log } = {}) {
  const [cmd, a, b] = argv;
  const email = String(a || '').trim().toLowerCase();
  const find = () => db.prepare('SELECT id, email, role, active FROM admin_users WHERE email = ?').get(email);
  const audit = (action, metadata) => adminAuth.logAdminAction(db, null, action, {
    actor: 'cli', targetType: 'admin_user', targetId: email, metadata,
  });
  const activeAdmins = () => db.prepare("SELECT COUNT(*) AS c FROM admin_users WHERE active = 1 AND role = 'admin'").get().c;

  switch (cmd) {
    case 'list': {
      const rows = db.prepare('SELECT email, role, active, created_at, last_login_at FROM admin_users ORDER BY id').all();
      if (!rows.length) out('No admin accounts.');
      for (const r of rows) {
        out(`${r.active ? 'active  ' : 'inactive'}  ${r.role.padEnd(9)}  ${r.email}  created ${r.created_at}  last login ${r.last_login_at || 'never'}`);
      }
      return rows;
    }
    case 'add': {
      if (!email || !b) throw new Error('usage: add <email> <role>');
      const created = adminAuth.createAdmin(db, { email, password: env.ADMIN_USER_PASSWORD, role: b });
      audit('admin_user.create', { role: created.role });
      out(`✓ added ${created.email} as ${created.role}`);
      return created;
    }
    case 'role': {
      const row = find();
      if (!row) throw new Error(`no admin account for ${email}`);
      if (!adminAuth.ROLES.includes(b)) throw new Error(`role must be one of ${adminAuth.ROLES.join(', ')}`);
      // Check and write in one IMMEDIATE transaction so two operators can't
      // each demote a different admin and leave none.
      db.transaction(() => {
        if (row.role === 'admin' && b !== 'admin' && row.active && activeAdmins() <= 1) {
          throw new Error('refusing to remove the last active admin');
        }
        db.prepare('UPDATE admin_users SET role = ? WHERE id = ?').run(b, row.id);
      }).immediate();
      audit('admin_user.role', { from: row.role, to: b });
      out(`✓ ${email} is now ${b}`);
      return { email, role: b };
    }
    case 'password': {
      const row = find();
      if (!row) throw new Error(`no admin account for ${email}`);
      const pw = env.ADMIN_USER_PASSWORD;
      if (typeof pw !== 'string' || pw.length < 12) throw new Error('set ADMIN_USER_PASSWORD to at least 12 characters');
      db.prepare('UPDATE admin_users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(pw, 12), row.id);
      audit('admin_user.password');
      out(`✓ password changed for ${email}`);
      return { email };
    }
    case 'deactivate':
    case 'activate': {
      const row = find();
      if (!row) throw new Error(`no admin account for ${email}`);
      const active = cmd === 'activate' ? 1 : 0;
      db.transaction(() => {
        if (!active && row.role === 'admin' && row.active && activeAdmins() <= 1) {
          throw new Error('refusing to deactivate the last active admin');
        }
        db.prepare('UPDATE admin_users SET active = ? WHERE id = ?').run(active, row.id);
      }).immediate();
      audit(`admin_user.${cmd}`);
      out(`✓ ${email} ${active ? 'activated' : 'deactivated'}`);
      return { email, active };
    }
    case 'audit': {
      const limit = Math.min(Math.max(parseInt(a, 10) || 50, 1), 1000);
      const rows = db.prepare('SELECT created_at, actor_label, action, target_type, target_id, metadata FROM admin_audit ORDER BY id DESC LIMIT ?').all(limit);
      for (const r of rows) {
        out(`${r.created_at}  ${r.actor_label}  ${r.action}${r.target_type ? `  ${r.target_type}=${r.target_id}` : ''}${r.metadata ? `  ${r.metadata}` : ''}`);
      }
      return rows;
    }
    default:
      throw new Error('commands: list | add <email> <role> | role <email> <role> | password <email> | deactivate <email> | activate <email> | audit [limit]');
  }
}

if (require.main === module) {
  const dbPath = resolveDbPath();
  if (!fs.existsSync(dbPath)) fail(`Database not found at ${dbPath}. Set DB_PATH or DATA_DIR.`);
  const db = new Database(dbPath);
  try {
    run(process.argv.slice(2), { db });
  } catch (err) {
    fail(err.message);
  } finally {
    db.close();
  }
}

module.exports = { run };
