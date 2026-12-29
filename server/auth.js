import crypto from 'node:crypto';
import { q } from './db.js';
import { SESSION_DAYS, BRIEF_SESSION_HOURS } from './paths.js';

export const COOKIE_NAME = 'rt_sid';

const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;

/** 头像配色（与前端 .avatar-tone-* 一一对应） */
export const AVATAR_TONES = ['terra', 'amber', 'olive', 'teal', 'sky', 'indigo', 'rose', 'slate'];

export function toneFor(seed = '') {
  let h = 0;
  const s = String(seed);
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVATAR_TONES[h % AVATAR_TONES.length];
}

export function tokenFromCookie(cookieHeader) {
  if (!cookieHeader) return null;
  const match = cookieHeader.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE_NAME}=`));
  if (!match) return null;
  try {
    return decodeURIComponent(match.slice(COOKIE_NAME.length + 1));
  } catch {
    return null;
  }
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

/** 会话有效期（毫秒）：记住我 → 30 天；否则 → 12 小时 */
export function sessionTtl(remember) {
  return remember ? SESSION_DAYS * DAY_MS : BRIEF_SESSION_HOURS * HOUR_MS;
}

/**
 * 新建登录会话。
 * remember=true（默认，「保持登录」勾选）：服务端 30 天有效 + 持久化 cookie；
 * remember=false：cookie 为浏览器会话级（关闭浏览器即失效），服务端最多保留 12 小时。
 */
export async function createSession(userId, { remember = true, ip = '', ua = '', geo = '' } = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const rem = remember ? 1 : 0;
  const nowMs = Date.now();
  const expiresAt = nowMs + sessionTtl(Boolean(rem));
  await q.run(
    'INSERT INTO sessions (token, user_id, expires_at, remember, created_at, last_seen_at, ip, user_agent, geo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    token,
    userId,
    expiresAt,
    rem,
    nowMs,
    nowMs,
    String(ip || '').slice(0, 80),
    String(ua || '').slice(0, 300),
    String(geo || '').slice(0, 120),
  );
  return { token, expiresAt, remember: Boolean(rem) };
}

/* ------------------------------ 用户最近活跃 ------------------------------ */

const ACTIVITY_TZ = 8 * 3600 * 1000; // 「活跃日」按北京时间自然日归档（与工作台趋势一致）
const ACTIVITY_TOUCH_RAW = Number(process.env.ACTIVITY_TOUCH_MS);
const ACTIVITY_TOUCH_MS =
  Number.isFinite(ACTIVITY_TOUCH_RAW) && ACTIVITY_TOUCH_RAW >= 0 ? ACTIVITY_TOUCH_RAW : 30_000;
const activeTouched = new Map(); // userId -> 上次写库时间（避免每个请求都写库）

/**
 * 记录用户最近活跃：users.last_active_at（毫秒）+ user_activity_days（按北京自然日）。
 * 进程内做节流（默认同一用户 30 秒最多写一次）；登录/注册/重置等关键节点可传 force。
 */
export async function markUserActive(userId, ts = Date.now(), { force = false } = {}) {
  if (!userId) return;
  const t = Number(ts) || Date.now();
  const last = activeTouched.get(userId) || 0;
  if (!force && t - last < ACTIVITY_TOUCH_MS) return;
  activeTouched.set(userId, t);
  if (activeTouched.size > 5000) {
    for (const [k, v] of activeTouched) if (t - v > 10 * 60_000) activeTouched.delete(k);
  }
  const day = Math.floor((t + ACTIVITY_TZ) / 86400000);
  try {
    await q.run(
      'UPDATE users SET last_active_at = CASE WHEN last_active_at IS NULL OR last_active_at < ? THEN ? ELSE last_active_at END WHERE id = ?',
      t,
      t,
      userId,
    );
    await q.run(
      `INSERT INTO user_activity_days (user_id, day, last_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id, day) DO UPDATE SET last_at = CASE
         WHEN user_activity_days.last_at < excluded.last_at THEN excluded.last_at
         ELSE user_activity_days.last_at END`,
      userId,
      day,
      t,
    );
  } catch {
    // 活跃统计失败不能影响业务请求
  }
}

function toUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    avatarColor: row.avatar_color || toneFor(row.username),
  };
}

/**
 * 读取 cookie 对应的会话（不续期、不下发 cookie）。
 * 返回值里的 reason 用于区分「根本没登录」与「登录已过期」，便于前端提示。
 */
export async function readSession(cookieHeader) {
  const token = tokenFromCookie(cookieHeader);
  if (!token) return { token: null, session: null, user: null, reason: 'none' };
  const session = await q.get('SELECT * FROM sessions WHERE token = ?', token);
  if (!session) return { token, session: null, user: null, reason: 'expired' };
  if (Number(session.expires_at) < Date.now()) {
    try {
      await q.run('DELETE FROM sessions WHERE token = ?', token);
    } catch {}
    return { token, session: null, user: null, reason: 'expired' };
  }
  const row = await q.get('SELECT id, username, display_name, avatar_color, status FROM users WHERE id = ?', session.user_id);
  if (!row) return { token, session: null, user: null, reason: 'expired' };
  if (row.status && row.status !== 'active') {
    // 账号已被管理员禁用：会话记录保留到恢复账号时统一清理，期间任何请求都返回明确错误码 ACCOUNT_DISABLED
    // （不立即删除记录，才能让旧会话拿到「已被禁用」而不是含糊的「登录已过期」）
    return { token, session: null, user: null, reason: 'disabled' };
  }
  return { token, session, user: toUser(row), reason: '' };
}

export async function userFromCookie(cookieHeader) {
  const { user } = await readSession(cookieHeader);
  if (user) await markUserActive(user.id);
  return user;
}

/** cookie 属性：只有「保持登录」才写 Max-Age（持久化）；未勾选则随浏览器关闭失效 */
export function cookieOptions(remember = true) {
  const base = {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    // 生产环境走 HTTPS（Altare 自动证书），本地 http 不加 secure
    secure: process.env.COOKIE_SECURE === '1',
  };
  if (remember) base.maxAge = Math.floor(sessionTtl(true) / 1000);
  return base;
}

/** 清除 cookie 时用同一组属性（不带 maxAge，避免和过期时间冲突） */
export function clearCookieOptions() {
  const { maxAge, ...rest } = cookieOptions(true);
  return rest;
}

/**
 * 滑动续期（主流「保持登录」做法）：会话剩余有效期不足一半时，把过期时间推后一个完整周期并重发 cookie。
 * 这样经常来的用户不会被踢下线；长期不来（超过 30 天 / 12 小时）才会过期。
 * 阈值判定保证同一会话每半个周期最多写一次库。
 */
export async function touchSession(token, session, reply) {
  if (!token || !session) return;
  const nowMs = Date.now();
  // 活跃时间（供后台会话列表与「最近活跃」使用；最多每 60 秒写一次）
  if (!session.last_seen_at || nowMs - Number(session.last_seen_at) > 60_000) {
    try {
      await q.run('UPDATE sessions SET last_seen_at = ? WHERE token = ?', nowMs, token);
      session.last_seen_at = nowMs;
    } catch {}
  }
  const remember = Number(session.remember ?? 1) !== 0;
  const ttl = sessionTtl(remember);
  const remaining = Number(session.expires_at) - nowMs;
  if (remaining > ttl / 2) return;
  const next = Date.now() + ttl;
  await q.run('UPDATE sessions SET expires_at = ? WHERE token = ?', next, token);
  if (reply && !reply.sent) reply.setCookie(COOKIE_NAME, token, cookieOptions(remember));
}

export async function requireUser(req, reply) {
  const { token, session, user, reason } = await readSession(req.headers.cookie);
  if (!user) {
    // 浏览器里还留着失效 token：顺手清掉，并在文案上区分「没登录」「登录已过期」与「账号已被禁用」
    if (token) reply.clearCookie(COOKIE_NAME, clearCookieOptions());
    if (reason === 'disabled') {
      reply.code(403).send({ error: '账号已被禁用，如有疑问请联系管理员', code: 'ACCOUNT_DISABLED' });
      return null;
    }
    const expired = reason === 'expired';
    reply.code(401).send({ error: expired ? '登录状态已过期，请重新登录' : '未登录', code: expired ? 'SESSION_EXPIRED' : 'NO_SESSION' });
    return null;
  }
  try {
    await touchSession(token, session, reply);
  } catch {}
  await markUserActive(user.id);
  return user;
}
