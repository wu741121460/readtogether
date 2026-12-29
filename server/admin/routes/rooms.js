/**
 * /api/admin/rooms/*：书房检索、详情、改名、重置邀请码、解散（软删除，可恢复）。
 */
import crypto from 'node:crypto';
import { q } from '../../db.js';
import { guard, ok, fail, now, audit, requireReason, parsePaging } from '../core.js';

async function makeInviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 30; attempt++) {
    const bytes = crypto.randomBytes(6);
    let code = '';
    for (let i = 0; i < 6; i++) code += alphabet[bytes[i] % alphabet.length];
    if (!(await q.get('SELECT 1 AS x FROM rooms WHERE invite_code = ?', code))) return code;
  }
  throw new Error('邀请码生成失败');
}

async function loadRoom(id) {
  return q.get(
    `SELECT r.*, u.username AS creator_username, u.display_name AS creator_name
     FROM rooms r LEFT JOIN users u ON u.id = r.created_by WHERE r.id = ?`,
    id,
  );
}

function roomSnapshot(r) {
  return {
    name: r.name,
    inviteCode: r.invite_code,
    status: r.status || 'active',
    dissolvedAt: r.dissolved_at ? Number(r.dissolved_at) : null,
  };
}

export function registerRoomRoutes(app, { getIo } = {}) {
  const ioRef = () => {
    try {
      return typeof getIo === 'function' ? getIo() : null;
    } catch {
      return null;
    }
  };

  app.get('/api/admin/rooms', { preHandler: guard('room:list') }, async (req, reply) => {
    const { page, size, offset } = parsePaging(req.query, 20, 50);
    const where = [];
    const params = [];
    const status = String(req.query.status || 'all');
    if (status === 'active' || status === 'dissolved') {
      where.push('r.status = ?');
      params.push(status);
    }
    const qText = String(req.query.q || '').trim();
    if (qText) {
      const like = `%${qText.toLowerCase()}%`;
      where.push(
        '(LOWER(r.name) LIKE ? OR LOWER(r.invite_code) LIKE ? OR LOWER(COALESCE(c.username, \'\')) LIKE ? OR LOWER(COALESCE(c.display_name, \'\')) LIKE ?)',
      );
      params.push(like, like, like, like);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = await q.get(
      `SELECT COUNT(*) AS c FROM rooms r LEFT JOIN users c ON c.id = r.created_by ${whereSql}`,
      ...params,
    );
    const rows = await q.all(
      `SELECT r.*, c.username AS creator_username, c.display_name AS creator_name,
         (SELECT COUNT(*) FROM room_members m WHERE m.room_id = r.id) AS member_count,
         (SELECT COUNT(*) FROM books b WHERE b.room_id = r.id AND b.status = 'active') AS book_count,
         COALESCE(
           (SELECT MAX(ws.updated_at) FROM watch_state ws WHERE ws.room_id = r.id),
           (SELECT MAX(p.updated_at) FROM progress p JOIN room_members m ON m.user_id = p.user_id WHERE m.room_id = r.id),
           r.created_at
         ) AS last_active_at
       FROM rooms r LEFT JOIN users c ON c.id = r.created_by ${whereSql}
       ORDER BY last_active_at DESC, r.created_at DESC LIMIT ? OFFSET ?`,
      ...params,
      size,
      offset,
    );
    const rooms = rows.map((r) => ({
      id: r.id,
      name: r.name,
      inviteCode: r.invite_code,
      status: r.status || 'active',
      createdAt: Number(r.created_at),
      dissolvedAt: r.dissolved_at ? Number(r.dissolved_at) : null,
      dissolvedReason: r.dissolved_reason || '',
      creator: r.created_by
        ? { id: r.created_by, username: r.creator_username || '', displayName: r.creator_name || '' }
        : null,
      memberCount: Number(r.member_count || 0),
      bookCount: Number(r.book_count || 0),
      lastActiveAt: Number(r.last_active_at || r.created_at),
    }));
    const countsRows = await q.all('SELECT status, COUNT(*) AS c FROM rooms GROUP BY status');
    const counts = { active: 0, dissolved: 0 };
    for (const c of countsRows) counts[c.status || 'active'] = Number(c.c);
    return ok(reply, { rooms, total: Number(totalRow?.c || 0), page, pageSize: size, counts });
  });

  app.get('/api/admin/rooms/:id', { preHandler: guard('room:view') }, async (req, reply) => {
    const r = await loadRoom(req.params.id);
    if (!r) return fail(reply, 404, '书房不存在', 'NOT_FOUND');
    const members = await q.all(
      `SELECT m.user_id, m.joined_at, u.username, u.display_name, u.avatar_color, u.status AS user_status,
         u.last_active_at AS active_last,
         (SELECT MAX(COALESCE(s.last_seen_at, s.created_at)) FROM sessions s WHERE s.user_id = m.user_id) AS sess_last,
         (SELECT MAX(p.updated_at) FROM progress p WHERE p.user_id = m.user_id) AS prog_last,
         (SELECT MAX(w.created_at) FROM watch_messages w WHERE w.user_id = m.user_id) AS msg_last
       FROM room_members m JOIN users u ON u.id = m.user_id
       WHERE m.room_id = ? ORDER BY m.joined_at ASC`,
      r.id,
    );
    const books = await q.all(
      `SELECT b.id, b.title, b.author, b.format, b.source_format, b.size, b.status, b.created_at,
         u.username AS uploader_username, u.display_name AS uploader_name
       FROM books b LEFT JOIN users u ON u.id = b.uploaded_by
       WHERE b.room_id = ? ORDER BY b.created_at DESC LIMIT 100`,
      r.id,
    );
    const ws = await q.get('SELECT data, updated_at FROM watch_state WHERE room_id = ?', r.id);
    let watchState = null;
    if (ws) {
      let data = {};
      try {
        data = JSON.parse(ws.data) || {};
      } catch {}
      watchState = {
        updatedAt: Number(ws.updated_at),
        title: String(data.title || data.workTitle || data.work?.title || ''),
        episodeToken: String(data.episodeToken || ''),
        lineLabel: String(data.lineLabel || ''),
        playing: Boolean(data.playing),
      };
    }
    const msg = await q.get('SELECT COUNT(*) AS c FROM watch_messages WHERE room_id = ?', r.id);
    const audits = await q.all(
      "SELECT * FROM admin_audit_logs WHERE resource_type = 'room' AND resource_id = ? ORDER BY created_at DESC LIMIT 6",
      r.id,
    );
    return ok(reply, {
      room: {
        id: r.id,
        name: r.name,
        inviteCode: r.invite_code,
        status: r.status || 'active',
        createdAt: Number(r.created_at),
        createdBy: r.created_by,
        dissolvedAt: r.dissolved_at ? Number(r.dissolved_at) : null,
        dissolvedReason: r.dissolved_reason || '',
        memberCount: members.length,
        bookCount: books.filter((b) => b.status === 'active').length,
      },
      members: members.map((m) => ({
        id: m.user_id,
        username: m.username,
        displayName: m.display_name,
        avatarColor: m.avatar_color || '',
        role: r.created_by === m.user_id ? 'owner' : 'member',
        joinedAt: Number(m.joined_at),
        userStatus: m.user_status || 'active',
        lastActiveAt:
          Math.max(
            Number(m.active_last || 0),
            Number(m.sess_last || 0),
            Number(m.prog_last || 0),
            Number(m.msg_last || 0),
            Number(m.joined_at),
          ) || null,
      })),
      books: books.map((b) => ({
        id: b.id,
        title: b.title,
        author: b.author,
        format: b.format,
        sourceFormat: b.source_format,
        size: Number(b.size || 0),
        status: b.status || 'active',
        createdAt: Number(b.created_at),
        uploader: b.uploader_username ? { username: b.uploader_username, displayName: b.uploader_name } : null,
      })),
      watchState,
      messageCount: Number(msg?.c || 0),
      recentAudits: audits.map((a) => ({
        id: a.id,
        createdAt: Number(a.created_at),
        adminName: a.admin_name,
        action: a.action,
        summary: a.summary,
        result: a.result,
        riskLevel: a.risk_level,
      })),
    });
  });

  app.patch('/api/admin/rooms/:id', { preHandler: guard('room:update') }, async (req, reply) => {
    const r = await loadRoom(req.params.id);
    if (!r) return fail(reply, 404, '书房不存在', 'NOT_FOUND');
    const name = String(req.body?.name ?? '').trim();
    if (name.length < 1 || Array.from(name).length > 24) return fail(reply, 400, '书房名需为 1–24 个字符', 'INVALID_INPUT');
    if (name === r.name) return ok(reply, { id: r.id, name, unchanged: true });
    await q.run('UPDATE rooms SET name = ? WHERE id = ?', name, r.id);
    await audit(req, {
      module: 'room',
      action: 'room.rename',
      resourceType: 'room',
      resourceId: r.id,
      summary: `修改书房名：${r.name} → ${name}`,
      before: { name: r.name },
      after: { name },
      reasonText: String(req.body?.reason || '运营纠错').slice(0, 200),
      risk: 'medium',
    });
    ioRef()?.to(`room:${r.id}`).emit?.('room:changed', { roomId: r.id });
    return ok(reply, { id: r.id, name });
  });

  app.post('/api/admin/rooms/:id/reset-invite', { preHandler: guard('room:reset_invite') }, async (req, reply) => {
    const r = await loadRoom(req.params.id);
    if (!r) return fail(reply, 404, '书房不存在', 'NOT_FOUND');
    if (r.status !== 'active') return fail(reply, 409, '已解散的书房不能重置邀请码，请先恢复', 'ROOM_DISSOLVED');
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 1) return fail(reply, 400, '请填写操作原因', 'REASON_REQUIRED');
    const code = await makeInviteCode();
    await q.run('UPDATE rooms SET invite_code = ? WHERE id = ?', code, r.id);
    await audit(req, {
      module: 'room',
      action: 'room.reset_invite',
      resourceType: 'room',
      resourceId: r.id,
      summary: `重置书房「${r.name}」的邀请码（旧码立即失效）`,
      before: { inviteCode: r.invite_code },
      after: { inviteCode: code },
      reasonText: reason.slice(0, 200),
      risk: 'medium',
    });
    return ok(reply, { id: r.id, inviteCode: code });
  });

  app.post('/api/admin/rooms/:id/dissolve', { preHandler: guard('room:dissolve', { stepUp: true }) }, async (req, reply) => {
    const r = await loadRoom(req.params.id);
    if (!r) return fail(reply, 404, '书房不存在', 'NOT_FOUND');
    if (r.status === 'dissolved') return fail(reply, 409, '该书房已解散', 'ALREADY_DISSOLVED');
    const rr = requireReason(req.body);
    if (rr.error) return fail(reply, 400, rr.error, 'REASON_REQUIRED');
    const confirm = String(req.body?.confirmName || '').trim();
    if (confirm !== r.name) {
      return fail(reply, 400, `请输入完整书房名「${r.name}」以确认解散`, 'CONFIRM_MISMATCH');
    }
    const members = await q.get('SELECT COUNT(*) AS c FROM room_members WHERE room_id = ?', r.id);
    const books = await q.get('SELECT COUNT(*) AS c FROM books WHERE room_id = ?', r.id);
    const t = now();
    await q.run(
      "UPDATE rooms SET status = 'dissolved', dissolved_at = ?, dissolved_by = ?, dissolved_reason = ? WHERE id = ?",
      t,
      `${req.admin.username}（${req.admin.display_name}）`,
      rr.reason.slice(0, 200),
      r.id,
    );
    await audit(req, {
      module: 'room',
      action: 'room.dissolve',
      resourceType: 'room',
      resourceId: r.id,
      summary: `解散书房「${r.name}」（成员 ${members.c} 人、书籍 ${books.c} 本，数据保留可恢复）`,
      before: { name: r.name, status: 'active', inviteCode: r.invite_code, memberCount: Number(members.c || 0), bookCount: Number(books.c || 0) },
      after: { status: 'dissolved', dissolvedAt: t },
      reasonCode: rr.reasonCode,
      reasonText: rr.reason,
      risk: 'high',
    });
    try {
      ioRef()?.to(`room:${r.id}`).emit?.('room:changed', { roomId: r.id, dissolved: true });
    } catch {}
    return ok(reply, { id: r.id, status: 'dissolved' });
  });

  app.post('/api/admin/rooms/:id/restore', { preHandler: guard('room:restore') }, async (req, reply) => {
    const r = await loadRoom(req.params.id);
    if (!r) return fail(reply, 404, '书房不存在', 'NOT_FOUND');
    if (r.status !== 'dissolved') return fail(reply, 409, '该书房当前处于正常状态', 'NOT_DISSOLVED');
    const rr = requireReason(req.body, { min: 1 });
    if (rr.error) return fail(reply, 400, rr.error, 'REASON_REQUIRED');
    await q.run(
      "UPDATE rooms SET status = 'active', dissolved_at = NULL, dissolved_by = '', dissolved_reason = '' WHERE id = ?",
      r.id,
    );
    await audit(req, {
      module: 'room',
      action: 'room.restore',
      resourceType: 'room',
      resourceId: r.id,
      summary: `恢复已解散的书房「${r.name}」`,
      before: roomSnapshot(r),
      after: { name: r.name, inviteCode: r.invite_code, status: 'active', dissolvedAt: null },
      reasonCode: rr.reasonCode,
      reasonText: rr.reason,
      risk: 'medium',
    });
    return ok(reply, { id: r.id, status: 'active' });
  });
}
