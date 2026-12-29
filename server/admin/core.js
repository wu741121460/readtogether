/**
 * 后台安全核心：独立 Cookie 会话、RBAC 守卫、CSRF 校验、登录挑战与限流、
 * 二次验证窗口、敏感信息脱敏、审计与登录日志写入。
 */
import crypto from 'node:crypto';
import { q } from '../db.js';
import { verifyPassword } from '../auth.js';
import { ROLES, ROLE_KEYS, PERMISSIONS, can, permissionsOf, roleLabel } from './rbac.js';
import { requestClientIp, countryHintOf } from '../ip.js';
import { lookupGeo } from '../geo.js';

export const ADMIN_COOKIE = 'rt_admin';
export const SESSION_ABS_MS = 8 * 3600 * 1000;
export const SESSION_IDLE_MS = 60 * 60 * 1000;
export const STEPUP_MS = 15 * 60 * 1000;
export const LOCK_MS = 15 * 60 * 1000;
export const LOCK_MAX = 5;
export const MAX_ADMIN_SESSIONS = 3;
export const CHALLENGE_MS = 5 * 60 * 1000;

/* ------------------------------ 基础工具 ------------------------------ */

export const now = () => Date.now();

export function sha256Hex(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

export function clientIp(req) {
  // 统一走共享解析：优先 Cloudflare 的真实客户端 IP 头，再从右向左剥离代理链
  return requestClientIp(req).slice(0, 80);
}

export function maskIp(ip) {
  const s = String(ip || '').trim();
  if (!s) return '未知';
  if (s.includes('.')) {
    const p = s.split('.');
    if (p.length === 4) return `${p[0]}.${p[1]}.*.*`;
    return `${p.slice(0, 2).join('.')}.*`;
  }
  if (s.includes(':')) {
    const p = s.split(':').filter(Boolean);
    return `${p.slice(0, 2).join(':')}:*:*`;
  }
  return '未知';
}

export function deviceOf(ua) {
  const s = String(ua || '');
  if (!s) return '未知设备';
  const browser = /Edg\//.test(s)
    ? 'Edge'
    : /OPR\//.test(s)
      ? 'Opera'
      : /Chrome\//.test(s) && !/Chromium/.test(s)
        ? 'Chrome'
        : /Firefox\//.test(s)
          ? 'Firefox'
          : /Safari\//.test(s)
            ? 'Safari'
            : /curl|node|undici|fetch/i.test(s)
              ? '脚本'
              : '浏览器';
  const os = /Windows NT/.test(s)
    ? 'Windows'
    : /iPhone|iPad/.test(s)
      ? 'iOS'
      : /Android/.test(s)
        ? 'Android'
        : /Mac OS X/.test(s)
          ? 'macOS'
          : /Linux/.test(s)
            ? 'Linux'
            : '';
  return os ? `${browser} · ${os}` : browser;
}

export function userAgentOf(req) {
  return String(req.headers['user-agent'] || '').slice(0, 300);
}

export function adminCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'strict',
    path: '/api/admin',
    secure: process.env.COOKIE_SECURE === '1',
  };
}

export function ok(reply, data = {}) {
  return reply.send({ ok: true, data });
}

export function fail(reply, status, error, code = '', extra = {}) {
  return reply.code(status).send({ ok: false, error, code: code || undefined, ...extra });
}

export function parsePaging(query = {}, defaultSize = 20, maxSize = 50) {
  const page = Math.max(1, Math.floor(Number(query.page) || 1));
  const size = Math.min(maxSize, Math.max(1, Math.floor(Number(query.pageSize) || defaultSize)));
  return { page, size, offset: (page - 1) * size };
}

export function requireReason(body, { min = 2, max = 200 } = {}) {
  const reasonCode = String(body?.reasonCode || '').trim().slice(0, 40);
  const reason = String(body?.reason || '').trim();
  if (reason.length < min) return { error: `请填写操作原因（至少 ${min} 个字）` };
  if (reason.length > max) return { error: `操作原因不能超过 ${max} 个字` };
  return { reasonCode, reason };
}

const PW_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

export function randomPassword(len = 12) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const bytes = crypto.randomBytes(len);
    let out = '';
    for (let i = 0; i < len; i++) out += PW_ALPHABET[bytes[i] % PW_ALPHABET.length];
    if (/[A-Za-z]/.test(out) && /\d/.test(out)) return out;
  }
  return `Rt${crypto.randomBytes(8).toString('hex')}`;
}

export function checkAdminPassword(pw, username = '') {
  const s = String(pw || '');
  if (s.length < 12) return '密码至少 12 位';
  if (s.length > 128) return '密码不能超过 128 位';
  if (!/[A-Za-z]/.test(s) || !/\d/.test(s)) return '密码需同时包含字母与数字';
  if (username && s.toLowerCase().includes(String(username).toLowerCase())) return '密码不能包含账号名';
  return '';
}

/** 去掉敏感字段后再写入审计快照 */
export function cleanSensitive(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 5) return '[省略]';
  if (Array.isArray(value)) return value.map((v) => cleanSensitive(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/password|passwd|secret|token|hash|recovery|cookie/i.test(k)) {
        out[k] = '[已脱敏]';
      } else {
        out[k] = cleanSensitive(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function parseJsonColumn(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/* ------------------------------ 管理员对象 ------------------------------ */

export function adminPublic(admin) {
  if (!admin) return null;
  return {
    id: admin.id,
    username: admin.username,
    displayName: admin.display_name,
    role: admin.role,
    roleLabel: roleLabel(admin.role),
    permissions: permissionsOf(admin.role),
    mfaEnabled: Boolean(Number(admin.mfa_enabled)),
    mustChangePassword: Boolean(Number(admin.must_change_password)),
    lastLoginAt: admin.last_login_at ? Number(admin.last_login_at) : null,
    createdAt: Number(admin.created_at),
  };
}

/* ------------------------------ 会话 ------------------------------ */

export async function revokeAdminSessions(adminId, exceptHash = '') {
  const r = await q.run(
    'UPDATE admin_sessions SET revoked_at = ? WHERE admin_id = ? AND revoked_at IS NULL AND token_hash <> ?',
    now(),
    adminId,
    exceptHash || '',
  );
  return r.changes || 0;
}

export async function readAdminSession(req) {
  const token = req.cookies?.[ADMIN_COOKIE];
  if (!token) return { error: 'NO_SESSION' };
  const hash = sha256Hex(token);
  const s = await q.get('SELECT * FROM admin_sessions WHERE token_hash = ?', hash);
  if (!s || s.revoked_at) return { error: 'NO_SESSION' };
  const t = now();
  if (Number(s.expires_at) <= t || Number(s.last_seen_at) + SESSION_IDLE_MS <= t) {
    try {
      await q.run('UPDATE admin_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL', t, hash);
    } catch {}
    return { error: 'SESSION_EXPIRED' };
  }
  const admin = await q.get('SELECT * FROM admin_users WHERE id = ?', s.admin_id);
  if (!admin) return { error: 'SESSION_EXPIRED' };
  if (admin.status !== 'active') {
    await revokeAdminSessions(admin.id);
    return { error: 'ACCOUNT_DISABLED' };
  }
  if (t - Number(s.last_seen_at || 0) > 30_000) {
    await q.run('UPDATE admin_sessions SET last_seen_at = ? WHERE token_hash = ?', t, hash);
    s.last_seen_at = t;
  }
  return { admin, session: s, hash, token };
}

export async function issueAdminSession(admin, req, reply) {
  // 清理过期会话 + 限制单管理员同时在线会话数
  await q.run('DELETE FROM admin_sessions WHERE expires_at < ?', now() - 24 * 3600 * 1000).catch(() => {});
  const actives = await q.all(
    'SELECT token_hash FROM admin_sessions WHERE admin_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at ASC',
    admin.id,
    now(),
  );
  const overflow = actives.length - (MAX_ADMIN_SESSIONS - 1);
  for (let i = 0; i < overflow; i++) {
    await q.run('UPDATE admin_sessions SET revoked_at = ? WHERE token_hash = ?', now(), actives[i].token_hash);
  }
  const token = crypto.randomBytes(32).toString('hex');
  const hash = sha256Hex(token);
  const t = now();
  await q.run(
    `INSERT INTO admin_sessions (token_hash, admin_id, created_at, expires_at, last_seen_at, step_up_at, ip, user_agent, revoked_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, NULL)`,
    hash,
    admin.id,
    t,
    t + SESSION_ABS_MS,
    t,
    clientIp(req),
    userAgentOf(req),
  );
  reply.setCookie(ADMIN_COOKIE, token, adminCookieOptions());
  return { token, hash };
}

/* ------------------------------ 审计 / 登录日志 ------------------------------ */

export async function writeAudit(entry) {
  try {
    const before = entry.before === undefined || entry.before === null ? '' : JSON.stringify(cleanSensitive(entry.before));
    const after = entry.after === undefined || entry.after === null ? '' : JSON.stringify(cleanSensitive(entry.after));
    await q.run(
      `INSERT INTO admin_audit_logs
       (id, created_at, request_id, admin_id, admin_name, admin_role, module, action, resource_type, resource_id, summary,
        before_json, after_json, reason_code, reason_text, ip, user_agent, result, risk_level)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `aud_${crypto.randomBytes(10).toString('hex')}`,
      entry.at || now(),
      String(entry.requestId || '').slice(0, 80),
      entry.adminId || '',
      String(entry.adminName || '').slice(0, 60),
      entry.adminRole || '',
      String(entry.module || 'system').slice(0, 30),
      String(entry.action || '').slice(0, 60),
      String(entry.resourceType || '').slice(0, 30),
      String(entry.resourceId || '').slice(0, 120),
      String(entry.summary || '').slice(0, 500),
      before.slice(0, 8000),
      after.slice(0, 8000),
      String(entry.reasonCode || '').slice(0, 40),
      String(entry.reasonText || '').slice(0, 300),
      String(entry.ip || '').slice(0, 80),
      String(entry.ua || '').slice(0, 300),
      entry.result === 'fail' || entry.result === 'denied' ? entry.result : 'ok',
      entry.risk || 'low',
    );
  } catch (err) {
    console.error('[admin:audit] 写入失败:', err?.message || err);
  }
}

export async function audit(req, fields = {}) {
  const a = req.admin || {};
  return writeAudit({
    requestId: req.id,
    adminId: a.id || '',
    adminName: a.display_name || a.username || fields.adminName || '',
    adminRole: roleLabel(a.role) || fields.adminRole || '',
    ip: clientIp(req),
    ua: userAgentOf(req),
    ...fields,
  });
}

export async function logAdminLogin({ req, username = '', adminId = '', success = false, reason = '', mfaUsed = false }) {
  try {
    const ip = clientIp(req);
    let geo = '';
    try {
      geo = await lookupGeo(ip, countryHintOf(req));
    } catch {}
    await q.run(
      `INSERT INTO admin_login_logs (id, created_at, username, admin_id, ip, user_agent, success, reason, mfa_used, geo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `alog_${crypto.randomBytes(9).toString('hex')}`,
      now(),
      String(username || '').slice(0, 40),
      adminId || '',
      ip,
      userAgentOf(req),
      success ? 1 : 0,
      String(reason || '').slice(0, 120),
      mfaUsed ? 1 : 0,
      String(geo || '').slice(0, 120),
    );
  } catch (err) {
    console.error('[admin:login-log] 写入失败:', err?.message || err);
  }
}

/* ------------------------------ 登录挑战（内存，5 分钟） ------------------------------ */

export const loginChallenges = new Map();

export function createChallenge(data) {
  const t = now();
  for (const [k, v] of loginChallenges) if (v.exp <= t) loginChallenges.delete(k);
  const id = crypto.randomBytes(24).toString('hex');
  loginChallenges.set(id, { ...data, exp: t + CHALLENGE_MS, attempts: 0 });
  return id;
}

/* ------------------------------ 限流 / 锁定 ------------------------------ */

const ipFails = new Map(); // ip -> { count, resetAt }
const IP_WINDOW_MS = 10 * 60 * 1000;
const IP_MAX_FAILS = 20;

export function ipLoginBlocked(ip) {
  const e = ipFails.get(ip);
  if (!e) return false;
  if (e.resetAt <= now()) {
    ipFails.delete(ip);
    return false;
  }
  return e.count >= IP_MAX_FAILS;
}

export function recordIpLoginFail(ip) {
  const t = now();
  const e = ipFails.get(ip);
  if (!e || e.resetAt <= t) ipFails.set(ip, { count: 1, resetAt: t + IP_WINDOW_MS });
  else e.count += 1;
  if (ipFails.size > 500) {
    for (const [k, v] of ipFails) if (v.resetAt <= t) ipFails.delete(k);
  }
}

export function clearIpLoginFails(ip) {
  ipFails.delete(ip);
}

const stepUpFails = new Map(); // adminId -> { count, lockedUntil }
const STEPUP_MAX_FAILS = 5;

export function stepUpLockedFor(adminId) {
  const e = stepUpFails.get(adminId);
  if (!e) return 0;
  if (e.lockedUntil > now()) return e.lockedUntil - now();
  if (e.lockedUntil && e.lockedUntil <= now()) stepUpFails.delete(adminId);
  return 0;
}

export function recordStepUpFail(adminId) {
  const e = stepUpFails.get(adminId) || { count: 0, lockedUntil: 0 };
  e.count += 1;
  if (e.count >= STEPUP_MAX_FAILS) {
    e.count = 0;
    e.lockedUntil = now() + LOCK_MS;
  }
  stepUpFails.set(adminId, e);
  return e.lockedUntil > now();
}

export function clearStepUpFails(adminId) {
  stepUpFails.delete(adminId);
}

/* ------------------------------ 路由守卫 ------------------------------ */

export function guard(perm = '', { stepUp = false } = {}) {
  return async function adminGuard(req, reply) {
    const ctx = await readAdminSession(req);
    if (ctx.error) {
      if (ctx.error === 'SESSION_EXPIRED' || ctx.error === 'ACCOUNT_DISABLED') {
        reply.clearCookie(ADMIN_COOKIE, adminCookieOptions());
      }
      const msg =
        ctx.error === 'SESSION_EXPIRED'
          ? '登录状态已过期，请重新登录'
          : ctx.error === 'ACCOUNT_DISABLED'
            ? '管理员账号已停用'
            : '未登录';
      return fail(reply, 401, msg, ctx.error);
    }
    req.admin = ctx.admin;
    req.adminSession = ctx.session;
    req.adminTokenHash = ctx.hash;

    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin) {
        try {
          if (new URL(origin).host !== req.headers.host) {
            return fail(reply, 403, '请求来源校验失败', 'CSRF');
          }
        } catch {
          return fail(reply, 403, '请求来源校验失败', 'CSRF');
        }
      }
      if (req.headers['x-admin-request'] !== '1') {
        return fail(reply, 403, '缺少后台请求标识', 'CSRF');
      }
    }

    if (perm && !can(req.admin.role, perm)) {
      const pathOnly = String(req.url || '').split('?')[0];
      await audit(req, {
        module: String(perm).split(':')[0],
        action: 'access.denied',
        resourceType: 'endpoint',
        resourceId: pathOnly.slice(0, 120),
        summary: `越权尝试：${req.method} ${pathOnly}（需要 ${perm}）`,
        risk: 'medium',
        result: 'denied',
      });
      return fail(reply, 403, '当前角色无权执行此操作', 'FORBIDDEN');
    }

    if (stepUp) {
      const at = Number(req.adminSession.step_up_at || 0);
      if (now() - at > STEPUP_MS) {
        return fail(reply, 403, '该操作需要二次验证，请重新输入密码与动态口令', 'STEP_UP_REQUIRED');
      }
    }
    return undefined;
  };
}

export function verifyAdminPassword(admin, password) {
  if (!admin || !admin.password_hash) return false;
  try {
    return verifyPassword(String(password || ''), admin.password_hash);
  } catch {
    return false;
  }
}

/** 统计启用的超级管理员数量（可排除某个 id） */
export async function countActiveSupers(excludeId = '') {
  const row = await q.get(
    "SELECT COUNT(*) AS c FROM admin_users WHERE role = 'super_admin' AND status = 'active' AND id <> ?",
    excludeId || '',
  );
  return Number(row?.c || 0);
}

export { ROLES, ROLE_KEYS, PERMISSIONS, can, permissionsOf, roleLabel };
