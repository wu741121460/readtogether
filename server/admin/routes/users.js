/**
 * /api/admin/users/*：用户检索、详情、禁用/恢复、强制下线、重置密码、管理员备注、会话踢出。
 * 约束：永不返回 password_hash；管理员备注与会话明细仅对授权角色可见。
 */
import { q } from '../../db.js';
import { hashPassword } from '../../auth.js';
import { decryptSecret, encryptSecret } from '../../secretBox.js';
import { lookupGeo } from '../../geo.js';
import {
  guard,
  ok,
  fail,
  now,
  audit,
  can,
  requireReason,
  parsePaging,
  randomPassword,
  sha256Hex,
  clientIp,
  maskIp,
  deviceOf,
  parseJsonColumn,
} from '../core.js';

async function loadUser(id) {
  return q.get('SELECT * FROM users WHERE id = ?', id);
}

async function activeSessionsOf(userId) {
  const rows = await q.all(
    'SELECT token, expires_at, remember, created_at, last_seen_at, ip, user_agent, geo FROM sessions WHERE user_id = ? AND expires_at > ?',
    userId,
    now(),
  );
  // 历史上未记录归属地的会话：查看详情时补查一次并写回（失败不影响返回）
  const missing = [...new Set(rows.filter((r) => r.ip && !r.geo).map((r) => r.ip))];
  const geos = new Map();
  if (missing.length) {
    await Promise.all(
      missing.slice(0, 6).map(async (ip) => {
        try {
          const geo = await lookupGeo(ip);
          if (geo) {
            geos.set(ip, geo);
            await q.run(
              "UPDATE sessions SET geo = ? WHERE user_id = ? AND ip = ? AND (geo = '' OR geo IS NULL)",
              geo,
              userId,
              ip,
            );
          }
        } catch {}
      }),
    );
  }
  return rows.map((s) => ({
    id: sha256Hex(s.token).slice(0, 16),
    device: deviceOf(s.user_agent),
    ipMasked: maskIp(s.ip),
    geo: s.geo || geos.get(s.ip) || '',
    createdAt: s.created_at ? Number(s.created_at) : null,
    lastSeenAt: s.last_seen_at ? Number(s.last_seen_at) : null,
    expiresAt: Number(s.expires_at),
    remember: Number(s.remember ?? 1) !== 0,
  }));
}

function userRowJson(row, room, stats) {
  const lastActive = Math.max(
    Number(row.last_active_at || 0),
    Number(row.last_login_at || 0),
    Number(stats.sessLast || 0),
    Number(stats.progLast || 0),
    Number(stats.annLast || 0),
    Number(stats.msgLast || 0),
  );
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    avatarColor: row.avatar_color || '',
    status: row.status || 'active',
    createdAt: Number(row.created_at),
    lastLoginAt: row.last_login_at ? Number(row.last_login_at) : null,
    lastLoginGeo: row.last_login_geo || '',
    lastLoginIpMasked: row.last_login_ip ? maskIp(row.last_login_ip) : '',
    lastActiveAt: lastActive || null,
    disabledAt: row.disabled_at ? Number(row.disabled_at) : null,
    room: room
      ? {
          id: room.room_id,
          name: room.room_name,
          role: room.created_by === row.id ? 'owner' : 'member',
          status: room.room_status || 'active',
        }
      : null,
    stats: {
      annotations: Number(stats.annCount || 0),
      progress: Number(stats.progCount || 0),
      messages: Number(stats.msgCount || 0),
    },
  };
}

export function registerUserRoutes(app, { getIo } = {}) {
  // 禁用 / 强制下线 / 重置密码 / 踢出会话后，实时断开该用户已建立的 Socket.IO 连接
  function kickUserSockets(userId) {
    try {
      const io = typeof getIo === 'function' ? getIo() : null;
      if (!io?.sockets?.sockets) return 0;
      let closed = 0;
      for (const sock of io.sockets.sockets.values()) {
        if (sock.data?.user?.id !== userId) continue;
        try {
          sock.emit('account:disabled', { error: '账号状态已变更，请重新登录' });
        } catch {}
        try {
          sock.disconnect(true);
        } catch {}
        closed += 1;
      }
      return closed;
    } catch {
      return 0;
    }
  }

  app.get('/api/admin/users', { preHandler: guard('user:list') }, async (req, reply) => {
    const { page, size, offset } = parsePaging(req.query, 20, 50);
    const where = [];
    const params = [];
    const qText = String(req.query.q || '').trim();
    if (qText) {
      const like = `%${qText.toLowerCase()}%`;
      where.push('(LOWER(u.username) LIKE ? OR LOWER(u.display_name) LIKE ? OR LOWER(u.id) LIKE ?)');
      params.push(like, like, like);
    }
    const status = String(req.query.status || 'all');
    if (status === 'active' || status === 'disabled') {
      where.push('u.status = ?');
      params.push(status);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = await q.get(`SELECT COUNT(*) AS c FROM users u ${whereSql}`, ...params);
    const rows = await q.all(
      `SELECT u.*,
         (SELECT COUNT(*) FROM annotations a WHERE a.user_id = u.id) AS ann_count,
         (SELECT COUNT(*) FROM progress p WHERE p.user_id = u.id) AS prog_count,
         (SELECT COUNT(*) FROM watch_messages w WHERE w.user_id = u.id) AS msg_count,
         (SELECT MAX(COALESCE(s.last_seen_at, s.created_at)) FROM sessions s WHERE s.user_id = u.id) AS sess_last,
         (SELECT MAX(p.updated_at) FROM progress p WHERE p.user_id = u.id) AS prog_last,
         (SELECT MAX(a.updated_at) FROM annotations a WHERE a.user_id = u.id) AS ann_last,
         (SELECT MAX(w.created_at) FROM watch_messages w WHERE w.user_id = u.id) AS msg_last
       FROM users u ${whereSql}
       ORDER BY u.created_at DESC LIMIT ? OFFSET ?`,
      ...params,
      size,
      offset,
    );
    const ids = rows.map((r) => r.id);
    const roomsByUser = new Map();
    if (ids.length) {
      const marks = ids.map(() => '?').join(',');
      const roomRows = await q.all(
        `SELECT m.user_id, r.id AS room_id, r.name AS room_name, r.created_by, r.status AS room_status
         FROM room_members m JOIN rooms r ON r.id = m.room_id
         WHERE m.user_id IN (${marks}) ORDER BY m.joined_at ASC`,
        ...ids,
      );
      for (const r of roomRows) if (!roomsByUser.has(r.user_id)) roomsByUser.set(r.user_id, r);
    }
    const users = rows.map((r) =>
      userRowJson(r, roomsByUser.get(r.id), {
        annCount: r.ann_count,
        progCount: r.prog_count,
        msgCount: r.msg_count,
        sessLast: r.sess_last,
        progLast: r.prog_last,
        annLast: r.ann_last,
        msgLast: r.msg_last,
      }),
    );
    const counts = await q.all('SELECT status, COUNT(*) AS c FROM users GROUP BY status');
    const byStatus = { active: 0, disabled: 0 };
    for (const c of counts) byStatus[c.status || 'active'] = Number(c.c);
    return ok(reply, {
      users,
      total: Number(totalRow?.c || 0),
      page,
      pageSize: size,
      counts: byStatus,
    });
  });

  app.get('/api/admin/users/:id', { preHandler: guard('user:view') }, async (req, reply) => {
    const row = await loadUser(req.params.id);
    if (!row) return fail(reply, 404, '用户不存在', 'NOT_FOUND');
    const room = await q.get(
      `SELECT r.id AS room_id, r.name AS room_name, r.created_by, r.status AS room_status, m.joined_at
       FROM room_members m JOIN rooms r ON r.id = m.room_id
       WHERE m.user_id = ? ORDER BY m.joined_at DESC LIMIT 1`,
      row.id,
    );
    const stats = await q.get(
      `SELECT
         (SELECT COUNT(*) FROM annotations WHERE user_id = ?) AS ann_count,
         (SELECT COUNT(*) FROM progress WHERE user_id = ?) AS prog_count,
         (SELECT COUNT(*) FROM progress WHERE user_id = ? AND finished_at IS NOT NULL) AS finished_count,
         (SELECT COUNT(*) FROM watch_messages WHERE user_id = ?) AS msg_count,
         (SELECT MAX(updated_at) FROM progress WHERE user_id = ?) AS prog_last,
         (SELECT MAX(updated_at) FROM annotations WHERE user_id = ?) AS ann_last,
         (SELECT MAX(COALESCE(last_seen_at, created_at)) FROM sessions WHERE user_id = ?) AS sess_last,
         (SELECT MAX(created_at) FROM watch_messages WHERE user_id = ?) AS msg_last`,
      row.id,
      row.id,
      row.id,
      row.id,
      row.id,
      row.id,
      row.id,
      row.id,
    );
    const user = userRowJson(row, room, stats);
    user.joinedRoomAt = room?.joined_at ? Number(room.joined_at) : null;
    user.stats.finished = Number(stats.finished_count || 0);
    user.passwordAvailable = Boolean(row.password_enc);

    const canNotes = can(req.admin.role, 'user:notes');
    const canSessions = can(req.admin.role, 'user:logout');
    const canSeeAudit = canNotes || can(req.admin.role, 'audit:view');
    let sessions = null;
    if (canSessions) sessions = row.status && row.status !== 'active' ? [] : await activeSessionsOf(row.id);
    // 老账号未记录 last_login_geo 时，用最近有效会话的地点兜底展示
    if (!user.lastLoginGeo && sessions && sessions.length) {
      user.lastLoginGeo = sessions.find((s) => s.geo)?.geo || '';
    }
    let notes = null;
    if (canNotes) {
      notes = {
        note: row.admin_note || '',
        tags: parseJsonColumn(row.admin_tags, []) || [],
        updatedAt: row.disabled_at ? null : null,
      };
    }
    let recentAudits = [];
    if (canSeeAudit) {
      const rows = await q.all(
        "SELECT * FROM admin_audit_logs WHERE resource_type = 'user' AND resource_id = ? ORDER BY created_at DESC LIMIT 6",
        row.id,
      );
      recentAudits = rows.map((a) => ({
        id: a.id,
        createdAt: Number(a.created_at),
        adminName: a.admin_name,
        action: a.action,
        summary: a.summary,
        result: a.result,
        riskLevel: a.risk_level,
      }));
    }
    return ok(reply, { user, sessions, notes, recentAudits });
  });

  /* ------------------------------ 查看用户登录密码 ------------------------------ */

  app.post(
    '/api/admin/users/:id/reveal-password',
    { preHandler: guard('user:view_password', { stepUp: true }) },
    async (req, reply) => {
      const row = await loadUser(req.params.id);
      if (!row) return fail(reply, 404, '用户不存在', 'NOT_FOUND');
      if (!row.password_enc) {
        return fail(
          reply,
          409,
          '该账号暂无可查看的密码（创建于该功能上线前且尚未重新登录或重置密码）。用户下次登录或管理员重置密码后即可查看。',
          'PASSWORD_UNAVAILABLE',
        );
      }
      const password = await decryptSecret(row.password_enc);
      if (password === null) {
        return fail(
          reply,
          409,
          '密码密文无法解密（加密密钥可能已更换），请重置密码后再查看。',
          'PASSWORD_UNAVAILABLE',
        );
      }
      await audit(req, {
        module: 'user',
        action: 'user.password_view',
        resourceType: 'user',
        resourceId: row.id,
        summary: `查看用户 ${row.username}（${row.display_name}）的登录密码`,
        after: { passwordViewed: true },
        risk: 'high',
      });
      return ok(reply, { id: row.id, password });
    },
  );

  /* ------------------------------ 禁用 / 恢复 ------------------------------ */

  app.post('/api/admin/users/:id/disable', { preHandler: guard('user:disable') }, async (req, reply) => {
    const row = await loadUser(req.params.id);
    if (!row) return fail(reply, 404, '用户不存在', 'NOT_FOUND');
    if (row.status === 'disabled') return fail(reply, 409, '该用户已处于禁用状态', 'ALREADY_DISABLED');
    const r = requireReason(req.body);
    if (r.error) return fail(reply, 400, r.error, 'REASON_REQUIRED');
    const t = now();
    await q.run(
      "UPDATE users SET status = 'disabled', disabled_at = ?, disabled_reason = ?, disabled_by = ? WHERE id = ?",
      t,
      r.reason.slice(0, 200),
      `${req.admin.username}（${req.admin.display_name}）`,
      row.id,
    );
    // 不立即删除会话记录：保留映射才能让旧会话访问时收到 ACCOUNT_DISABLED（而非模糊的 SESSION_EXPIRED）；
    // 这些会话已被 readSession 的状态校验拦截，恢复账号时统一清理，避免旧会话复活。
    const cnt = await q.get('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?', row.id);
    const revoked = Number(cnt?.c || 0);
    const closed = kickUserSockets(row.id);
    await audit(req, {
      module: 'user',
      action: 'user.disable',
      resourceType: 'user',
      resourceId: row.id,
      summary: `禁用用户 ${row.username}（${row.display_name}），并失效 ${revoked} 个登录会话`,
      before: { status: row.status || 'active' },
      after: { status: 'disabled', disabledReason: r.reason.slice(0, 200), sessionsRevoked: revoked, socketsClosed: closed },
      reasonCode: r.reasonCode,
      reasonText: r.reason,
      risk: 'high',
    });
    return ok(reply, { id: row.id, status: 'disabled', sessionsRevoked: revoked, socketsClosed: closed });
  });

  app.post('/api/admin/users/:id/enable', { preHandler: guard('user:disable') }, async (req, reply) => {
    const row = await loadUser(req.params.id);
    if (!row) return fail(reply, 404, '用户不存在', 'NOT_FOUND');
    if (row.status === 'active') return fail(reply, 409, '该用户当前状态正常', 'ALREADY_ACTIVE');
    const r = requireReason(req.body, { min: 1 });
    if (r.error) return fail(reply, 400, r.error, 'REASON_REQUIRED');
    // 清理禁用期间保留的旧会话，确保恢复后必须重新登录（旧 cookie 不会复活）
    const cleared = await q.run('DELETE FROM sessions WHERE user_id = ?', row.id);
    await q.run(
      "UPDATE users SET status = 'active', disabled_at = NULL, disabled_reason = '', disabled_by = '' WHERE id = ?",
      row.id,
    );
    await audit(req, {
      module: 'user',
      action: 'user.enable',
      resourceType: 'user',
      resourceId: row.id,
      summary: `恢复用户 ${row.username}（${row.display_name}）为正常状态（清理旧会话 ${cleared.changes || 0} 个）`,
      before: { status: row.status || 'disabled', disabledReason: row.disabled_reason || '' },
      after: { status: 'active', sessionsCleared: cleared.changes || 0 },
      reasonCode: r.reasonCode,
      reasonText: r.reason,
      risk: 'medium',
    });
    return ok(reply, { id: row.id, status: 'active', sessionsCleared: cleared.changes || 0 });
  });

  /* ------------------------------ 强制下线 ------------------------------ */

  app.post('/api/admin/users/:id/logout-all', { preHandler: guard('user:logout') }, async (req, reply) => {
    const row = await loadUser(req.params.id);
    if (!row) return fail(reply, 404, '用户不存在', 'NOT_FOUND');
    const r = requireReason(req.body, { min: 1 });
    if (r.error) return fail(reply, 400, r.error, 'REASON_REQUIRED');
    const del = await q.run('DELETE FROM sessions WHERE user_id = ?', row.id);
    const closed = kickUserSockets(row.id);
    await audit(req, {
      module: 'user',
      action: 'user.logout_all',
      resourceType: 'user',
      resourceId: row.id,
      summary: `强制下线用户 ${row.username}（${row.display_name}），失效 ${del.changes || 0} 个会话`,
      before: { activeSessions: del.changes || 0 },
      after: { sessionsRevoked: del.changes || 0 },
      reasonCode: r.reasonCode,
      reasonText: r.reason,
      risk: 'medium',
    });
    return ok(reply, { id: row.id, sessionsRevoked: del.changes || 0 });
  });

  app.post('/api/admin/users/:id/sessions/:sid/revoke', { preHandler: guard('user:logout') }, async (req, reply) => {
    const row = await loadUser(req.params.id);
    if (!row) return fail(reply, 404, '用户不存在', 'NOT_FOUND');
    const r = requireReason(req.body, { min: 1 });
    if (r.error) return fail(reply, 400, r.error, 'REASON_REQUIRED');
    const sid = String(req.params.sid || '');
    const sessions = await q.all('SELECT token, user_agent FROM sessions WHERE user_id = ?', row.id);
    const hit = sessions.find((s) => sha256Hex(s.token).slice(0, 16) === sid);
    if (!hit) return fail(reply, 404, '会话不存在或已失效', 'NOT_FOUND');
    await q.run('DELETE FROM sessions WHERE token = ?', hit.token);
    kickUserSockets(row.id);
    await audit(req, {
      module: 'user',
      action: 'user.session_revoke',
      resourceType: 'user',
      resourceId: row.id,
      summary: `踢出用户 ${row.username} 的会话（${deviceOf(hit.user_agent)}）`,
      before: { device: deviceOf(hit.user_agent), sessionId: sid },
      after: { revoked: true },
      reasonCode: r.reasonCode,
      reasonText: r.reason,
      risk: 'medium',
    });
    return ok(reply, { revoked: true });
  });

  /* ------------------------------ 重置密码 ------------------------------ */

  app.post('/api/admin/users/:id/reset-password', { preHandler: guard('user:reset_password') }, async (req, reply) => {
    const row = await loadUser(req.params.id);
    if (!row) return fail(reply, 404, '用户不存在', 'NOT_FOUND');
    const r = requireReason(req.body);
    if (r.error) return fail(reply, 400, r.error, 'REASON_REQUIRED');
    const tempPassword = randomPassword(12);
    await q.run(
      'UPDATE users SET password_hash = ?, password_enc = ? WHERE id = ?',
      hashPassword(tempPassword),
      await encryptSecret(tempPassword),
      row.id,
    );
    const del = await q.run('DELETE FROM sessions WHERE user_id = ?', row.id);
    kickUserSockets(row.id);
    await audit(req, {
      module: 'user',
      action: 'user.reset_password',
      resourceType: 'user',
      resourceId: row.id,
      summary: `重置用户 ${row.username}（${row.display_name}）的登录密码（一次性临时密码，不落日志）`,
      before: { sessionsRevoked: del.changes || 0 },
      after: { passwordReset: true },
      reasonCode: r.reasonCode,
      reasonText: r.reason,
      risk: 'high',
    });
    return ok(reply, {
      id: row.id,
      tempPassword,
      sessionsRevoked: del.changes || 0,
      notice: '临时密码仅本次显示，请通过安全渠道告知用户，并提醒登录后尽快修改。',
    });
  });

  /* ------------------------------ 管理员备注 ------------------------------ */

  app.patch('/api/admin/users/:id/notes', { preHandler: guard('user:notes') }, async (req, reply) => {
    const row = await loadUser(req.params.id);
    if (!row) return fail(reply, 404, '用户不存在', 'NOT_FOUND');
    const note = String(req.body?.note ?? '').trim();
    if (note.length > 500) return fail(reply, 400, '备注不能超过 500 字', 'INVALID_INPUT');
    const rawTags = Array.isArray(req.body?.tags) ? req.body.tags : [];
    if (rawTags.length > 8) return fail(reply, 400, '标签最多 8 个', 'INVALID_INPUT');
    const tags = [];
    for (const t of rawTags) {
      const s = String(t || '').trim().slice(0, 12);
      if (s && !tags.includes(s)) tags.push(s);
    }
    const beforeNote = row.admin_note || '';
    const beforeTags = parseJsonColumn(row.admin_tags, []) || [];
    if (beforeNote === note && JSON.stringify(beforeTags) === JSON.stringify(tags)) {
      return ok(reply, { note, tags, unchanged: true });
    }
    await q.run('UPDATE users SET admin_note = ?, admin_tags = ? WHERE id = ?', note, JSON.stringify(tags), row.id);
    await audit(req, {
      module: 'user',
      action: 'user.notes_update',
      resourceType: 'user',
      resourceId: row.id,
      summary: `更新用户 ${row.username} 的管理员备注 / 标签`,
      before: { note: beforeNote, tags: beforeTags },
      after: { note, tags },
      risk: 'low',
    });
    return ok(reply, { note, tags });
  });

  void clientIp;
}
