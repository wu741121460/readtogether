/**
 * 管理后台装配：/api/admin/* 接口 + /admin 单页应用（独立构建产物 dist-admin，X-Robots-Tag: noindex）。
 * 与前台完全隔离：独立管理员表、独立 Cookie（rt_admin，Path=/api/admin，SameSite=Strict）、独立会话与限流。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ensureAdminSchema, loadSettings, bootstrapSuperAdmin } from './db.js';
import { applyRuntimeSettings } from '../runtime.js';
import { ADMIN_DIST } from '../paths.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { registerUserRoutes } from './routes/users.js';
import { registerRoomRoutes } from './routes/rooms.js';
import { registerBookRoutes } from './routes/books.js';
import { registerWatchAdminRoutes } from './routes/watch.js';
import { registerAdminRoutes as registerAdminAccountRoutes } from './routes/admins.js';
import { registerAuditRoutes } from './routes/audit.js';

const ADMIN_CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "font-src 'self' data:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

export async function registerAdmin({ app, getIo, webDist } = {}) {
  await ensureAdminSchema();
  let settings = await loadSettings();
  applyRuntimeSettings(settings);
  const boot = await bootstrapSuperAdmin();

  const adminDist = ADMIN_DIST;
  const hasDist = fs.existsSync(path.join(adminDist, 'index.html'));

  await app.register(async function adminScope(scope) {
    // 所有后台响应都不缓存、不被搜索引擎收录
    scope.addHook('onSend', async (req, reply, payload) => {
      reply.header('X-Robots-Tag', 'noindex, nofollow');
      if (String(req.url || '').startsWith('/api/admin')) {
        reply.header('Cache-Control', 'no-store');
        reply.header('X-Content-Type-Options', 'nosniff');
      }
      return payload;
    });

    registerAuthRoutes(scope);
    registerDashboardRoutes(scope);
    registerUserRoutes(scope, { getIo });
    registerRoomRoutes(scope, { getIo });
    registerBookRoutes(scope);
    registerWatchAdminRoutes(scope, {
      getSettings: () => settings,
      setSettings: (next) => {
        settings = next;
      },
    });
    registerAdminAccountRoutes(scope);
    registerAuditRoutes(scope);

    function sendAdminHtml(req, reply) {
      reply
        .header('X-Robots-Tag', 'noindex, nofollow')
        .header('Cache-Control', 'no-cache')
        .header('Content-Security-Policy', ADMIN_CSP)
        .header('X-Content-Type-Options', 'nosniff')
        .header('Referrer-Policy', 'no-referrer');
      const file = path.join(adminDist, 'index.html');
      if (!hasDist || !fs.existsSync(file)) {
        return reply
          .code(503)
          .type('text/html; charset=utf-8')
          .send(
            '<!doctype html><meta charset="utf-8"><title>共读 · 管理后台</title><body style="font-family:sans-serif;padding:48px;color:#2b2622;background:#f3ede1"><h2 style="font-weight:600">管理后台前端尚未构建</h2><p style="color:#8a7f70">请先在服务器执行 <code>npm run build</code> 后再访问 /admin。</p></body>',
          );
      }
      return reply.type('text/html; charset=utf-8').send(fs.createReadStream(file));
    }

    const MIME = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.ico': 'image/x-icon',
      '.woff2': 'font/woff2',
      '.woff': 'font/woff',
      '.map': 'application/json; charset=utf-8',
      '.txt': 'text/plain; charset=utf-8',
    };

    // 单页产物由本处理器直接托管（不使用静态插件，避免与下方 SPA 回退路由冲突）
    function sendAdminAsset(req, reply) {
      if (!hasDist) return sendAdminHtml(req, reply);
      const raw = String(req.params['*'] || '');
      let rel = '';
      try {
        rel = decodeURIComponent(raw).replace(/^\/+/, '');
      } catch {
        return sendAdminHtml(req, reply);
      }
      if (!rel || rel === 'index.html') return sendAdminHtml(req, reply);
      const file = path.resolve(adminDist, rel);
      const inside = file.startsWith(path.resolve(adminDist) + path.sep);
      let stat = null;
      try {
        stat = inside ? fs.statSync(file) : null;
      } catch {}
      // 静态资源不存在时回退到 SPA 入口（hash 路由，正常情况下不会走到这里）
      if (!stat || !stat.isFile()) return sendAdminHtml(req, reply);
      const ext = path.extname(file).toLowerCase();
      const isAsset = /[\\/]assets[\\/].*-[A-Za-z0-9_-]{8,}\./.test(file);
      reply
        .header('X-Robots-Tag', 'noindex, nofollow')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', isAsset ? 'public, max-age=31536000, immutable' : 'no-cache');
      if (ext === '.html') {
        reply.header('Content-Security-Policy', ADMIN_CSP).header('Referrer-Policy', 'no-referrer');
      }
      return reply.type(MIME[ext] || 'application/octet-stream').send(fs.createReadStream(file));
    }

    scope.get('/admin', sendAdminHtml);
    scope.get('/admin/', sendAdminHtml);
    scope.get('/admin/*', sendAdminAsset);
  });

  console.log(`[admin] 管理后台已装配：/admin（前端产物${hasDist ? '已就绪' : '未构建'}，超管${boot ? '已初始化' : '已存在'}）`);
  return { boot, hasDist, settings };
}
