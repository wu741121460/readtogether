import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fastifyMultipart from '@fastify/multipart';
import { Server as SocketServer } from 'socket.io';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { PORT, DEMO_MODE, WEB_DIST } from './paths.js';
import { q, DB_KIND } from './db.js';
import { STORAGE_KIND, putFile, deleteFile, openFile } from './storage.js';
import {
  COOKIE_NAME,
  AVATAR_TONES,
  toneFor,
  tokenFromCookie,
  hashPassword,
  verifyPassword,
  createSession,
  userFromCookie,
  cookieOptions,
  clearCookieOptions,
  requireUser,
  markUserActive,
} from './auth.js';
import { requestClientIp, countryHintOf } from './ip.js';
import { lookupGeo } from './geo.js';
import { encryptSecret } from './secretBox.js';
import { parseEpub } from './epubMeta.js';
import { buildEpubFromText } from './txt2epub.js';
import { registerWatch } from './watch.js';
import { registerAdmin } from './admin/index.js';
import { runtime } from './runtime.js';

const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
await app.register(fastifyCookie);
await app.register(fastifyMultipart, { limits: { fileSize: 80 * 1024 * 1024, files: 1 } });

const now = () => Date.now();
const newId = () => crypto.randomBytes(9).toString('base64url');

/** 前台会话记录来源 IP / UA（后台会话列表展示用；IP 统一走 Cloudflare/代理链解析） */
function reqMeta(req) {
  return { ip: requestClientIp(req), ua: String(req.headers['user-agent'] || '') };
}

async function reqGeo(req, ip) {
  try {
    return await lookupGeo(ip, countryHintOf(req));
  } catch {
    return '';
  }
}

// 「一起看视频」总开关（管理后台可实时关闭）：关闭后前台接口直接返回 403 WATCH_DISABLED
app.addHook('onRequest', async (req, reply) => {
  const u = String(req.url || '');
  if ((u === '/api/watch' || u.startsWith('/api/watch/')) && !runtime.watchEnabled) {
    return reply.code(403).send({ error: '一起看视频暂时关闭，请稍后再试', code: 'WATCH_DISABLED' });
  }
});

async function makeInviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) code += alphabet[bytes[i] % alphabet.length];
    if (!(await q.get('SELECT 1 AS x FROM rooms WHERE invite_code = ?', code))) return code;
  }
  throw new Error('邀请码生成失败');
}

async function getMembership(userId) {
  // 已解散（后台处置）的书房对前台不可见；成员关系原样保留，恢复后可继续使用
  return q.get(
    `SELECT r.* FROM rooms r JOIN room_members m ON m.room_id = r.id
     WHERE m.user_id = ? AND r.status = 'active' ORDER BY m.joined_at DESC LIMIT 1`,
    userId,
  );
}

async function isRoomMember(roomId, userId) {
  return Boolean(
    await q.get(
      `SELECT 1 AS x FROM room_members m JOIN rooms r ON r.id = m.room_id
       WHERE m.room_id = ? AND m.user_id = ? AND r.status = 'active'`,
      roomId,
      userId,
    ),
  );
}

async function getBookForUser(bookId, userId) {
  // 下架 / 移入回收站的书籍、已解散书房下的书籍，前台一律按「不存在或无权访问」处理
  const book = await q.get('SELECT * FROM books WHERE id = ?', bookId);
  if (!book || (book.status || 'active') !== 'active') return null;
  const room = await q.get("SELECT id FROM rooms WHERE id = ? AND status = 'active'", book.room_id);
  if (!room) return null;
  if (!(await isRoomMember(book.room_id, userId))) return null;
  return book;
}

function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    avatarColor: row.avatar_color || toneFor(row.username),
  };
}

async function bookJson(row, viewerId) {
  const members = await q.all(
    `SELECT u.id, u.display_name, p.location, p.percent, p.updated_at, p.finished_at, p.opened_at
     FROM room_members m JOIN users u ON u.id = m.user_id
     LEFT JOIN progress p ON p.user_id = u.id AND p.book_id = ?
     WHERE m.room_id = ?`,
    row.id,
    row.room_id,
  );
  const progress = members.map((m) => ({
    userId: m.id,
    displayName: m.display_name,
    location: m.location || '',
    percent: m.percent ?? null,
    updatedAt: m.updated_at ?? null,
    openedAt: m.opened_at ?? null,
  }));
  const mine = members.find((m) => m.id === viewerId);
  const shared = await q.get(
    `SELECT COUNT(*) AS c FROM annotations WHERE book_id = ? AND (visibility = 'shared' OR user_id = ?)`,
    row.id,
    viewerId,
  );
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    format: row.format,
    sourceFormat: row.source_format,
    size: row.size,
    hasCover: Boolean(row.cover_file),
    coverUrl: row.cover_file ? `/api/books/${row.id}/cover?v=${row.created_at}` : null,
    uploadedBy: row.uploaded_by,
    createdAt: row.created_at,
    progress,
    myPercent: mine?.percent ?? 0,
    myLocation: mine?.location ?? '',
    myFinishedAt: mine?.finished_at ?? null,
    myOpenedAt: mine?.opened_at ?? null,
    myUpdatedAt: mine?.updated_at ?? null,
    annotationCount: shared?.c ?? 0,
  };
}

/* ------------------------------- 健康检查 ------------------------------- */

app.get('/health', async () => ({ ok: true, service: 'readtogether', db: DB_KIND, storage: STORAGE_KIND, time: now() }));

/* ------------------------------- 认证 ------------------------------- */

/** 顺手清掉已过期的会话行（登录/注册时低频率执行，失败不影响主流程） */
function pruneExpiredSessions() {
  q.run('DELETE FROM sessions WHERE expires_at < ?', now()).catch(() => {});
}

app.post('/api/auth/register', async (req, reply) => {
  const { username = '', password = '', displayName = '', remember } = req.body || {};
  const uname = String(username).trim();
  if (!/^[\w\u4e00-\u9fa5]{2,20}$/.test(uname)) {
    return reply.code(400).send({ error: '用户名需为 2–20 位中文、字母、数字或下划线' });
  }
  if (String(password).length < 6) return reply.code(400).send({ error: '密码至少 6 位' });
  if (await q.get('SELECT id FROM users WHERE username = ?', uname)) {
    return reply.code(409).send({ error: '用户名已被占用' });
  }
  const id = newId();
  const dn = String(displayName).trim() || uname;
  const ts = now();
  const { ip, ua } = reqMeta(req);
  const geo = await reqGeo(req, ip);
  const plain = String(password);
  const enc = await encryptSecret(plain);
  await q.run(
    `INSERT INTO users (id, username, display_name, password_hash, password_enc, created_at, last_login_at, last_active_at, last_login_ip, last_login_geo)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    uname,
    dn,
    hashPassword(plain),
    enc,
    ts,
    ts,
    ts,
    ip,
    geo,
  );
  // 默认「保持登录」；显式传 remember:false 才只维持本次浏览器会话
  const keep = remember !== false;
  const { token } = await createSession(id, { remember: keep, ip, ua, geo });
  await markUserActive(id, ts, { force: true });
  reply.setCookie(COOKIE_NAME, token, cookieOptions(keep));
  pruneExpiredSessions();
  return { user: { id, username: uname, displayName: dn, avatarColor: toneFor(uname) } };
});

app.post('/api/auth/login', async (req, reply) => {
  const { username = '', password = '', remember } = req.body || {};
  const row = await q.get('SELECT * FROM users WHERE username = ?', String(username).trim());
  if (!row || !verifyPassword(String(password), row.password_hash)) {
    return reply.code(401).send({ error: '用户名或密码错误' });
  }
  if (row.status && row.status !== 'active') {
    return reply.code(403).send({ error: '账号已被禁用，如有疑问请联系管理员', code: 'ACCOUNT_DISABLED' });
  }
  // 默认「保持登录」（30 天持久 cookie）；显式传 remember:false 时只用浏览器会话 cookie（关浏览器即登出）
  const keep = remember !== false;
  const { ip, ua } = reqMeta(req);
  const geo = await reqGeo(req, ip);
  const ts = now();
  // 老账号（可逆密文上线前创建）在下次成功登录时补齐密文，之后后台即可查看密码
  const needBackfill = !row.password_enc;
  const enc = needBackfill ? await encryptSecret(String(password)) : '';
  if (needBackfill) {
    await q.run(
      'UPDATE users SET last_login_at = ?, last_login_ip = ?, last_login_geo = ?, last_active_at = ?, password_enc = ? WHERE id = ?',
      ts,
      ip,
      geo,
      ts,
      enc,
      row.id,
    );
  } else {
    await q.run(
      'UPDATE users SET last_login_at = ?, last_login_ip = ?, last_login_geo = ?, last_active_at = ? WHERE id = ?',
      ts,
      ip,
      geo,
      ts,
      row.id,
    );
  }
  await markUserActive(row.id, ts, { force: true });
  const { token } = await createSession(row.id, { remember: keep, ip, ua, geo });
  reply.setCookie(COOKIE_NAME, token, cookieOptions(keep));
  pruneExpiredSessions();
  return { user: publicUser(row), remember: keep };
});

app.post('/api/auth/logout', async (req, reply) => {
  const token = tokenFromCookie(req.headers.cookie);
  if (token) {
    try {
      await q.run('DELETE FROM sessions WHERE token = ?', token);
    } catch {}
  }
  reply.clearCookie(COOKIE_NAME, clearCookieOptions());
  return { ok: true };
});

app.get('/api/me', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  return { user, features: { watch: runtime.watchEnabled } };
});

app.patch('/api/me', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const body = req.body || {};
  const updates = [];
  const params = [];
  if (body.displayName !== undefined) {
    const dn = String(body.displayName).trim();
    if (!dn || Array.from(dn).length > 16) return reply.code(400).send({ error: '昵称需为 1–16 个字符' });
    updates.push('display_name = ?');
    params.push(dn);
  }
  if (body.avatarColor !== undefined) {
    const tone = String(body.avatarColor);
    if (!AVATAR_TONES.includes(tone)) return reply.code(400).send({ error: '头像配色无效' });
    updates.push('avatar_color = ?');
    params.push(tone);
  }
  if (!updates.length) return reply.code(400).send({ error: '没有要修改的内容' });
  await q.run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, ...params, user.id);
  const row = await q.get('SELECT * FROM users WHERE id = ?', user.id);
  const fresh = publicUser(row);
  // 同步在线连接里缓存的资料，避免之后广播仍用旧昵称
  for (const s of io.sockets.sockets.values()) {
    if (s.data?.user?.id === fresh.id) s.data.user = { ...s.data.user, displayName: fresh.displayName, avatarColor: fresh.avatarColor };
  }
  return { user: fresh };
});

app.post('/api/me/password', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const { oldPassword = '', newPassword = '' } = req.body || {};
  const row = await q.get('SELECT * FROM users WHERE id = ?', user.id);
  if (!row || !verifyPassword(String(oldPassword), row.password_hash)) {
    return reply.code(400).send({ error: '原密码不正确' });
  }
  if (String(newPassword).length < 6) return reply.code(400).send({ error: '新密码至少 6 位' });
  if (String(newPassword) === String(oldPassword)) return reply.code(400).send({ error: '新密码不能与原密码相同' });
  await q.run(
    'UPDATE users SET password_hash = ?, password_enc = ? WHERE id = ?',
    hashPassword(String(newPassword)),
    await encryptSecret(String(newPassword)),
    user.id,
  );
  // 其他设备上的旧会话全部失效，仅保留当前这一个
  const current = tokenFromCookie(req.headers.cookie);
  await q.run('DELETE FROM sessions WHERE user_id = ? AND token <> ?', user.id, current || '');
  return { ok: true };
});

if (DEMO_MODE) {
  app.get('/api/demo-login', async (req, reply) => {
    const row = await q.get('SELECT * FROM users WHERE username = ?', String(req.query.as || ''));
    if (!row) return reply.code(404).send({ error: 'demo user not found' });
    const { ip, ua } = reqMeta(req);
    const geo = await reqGeo(req, ip);
    const ts = now();
    await q.run(
      'UPDATE users SET last_login_at = ?, last_login_ip = ?, last_login_geo = ?, last_active_at = ? WHERE id = ?',
      ts,
      ip,
      geo,
      ts,
      row.id,
    );
    await markUserActive(row.id, ts, { force: true });
    const { token } = await createSession(row.id, { remember: true, ip, ua, geo });
    reply.setCookie(COOKIE_NAME, token, cookieOptions(true));
    return reply.redirect(String(req.query.next || '/'));
  });
}

/* ------------------------------- 书房 ------------------------------- */

app.get('/api/rooms/current', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const room = await getMembership(user.id);
  if (!room) return { room: null, books: [] };
  const members = await q.all(
    `SELECT u.id, u.username, u.display_name, u.avatar_color FROM room_members m JOIN users u ON u.id = m.user_id
     WHERE m.room_id = ? ORDER BY m.joined_at ASC`,
    room.id,
  );
  const books = await q.all("SELECT * FROM books WHERE room_id = ? AND status = 'active' ORDER BY created_at DESC", room.id);
  return {
    room: {
      id: room.id,
      name: room.name,
      inviteCode: room.invite_code,
      createdAt: room.created_at,
      members: members.map(publicUser),
      onlineUserIds: onlineUserIdsInRoom(room.id),
    },
    books: await Promise.all(books.map((b) => bookJson(b, user.id))),
  };
});

app.get('/api/rooms/preview', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const code = String(req.query?.code || '').trim().toUpperCase();
  if (code.length !== 6) return reply.code(400).send({ error: '请输入 6 位邀请码' });
  const room = await q.get("SELECT * FROM rooms WHERE invite_code = ? AND status = 'active'", code);
  if (!room) return reply.code(404).send({ error: '邀请码无效，请核对后重试' });
  const count = await q.get('SELECT COUNT(*) AS c FROM room_members WHERE room_id = ?', room.id);
  const current = await getMembership(user.id);
  const alreadyMember = await isRoomMember(room.id, user.id);
  return {
    room: { id: room.id, name: room.name, memberCount: count.c, full: count.c >= 2 },
    alreadyMember,
    sameAsCurrent: Boolean(current && current.id === room.id),
  };
});

app.post('/api/rooms/leave', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const room = await getMembership(user.id);
  if (!room) return reply.code(400).send({ error: '你当前不在任何书房中' });
  const remaining = await q.all('SELECT user_id FROM room_members WHERE room_id = ? AND user_id <> ?', room.id, user.id);
  const dissolved = remaining.length === 0;
  const leftBooks = new Set();
  if (dissolved) {
    // 最后一人退出：书房连同书籍文件、进度与标注一起清理
    const books = await q.all('SELECT * FROM books WHERE room_id = ?', room.id);
    await q.tx(async (t) => {
      for (const b of books) {
        await t.run('DELETE FROM annotations WHERE book_id = ?', b.id);
        await t.run('DELETE FROM progress WHERE book_id = ?', b.id);
        await t.run('DELETE FROM books WHERE id = ?', b.id);
        leftBooks.add(b.id);
      }
      await t.run('DELETE FROM room_members WHERE room_id = ?', room.id);
      await t.run('DELETE FROM rooms WHERE id = ?', room.id);
    });
    for (const b of books) {
      await deleteFile('books', b.file_name);
      if (b.cover_file) await deleteFile('covers', b.cover_file);
    }
  } else {
    // 还有对方留在书房：只移除自己的成员身份，书与对方的数据原样保留；
    // 自己此前留下的进度/标注也先保留，将来若重新加入可恢复。
    await q.run('DELETE FROM room_members WHERE room_id = ? AND user_id = ?', room.id, user.id);
  }
  for (const s of io.sockets.sockets.values()) {
    if (s.data?.user?.id !== user.id) continue;
    s.leave(`room:${room.id}`);
    s.data.rooms?.delete(room.id);
    for (const bid of [...(s.data.books || [])]) {
      const b = await q.get('SELECT room_id FROM books WHERE id = ?', bid);
      if (!b || b.room_id === room.id) {
        s.leave(`book:${bid}`);
        s.data.books.delete(bid);
        leftBooks.add(bid);
      }
    }
  }
  for (const bid of leftBooks) {
    try { await broadcastPresence(bid); } catch {}
  }
  if (!dissolved) {
    await broadcastRoomPresence(room.id);
    io.to(`room:${room.id}`).emit('library:changed', { memberLeft: true });
    io.to(`room:${room.id}`).emit('room:changed', { roomId: room.id });
  }
  return { ok: true, dissolved, roomName: room.name };
});

app.post('/api/rooms', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const existing = await getMembership(user.id);
  if (existing) return reply.code(409).send({ error: '你已在一个书房中' });
  const id = newId();
  const name = String(req.body?.name || '').trim().slice(0, 30) || `${user.displayName}的书房`;
  const code = await makeInviteCode();
  await q.tx(async (t) => {
    await t.run('INSERT INTO rooms (id, name, invite_code, created_by, created_at) VALUES (?, ?, ?, ?, ?)', id, name, code, user.id, now());
    await t.run('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)', id, user.id, now());
  });
  for (const sock of io.sockets.sockets.values()) {
    if (sock.data?.user?.id === user.id) await joinRoom(sock, id);
  }
  return { roomId: id, inviteCode: code };
});

app.post('/api/rooms/join', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const code = String(req.body?.code || '').trim().toUpperCase();
  const room = await q.get("SELECT * FROM rooms WHERE invite_code = ? AND status = 'active'", code);
  if (!room) return reply.code(404).send({ error: '邀请码无效' });
  if (await isRoomMember(room.id, user.id)) return { roomId: room.id };
  if (await getMembership(user.id)) return reply.code(409).send({ error: '请先退出当前书房再加入新书房' });
  const count = await q.get('SELECT COUNT(*) AS c FROM room_members WHERE room_id = ?', room.id);
  if (count.c >= 2) return reply.code(409).send({ error: '这个书房已经满员（最多两人）' });
  await q.run('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)', room.id, user.id, now());
  for (const sock of io.sockets.sockets.values()) {
    if (sock.data?.user?.id !== user.id) continue;
    for (const rid of [...(sock.data.rooms || [])]) {
      if (rid !== room.id) await leaveRoom(sock, rid);
    }
    await joinRoom(sock, room.id);
  }
  await broadcastRoomPresence(room.id);
  io.to(`room:${room.id}`).emit('library:changed', { memberJoined: true });
  io.to(`room:${room.id}`).emit('room:changed', { roomId: room.id });
  return { roomId: room.id, roomName: room.name };
});

/* ------------------------------- 书籍 ------------------------------- */

app.post('/api/books', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const room = await getMembership(user.id);
  if (!room) return reply.code(400).send({ error: '请先创建或加入书房' });

  let part;
  try {
    part = await req.file();
  } catch {
    return reply.code(400).send({ error: '上传失败：文件过大或格式不是 multipart' });
  }
  if (!part) return reply.code(400).send({ error: '缺少文件' });
  // busboy 默认按 UTF-8 解码 filename；仅在出现非法替换字符时才尝试 latin1 还原
  const rawName = part.filename || 'book';
  const originalName = rawName.includes('\uFFFD') ? Buffer.from(rawName, 'latin1').toString('utf8') : rawName;
  const ext = path.extname(originalName).toLowerCase();
  const baseName = path.basename(originalName, ext).trim() || '未命名';
  const buffer = await part.toBuffer();
  const fields = part.fields || {};
  const fieldValue = (k) => (fields[k] && !Array.isArray(fields[k]) ? fields[k].value : '');

  const id = newId();
  let format = '';
  let sourceFormat = '';
  let fileBuffer = buffer;
  let title = String(fieldValue('title') || '').trim() || baseName;
  let author = String(fieldValue('author') || '').trim();
  let cover = null;

  if (ext === '.epub') {
    try {
      const meta = await parseEpub(buffer);
      if (meta.title) title = String(fieldValue('title') || '').trim() || meta.title;
      if (meta.author) author = author || meta.author;
      cover = meta.cover;
    } catch (err) {
      return reply.code(400).send({ error: err.message || 'EPUB 解析失败' });
    }
    format = 'epub';
    sourceFormat = 'epub';
  } else if (ext === '.txt') {
    const text = buffer.toString('utf8');
    if (!text.trim()) return reply.code(400).send({ error: 'TXT 文件内容为空' });
    const built = await buildEpubFromText(text, title, author);
    fileBuffer = built.buffer;
    format = 'epub';
    sourceFormat = 'txt';
  } else if (ext === '.pdf') {
    if (buffer.subarray(0, 5).toString() !== '%PDF-') return reply.code(400).send({ error: '不是有效的 PDF 文件' });
    format = 'pdf';
    sourceFormat = 'pdf';
  } else {
    return reply.code(400).send({ error: '仅支持 EPUB、TXT、PDF 三种格式' });
  }

  const fileName = `${id}.${format}`;
  let coverFile = null;
  let coverBuffer = null;
  if (cover && cover.data && cover.data.length < 5 * 1024 * 1024) {
    const safeExt = ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(cover.ext) ? cover.ext : 'jpg';
    coverFile = `${id}.${safeExt}`;
    coverBuffer = cover.data;
  }

  await putFile('books', fileName, fileBuffer);
  if (coverFile && coverBuffer) await putFile('covers', coverFile, coverBuffer);

  try {
    await q.run(
      `INSERT INTO books (id, room_id, title, author, format, source_format, file_name, cover_file, size, uploaded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      room.id,
      title.slice(0, 120),
      author.slice(0, 80),
      format,
      sourceFormat,
      fileName,
      coverFile,
      fileBuffer.length,
      user.id,
      now(),
    );
  } catch (err) {
    await deleteFile('books', fileName);
    if (coverFile) await deleteFile('covers', coverFile);
    throw err;
  }
  const row = await q.get('SELECT * FROM books WHERE id = ?', id);
  io.to(`room:${room.id}`).emit('library:changed', { bookId: id });
  return { book: await bookJson(row, user.id) };
});

app.get('/api/books/:id', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const row = await getBookForUser(req.params.id, user.id);
  if (!row) return reply.code(404).send({ error: '书籍不存在或无权访问' });
  return { book: await bookJson(row, user.id) };
});

app.get('/api/books/:id/file', async (req, reply) => {
  const user = await userFromCookie(req.headers.cookie);
  if (!user) return reply.code(401).send({ error: '未登录' });
  const row = await getBookForUser(req.params.id, user.id);
  if (!row) return reply.code(404).send({ error: '书籍不存在或无权访问' });
  const file = await openFile('books', row.file_name, req.headers.range);
  if (!file) return reply.code(404).send({ error: '文件已丢失' });
  reply.header('Cache-Control', 'private, max-age=3600');
  reply.header('Accept-Ranges', 'bytes');
  if (file.status === 416) {
    reply.header('Content-Range', `bytes */${file.size}`);
    return reply.code(416).send({ error: 'Range Not Satisfiable' });
  }
  reply.header('Content-Type', row.format === 'pdf' ? 'application/pdf' : 'application/epub+zip');
  reply.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(row.title)}.${row.format}`);
  if (file.status === 206) {
    reply.code(206);
    reply.header('Content-Range', file.contentRange);
  }
  if (file.contentLength != null) reply.header('Content-Length', String(file.contentLength));
  return reply.send(file.stream);
});

app.get('/api/books/:id/cover', async (req, reply) => {
  const user = await userFromCookie(req.headers.cookie);
  if (!user) return reply.code(401).send({ error: '未登录' });
  const row = await getBookForUser(req.params.id, user.id);
  if (!row || !row.cover_file) return reply.code(404).send({ error: '没有封面' });
  const file = await openFile('covers', row.cover_file, req.headers.range);
  if (!file) return reply.code(404).send({ error: '封面已丢失' });
  const ext = row.cover_file.split('.').pop();
  const mime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }[ext] || 'image/jpeg';
  reply.header('Content-Type', mime).header('Cache-Control', 'private, max-age=86400').header('Accept-Ranges', 'bytes');
  if (file.status === 416) {
    reply.header('Content-Range', `bytes */${file.size}`);
    return reply.code(416).send({ error: 'Range Not Satisfiable' });
  }
  if (file.status === 206) {
    reply.code(206);
    reply.header('Content-Range', file.contentRange);
  }
  if (file.contentLength != null) reply.header('Content-Length', String(file.contentLength));
  return reply.send(file.stream);
});

app.delete('/api/books/:id', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const row = await getBookForUser(req.params.id, user.id);
  if (!row) return reply.code(404).send({ error: '书籍不存在或无权访问' });
  const roomId = row.room_id;
  await q.tx(async (t) => {
    await t.run('DELETE FROM annotations WHERE book_id = ?', row.id);
    await t.run('DELETE FROM progress WHERE book_id = ?', row.id);
    await t.run('DELETE FROM books WHERE id = ?', row.id);
  });
  await deleteFile('books', row.file_name);
  if (row.cover_file) await deleteFile('covers', row.cover_file);
  io.to(`room:${roomId}`).emit('library:changed', { bookId: row.id, deleted: true });
  return { ok: true };
});

/* ------------------------------- 进度 ------------------------------- */

async function saveProgress(userId, bookId, location, percent) {
  const pct = Math.max(0, Math.min(1, Number(percent) || 0));
  const ts = now();
  // 到达末页（percent=1）即自动记为已读完；已读完之后再回翻不会取消该标记（除非手动取消）
  await q.run(
    `INSERT INTO progress (user_id, book_id, location, percent, updated_at, finished_at, opened_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, book_id) DO UPDATE SET
       location = excluded.location,
       percent = excluded.percent,
       updated_at = excluded.updated_at,
       finished_at = CASE WHEN excluded.percent >= 0.995
                          THEN COALESCE(progress.finished_at, excluded.finished_at)
                          ELSE progress.finished_at END,
       opened_at = COALESCE(progress.opened_at, excluded.opened_at)`,
    userId,
    bookId,
    String(location || '').slice(0, 500),
    pct,
    ts,
    pct >= 0.995 ? ts : null,
    ts,
  );
}

app.post('/api/books/:id/progress', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const row = await getBookForUser(req.params.id, user.id);
  if (!row) return reply.code(404).send({ error: '书籍不存在或无权访问' });
  const { location = '', percent = 0 } = req.body || {};
  await saveProgress(user.id, row.id, location, percent);
  return { ok: true };
});

/** 打开书时静默记录“最近打开”，只用于个人书架排序；不广播、不带动对方 */
app.post('/api/books/:id/opened', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const row = await getBookForUser(req.params.id, user.id);
  if (!row) return reply.code(404).send({ error: '书籍不存在或无权访问' });
  const ts = now();
  await q.run(
    `INSERT INTO progress (user_id, book_id, location, percent, updated_at, opened_at)
     VALUES (?, ?, '', 0, ?, ?)
     ON CONFLICT(user_id, book_id) DO UPDATE SET opened_at = excluded.opened_at`,
    user.id,
    row.id,
    ts,
    ts,
  );
  return { ok: true, openedAt: ts };
});

app.post('/api/books/:id/finished', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const row = await getBookForUser(req.params.id, user.id);
  if (!row) return reply.code(404).send({ error: '书籍不存在或无权访问' });
  const finished = Boolean(req.body?.finished);
  if (finished) {
    const ts = now();
    await q.run(
      `INSERT INTO progress (user_id, book_id, location, percent, updated_at, finished_at, opened_at)
       VALUES (?, ?, '', 0, ?, ?, ?)
       ON CONFLICT(user_id, book_id) DO UPDATE SET finished_at = COALESCE(progress.finished_at, excluded.finished_at)`,
      user.id,
      row.id,
      ts,
      ts,
      ts,
    );
  } else {
    await q.run('UPDATE progress SET finished_at = NULL WHERE user_id = ? AND book_id = ?', user.id, row.id);
  }
  const prog = await q.get('SELECT finished_at FROM progress WHERE user_id = ? AND book_id = ?', user.id, row.id);
  return { ok: true, finishedAt: prog?.finished_at ?? null };
});

/* --------------------------- 划线 / 笔记 / 书签 --------------------------- */

const ANNOTATION_TYPES = new Set(['highlight', 'underline', 'note', 'bookmark']);
const COLORS = new Set(['yellow', 'green', 'blue', 'pink', 'purple']);

function annotationJson(row) {
  return {
    id: row.id,
    bookId: row.book_id,
    userId: row.user_id,
    ownerName: row.owner_name || '',
    type: row.type,
    cfi: row.cfi,
    page: row.page,
    text: row.text,
    note: row.note,
    color: row.color,
    tags: JSON.parse(row.tags || '[]'),
    visibility: row.visibility,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function listAnnotations(bookId, viewerId) {
  const rows = await q.all(
    `SELECT a.*, u.display_name AS owner_name FROM annotations a JOIN users u ON u.id = a.user_id
     WHERE a.book_id = ? AND (a.visibility = 'shared' OR a.user_id = ?)
     ORDER BY a.created_at ASC`,
    bookId,
    viewerId,
  );
  return rows.map(annotationJson);
}

app.get('/api/books/:id/annotations', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const row = await getBookForUser(req.params.id, user.id);
  if (!row) return reply.code(404).send({ error: '书籍不存在或无权访问' });
  return { annotations: await listAnnotations(row.id, user.id) };
});

app.post('/api/books/:id/annotations', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const row = await getBookForUser(req.params.id, user.id);
  if (!row) return reply.code(404).send({ error: '书籍不存在或无权访问' });
  const b = req.body || {};
  const type = ANNOTATION_TYPES.has(b.type) ? b.type : 'highlight';
  const visibility = b.visibility === 'private' ? 'private' : 'shared';
  const tags = Array.isArray(b.tags) ? b.tags.map((t) => String(t).trim().slice(0, 20)).filter(Boolean).slice(0, 10) : [];
  const id = newId();
  const ts = now();
  await q.run(
    `INSERT INTO annotations (id, book_id, user_id, type, cfi, page, text, note, color, tags, visibility, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    row.id,
    user.id,
    type,
    String(b.cfi || '').slice(0, 800),
    b.page == null || b.page === '' ? null : Number(b.page),
    String(b.text || '').slice(0, 2000),
    String(b.note || '').slice(0, 4000),
    COLORS.has(b.color) ? b.color : 'yellow',
    JSON.stringify(tags),
    visibility,
    ts,
    ts,
  );
  const saved = await q.get(
    'SELECT a.*, u.display_name AS owner_name FROM annotations a JOIN users u ON u.id = a.user_id WHERE a.id = ?',
    id,
  );
  io.to(`room:${row.room_id}`).emit('annotations:refresh', { bookId: row.id });
  return { annotation: annotationJson(saved) };
});

app.patch('/api/annotations/:id', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const existing = await q.get('SELECT * FROM annotations WHERE id = ?', req.params.id);
  if (!existing) return reply.code(404).send({ error: '标注不存在' });
  if (existing.user_id !== user.id) return reply.code(403).send({ error: '只能修改自己的标注' });
  const book = await getBookForUser(existing.book_id, user.id);
  if (!book) return reply.code(404).send({ error: '书籍不存在或无权访问' });
  const b = req.body || {};
  const next = {
    note: b.note !== undefined ? String(b.note).slice(0, 4000) : existing.note,
    color: b.color !== undefined && COLORS.has(b.color) ? b.color : existing.color,
    visibility: b.visibility !== undefined ? (b.visibility === 'private' ? 'private' : 'shared') : existing.visibility,
    tags: b.tags !== undefined && Array.isArray(b.tags)
      ? JSON.stringify(b.tags.map((t) => String(t).trim().slice(0, 20)).filter(Boolean).slice(0, 10))
      : existing.tags,
  };
  await q.run(
    'UPDATE annotations SET note = ?, color = ?, visibility = ?, tags = ?, updated_at = ? WHERE id = ?',
    next.note,
    next.color,
    next.visibility,
    next.tags,
    now(),
    existing.id,
  );
  const saved = await q.get(
    'SELECT a.*, u.display_name AS owner_name FROM annotations a JOIN users u ON u.id = a.user_id WHERE a.id = ?',
    existing.id,
  );
  io.to(`room:${book.room_id}`).emit('annotations:refresh', { bookId: existing.book_id });
  return { annotation: annotationJson(saved) };
});

app.delete('/api/annotations/:id', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const existing = await q.get('SELECT * FROM annotations WHERE id = ?', req.params.id);
  if (!existing) return reply.code(404).send({ error: '标注不存在' });
  if (existing.user_id !== user.id) return reply.code(403).send({ error: '只能删除自己的标注' });
  const book = await getBookForUser(existing.book_id, user.id);
  if (!book) return reply.code(404).send({ error: '书籍不存在或无权访问' });
  await q.run('DELETE FROM annotations WHERE id = ?', existing.id);
  io.to(`room:${book.room_id}`).emit('annotations:refresh', { bookId: existing.book_id });
  return { ok: true };
});

// 导出全部笔记为 Markdown（备份用）
app.get('/api/books/:id/export', async (req, reply) => {
  const user = await requireUser(req, reply);
  if (!user) return;
  const row = await getBookForUser(req.params.id, user.id);
  if (!row) return reply.code(404).send({ error: '书籍不存在或无权访问' });
  const list = await listAnnotations(row.id, user.id);
  const lines = [`# 《${row.title}》读书笔记`, '', `导出时间：${new Date().toLocaleString('zh-CN')}`, ''];
  for (const a of list) {
    const kind = { highlight: '划线', underline: '划线', note: '想法', bookmark: '书签' }[a.type] || '标注';
    lines.push(`## [${kind}] ${a.ownerName}${a.visibility === 'private' ? '（私密）' : ''}`);
    if (a.text) lines.push(`> ${a.text.replace(/\n/g, '\n> ')}`);
    if (a.note) lines.push('', a.note);
    if (a.tags.length) lines.push('', `标签：${a.tags.map((t) => `#${t}`).join(' ')}`);
    lines.push('');
  }
  reply
    .header('Content-Type', 'text/markdown; charset=utf-8')
    .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(row.title)}-笔记.md`);
  return reply.send(lines.join('\n'));
});

/* --------------------------- 管理后台（/api/admin + /admin） --------------------------- */

const adminBootstrap = await registerAdmin({ app, getIo: () => io, webDist: WEB_DIST });
if (adminBootstrap?.boot?.generated) {
  console.log('[admin] 请查看启动日志或 data/admin-bootstrap.txt 获取初始密码，并在首次登录后绑定 TOTP。');
}

/* --------------------------- 静态前端与 SPA 回退 --------------------------- */

if (fs.existsSync(WEB_DIST)) {
  await app.register(fastifyStatic, { root: WEB_DIST, prefix: '/', wildcard: false });
}
app.setNotFoundHandler((req, reply) => {
  if (req.url.startsWith('/api/') || req.url.startsWith('/socket.io')) {
    return reply.code(404).send({ error: 'Not Found' });
  }
  const indexFile = path.join(WEB_DIST, 'index.html');
  if (!fs.existsSync(indexFile)) {
    return reply.code(503).type('text/plain; charset=utf-8').send('前端尚未构建，请先执行 npm run build');
  }
  reply.header('Cache-Control', 'no-cache');
  return reply.send(fs.createReadStream(indexFile));
});

/* ------------------------------- 实时同步 ------------------------------- */

const io = new SocketServer(app.server, {
  cors: { origin: true, credentials: true },
  transports: ['websocket', 'polling'],
  // 部署在 Altare 反向代理（HTTPS）之后，放宽心跳与升级超时，避免移动网络下频繁掉线
  pingInterval: 20_000,
  pingTimeout: 25_000,
});

io.use(async (socket, next) => {
  try {
    const user = await userFromCookie(socket.handshake.headers.cookie);
    if (!user) return next(new Error('unauthorized'));
    socket.data.user = user;
    socket.data.books = new Set();
    socket.data.rooms = new Set();
    next();
  } catch (err) {
    next(new Error('auth failed'));
  }
});

async function presenceFor(bookId) {
  const room = io.sockets.adapter.rooms.get(`book:${bookId}`);
  if (!room) return [];
  const seen = new Map();
  for (const sid of room) {
    const s = io.sockets.sockets.get(sid);
    if (!s?.data?.user) continue;
    const u = s.data.user;
    const prog = await q.get('SELECT percent, location, updated_at FROM progress WHERE user_id = ? AND book_id = ?', u.id, bookId);
    seen.set(u.id, {
      userId: u.id,
      displayName: u.displayName,
      percent: prog?.percent ?? null,
      location: prog?.location ?? '',
      updatedAt: prog?.updated_at ?? null,
    });
  }
  return [...seen.values()];
}

async function broadcastPresence(bookId) {
  const users = await presenceFor(bookId);
  io.to(`book:${bookId}`).emit('presence', { bookId, users });
}

/** 书房内当前在线的用户 id（只要有任意一个已连接的 socket 在 room:<id> 里就算在线） */
function onlineUserIdsInRoom(roomId) {
  const seen = new Set();
  const room = io.sockets.adapter.rooms.get(`room:${roomId}`);
  if (!room) return [];
  for (const sid of room) {
    const s = io.sockets.sockets.get(sid);
    const uid = s?.data?.user?.id;
    if (uid) seen.add(uid);
  }
  return [...seen];
}

async function broadcastRoomPresence(roomId) {
  io.to(`room:${roomId}`).emit('room:presence', { roomId, onlineUserIds: onlineUserIdsInRoom(roomId) });
}

/** 把某个 socket 加入书房频道并广播在线状态（重复调用安全） */
async function joinRoom(socket, roomId) {
  if (!roomId) return;
  if (!socket.data.rooms) socket.data.rooms = new Set();
  const key = `room:${roomId}`;
  if (socket.rooms.has(key)) {
    socket.data.rooms.add(roomId);
    return;
  }
  socket.join(key);
  socket.data.rooms.add(roomId);
  await broadcastRoomPresence(roomId);
}

async function leaveRoom(socket, roomId) {
  if (!roomId) return;
  socket.leave(`room:${roomId}`);
  socket.data.rooms?.delete(roomId);
  await broadcastRoomPresence(roomId);
}

io.on('connection', (socket) => {
  const user = socket.data.user;

  // 实时连接上的任何事件（翻页同步、聊天、一起看播放状态等）都视为活跃；markUserActive 内部按 30 秒节流
  markUserActive(user.id).catch(() => {});
  socket.onAny(() => {
    markUserActive(user.id).catch(() => {});
  });

  // 一连上就订阅自己所在的书房，书架 /「我的」页面即可实时看到谁在线
  (async () => {
    try {
      const room = await getMembership(user.id);
      if (room) await joinRoom(socket, room.id);
    } catch (err) {
      console.error('[socket] auto join room', err?.message || err);
    }
  })();

  socket.on('book:join', async ({ bookId } = {}, ack) => {
    try {
      const book = await getBookForUser(String(bookId || ''), user.id);
      if (!book) return ack?.({ ok: false, error: '无权访问' });
      socket.join(`book:${book.id}`);
      socket.data.books.add(book.id);
      // 让本人也订阅书房书库变更
      await joinRoom(socket, book.room_id);
      await broadcastPresence(book.id);
      ack?.({ ok: true, users: await presenceFor(book.id) });
    } catch (err) {
      console.error('[socket] book:join', err?.message || err);
      ack?.({ ok: false, error: '加入失败' });
    }
  });

  socket.on('book:leave', async ({ bookId } = {}) => {
    try {
      const id = String(bookId || '');
      socket.leave(`book:${id}`);
      socket.data.books.delete(id);
      await broadcastPresence(id);
    } catch (err) {
      console.error('[socket] book:leave', err?.message || err);
    }
  });

  socket.on('sync:location', async ({ bookId, location = '', percent = 0, passive = false } = {}) => {
    try {
      const book = await getBookForUser(String(bookId || ''), user.id);
      if (!book) return;
      await saveProgress(user.id, book.id, location, percent);
      // passive=true：跟随对方跳转后的进度回执，只用于刷新对方界面上的进度显示与落库，不触发对方再跳转
      socket.to(`book:${book.id}`).emit('sync:location', {
        bookId: book.id,
        userId: user.id,
        displayName: user.displayName,
        location: String(location || ''),
        percent: Math.max(0, Math.min(1, Number(percent) || 0)),
        passive: !!passive,
        at: now(),
      });
    } catch (err) {
      console.error('[socket] sync:location', err?.message || err);
    }
  });

  socket.on('room:join', async () => {
    try {
      const room = await getMembership(user.id);
      if (!room) return;
      for (const rid of [...(socket.data.rooms || [])]) {
        if (rid !== room.id) await leaveRoom(socket, rid);
      }
      await joinRoom(socket, room.id);
    } catch (err) {
      console.error('[socket] room:join', err?.message || err);
    }
  });

  socket.on('disconnect', async () => {
    try {
      for (const bookId of socket.data.books) await broadcastPresence(bookId);
      for (const rid of [...(socket.data.rooms || [])]) await broadcastRoomPresence(rid);
    } catch (err) {
      console.error('[socket] disconnect', err?.message || err);
    }
  });
});

// 一起看视频：片库代理、观看状态同步、聊天（挂在同一书房房间下）
registerWatch({ app, io, requireUser, getMembership, newId });

app.listen({ port: PORT, host: '0.0.0.0' }).then(() => {
  console.log(`[readtogether] listening on http://localhost:${PORT}  (db=${DB_KIND}, storage=${STORAGE_KIND}, demo=${DEMO_MODE})`);
});
