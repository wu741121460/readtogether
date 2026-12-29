/**
 * /api/admin/audit-logs* 与 /api/admin/login-logs：审计查询、登录日志、CSV 导出。
 * 审计日志只追加：不提供任何修改 / 删除接口；导出自身写入审计并需要二次验证。
 */
import { q } from '../../db.js';
import {
  guard,
  ok,
  fail,
  now,
  audit,
  parsePaging,
  maskIp,
  deviceOf,
  parseJsonColumn,
} from '../core.js';

function buildAuditFilter(query = {}) {
  const where = [];
  const params = [];
  const moduleKey = String(query.module || '').trim();
  if (moduleKey && /^[a-z_]{2,30}$/.test(moduleKey)) {
    where.push('module = ?');
    params.push(moduleKey);
  }
  const action = String(query.action || '').trim();
  if (action && /^[a-z_.]{2,60}$/.test(action)) {
    where.push('action = ?');
    params.push(action);
  }
  const result = String(query.result || '').trim();
  if (['ok', 'fail', 'denied'].includes(result)) {
    where.push('result = ?');
    params.push(result);
  }
  const risk = String(query.risk || '').trim();
  if (['low', 'medium', 'high'].includes(risk)) {
    where.push('risk_level = ?');
    params.push(risk);
  }
  const adminId = String(query.adminId || '').trim();
  if (adminId) {
    where.push('admin_id = ?');
    params.push(adminId.slice(0, 60));
  }
  const from = Number(query.from);
  if (Number.isFinite(from) && from > 0) {
    where.push('created_at >= ?');
    params.push(Math.floor(from));
  }
  const to = Number(query.to);
  if (Number.isFinite(to) && to > 0) {
    where.push('created_at <= ?');
    params.push(Math.floor(to));
  }
  const qText = String(query.q || '').trim();
  if (qText) {
    const like = `%${qText.toLowerCase()}%`;
    where.push(
      "(LOWER(summary) LIKE ? OR LOWER(resource_id) LIKE ? OR LOWER(admin_name) LIKE ? OR LOWER(reason_text) LIKE ? OR LOWER(request_id) LIKE ? OR LOWER(action) LIKE ?)",
    );
    params.push(like, like, like, like, like, like);
  }
  return { whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

function auditRowJson(a) {
  return {
    id: a.id,
    createdAt: Number(a.created_at),
    requestId: a.request_id || '',
    adminId: a.admin_id || '',
    adminName: a.admin_name || '系统',
    adminRole: a.admin_role || '',
    module: a.module,
    action: a.action,
    resourceType: a.resource_type || '',
    resourceId: a.resource_id || '',
    summary: a.summary || '',
    before: parseJsonColumn(a.before_json, null),
    after: parseJsonColumn(a.after_json, null),
    reasonCode: a.reason_code || '',
    reasonText: a.reason_text || '',
    ipMasked: maskIp(a.ip),
    device: deviceOf(a.user_agent),
    result: a.result,
    riskLevel: a.risk_level,
  };
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return `"${s.replace(/"/g, '""')}"`;
}

export function registerAuditRoutes(app) {
  app.get('/api/admin/audit-logs', { preHandler: guard('audit:view') }, async (req, reply) => {
    const { page, size, offset } = parsePaging(req.query, 20, 100);
    const { whereSql, params } = buildAuditFilter(req.query);
    const totalRow = await q.get(`SELECT COUNT(*) AS c FROM admin_audit_logs ${whereSql}`, ...params);
    const rows = await q.all(
      `SELECT * FROM admin_audit_logs ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      ...params,
      size,
      offset,
    );
    return ok(reply, {
      logs: rows.map(auditRowJson),
      total: Number(totalRow?.c || 0),
      page,
      pageSize: size,
    });
  });

  app.get('/api/admin/audit-logs/export', { preHandler: guard('audit:export', { stepUp: true }) }, async (req, reply) => {
    const { whereSql, params } = buildAuditFilter(req.query);
    const rows = await q.all(`SELECT * FROM admin_audit_logs ${whereSql} ORDER BY created_at DESC, id DESC LIMIT 5000`, ...params);
    const statusMap = { ok: '成功', fail: '失败', denied: '已拒绝' };
    const riskMap = { low: '低', medium: '中', high: '高' };
    const lines = [
      ['时间', '操作人', '角色', '模块', '动作', '对象类型', '对象ID', '摘要', '原因', '结果', '风险级别', 'IP（脱敏）'].map(csvCell).join(','),
    ];
    for (const a of rows) {
      lines.push(
        [
          new Date(Number(a.created_at) + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19),
          a.admin_name || '系统',
          a.admin_role || '',
          a.module,
          a.action,
          a.resource_type || '',
          a.resource_id || '',
          a.summary || '',
          [a.reason_code, a.reason_text].filter(Boolean).join(' · '),
          statusMap[a.result] || a.result,
          riskMap[a.risk_level] || a.risk_level,
          maskIp(a.ip),
        ]
          .map(csvCell)
          .join(','),
      );
    }
    await audit(req, {
      module: 'audit',
      action: 'audit.export',
      resourceType: 'audit_logs',
      resourceId: 'export',
      summary: `导出审计日志 ${rows.length} 条（筛选：${JSON.stringify(req.query?.q ? { q: String(req.query.q).slice(0, 40) } : {})}）`,
      after: { exported: rows.length },
      risk: 'medium',
    });
    const stamp = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace(/[-:T]/g, '').slice(0, 12);
    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="audit-logs-${stamp}.csv"`);
    return reply.send(`\uFEFF${lines.join('\r\n')}`);
  });

  app.get('/api/admin/login-logs', { preHandler: guard('audit:view') }, async (req, reply) => {
    const { page, size, offset } = parsePaging(req.query, 20, 100);
    const where = [];
    const params = [];
    const success = String(req.query.success ?? '');
    if (success === '1' || success === '0') {
      where.push('success = ?');
      params.push(Number(success));
    }
    const qText = String(req.query.q || '').trim();
    if (qText) {
      const like = `%${qText.toLowerCase()}%`;
      where.push("(LOWER(username) LIKE ? OR LOWER(reason) LIKE ? OR LOWER(COALESCE(admin_id, '')) LIKE ?)");
      params.push(like, like, like);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = await q.get(`SELECT COUNT(*) AS c FROM admin_login_logs ${whereSql}`, ...params);
    const rows = await q.all(
      `SELECT * FROM admin_login_logs ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      ...params,
      size,
      offset,
    );
    const logs = rows.map((r) => ({
      id: r.id,
      createdAt: Number(r.created_at),
      username: r.username,
      ipMasked: maskIp(r.ip),
      geo: r.geo || '',
      device: deviceOf(r.user_agent),
      success: Boolean(Number(r.success)),
      reason: r.reason || '',
      mfaUsed: Boolean(Number(r.mfa_used)),
    }));
    return ok(reply, { logs, total: Number(totalRow?.c || 0), page, pageSize: size });
  });

  // 明确不提供审计日志的修改 / 删除接口（只追加）；兜底避免误以为存在通配删除
  app.delete('/api/admin/audit-logs/:id', { preHandler: guard('audit:view') }, async (req, reply) => {
    return fail(reply, 405, '审计日志只追加，不支持删除或修改', 'IMMUTABLE_LOG');
  });
  app.patch('/api/admin/audit-logs/:id', { preHandler: guard('audit:view') }, async (req, reply) => {
    return fail(reply, 405, '审计日志只追加，不支持删除或修改', 'IMMUTABLE_LOG');
  });
}
