/**
 * /api/admin/admins/* 与 /api/admin/roles：管理员账号管理（仅超管，全部写操作需二次验证）与内置角色清单。
 * 保护规则：至少保留 1 名启用状态的超级管理员；不能停用自己；重置 MFA 只能由另一名超管操作。
 */
import crypto from 'node:crypto';
import { q } from '../../db.js';
import { hashPassword } from '../../auth.js';
import {
  guard,
  ok,
  fail,
  now,
  audit,
  requireReason,
  randomPassword,
  checkAdminPassword,
  adminPublic,
  revokeAdminSessions,
  countActiveSupers,
  ROLES,
  ROLE_KEYS,
  PERMISSIONS,
  roleLabel,
} from '../core.js';

async function loadAdmin(id) {
  return q.get('SELECT * FROM admin_users WHERE id = ?', id);
}

function adminSnapshot(a) {
  return {
    username: a.username,
    displayName: a.display_name,
    role: a.role,
    roleLabel: roleLabel(a.role),
    status: a.status,
    mfaEnabled: Boolean(Number(a.mfa_enabled)),
  };
}

export function registerAdminRoutes(app) {
  app.get('/api/admin/admins', { preHandler: guard('admin:view') }, async (req, reply) => {
    const t = now();
    const rows = await q.all(
      `SELECT a.id, a.username, a.display_name, a.role, a.status, a.mfa_enabled, a.must_change_password,
         a.created_at, a.last_login_at, a.locked_until,
         (SELECT COUNT(*) FROM admin_sessions s WHERE s.admin_id = a.id AND s.revoked_at IS NULL AND s.expires_at > ?) AS active_sessions
       FROM admin_users a ORDER BY a.created_at ASC`,
      t,
    );
    const admins = rows.map((a) => ({
      id: a.id,
      username: a.username,
      displayName: a.display_name,
      role: a.role,
      roleLabel: roleLabel(a.role),
      status: a.status,
      mfaEnabled: Boolean(Number(a.mfa_enabled)),
      mustChangePassword: Boolean(Number(a.must_change_password)),
      createdAt: Number(a.created_at),
      lastLoginAt: a.last_login_at ? Number(a.last_login_at) : null,
      locked: Number(a.locked_until || 0) > t,
      activeSessions: Number(a.active_sessions || 0),
      isSelf: a.id === req.admin.id,
    }));
    return ok(reply, { admins, roles: ROLE_KEYS.map((k) => ({ key: k, label: ROLES[k].label })) });
  });

  app.get('/api/admin/roles', { preHandler: guard('admin:view') }, async (req, reply) => {
    const permissions = Object.entries(PERMISSIONS).map(([key, v]) => ({ key, label: v.label, group: v.group }));
    const groups = [];
    for (const p of permissions) if (!groups.includes(p.group)) groups.push(p.group);
    return ok(reply, {
      roles: ROLE_KEYS.map((k) => ({
        key: k,
        label: ROLES[k].label,
        description: ROLES[k].description,
        mfaRequired: Boolean(ROLES[k].mfaRequired),
        permissions: ROLES[k].permissions,
      })),
      permissions,
      groups,
    });
  });

  app.post('/api/admin/admins', { preHandler: guard('admin:manage', { stepUp: true }) }, async (req, reply) => {
    const body = req.body || {};
    const username = String(body.username || '').trim().toLowerCase();
    const displayName = String(body.displayName || '').trim();
    const role = String(body.role || '');
    if (!/^[a-z][a-z0-9_.-]{2,19}$/.test(username)) {
      return fail(reply, 400, '账号名需为 3–20 位小写字母、数字、下划线、点或连字符，且以字母开头', 'INVALID_INPUT');
    }
    if (!displayName || Array.from(displayName).length > 20) return fail(reply, 400, '显示名称需为 1–20 个字符', 'INVALID_INPUT');
    if (!ROLE_KEYS.includes(role)) return fail(reply, 400, '角色无效', 'INVALID_INPUT');
    const rr = requireReason(body);
    if (rr.error) return fail(reply, 400, rr.error, 'REASON_REQUIRED');
    if (await q.get('SELECT id FROM admin_users WHERE username = ?', username)) {
      return fail(reply, 409, '该账号名已被使用', 'USERNAME_TAKEN');
    }
    let password = String(body.password || '');
    let tempPassword = '';
    if (password) {
      const weak = checkAdminPassword(password, username);
      if (weak) return fail(reply, 400, weak, 'WEAK_PASSWORD');
    } else {
      tempPassword = randomPassword(14);
      password = tempPassword;
    }
    const id = `adm_${crypto.randomBytes(8).toString('hex')}`;
    const t = now();
    await q.run(
      `INSERT INTO admin_users (id, username, display_name, password_hash, role, status, must_change_password, created_at, password_changed_at)
       VALUES (?, ?, ?, ?, ?, 'active', 1, ?, ?)`,
      id,
      username,
      displayName,
      hashPassword(password),
      role,
      t,
      t,
    );
    await audit(req, {
      module: 'admin',
      action: 'admin.create',
      resourceType: 'admin',
      resourceId: id,
      summary: `新建管理员 ${username}（${roleLabel(role)}）`,
      after: { username, displayName, role, roleLabel: roleLabel(role), status: 'active', tempPasswordGenerated: Boolean(tempPassword) },
      reasonCode: rr.reasonCode,
      reasonText: rr.reason,
      risk: 'high',
    });
    const fresh = await loadAdmin(id);
    return ok(reply, { admin: adminPublic(fresh), tempPassword: tempPassword || undefined });
  });

  app.patch('/api/admin/admins/:id', { preHandler: guard('admin:manage', { stepUp: true }) }, async (req, reply) => {
    const target = await loadAdmin(req.params.id);
    if (!target) return fail(reply, 404, '管理员不存在', 'NOT_FOUND');
    const body = req.body || {};
    const rr = requireReason(body);
    if (rr.error) return fail(reply, 400, rr.error, 'REASON_REQUIRED');
    const nextRole = body.role !== undefined ? String(body.role) : target.role;
    const nextDisplayName = body.displayName !== undefined ? String(body.displayName).trim() : target.display_name;
    if (!ROLE_KEYS.includes(nextRole)) return fail(reply, 400, '角色无效', 'INVALID_INPUT');
    if (!nextDisplayName || Array.from(nextDisplayName).length > 20) {
      return fail(reply, 400, '显示名称需为 1–20 个字符', 'INVALID_INPUT');
    }
    const roleChanged = nextRole !== target.role;
    const nameChanged = nextDisplayName !== target.display_name;
    if (!roleChanged && !nameChanged) return fail(reply, 400, '没有需要修改的内容', 'NO_CHANGES');
    if (roleChanged && target.role === 'super_admin' && target.status === 'active' && nextRole !== 'super_admin') {
      const others = await countActiveSupers(target.id);
      if (others < 1) return fail(reply, 400, '系统必须至少保留一名启用状态的超级管理员，无法降级', 'LAST_SUPER_ADMIN');
    }
    const updates = [];
    const params = [];
    if (roleChanged) {
      updates.push('role = ?');
      params.push(nextRole);
    }
    if (nameChanged) {
      updates.push('display_name = ?');
      params.push(nextDisplayName);
    }
    await q.run(`UPDATE admin_users SET ${updates.join(', ')} WHERE id = ?`, ...params, target.id);
    let revoked = 0;
    if (roleChanged) revoked = await revokeAdminSessions(target.id, target.id === req.admin.id ? req.adminTokenHash : '');
    await audit(req, {
      module: 'admin',
      action: roleChanged ? 'admin.role_change' : 'admin.rename',
      resourceType: 'admin',
      resourceId: target.id,
      summary: roleChanged
        ? `变更管理员 ${target.username} 的角色：${roleLabel(target.role)} → ${roleLabel(nextRole)}`
        : `修改管理员 ${target.username} 的显示名称`,
      before: adminSnapshot(target),
      after: { ...adminSnapshot({ ...target, role: nextRole, display_name: nextDisplayName }), sessionsRevoked: revoked },
      reasonCode: rr.reasonCode,
      reasonText: rr.reason,
      risk: 'high',
    });
    return ok(reply, { admin: adminPublic(await loadAdmin(target.id)), sessionsRevoked: revoked });
  });

  app.post('/api/admin/admins/:id/disable', { preHandler: guard('admin:manage', { stepUp: true }) }, async (req, reply) => {
    const target = await loadAdmin(req.params.id);
    if (!target) return fail(reply, 404, '管理员不存在', 'NOT_FOUND');
    if (target.id === req.admin.id) return fail(reply, 400, '不能停用当前登录的管理员账号', 'SELF_ACTION');
    if (target.status !== 'active') return fail(reply, 409, '该管理员已处于停用状态', 'ALREADY_DISABLED');
    if (target.role === 'super_admin') {
      const others = await countActiveSupers(target.id);
      if (others < 1) return fail(reply, 400, '系统必须至少保留一名启用状态的超级管理员，无法停用', 'LAST_SUPER_ADMIN');
    }
    const rr = requireReason(req.body);
    if (rr.error) return fail(reply, 400, rr.error, 'REASON_REQUIRED');
    await q.run("UPDATE admin_users SET status = 'disabled' WHERE id = ?", target.id);
    const revoked = await revokeAdminSessions(target.id);
    await audit(req, {
      module: 'admin',
      action: 'admin.disable',
      resourceType: 'admin',
      resourceId: target.id,
      summary: `停用管理员 ${target.username}（${roleLabel(target.role)}），并吊销 ${revoked} 个会话`,
      before: adminSnapshot(target),
      after: { ...adminSnapshot(target), status: 'disabled', sessionsRevoked: revoked },
      reasonCode: rr.reasonCode,
      reasonText: rr.reason,
      risk: 'high',
    });
    return ok(reply, { id: target.id, status: 'disabled', sessionsRevoked: revoked });
  });

  app.post('/api/admin/admins/:id/enable', { preHandler: guard('admin:manage', { stepUp: true }) }, async (req, reply) => {
    const target = await loadAdmin(req.params.id);
    if (!target) return fail(reply, 404, '管理员不存在', 'NOT_FOUND');
    if (target.status === 'active') return fail(reply, 409, '该管理员当前处于启用状态', 'ALREADY_ACTIVE');
    const rr = requireReason(req.body, { min: 1 });
    if (rr.error) return fail(reply, 400, rr.error, 'REASON_REQUIRED');
    await q.run("UPDATE admin_users SET status = 'active', failed_attempts = 0, locked_until = 0 WHERE id = ?", target.id);
    await audit(req, {
      module: 'admin',
      action: 'admin.enable',
      resourceType: 'admin',
      resourceId: target.id,
      summary: `启用管理员 ${target.username}（${roleLabel(target.role)}）`,
      before: adminSnapshot(target),
      after: { ...adminSnapshot(target), status: 'active' },
      reasonCode: rr.reasonCode,
      reasonText: rr.reason,
      risk: 'high',
    });
    return ok(reply, { id: target.id, status: 'active' });
  });

  app.post('/api/admin/admins/:id/reset-mfa', { preHandler: guard('admin:manage', { stepUp: true }) }, async (req, reply) => {
    const target = await loadAdmin(req.params.id);
    if (!target) return fail(reply, 404, '管理员不存在', 'NOT_FOUND');
    if (target.id === req.admin.id) {
      return fail(reply, 400, '不能重置自己的 MFA，请由另一名超级管理员操作', 'SELF_ACTION');
    }
    const rr = requireReason(req.body);
    if (rr.error) return fail(reply, 400, rr.error, 'REASON_REQUIRED');
    await q.run("UPDATE admin_users SET mfa_enabled = 0, mfa_secret = '', mfa_recovery = '[]' WHERE id = ?", target.id);
    const revoked = await revokeAdminSessions(target.id);
    await audit(req, {
      module: 'admin',
      action: 'admin.reset_mfa',
      resourceType: 'admin',
      resourceId: target.id,
      summary: `重置管理员 ${target.username} 的 MFA（下次登录需重新绑定，已吊销 ${revoked} 个会话）`,
      before: { mfaEnabled: Boolean(Number(target.mfa_enabled)) },
      after: { mfaEnabled: false, sessionsRevoked: revoked },
      reasonCode: rr.reasonCode,
      reasonText: rr.reason,
      risk: 'high',
    });
    return ok(reply, { id: target.id, mfaEnabled: false, sessionsRevoked: revoked });
  });

  app.post('/api/admin/admins/:id/reset-password', { preHandler: guard('admin:manage', { stepUp: true }) }, async (req, reply) => {
    const target = await loadAdmin(req.params.id);
    if (!target) return fail(reply, 404, '管理员不存在', 'NOT_FOUND');
    if (target.id === req.admin.id) {
      return fail(reply, 400, '修改自己的密码请使用右上角「修改密码」', 'SELF_ACTION');
    }
    const rr = requireReason(req.body);
    if (rr.error) return fail(reply, 400, rr.error, 'REASON_REQUIRED');
    const tempPassword = randomPassword(14);
    await q.run(
      'UPDATE admin_users SET password_hash = ?, must_change_password = 1, password_changed_at = ?, failed_attempts = 0, locked_until = 0 WHERE id = ?',
      hashPassword(tempPassword),
      now(),
      target.id,
    );
    const revoked = await revokeAdminSessions(target.id);
    await audit(req, {
      module: 'admin',
      action: 'admin.reset_password',
      resourceType: 'admin',
      resourceId: target.id,
      summary: `重置管理员 ${target.username} 的登录密码（一次性临时密码，不落日志，吊销 ${revoked} 个会话）`,
      before: { activeSessions: revoked },
      after: { passwordReset: true },
      reasonCode: rr.reasonCode,
      reasonText: rr.reason,
      risk: 'high',
    });
    return ok(reply, { id: target.id, tempPassword, sessionsRevoked: revoked });
  });
}
