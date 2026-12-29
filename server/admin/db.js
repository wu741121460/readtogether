/**
 * 后台数据层：建表/补列（幂等，双模兼容）、app_settings 读写、初始超级管理员引导。
 * 不依赖任何外部缓存或队列：单实例、Postgres 为准。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { q } from '../db.js';
import { hashPassword } from '../auth.js';
import { DATA_DIR, SESSION_DAYS } from '../paths.js';

export const SETTING_DEFAULTS = {
  'watch.enabled': true,
  'watch.auto_probe': true,
  'watch.official': true,
};

export async function ensureAdminSchema() {
  await q.exec(`
CREATE TABLE IF NOT EXISTS admin_users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  must_change_password INTEGER NOT NULL DEFAULT 0,
  mfa_enabled INTEGER NOT NULL DEFAULT 0,
  mfa_secret TEXT NOT NULL DEFAULT '',
  mfa_recovery TEXT NOT NULL DEFAULT '[]',
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until BIGINT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  last_login_at BIGINT,
  password_changed_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  step_up_at BIGINT NOT NULL DEFAULT 0,
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  revoked_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin ON admin_sessions(admin_id);
CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id TEXT PRIMARY KEY,
  created_at BIGINT NOT NULL,
  request_id TEXT NOT NULL DEFAULT '',
  admin_id TEXT NOT NULL DEFAULT '',
  admin_name TEXT NOT NULL DEFAULT '',
  admin_role TEXT NOT NULL DEFAULT '',
  module TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL DEFAULT '',
  resource_id TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  before_json TEXT NOT NULL DEFAULT '',
  after_json TEXT NOT NULL DEFAULT '',
  reason_code TEXT NOT NULL DEFAULT '',
  reason_text TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT 'ok',
  risk_level TEXT NOT NULL DEFAULT 'low'
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_admin_audit_module ON admin_audit_logs(module, action);
CREATE TABLE IF NOT EXISTS admin_login_logs (
  id TEXT PRIMARY KEY,
  created_at BIGINT NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  admin_id TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  success INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  mfa_used INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_admin_login_created ON admin_login_logs(created_at);
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_activity_days (
  user_id TEXT NOT NULL,
  day INTEGER NOT NULL,
  last_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, day)
);
CREATE INDEX IF NOT EXISTS idx_user_activity_day ON user_activity_days(day);
CREATE TABLE IF NOT EXISTS ip_geo_cache (
  ip TEXT PRIMARY KEY,
  geo TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL
);
`);

  // 既有业务表扩展（后台处置状态；旧数据默认正常）
  await q.ensureColumn('users', 'status', "status TEXT NOT NULL DEFAULT 'active'");
  await q.ensureColumn('users', 'disabled_at', 'disabled_at BIGINT');
  await q.ensureColumn('users', 'disabled_reason', "disabled_reason TEXT NOT NULL DEFAULT ''");
  await q.ensureColumn('users', 'disabled_by', "disabled_by TEXT NOT NULL DEFAULT ''");
  await q.ensureColumn('users', 'last_login_at', 'last_login_at BIGINT');
  await q.ensureColumn('users', 'last_active_at', 'last_active_at BIGINT');
  await q.ensureColumn('users', 'last_login_ip', "last_login_ip TEXT NOT NULL DEFAULT ''");
  await q.ensureColumn('users', 'last_login_geo', "last_login_geo TEXT NOT NULL DEFAULT ''");
  await q.ensureColumn('users', 'password_enc', "password_enc TEXT NOT NULL DEFAULT ''");
  await q.ensureColumn('users', 'admin_note', "admin_note TEXT NOT NULL DEFAULT ''");
  await q.ensureColumn('users', 'admin_tags', "admin_tags TEXT NOT NULL DEFAULT '[]'");

  await q.ensureColumn('rooms', 'status', "status TEXT NOT NULL DEFAULT 'active'");
  await q.ensureColumn('rooms', 'dissolved_at', 'dissolved_at BIGINT');
  await q.ensureColumn('rooms', 'dissolved_by', "dissolved_by TEXT NOT NULL DEFAULT ''");
  await q.ensureColumn('rooms', 'dissolved_reason', "dissolved_reason TEXT NOT NULL DEFAULT ''");

  await q.ensureColumn('books', 'status', "status TEXT NOT NULL DEFAULT 'active'");
  await q.ensureColumn('books', 'removed_at', 'removed_at BIGINT');
  await q.ensureColumn('books', 'removed_by', "removed_by TEXT NOT NULL DEFAULT ''");
  await q.ensureColumn('books', 'status_reason', "status_reason TEXT NOT NULL DEFAULT ''");
  await q.ensureColumn('books', 'status_updated_at', 'status_updated_at BIGINT');

  await q.ensureColumn('sessions', 'created_at', 'created_at BIGINT');
  await q.ensureColumn('sessions', 'last_seen_at', 'last_seen_at BIGINT');
  await q.ensureColumn('sessions', 'ip', "ip TEXT NOT NULL DEFAULT ''");
  await q.ensureColumn('sessions', 'user_agent', "user_agent TEXT NOT NULL DEFAULT ''");
  await q.ensureColumn('sessions', 'geo', "geo TEXT NOT NULL DEFAULT ''");

  await q.ensureColumn('admin_login_logs', 'geo', "geo TEXT NOT NULL DEFAULT ''");
  await q.ensureColumn('admin_sessions', 'geo', "geo TEXT NOT NULL DEFAULT ''");

  // 旧数据回填：此前未记录 last_login_at / last_active_at 的账号，用历史会话时间补出基线
  try {
    await q.run(
      `UPDATE users SET last_login_at = (
         SELECT MAX(s.created_at) FROM sessions s WHERE s.user_id = users.id AND s.created_at IS NOT NULL
       ) WHERE last_login_at IS NULL`,
    );
    await q.run(
      `UPDATE users SET last_active_at = (
         SELECT MAX(COALESCE(s.last_seen_at, s.created_at)) FROM sessions s WHERE s.user_id = users.id
       ) WHERE last_active_at IS NULL`,
    );
  } catch {}
}

export async function loadSettings() {
  const rows = await q.all('SELECT key, value FROM app_settings');
  const out = { ...SETTING_DEFAULTS };
  for (const r of rows) {
    if (!(r.key in SETTING_DEFAULTS)) continue;
    try {
      out[r.key] = JSON.parse(r.value);
    } catch {}
  }
  return out;
}

export async function saveSetting(key, value, updatedBy = '') {
  await q.run(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    key,
    JSON.stringify(value),
    updatedBy,
    Date.now(),
  );
}

/**
 * 初始超级管理员：当 admin_users 为空（或没有任何超管）时创建。
 * 密码优先取 ADMIN_BOOTSTRAP_PASSWORD（≥ 12 位），否则随机生成并只在首次启动日志/本地文件出现一次。
 */
export async function bootstrapSuperAdmin() {
  const existing = await q.get("SELECT id FROM admin_users WHERE role = 'super_admin' LIMIT 1");
  if (existing) return null;

  let username = String(process.env.ADMIN_BOOTSTRAP_USER || 'admin').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_.-]{2,19}$/.test(username)) username = 'admin';
  const clash = await q.get('SELECT id FROM admin_users WHERE username = ?', username);
  if (clash) username = `${username}-root`;

  let password = String(process.env.ADMIN_BOOTSTRAP_PASSWORD || '');
  const fromEnv = password.length >= 12;
  if (!fromEnv) password = crypto.randomBytes(12).toString('base64url');

  const id = `adm_${crypto.randomBytes(8).toString('hex')}`;
  const now = Date.now();
  await q.run(
    `INSERT INTO admin_users (id, username, display_name, password_hash, role, status, must_change_password, created_at, password_changed_at)
     VALUES (?, ?, ?, ?, 'super_admin', 'active', ?, ?, ?)`,
    id,
    username,
    '超级管理员',
    hashPassword(password),
    fromEnv ? 0 : 1,
    now,
    now,
  );

  let fileWritten = '';
  if (!fromEnv) {
    const line = [
      '共读管理后台 · 初始超级管理员（仅首次生成，请立即保存后删除本文件）',
      `账号：${username}`,
      `密码：${password}`,
      `生成时间：${new Date(now).toISOString()}`,
      '首次登录会要求绑定 TOTP 动态口令，并展示一次性恢复码。',
      '',
    ].join('\n');
    console.log(`\n[admin] 初始超级管理员已创建：${username} / ${password}`);
    console.log('[admin] 首次登录需绑定 TOTP；请立即保存密码。可通过 ADMIN_BOOTSTRAP_PASSWORD 环境变量预先指定。\n');
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const file = path.join(DATA_DIR, 'admin-bootstrap.txt');
      fs.writeFileSync(file, line, { mode: 0o600 });
      fileWritten = file;
    } catch {}
  } else {
    console.log(`[admin] 初始超级管理员已创建：${username}（密码来自 ADMIN_BOOTSTRAP_PASSWORD）`);
  }
  return { id, username, generated: !fromEnv, bootstrapFile: fileWritten };
}

export const USER_SESSION_DAYS = SESSION_DAYS;
