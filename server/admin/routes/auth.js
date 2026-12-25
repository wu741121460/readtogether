/**
 * /api/admin/auth/*：登录（密码 → MFA / 首次绑定 TOTP）、二次验证、退出、修改密码。
 */
import { q } from '../../db.js';
import { hashPassword } from '../../auth.js';
import {
  ADMIN_COOKIE,
  ok,
  fail,
  now,
  audit,
  guard,
  clientIp,
  issueAdminSession,
  logAdminLogin,
  verifyAdminPassword,
  adminCookieOptions,
  adminPublic,
  loginChallenges,
  createChallenge,
  ipLoginBlocked,
  recordIpLoginFail,
  clearIpLoginFails,
  stepUpLockedFor,
  recordStepUpFail,
  clearStepUpFails,
  checkAdminPassword,
  LOCK_MAX,
  LOCK_MS,
  STEPUP_MS,
  ROLES,
} from '../core.js';
import {
  verifyTotp,
  generateTotpSecret,
  generateRecoveryCodes,
  hashRecovery,
  otpauthUrl,
} from '../totp.js';

export function registerAuthRoutes(app) {
  async function completeLogin(admin, req, reply, { mfaUsed = false, reason = '登录成功' } = {}) {
    const t = now();
    await q.run(
      'UPDATE admin_users SET failed_attempts = 0, locked_until = 0, last_login_at = ? WHERE id = ?',
      t,
      admin.id,
    );
    await issueAdminSession(admin, req, reply);
    clearIpLoginFails(clientIp(req));
    await logAdminLogin({
      req,
      username: admin.username,
      adminId: admin.id,
      success: true,
      reason,
      mfaUsed,
    });
    return q.get('SELECT * FROM admin_users WHERE id = ?', admin.id);
  }

  /* ------------------------------ 登录第一步：账号密码 ------------------------------ */

  app.post('/api/admin/auth/login', async (req, reply) => {
    const ip = clientIp(req);
    if (ipLoginBlocked(ip)) {
      await logAdminLogin({ req, username: String(req.body?.username || '').slice(0, 40), success: false, reason: 'IP 尝试过于频繁' });
      return fail(reply, 429, '尝试过于频繁，请 10 分钟后再试', 'RATE_LIMITED');
    }
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!username || !password) return fail(reply, 400, '请输入账号和密码', 'INVALID_INPUT');
    if (username.length > 40 || password.length > 128) return fail(reply, 400, '输入无效', 'INVALID_INPUT');

    const admin = await q.get('SELECT * FROM admin_users WHERE username = ?', username);
    const generic = '账号或密码错误';
    if (!admin) {
      recordIpLoginFail(ip);
      await logAdminLogin({ req, username, success: false, reason: '账号不存在' });
      return fail(reply, 401, generic, 'BAD_CREDENTIALS');
    }
    if (admin.status !== 'active') {
      await logAdminLogin({ req, username, adminId: admin.id, success: false, reason: '账号已停用' });
      return fail(reply, 403, '账号已停用，请联系超级管理员', 'ADMIN_DISABLED');
    }
    const lockedUntil = Number(admin.locked_until || 0);
    if (lockedUntil > now()) {
      const mins = Math.ceil((lockedUntil - now()) / 60000);
      await logAdminLogin({ req, username, adminId: admin.id, success: false, reason: '账号锁定中' });
      return fail(reply, 423, `登录失败次数过多，请 ${mins} 分钟后再试`, 'LOCKED');
    }
    if (!verifyAdminPassword(admin, password)) {
      recordIpLoginFail(ip);
      const fails = Number(admin.failed_attempts || 0) + 1;
      if (fails >= LOCK_MAX) {
        await q.run(
          'UPDATE admin_users SET failed_attempts = 0, locked_until = ? WHERE id = ?',
          now() + LOCK_MS,
          admin.id,
        );
        await logAdminLogin({ req, username, adminId: admin.id, success: false, reason: `密码错误（第 ${fails} 次），账号锁定 15 分钟` });
        return fail(reply, 423, '登录失败次数过多，账号已锁定 15 分钟', 'LOCKED');
      }
      await q.run('UPDATE admin_users SET failed_attempts = ? WHERE id = ?', fails, admin.id);
      await logAdminLogin({ req, username, adminId: admin.id, success: false, reason: `密码错误（第 ${fails} 次）` });
      return fail(reply, 401, generic, 'BAD_CREDENTIALS');
    }

    // 密码正确：根据是否绑定 TOTP / 角色是否强制 MFA 分流
    if (Number(admin.mfa_enabled)) {
      const challenge = createChallenge({ kind: 'mfa', adminId: admin.id });
      await q.run('UPDATE admin_users SET failed_attempts = 0, locked_until = 0 WHERE id = ?', admin.id);
      return ok(reply, { mfaRequired: true, challenge });
    }
    if (ROLES[admin.role]?.mfaRequired) {
      // 超管强制绑定：签发一次性绑定挑战，校验动态口令后才真正建立会话
      const secret = generateTotpSecret();
      const recoveryCodes = generateRecoveryCodes(8);
      const challenge = createChallenge({ kind: 'enroll', adminId: admin.id, secret, recoveryCodes });
      await q.run('UPDATE admin_users SET failed_attempts = 0, locked_until = 0 WHERE id = ?', admin.id);
      await logAdminLogin({ req, username, adminId: admin.id, success: false, reason: '密码通过，等待首次绑定 TOTP' });
      return ok(reply, {
        mfaSetupRequired: true,
        challenge,
        secret,
        otpauthUrl: otpauthUrl({ secret, account: admin.username }),
      });
    }

    const fresh = await completeLogin(admin, req, reply, { mfaUsed: false, reason: '登录成功' });
    return ok(reply, { admin: adminPublic(fresh) });
  });

  /* ------------------------------ 登录第二步：校验 TOTP / 恢复码 ------------------------------ */

  app.post('/api/admin/auth/login/mfa', async (req, reply) => {
    const challengeId = String(req.body?.challenge || '');
    const code = String(req.body?.code || '');
    const ch = loginChallenges.get(challengeId);
    if (!ch || ch.exp <= now() || ch.kind !== 'mfa') {
      return fail(reply, 400, '验证已超时，请重新登录', 'CHALLENGE_EXPIRED');
    }
    const admin = await q.get('SELECT * FROM admin_users WHERE id = ?', ch.adminId);
    if (!admin || admin.status !== 'active') {
      loginChallenges.delete(challengeId);
      return fail(reply, 403, '账号已停用，请联系超级管理员', 'ADMIN_DISABLED');
    }
    let passed = verifyTotp(admin.mfa_secret, code);
    let usedRecovery = false;
    if (!passed) {
      const hashes = (() => {
        try {
          return JSON.parse(admin.mfa_recovery || '[]');
        } catch {
          return [];
        }
      })();
      const h = hashRecovery(code);
      const idx = hashes.indexOf(h);
      if (idx >= 0) {
        passed = true;
        usedRecovery = true;
        hashes.splice(idx, 1);
        await q.run('UPDATE admin_users SET mfa_recovery = ? WHERE id = ?', JSON.stringify(hashes), admin.id);
      }
    }
    if (!passed) {
      ch.attempts = (ch.attempts || 0) + 1;
      if (ch.attempts >= 5) loginChallenges.delete(challengeId);
      await logAdminLogin({ req, username: admin.username, adminId: admin.id, success: false, reason: '动态口令错误', mfaUsed: true });
      return fail(reply, 401, '动态口令不正确，请确认手机时间后重试', 'BAD_MFA');
    }
    loginChallenges.delete(challengeId);
    const fresh = await completeLogin(admin, req, reply, {
      mfaUsed: true,
      reason: usedRecovery ? '登录成功（使用一次性恢复码）' : '登录成功（TOTP）',
    });
    return ok(reply, { admin: adminPublic(fresh) });
  });

  /* ------------------------------ 首次绑定 TOTP（超管强制） ------------------------------ */

  app.post('/api/admin/auth/mfa/enroll', async (req, reply) => {
    const challengeId = String(req.body?.challenge || '');
    const code = String(req.body?.code || '');
    const ch = loginChallenges.get(challengeId);
    if (!ch || ch.exp <= now() || ch.kind !== 'enroll') {
      return fail(reply, 400, '绑定已超时，请重新登录', 'CHALLENGE_EXPIRED');
    }
    const admin = await q.get('SELECT * FROM admin_users WHERE id = ?', ch.adminId);
    if (!admin || admin.status !== 'active') {
      loginChallenges.delete(challengeId);
      return fail(reply, 403, '账号已停用，请联系超级管理员', 'ADMIN_DISABLED');
    }
    if (!verifyTotp(ch.secret, code)) {
      ch.attempts = (ch.attempts || 0) + 1;
      if (ch.attempts >= 5) loginChallenges.delete(challengeId);
      await logAdminLogin({ req, username: admin.username, adminId: admin.id, success: false, reason: '首次绑定 TOTP 校验失败', mfaUsed: true });
      return fail(reply, 401, '动态口令不正确，请确认手机时间后重试', 'BAD_MFA');
    }
    loginChallenges.delete(challengeId);
    const recoveryHashes = ch.recoveryCodes.map(hashRecovery);
    await q.run(
      'UPDATE admin_users SET mfa_enabled = 1, mfa_secret = ?, mfa_recovery = ? WHERE id = ?',
      ch.secret,
      JSON.stringify(recoveryHashes),
      admin.id,
    );
    const fresh = await completeLogin(admin, req, reply, { mfaUsed: true, reason: '首次绑定 TOTP 并登录' });
    req.admin = fresh;
    await audit(req, {
      module: 'admin',
      action: 'admin.mfa_enroll',
      resourceType: 'admin',
      resourceId: admin.id,
      summary: `管理员 ${admin.username} 首次绑定 TOTP 动态口令`,
      risk: 'medium',
    });
    return ok(reply, { admin: adminPublic(fresh), recoveryCodes: ch.recoveryCodes });
  });

  /* ------------------------------ 当前登录态 ------------------------------ */

  app.get('/api/admin/auth/me', { preHandler: guard() }, async (req, reply) => {
    const stepUpAt = Number(req.adminSession?.step_up_at || 0);
    const active = now() - stepUpAt <= STEPUP_MS;
    return ok(reply, {
      admin: adminPublic(req.admin),
      stepUpActive: active,
      stepUpExpiresAt: active ? stepUpAt + STEPUP_MS : null,
    });
  });

  /* ------------------------------ 二次验证（高危操作前重新验证） ------------------------------ */

  app.post('/api/admin/auth/step-up', { preHandler: guard() }, async (req, reply) => {
    const admin = req.admin;
    const left = stepUpLockedFor(admin.id);
    if (left > 0) {
      return fail(reply, 423, `二次验证失败次数过多，请 ${Math.ceil(left / 60000)} 分钟后再试`, 'STEPUP_LOCKED');
    }
    const password = String(req.body?.password || '');
    const code = String(req.body?.code || '');
    let passed = verifyAdminPassword(admin, password);
    if (passed && Number(admin.mfa_enabled)) passed = verifyTotp(admin.mfa_secret, code);
    if (!passed) {
      const locked = recordStepUpFail(admin.id);
      await audit(req, {
        module: 'auth',
        action: 'auth.step_up_failed',
        resourceType: 'admin',
        resourceId: admin.id,
        summary: '二次验证失败',
        result: 'fail',
        risk: 'high',
      });
      return fail(
        reply,
        locked ? 423 : 401,
        locked ? '二次验证失败次数过多，已锁定 15 分钟' : '密码或动态口令不正确',
        locked ? 'STEPUP_LOCKED' : 'BAD_STEPUP',
      );
    }
    clearStepUpFails(admin.id);
    const t = now();
    await q.run('UPDATE admin_sessions SET step_up_at = ? WHERE token_hash = ?', t, req.adminTokenHash);
    await audit(req, {
      module: 'auth',
      action: 'auth.step_up',
      resourceType: 'admin',
      resourceId: admin.id,
      summary: '通过二次验证',
      risk: 'low',
    });
    return ok(reply, { stepUpAt: t, stepUpExpiresAt: t + STEPUP_MS });
  });

  /* ------------------------------ 退出登录 ------------------------------ */

  app.post('/api/admin/auth/logout', { preHandler: guard() }, async (req, reply) => {
    await q.run('UPDATE admin_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL', now(), req.adminTokenHash);
    reply.clearCookie(ADMIN_COOKIE, adminCookieOptions());
    await audit(req, {
      module: 'auth',
      action: 'auth.logout',
      resourceType: 'admin',
      resourceId: req.admin.id,
      summary: '退出管理后台',
      risk: 'low',
    });
    return ok(reply, { loggedOut: true });
  });

  /* ------------------------------ 修改自己的密码 ------------------------------ */

  app.post('/api/admin/auth/change-password', { preHandler: guard() }, async (req, reply) => {
    const admin = req.admin;
    const oldPassword = String(req.body?.oldPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    if (!verifyAdminPassword(admin, oldPassword)) {
      await audit(req, {
        module: 'auth',
        action: 'auth.change_password',
        resourceType: 'admin',
        resourceId: admin.id,
        summary: '修改密码失败：原密码不正确',
        result: 'fail',
        risk: 'medium',
      });
      return fail(reply, 400, '原密码不正确', 'BAD_PASSWORD');
    }
    if (newPassword === oldPassword) return fail(reply, 400, '新密码不能与原密码相同', 'SAME_PASSWORD');
    const weak = checkAdminPassword(newPassword, admin.username);
    if (weak) return fail(reply, 400, weak, 'WEAK_PASSWORD');
    await q.run(
      'UPDATE admin_users SET password_hash = ?, password_changed_at = ?, must_change_password = 0 WHERE id = ?',
      hashPassword(newPassword),
      now(),
      admin.id,
    );
    // 其他设备会话全部失效，仅保留当前会话
    await q.run(
      'UPDATE admin_sessions SET revoked_at = ? WHERE admin_id = ? AND revoked_at IS NULL AND token_hash <> ?',
      now(),
      admin.id,
      req.adminTokenHash,
    );
    await audit(req, {
      module: 'auth',
      action: 'auth.change_password',
      resourceType: 'admin',
      resourceId: admin.id,
      summary: '修改了自己的登录密码，并注销其他设备会话',
      risk: 'medium',
    });
    return ok(reply, { changed: true });
  });
}
