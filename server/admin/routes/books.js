/**
 * /api/admin/books/*：全局书籍检索、详情、下架/恢复、移入回收站（软删除）、永久删除（超管 + 二次验证）。
 * 前台只读取 status='active' 的书籍（getBookForUser / 书房书库过滤），下架后文件保留在存储中。
 */
import { q } from '../../db.js';
import { openFile, deleteFile } from '../../storage.js';
import { guard, ok, fail, now, audit, can, requireReason, parsePaging } from '../core.js';

function bookRowJson(b) {
  return {
    id: b.id,
    title: b.title,
    author: b.author || '',
    format: b.format,
    sourceFormat: b.source_format || '',
    size: Number(b.size || 0),
    status: b.status || 'active',
    statusReason: b.status_reason || '',
    createdAt: Number(b.created_at),
    removedAt: b.removed_at ? Number(b.removed_at) : null,
    statusUpdatedAt: b.status_updated_at ? Number(b.status_updated_at) : null,
    coverUrl: b.cover_file ? `/api/admin/books/${b.id}/cover?v=${b.created_at}` : null,
    room: b.room_id ? { id: b.room_id, name: b.room_name || '' } : null,
    uploader: b.uploaded_by
      ? { id: b.uploaded_by, username: b.uploader_username || '', displayName: b.uploader_name || '' }
      : null,
  };
}

async function loadBook(id) {
  return q.get(
    `SELECT b.*, r.name AS room_name, u.username AS uploader_username, u.display_name AS uploader_name
     FROM books b LEFT JOIN rooms r ON r.id = b.room_id LEFT JOIN users u ON u.id = b.uploaded_by
     WHERE b.id = ?`,
    id,
  );
}

function snap(b) {
  return { title: b.title, status: b.status || 'active', roomId: b.room_id, size: Number(b.size || 0) };
}

function contentDisposition(fileName) {
  const asciiFallback = String(fileName || 'book').replace(/[^A-Za-z0-9._-]/g, '_') || 'book';
  const encoded = encodeURIComponent(String(fileName || 'book')).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export function registerBookRoutes(app) {
  app.get('/api/admin/books', { preHandler: guard('book:list') }, async (req, reply) => {
    const { page, size, offset } = parsePaging(req.query, 20, 50);
    const where = [];
    const params = [];
    const status = String(req.query.status || 'all');
    if (['active', 'hidden', 'removed'].includes(status)) {
      where.push('b.status = ?');
      params.push(status);
    }
    const fmt = String(req.query.format || 'all');
    if (fmt === 'epub') where.push("b.format = 'epub' AND b.source_format <> 'txt'");
    else if (fmt === 'pdf') where.push("b.format = 'pdf'");
    else if (fmt === 'txt') where.push("b.source_format = 'txt'");
    const qText = String(req.query.q || '').trim();
    if (qText) {
      const like = `%${qText.toLowerCase()}%`;
      where.push(
        `(LOWER(b.title) LIKE ? OR LOWER(b.author) LIKE ? OR LOWER(COALESCE(r.name, '')) LIKE ?
          OR LOWER(COALESCE(u.username, '')) LIKE ? OR LOWER(COALESCE(u.display_name, '')) LIKE ?)`,
      );
      params.push(like, like, like, like, like);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const fromSql = 'FROM books b LEFT JOIN rooms r ON r.id = b.room_id LEFT JOIN users u ON u.id = b.uploaded_by';
    const totalRow = await q.get(`SELECT COUNT(*) AS c ${fromSql} ${whereSql}`, ...params);
    const rows = await q.all(
      `SELECT b.*, r.name AS room_name, u.username AS uploader_username, u.display_name AS uploader_name
       ${fromSql} ${whereSql} ORDER BY b.created_at DESC LIMIT ? OFFSET ?`,
      ...params,
      size,
      offset,
    );
    const countRows = await q.all('SELECT status, COUNT(*) AS c, COALESCE(SUM(size), 0) AS bytes FROM books GROUP BY status');
    const counts = { active: 0, hidden: 0, removed: 0, totalBytes: 0, activeBytes: 0 };
    for (const c of countRows) {
      const key = c.status || 'active';
      counts[key] = Number(c.c || 0);
      counts.totalBytes += Number(c.bytes || 0);
      if (key === 'active') counts.activeBytes += Number(c.bytes || 0);
    }
    counts.total = counts.active + counts.hidden + counts.removed;
    return ok(reply, {
      books: rows.map(bookRowJson),
      total: Number(totalRow?.c || 0),
      page,
      pageSize: size,
      counts,
    });
  });

  app.get('/api/admin/books/:id/cover', { preHandler: guard('book:view') }, async (req, reply) => {
    const row = await q.get('SELECT id, cover_file FROM books WHERE id = ?', req.params.id);
    if (!row || !row.cover_file) return fail(reply, 404, '没有封面', 'NOT_FOUND');
    const file = await openFile('covers', row.cover_file, req.headers.range);
    if (!file) return fail(reply, 404, '封面文件已丢失', 'NOT_FOUND');
    const ext = row.cover_file.split('.').pop();
    const mime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }[ext] || 'image/jpeg';
    reply
      .header('Content-Type', mime)
      .header('Cache-Control', 'private, max-age=3600')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Accept-Ranges', 'bytes');
    if (file.status === 416) {
      reply.header('Content-Range', `bytes */${file.size}`);
      return reply.code(416).send({ ok: false, error: 'Range Not Satisfiable' });
    }
    if (file.status === 206) {
      reply.code(206);
      reply.header('Content-Range', file.contentRange);
    }
    if (file.contentLength != null) reply.header('Content-Length', String(file.contentLength));
    return reply.send(file.stream);
  });

  /* ------------------------------ 下载书籍文件 ------------------------------ */

  app.get('/api/admin/books/:id/download', { preHandler: guard('book:download') }, async (req, reply) => {
    const b = await loadBook(req.params.id);
    if (!b) return fail(reply, 404, '书籍不存在', 'NOT_FOUND');
    if (!b.file_name) return fail(reply, 404, '该书籍没有可下载的文件', 'FILE_MISSING');
    let file = null;
    try {
      file = await openFile('books', b.file_name);
    } catch {
      file = null;
    }
    if (!file || file.status === 416) return fail(reply, 404, '书籍文件已丢失或存储不可用', 'FILE_MISSING');
    const ext = b.format === 'pdf' ? 'pdf' : 'epub';
    const safeTitle = String(b.title || 'book').replace(/[\r\n\\/:*?"<>|]+/g, '_').trim().slice(0, 80) || 'book';
    await audit(req, {
      module: 'book',
      action: 'book.download',
      resourceType: 'book',
      resourceId: b.id,
      summary: `下载书籍《${b.title}》文件（书房：${b.room_name || '未知'}，状态：${b.status || 'active'}）`,
      before: {
        title: b.title,
        fileName: b.file_name,
        size: Number(b.size || 0),
        status: b.status || 'active',
        roomId: b.room_id,
      },
      risk: 'medium',
    });
    reply
      .header('Content-Type', ext === 'pdf' ? 'application/pdf' : 'application/epub+zip')
      .header('Content-Disposition', contentDisposition(`${safeTitle}.${ext}`))
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff');
    if (file.contentLength != null) reply.header('Content-Length', String(file.contentLength));
    return reply.send(file.stream);
  });

  app.get('/api/admin/books/:id', { preHandler: guard('book:view') }, async (req, reply) => {
    const b = await loadBook(req.params.id);
    if (!b) return fail(reply, 404, '书籍不存在', 'NOT_FOUND');
    const stats = await q.get(
      `SELECT
         (SELECT COUNT(*) FROM progress WHERE book_id = ?) AS readers,
         (SELECT COUNT(*) FROM progress WHERE book_id = ? AND finished_at IS NOT NULL) AS finished,
         (SELECT COUNT(*) FROM annotations WHERE book_id = ?) AS annotations`,
      b.id,
      b.id,
      b.id,
    );
    let recentAudits = [];
    if (can(req.admin.role, 'audit:view')) {
      const audits = await q.all(
        "SELECT * FROM admin_audit_logs WHERE resource_type = 'book' AND resource_id = ? ORDER BY created_at DESC LIMIT 6",
        b.id,
      );
      recentAudits = audits.map((a) => ({
        id: a.id,
        createdAt: Number(a.created_at),
        adminName: a.admin_name,
        action: a.action,
        summary: a.summary,
        result: a.result,
        riskLevel: a.risk_level,
      }));
    }
    return ok(reply, {
      book: {
        ...bookRowJson(b),
        fileName: b.file_name,
        hasFile: Boolean(b.file_name),
        stats: {
          readers: Number(stats?.readers || 0),
          finished: Number(stats?.finished || 0),
          annotations: Number(stats?.annotations || 0),
        },
      },
      recentAudits,
    });
  });

  /* ------------------------------ 下架 / 恢复 / 移入回收站 ------------------------------ */

  app.post('/api/admin/books/:id/hide', { preHandler: guard('book:hide') }, async (req, reply) => {
    const b = await loadBook(req.params.id);
    if (!b) return fail(reply, 404, '书籍不存在', 'NOT_FOUND');
    const cur = b.status || 'active';
    if (cur !== 'active') return fail(reply, 409, '只有正常状态的书籍可以下架', 'INVALID_STATE');
    const rr = requireReason(req.body);
    if (rr.error) return fail(reply, 400, rr.error, 'REASON_REQUIRED');
    const t = now();
    await q.run(
      "UPDATE books SET status = 'hidden', status_reason = ?, status_updated_at = ? WHERE id = ?",
      rr.reason.slice(0, 200),
      t,
      b.id,
    );
    await audit(req, {
      module: 'book',
      action: 'book.hide',
      resourceType: 'book',
      resourceId: b.id,
      summary: `下架书籍《${b.title}》（书房：${b.room_name || '未知'}，用户端不可见，文件保留）`,
      before: snap(b),
      after: { title: b.title, status: 'hidden', statusReason: rr.reason.slice(0, 200) },
      reasonCode: rr.reasonCode,
      reasonText: rr.reason,
      risk: 'medium',
    });
    return ok(reply, { id: b.id, status: 'hidden' });
  });

  app.post('/api/admin/books/:id/restore', { preHandler: guard('book:restore') }, async (req, reply) => {
    const b = await loadBook(req.params.id);
    if (!b) return fail(reply, 404, '书籍不存在', 'NOT_FOUND');
    const cur = b.status || 'active';
    if (cur === 'active') return fail(reply, 409, '该书籍当前已是正常状态', 'INVALID_STATE');
    const rr = requireReason(req.body, { min: 1 });
    if (rr.error) return fail(reply, 400, rr.error, 'REASON_REQUIRED');
    await q.run(
      "UPDATE books SET status = 'active', status_reason = '', removed_at = NULL, removed_by = '', status_updated_at = ? WHERE id = ?",
      now(),
      b.id,
    );
    await audit(req, {
      module: 'book',
      action: 'book.restore',
      resourceType: 'book',
      resourceId: b.id,
      summary: `恢复书籍《${b.title}》（${cur === 'removed' ? '从回收站恢复' : '重新上架'}）`,
      before: snap(b),
      after: { title: b.title, status: 'active' },
      reasonCode: rr.reasonCode,
      reasonText: rr.reason,
      risk: 'low',
    });
    return ok(reply, { id: b.id, status: 'active' });
  });

  app.post('/api/admin/books/:id/remove', { preHandler: guard('book:remove') }, async (req, reply) => {
    const b = await loadBook(req.params.id);
    if (!b) return fail(reply, 404, '书籍不存在', 'NOT_FOUND');
    const cur = b.status || 'active';
    if (cur === 'removed') return fail(reply, 409, '该书籍已在回收站中', 'INVALID_STATE');
    const rr = requireReason(req.body);
    if (rr.error) return fail(reply, 400, rr.error, 'REASON_REQUIRED');
    const t = now();
    await q.run(
      "UPDATE books SET status = 'removed', removed_at = ?, removed_by = ?, status_reason = ?, status_updated_at = ? WHERE id = ?",
      t,
      `${req.admin.username}（${req.admin.display_name}）`,
      rr.reason.slice(0, 200),
      t,
      b.id,
    );
    await audit(req, {
      module: 'book',
      action: 'book.remove',
      resourceType: 'book',
      resourceId: b.id,
      summary: `将书籍《${b.title}》移入回收站（软删除，可恢复）`,
      before: snap(b),
      after: { title: b.title, status: 'removed' },
      reasonCode: rr.reasonCode,
      reasonText: rr.reason,
      risk: 'medium',
    });
    return ok(reply, { id: b.id, status: 'removed' });
  });

  /* ------------------------------ 永久删除（仅超管 + 二次验证） ------------------------------ */

  app.post('/api/admin/books/:id/purge', { preHandler: guard('book:purge', { stepUp: true }) }, async (req, reply) => {
    const b = await loadBook(req.params.id);
    if (!b) return fail(reply, 404, '书籍不存在', 'NOT_FOUND');
    const rr = requireReason(req.body);
    if (rr.error) return fail(reply, 400, rr.error, 'REASON_REQUIRED');
    const confirm = String(req.body?.confirmTitle || '').trim();
    if (confirm !== b.title) {
      return fail(reply, 400, `请输入完整书名「${b.title}」以确认永久删除`, 'CONFIRM_MISMATCH');
    }
    const before = {
      title: b.title,
      author: b.author,
      status: b.status || 'active',
      roomId: b.room_id,
      roomName: b.room_name || '',
      size: Number(b.size || 0),
      fileName: b.file_name,
      coverFile: b.cover_file || null,
    };
    const snapshot = await q.get(
      `SELECT
         (SELECT COUNT(*) FROM progress WHERE book_id = ?) AS readers,
         (SELECT COUNT(*) FROM annotations WHERE book_id = ?) AS annotations`,
      b.id,
      b.id,
    );
    await q.tx(async (t) => {
      await t.run('DELETE FROM annotations WHERE book_id = ?', b.id);
      await t.run('DELETE FROM progress WHERE book_id = ?', b.id);
      await t.run('DELETE FROM books WHERE id = ?', b.id);
    });
    try {
      await deleteFile('books', b.file_name);
      if (b.cover_file) await deleteFile('covers', b.cover_file);
    } catch {}
    await audit(req, {
      module: 'book',
      action: 'book.purge',
      resourceType: 'book',
      resourceId: b.id,
      summary: `永久删除书籍《${b.title}》（书房：${b.room_name || '未知'}），同时清理文件、封面、阅读进度与划线`,
      before: { ...before, affectedReaders: Number(snapshot?.readers || 0), affectedAnnotations: Number(snapshot?.annotations || 0) },
      after: null,
      reasonCode: rr.reasonCode,
      reasonText: rr.reason,
      risk: 'high',
    });
    return ok(reply, { id: b.id, purged: true });
  });
}
