import crypto from 'node:crypto';
import { q } from './db.js';
import { SESSION_DAYS } from './paths.js';

export const COOKIE_NAME = 'rt_sid';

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

export async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + SESSION_DAYS * 24 * 3600 * 1000;
  await q.run('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)', token, userId, expiresAt);
  return { token, expiresAt };
}

export async function userFromCookie(cookieHeader) {
  const token = tokenFromCookie(cookieHeader);
  if (!token) return null;
  const session = await q.get('SELECT * FROM sessions WHERE token = ?', token);
  if (!session || session.expires_at < Date.now()) return null;
  const row = await q.get('SELECT id, username, display_name, avatar_color, created_at FROM users WHERE id = ?', session.user_id);
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    avatarColor: row.avatar_color || toneFor(row.username),
  };
}

export function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_DAYS * 24 * 3600,
    // 生产环境走 HTTPS（Altare 自动证书），本地 http 不加 secure
    secure: process.env.COOKIE_SECURE === '1',
  };
}

export async function requireUser(req, reply) {
  const user = await userFromCookie(req.headers.cookie);
  if (!user) {
    reply.code(401).send({ error: '未登录' });
    return null;
  }
  return user;
}
