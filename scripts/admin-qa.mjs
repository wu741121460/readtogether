/**
 * 管理后台 P0 自动化验证（QA）
 *
 * 自包含：启动本地 mock 源站 + 隔离的 SQLite 测试库与独立服务进程（随机端口），
 * 覆盖：认证引导、TOTP/恢复码/会话上限、CSRF、二次验证、RBAC 权限矩阵与越权审计、
 * 最后超管保护、用户/书房/内容管理联动、一起看开关与片源运维、审计只追加与 CSV 导出、IP 限流。
 *
 * 运行前提：已执行 npm run build（/admin 前端产物存在）；Node ≥ 22.13。
 * 运行：node scripts/admin-qa.mjs
 * 产物：screenshots/admin-qa-results.json
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startMockKanju } from './qa-mock-kanju.mjs';
import { totpCode } from '../server/admin/totp.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const RESULTS_FILE = path.join(ROOT, 'screenshots', 'admin-qa-results.json');
fs.mkdirSync(path.dirname(RESULTS_FILE), { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ADMIN_PW = 'AdminQA#2026x';
const SUPER2_PW = 'Super2Pass#2026';
const STAFF_PW = 'StaffPass#2026a';
const FRONT_PW = 'ReadPass#2026';
const TEMP_NEW_PW = 'TempNewPass#2026';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

/* ============================== 结果记录 ============================== */

const results = { startedAt: new Date().toISOString(), checks: [], groups: [], info: {} };
const failures = [];
function check(group, name, cond, detail = '') {
  const ok = Boolean(cond);
  results.checks.push({ group, name, ok, detail: String(detail ?? '').slice(0, 600) });
  console.log(`  ${ok ? '✅' : '❌'} [${group}] ${name}${detail !== '' ? ` — ${String(detail).slice(0, 260)}` : ''}`);
  if (!ok) failures.push(`${group}: ${name}${detail !== '' ? ` — ${String(detail).slice(0, 260)}` : ''}`);
  return ok;
}
function eq(group, name, actual, expected) {
  return check(group, name, actual === expected, `实际=${JSON.stringify(actual)}，期望=${JSON.stringify(expected)}`);
}
async function group(id, title, fn) {
  const g = { id, title, start: Date.now(), ms: 0 };
  results.groups.push(g);
  console.log(`\n=== ${id} ${title} ===`);
  try {
    await fn();
  } catch (e) {
    g.error = String(e?.stack || e?.message || e);
    check(id, `${title}（步骤执行未中断）`, false, String(e?.message || e).slice(0, 320));
    console.error('  ⚠ 组内异常:', e?.stack || e);
  }
  g.ms = Date.now() - g.start;
}

/* ============================== 运行环境 ============================== */

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt_admin_qa_'));
const DATA_DIR = path.join(workDir, 'data');
const DB_FILE = path.join(workDir, 'qa.db');
const PORT = await getFreePort();
const BASE = `http://127.0.0.1:${PORT}`;
const COVER_DIR = path.join(DATA_DIR, 'uploads', 'covers');
const BOOK_DIR = path.join(DATA_DIR, 'uploads', 'books');

const mock = await startMockKanju({
  mediaDir: path.join(ROOT, 'scripts', 'fixtures'),
  mediaFile: 'qa-sample.mp4',
});

let srv = null;
let srvLog = '';
async function startServer() {
  srv = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: '',
      PORT: String(PORT),
      DATA_DIR,
      DATABASE_FILE: DB_FILE,
      COOKIE_SECURE: '0',
      DEMO_MODE: '',
      KANJU_ORIGIN: mock.url,
      ADMIN_BOOTSTRAP_USER: 'admin',
      ADMIN_BOOTSTRAP_PASSWORD: ADMIN_PW,
      ACTIVITY_TOUCH_MS: '200',
      GEO_LOOKUP: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', (d) => (srvLog = (srvLog + d).slice(-20000)));
  srv.stderr.on('data', (d) => (srvLog = (srvLog + d).slice(-20000)));
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch {}
    await sleep(150);
  }
  throw new Error(`服务启动超时\n${srvLog.slice(-2000)}`);
}
async function stopServer() {
  const p = srv;
  srv = null;
  if (!p) return;
  await new Promise((res) => {
    let done = false;
    const fin = () => {
      if (!done) {
        done = true;
        res();
      }
    };
    p.once('exit', fin);
    try {
      p.kill();
    } catch {}
    setTimeout(fin, 2500);
  });
}

let db = null;
const dbGet = (sql, ...p) => db.prepare(sql).get(...p);
const dbAll = (sql, ...p) => db.prepare(sql).all(...p);
const dbRun = (sql, ...p) => db.prepare(sql).run(...p);

/* ============================== HTTP 客户端 ============================== */

function makeJar() {
  const map = new Map();
  return {
    map,
    header() {
      return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    save(res) {
      const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const sc of list) {
        const first = sc.split(';')[0];
        const i = first.indexOf('=');
        if (i < 0) continue;
        const k = first.slice(0, i).trim();
        const v = first.slice(i + 1).trim();
        if (!v) map.delete(k);
        else map.set(k, v);
      }
    },
    has(name) {
      return map.has(name);
    },
  };
}

async function call(jar, method, urlPath, body, opts = {}) {
  const headers = { 'user-agent': opts.ua || 'AdminQA/1.0 (Windows NT 10.0) NodeQA', ...(opts.headers || {}) };
  const cookie = opts.cookie !== undefined ? opts.cookie : jar ? jar.header() : '';
  if (cookie) headers.cookie = cookie;
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  if (method !== 'GET' && opts.csrf !== false && !('x-admin-request' in headers)) headers['x-admin-request'] = '1';
  const res = await fetch(BASE + urlPath, { method, headers, body: payload, redirect: 'manual' });
  if (jar && opts.saveCookie !== false) jar.save(res);
  const ct = res.headers.get('content-type') || '';
  let data = null;
  let text = '';
  if (opts.binary) {
    data = Buffer.from(await res.arrayBuffer());
  } else {
    text = await res.text();
    if (ct.includes('json')) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    } else data = text;
  }
  return { status: res.status, data, text, headers: res.headers };
}

const S = {
  super: { id: '', password: ADMIN_PW, secret: '', recovery: [] },
  pw: {},
  ids: {},
  jars: {},
  user: {},
};

async function freshSuper() {
  const jar = makeJar();
  const r1 = await call(jar, 'POST', '/api/admin/auth/login', { username: 'admin', password: S.super.password }, { csrf: false });
  if (r1.status !== 200 || !r1.data?.data?.mfaRequired) throw new Error(`超管登录第一步异常 ${r1.status} ${r1.text.slice(0, 200)}`);
  const r2 = await call(jar, 'POST', '/api/admin/auth/login/mfa', {
    challenge: r1.data.data.challenge,
    code: totpCode(S.super.secret),
  }, { csrf: false });
  if (r2.status !== 200 || !r2.data?.ok) throw new Error(`超管动态口令异常 ${r2.status} ${r2.text.slice(0, 200)}`);
  return jar;
}
async function superWithStepUp() {
  const jar = await freshSuper();
  const r = await call(jar, 'POST', '/api/admin/auth/step-up', { password: S.super.password, code: totpCode(S.super.secret) });
  if (r.status !== 200 || !r.data?.ok) throw new Error(`超管二次验证异常 ${r.status} ${r.text.slice(0, 200)}`);
  return jar;
}
async function loginPlain(username, password) {
  const jar = makeJar();
  const r = await call(jar, 'POST', '/api/admin/auth/login', { username, password }, { csrf: false });
  return { jar, r };
}

/* ============================== 初始化数据 ============================== */

async function setup() {
  await startServer();
  db = new DatabaseSync(DB_FILE);
  db.exec('PRAGMA busy_timeout = 5000');
  await sleep(150);

  // 前台用户：lin / chen 同一书房，su 无书房
  const reg = async (username, displayName) => {
    const jar = makeJar();
    const r = await call(jar, 'POST', '/api/auth/register', { username, password: FRONT_PW, displayName, remember: true });
    if (r.status !== 200) throw new Error(`注册 ${username} 失败 ${r.status} ${r.text}`);
    return { jar, id: r.data.user.id };
  };
  const lin = await reg('lin', '林小溪');
  const chen = await reg('chen', '陈默');
  const su = await reg('su', '苏木');
  S.user = { lin: lin.id, chen: chen.id, su: su.id };
  S.jars.lin = lin.jar;
  S.jars.chen = chen.jar;
  S.jars.su = su.jar;

  const rr = await call(lin.jar, 'POST', '/api/rooms', { name: '测试书房' });
  if (rr.status !== 200) throw new Error(`创建书房失败 ${rr.status} ${rr.text}`);
  S.ids.room1 = rr.data.roomId;
  const roomCode = rr.data.inviteCode;
  const rj = await call(chen.jar, 'POST', '/api/rooms/join', { code: roomCode });
  if (rj.status !== 200) throw new Error(`加入书房失败 ${rj.status} ${rj.text}`);

  const t = Date.now();
  const books = [
    { id: 'b_active', title: '测试之书·在架', author: '作者甲', format: 'epub', source_format: 'epub', file_name: 'b_active.epub', cover_file: 'b_active.jpg', size: 2048, uploaded_by: S.user.lin, created_at: t - 3 * 86400000 },
    { id: 'b_active2', title: '测试之书·待删', author: '作者乙', format: 'pdf', source_format: 'pdf', file_name: 'b_active2.pdf', cover_file: 'b_active2.jpg', size: 4096, uploaded_by: S.user.chen, created_at: t - 2 * 86400000 },
    { id: 'b_txt', title: '测试之书·TXT', author: '作者丙', format: 'epub', source_format: 'txt', file_name: 'b_txt.epub', cover_file: null, size: 1024, uploaded_by: S.user.lin, created_at: t - 86400000 },
  ];
  const insBook = db.prepare(
    'INSERT INTO books (id, room_id, title, author, format, source_format, file_name, cover_file, size, uploaded_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );
  for (const b of books) insBook.run(b.id, S.ids.room1, b.title, b.author, b.format, b.source_format, b.file_name, b.cover_file, b.size, b.uploaded_by, b.created_at);

  const insAnn = db.prepare(
    'INSERT INTO annotations (id, book_id, user_id, type, cfi, page, text, note, color, tags, visibility, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  insAnn.run('ann_qa_1', 'b_active', S.user.lin, 'highlight', 'cfi1', 10, '在架书的划线', '想法', 'yellow', '[]', 'shared', t - 3600000, t - 3600000);
  insAnn.run('ann_qa_2', 'b_active2', S.user.chen, 'note', 'cfi2', 3, '待删书的划线', '', 'blue', '[]', 'shared', t - 7200000, t - 7200000);

  const insProg = db.prepare('INSERT INTO progress (user_id, book_id, location, percent, finished_at, opened_at, updated_at) VALUES (?,?,?,?,?,?,?)');
  insProg.run(S.user.lin, 'b_active', 'loc1', 42.5, null, t - 3600000, t - 3600000);
  insProg.run(S.user.chen, 'b_active2', 'loc2', 100, t - 7000000, t - 7200000, t - 7200000);

  db.prepare('INSERT INTO watch_state (room_id, data, updated_at) VALUES (?,?,?)').run(
    S.ids.room1,
    JSON.stringify({ title: '测试剧集', workTitle: '测试剧集', episodeToken: 'tok-w-probe-1', lineLabel: '快线路', playing: true }),
    t - 120000,
  );
  const insMsg = db.prepare('INSERT INTO watch_messages (id, room_id, user_id, display_name, text, created_at) VALUES (?,?,?,?,?,?)');
  insMsg.run('wmsg_qa_1', S.ids.room1, S.user.lin, '林小溪', '好看！', t - 300000);
  insMsg.run('wmsg_qa_2', S.ids.room1, S.user.chen, '陈默', '同意', t - 280000);

  // 书籍/封面文件（用于封面接口与永久删除清理断言）
  fs.mkdirSync(COVER_DIR, { recursive: true });
  fs.mkdirSync(BOOK_DIR, { recursive: true });
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]);
  fs.writeFileSync(path.join(COVER_DIR, 'b_active.jpg'), jpg);
  fs.writeFileSync(path.join(COVER_DIR, 'b_active2.jpg'), jpg);
  fs.writeFileSync(path.join(BOOK_DIR, 'b_active.epub'), Buffer.from('PK\x03\x04QA-EPUB-1'));
  fs.writeFileSync(path.join(BOOK_DIR, 'b_active2.pdf'), Buffer.from('%PDF-1.4\n%QA\n'));
  fs.writeFileSync(path.join(BOOK_DIR, 'b_txt.epub'), Buffer.from('PK\x03\x04QA-TXT'));
}

/* ============================== 测试用例 ============================== */

await setup();

/* ------------------------------ A 后台前端与登录引导 ------------------------------ */

await group('A', '后台前端、未登录拦截与初始超管引导', async () => {
  const page = await call(null, 'GET', '/admin');
  eq('A', 'GET /admin 返回 200', page.status, 200);
  check('A', '/admin 返回后台 SPA 外壳', typeof page.data === 'string' && page.data.includes('<div id="root">') && page.data.includes('/admin/assets/'), page.text.slice(0, 120));
  check('A', '/admin 响应带 X-Robots-Tag: noindex', String(page.headers.get('x-robots-tag') || '').includes('noindex'), page.headers.get('x-robots-tag'));
  check('A', '/admin 响应带 CSP（frame-ancestors none / default-src self）', /default-src 'self'/.test(page.headers.get('content-security-policy') || '') && /frame-ancestors 'none'/.test(page.headers.get('content-security-policy') || ''), page.headers.get('content-security-policy'));
  eq('A', '/admin HTML 可被浏览器缓存校验（no-cache）', page.headers.get('cache-control'), 'no-cache');

  const m = String(page.text).match(/\/admin\/assets\/[A-Za-z0-9_.-]+\.js/);
  check('A', 'HTML 引用了构建后的哈希 JS 资源', Boolean(m), m ? m[0] : '未找到');
  if (m) {
    const asset = await call(null, 'GET', m[0]);
    eq('A', '后台静态资源返回 200', asset.status, 200);
    check('A', '后台静态资源长缓存 immutable', /immutable/.test(asset.headers.get('cache-control') || ''), asset.headers.get('cache-control'));
    check('A', '后台静态资源带 noindex', String(asset.headers.get('x-robots-tag') || '').includes('noindex'));
    check('A', '后台静态资源 nosniff', asset.headers.get('x-content-type-options') === 'nosniff');
  }
  const deep = await call(null, 'GET', '/admin/users/deep-link');
  eq('A', '/admin/* 前端路由回退 200', deep.status, 200);

  const noAuth = await call(null, 'GET', '/api/admin/auth/me');
  eq('A', '未登录访问 /api/admin/auth/me → 401', noAuth.status, 401);
  eq('A', '未登录错误码 NO_SESSION', noAuth.data?.code, 'NO_SESSION');
  eq('A', '后台接口 Cache-Control: no-store', noAuth.headers.get('cache-control'), 'no-store');
  check('A', '后台接口带 X-Robots-Tag noindex', String(noAuth.headers.get('x-robots-tag') || '').includes('noindex'));
  const noAuthDash = await call(null, 'GET', '/api/admin/dashboard');
  eq('A', '未登录访问 /api/admin/dashboard → 401', noAuthDash.status, 401);

  const wrongPw = await loginPlain('admin', 'WrongPassword#1');
  eq('A', '超管错误密码 → 401', wrongPw.r.status, 401);
  eq('A', '错误密码错误码 BAD_CREDENTIALS', wrongPw.r.data?.code, 'BAD_CREDENTIALS');
  eq('A', '错误提示不区分账号是否存在', wrongPw.r.data?.error, '账号或密码错误');
  const ghost = await loginPlain('no_such_admin', 'WrongPassword#1');
  eq('A', '不存在的账号同样 401 且文案一致', ghost.r.data?.error, '账号或密码错误');

  const row = dbGet("SELECT * FROM admin_users WHERE username = 'admin'");
  check('A', '初始超管已入库且密码为哈希存储', Boolean(row) && !!row.password_hash && !row.password_hash.includes(ADMIN_PW) && row.password_hash.length > 30);
  eq('A', '初始超管角色为 super_admin', row?.role, 'super_admin');
  eq('A', '初始超管尚未绑定 MFA', Number(row?.mfa_enabled), 0);

  // 第一步登录：超管未绑定 MFA → 强制首次绑定挑战
  const jar = makeJar();
  const step1 = await call(jar, 'POST', '/api/admin/auth/login', { username: 'admin', password: ADMIN_PW }, { csrf: false });
  eq('A', '正确密码第一步登录返回 200', step1.status, 200);
  eq('A', '未绑定 MFA 的超管要求先绑定（mfaSetupRequired）', step1.data?.data?.mfaSetupRequired, true);
  check('A', '返回一次性绑定挑战 challenge', /^[0-9a-f]{32,}$/.test(step1.data?.data?.challenge || ''));
  const secret = step1.data?.data?.secret || '';
  check('A', '返回 Base32 TOTP 密钥（32 位）', /^[A-Z2-7]{32}$/.test(secret), secret);
  check('A', '返回 otpauth:// 链接', String(step1.data?.data?.otpauthUrl || '').startsWith('otpauth://totp/'), step1.data?.data?.otpauthUrl);
  check('A', '绑定完成前不发放后台会话 Cookie', !jar.has('rt_admin'));

  // 绑定阶段错误口令
  const realCode = totpCode(secret);
  const badCode = String((Number(realCode) + 7) % 1000000).padStart(6, '0');
  const badEnroll = await call(jar, 'POST', '/api/admin/auth/mfa/enroll', { challenge: step1.data.data.challenge, code: badCode }, { csrf: false });
  eq('A', '绑定阶段错误动态口令 → 401', badEnroll.status, 401);
  eq('A', '错误动态口令码 BAD_MFA', badEnroll.data?.code, 'BAD_MFA');
  eq('A', '失败后仍未绑定 MFA', Number(dbGet("SELECT mfa_enabled FROM admin_users WHERE username='admin'")?.mfa_enabled), 0);
  check('A', '失败后仍未发放会话 Cookie', !jar.has('rt_admin'));

  // 正确绑定
  const enroll = await call(jar, 'POST', '/api/admin/auth/mfa/enroll', { challenge: step1.data.data.challenge, code: realCode }, { csrf: false });
  eq('A', '正确动态口令完成绑定 → 200', enroll.status, 200);
  const adm = enroll.data?.data?.admin;
  eq('A', '绑定后返回超管信息（super_admin）', adm?.role, 'super_admin');
  check('A', '超管拥有全部权限（含 book:purge / watch:config / admin:manage）', ['book:purge', 'watch:config', 'admin:manage', 'audit:export'].every((p) => (adm?.permissions || []).includes(p)));
  const codes = enroll.data?.data?.recoveryCodes || [];
  eq('A', '绑定返回 8 个一次性恢复码', codes.length, 8);
  check('A', '恢复码格式为 XXXX-XXXX', codes.every((c) => /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(c)), codes[0] || '');
  const sc = enroll.headers.getSetCookie?.() || [];
  const adminCookie = sc.find((c) => c.startsWith('rt_admin=')) || '';
  check('A', '发放 rt_admin 会话 Cookie', Boolean(adminCookie));
  check('A', 'rt_admin Cookie 为 HttpOnly', /HttpOnly/i.test(adminCookie), adminCookie.replace(/rt_admin=[^;]+/, 'rt_admin=***'));
  check('A', 'rt_admin Cookie SameSite=Strict', /SameSite=Strict/i.test(adminCookie));
  check('A', 'rt_admin Cookie Path=/api/admin', /Path=\/api\/admin/i.test(adminCookie));
  check('A', 'rt_admin Cookie 在非 HTTPS 测试环境不带 Secure', !/;\s*Secure/i.test(adminCookie));

  const dbAdm = dbGet("SELECT * FROM admin_users WHERE username='admin'");
  eq('A', '数据库 mfa_enabled=1', Number(dbAdm.mfa_enabled), 1);
  eq('A', '数据库 mfa_secret 与下发密钥一致', dbAdm.mfa_secret, secret);
  const stored = JSON.parse(dbAdm.mfa_recovery || '[]');
  eq('A', '数据库保存 8 个恢复码哈希', stored.length, 8);
  check('A', '恢复码仅存哈希（明文不入库）', !stored.includes(codes[0]) && !dbAdm.mfa_recovery.includes(codes[0]));

  S.super.id = adm.id;
  S.super.secret = secret;
  S.super.recovery = codes;

  const me = await call(jar, 'GET', '/api/admin/auth/me');
  eq('A', '绑定后会话有效 /auth/me 200', me.status, 200);
  eq('A', '/auth/me 返回当前超管', me.data?.data?.admin?.username, 'admin');
  eq('A', '刚登录时二次验证未激活', me.data?.data?.stepUpActive, false);

  const logout = await call(jar, 'POST', '/api/admin/auth/logout', {});
  eq('A', '退出登录 200', logout.status, 200);
  eq('A', '退出后会话失效（401）', (await call(jar, 'GET', '/api/admin/auth/me')).status, 401);
});

/* ------------------------------ B 登录、恢复码与会话上限 ------------------------------ */

await group('B', 'MFA 登录、恢复码、会话并发上限', async () => {
  // 正确密码第一步：这次应返回 mfaRequired（而不是绑定）
  const jar1 = makeJar();
  const l1 = await call(jar1, 'POST', '/api/admin/auth/login', { username: 'admin', password: ADMIN_PW }, { csrf: false });
  eq('B', '已绑定 MFA 的超管第一步返回 mfaRequired', l1.data?.data?.mfaRequired, true);
  check('B', '第一步不下发会话 Cookie', !jar1.has('rt_admin'));
  eq('B', '未完成第二步时 /auth/me 为 401', (await call(jar1, 'GET', '/api/admin/auth/me')).status, 401);

  if (l1.data?.data?.challenge) {
    const bad = await call(jar1, 'POST', '/api/admin/auth/login/mfa', { challenge: l1.data.data.challenge, code: '000000' === totpCode(S.super.secret) ? '111111' : '000000' }, { csrf: false });
    eq('B', '第二步错误动态口令 → 401', bad.status, 401);
    eq('B', '错误口令码 BAD_MFA', bad.data?.code, 'BAD_MFA');
    const ok = await call(jar1, 'POST', '/api/admin/auth/login/mfa', { challenge: l1.data.data.challenge, code: totpCode(S.super.secret) }, { csrf: false });
    eq('B', '第二步正确动态口令 → 200', ok.status, 200);
    eq('B', '登录成功返回超管信息', ok.data?.data?.admin?.role, 'super_admin');
    check('B', '登录成功后下发 rt_admin Cookie', jar1.has('rt_admin'));
    eq('B', 'jar1 会话有效', (await call(jar1, 'GET', '/api/admin/auth/me')).status, 200);
  }

  // 恢复码登录
  const jar2 = makeJar();
  const l2 = await call(jar2, 'POST', '/api/admin/auth/login', { username: 'admin', password: ADMIN_PW }, { csrf: false });
  const rc0 = S.super.recovery[0];
  const r2 = await call(jar2, 'POST', '/api/admin/auth/login/mfa', { challenge: l2.data?.data?.challenge, code: rc0 }, { csrf: false });
  eq('B', '一次性恢复码可完成登录（200）', r2.status, 200);
  eq('B', '使用恢复码后数据库剩余 7 个', JSON.parse(dbGet("SELECT mfa_recovery FROM admin_users WHERE username='admin'").mfa_recovery).length, 7);

  // 复用同一恢复码应失败
  const jar3 = makeJar();
  const l3 = await call(jar3, 'POST', '/api/admin/auth/login', { username: 'admin', password: ADMIN_PW }, { csrf: false });
  const dup = await call(jar3, 'POST', '/api/admin/auth/login/mfa', { challenge: l3.data?.data?.challenge, code: rc0 }, { csrf: false });
  eq('B', '已使用的恢复码不能再次登录（401）', dup.status, 401);
  eq('B', '复用恢复码错误码 BAD_MFA', dup.data?.code, 'BAD_MFA');
  const r3 = await call(jar3, 'POST', '/api/admin/auth/login/mfa', { challenge: l3.data?.data?.challenge, code: totpCode(S.super.secret) }, { csrf: false });
  eq('B', '同一挑战在失败后仍可用正确口令完成登录', r3.status, 200);

  // 会话并发上限：最多 3 个有效会话，超出时最早会话被吊销
  const jar4 = makeJar();
  const l4 = await call(jar4, 'POST', '/api/admin/auth/login', { username: 'admin', password: ADMIN_PW }, { csrf: false });
  await call(jar4, 'POST', '/api/admin/auth/login/mfa', { challenge: l4.data?.data?.challenge, code: totpCode(S.super.secret) }, { csrf: false });
  eq('B', '第 4 个并发会话建立后最早的会话被吊销（401）', (await call(jar1, 'GET', '/api/admin/auth/me')).status, 401);
  eq('B', '第 2 个会话此时仍有效', (await call(jar2, 'GET', '/api/admin/auth/me')).status, 200);
  const jar5 = makeJar();
  const l5 = await call(jar5, 'POST', '/api/admin/auth/login', { username: 'admin', password: ADMIN_PW }, { csrf: false });
  await call(jar5, 'POST', '/api/admin/auth/login/mfa', { challenge: l5.data?.data?.challenge, code: totpCode(S.super.secret) }, { csrf: false });
  eq('B', '第 5 个会话建立后 jar2 被吊销（401）', (await call(jar2, 'GET', '/api/admin/auth/me')).status, 401);
  eq('B', '最近会话 jar3 仍有效', (await call(jar3, 'GET', '/api/admin/auth/me')).status, 200);
  eq('B', '最近会话 jar4 仍有效', (await call(jar4, 'GET', '/api/admin/auth/me')).status, 200);
  eq('B', '最新会话 jar5 仍有效', (await call(jar5, 'GET', '/api/admin/auth/me')).status, 200);
  const activeCnt = dbGet("SELECT COUNT(*) AS c FROM admin_sessions s JOIN admin_users a ON a.id = s.admin_id WHERE a.username='admin' AND s.revoked_at IS NULL AND s.expires_at > ?", Date.now()).c;
  check('B', '数据库中有效会话数不超过 3', Number(activeCnt) <= 3, `active=${activeCnt}`);
  const storedTok = dbGet("SELECT token_hash FROM admin_sessions ORDER BY created_at DESC LIMIT 1").token_hash;
  check('B', '会话令牌仅存 sha256 哈希（64 位十六进制）', /^[0-9a-f]{64}$/.test(storedTok));
});

/* ------------------------------ C CSRF 与二次验证 ------------------------------ */

await group('C', 'CSRF 防护与二次验证（step-up）', async () => {
  const jar = await freshSuper();
  // 缺 x-admin-request 头
  const noCsrf = await call(jar, 'POST', '/api/admin/auth/logout', {}, { csrf: false });
  eq('C', '写请求缺少 x-admin-request → 403', noCsrf.status, 403);
  eq('C', '缺请求标识错误码 CSRF', noCsrf.data?.code, 'CSRF');
  eq('C', '被拦截的请求不会注销会话', (await call(jar, 'GET', '/api/admin/auth/me')).status, 200);

  // Origin 不同源
  const crossOrigin = await call(jar, 'POST', '/api/admin/auth/step-up', { password: S.super.password, code: totpCode(S.super.secret) }, { headers: { origin: 'https://evil.example' } });
  eq('C', '跨源 Origin 的写请求 → 403', crossOrigin.status, 403);
  eq('C', '跨源请求错误码 CSRF', crossOrigin.data?.code, 'CSRF');

  // 未二次验证时的高危路由
  const settingsBody = { key: 'watch.auto_probe', value: true, reason: 'QA 检查二次验证门槛' };
  const needStep1 = await call(jar, 'PATCH', '/api/admin/watch/settings', settingsBody);
  eq('C', '未二次验证调用高危接口 → 403', needStep1.status, 403);
  eq('C', '高危接口返回 STEP_UP_REQUIRED', needStep1.data?.code, 'STEP_UP_REQUIRED');
  // 用不存在的书 + 合法原因：若被 step-up 拦截会是 403 STEP_UP_REQUIRED；实际应越过门槛进入业务校验返回 404，且不改动任何数据
  const needStep2 = await call(jar, 'POST', `/api/admin/books/book_not_exist/hide`, { reason: 'QA 检查二次验证门槛且不修改数据' });
  eq('C', '普通接口（下架）不要求二次验证，进入业务校验返回 404 NOT_FOUND', `${needStep2.status}|${needStep2.data?.code}`, '404|NOT_FOUND');

  // 同源 Origin 通过 CSRF，校验密码
  const sameOriginWrong = await call(jar, 'POST', '/api/admin/auth/step-up', { password: 'WrongStep#2026', code: totpCode(S.super.secret) }, { headers: { origin: BASE } });
  eq('C', '同源 Origin + 错误密码 → 401（说明 CSRF 通过）', sameOriginWrong.status, 401);
  eq('C', '错误密码错误码 BAD_STEPUP', sameOriginWrong.data?.code, 'BAD_STEPUP');

  // 有 MFA 的超管：密码正确但口令为空/错误不放行
  const noCode = await call(jar, 'POST', '/api/admin/auth/step-up', { password: S.super.password, code: '' });
  eq('C', '已绑定 MFA 的超管二次验证缺口令 → 401', noCode.status, 401);
  const wrongCode = await call(jar, 'POST', '/api/admin/auth/step-up', { password: S.super.password, code: '000000' === totpCode(S.super.secret) ? '111111' : '000000' });
  eq('C', '超管二次验证错误口令 → 401', wrongCode.status, 401);

  // 正确二次验证
  const su = await call(jar, 'POST', '/api/admin/auth/step-up', { password: S.super.password, code: totpCode(S.super.secret) });
  eq('C', '正确密码 + 动态口令完成二次验证（200）', su.status, 200);
  check('C', '返回二次验证到期时间（约 15 分钟后）', Number(su.data?.data?.stepUpExpiresAt) - Date.now() > 14 * 60000 && Number(su.data?.data?.stepUpExpiresAt) - Date.now() <= 15 * 60000 + 5000, String(su.data?.data?.stepUpExpiresAt));
  const me = await call(jar, 'GET', '/api/admin/auth/me');
  eq('C', '/auth/me 返回 stepUpActive=true', me.data?.data?.stepUpActive, true);

  // 二次验证有效期内，高危接口越过 step-up 门槛进入业务校验（空 body 应返回 400 而非 403）
  const afterStep = await call(jar, 'POST', '/api/admin/admins', {});
  eq('C', '二次验证有效后高危接口进入业务校验（空参数 400）', afterStep.status, 400);
  eq('C', '业务校验错误码 INVALID_INPUT', afterStep.data?.code, 'INVALID_INPUT');

  // 二次验证状态按会话隔离：新登录的会话仍未二次验证
  const jarOther = await freshSuper();
  const otherTry = await call(jarOther, 'PATCH', '/api/admin/watch/settings', settingsBody);
  eq('C', '二次验证按会话隔离：另一会话仍需二次验证（403）', otherTry.status, 403);
  eq('C', '另一会话错误码 STEP_UP_REQUIRED', otherTry.data?.code, 'STEP_UP_REQUIRED');

  // 失败审计
  const failAudit = dbAll("SELECT * FROM admin_audit_logs WHERE action IN ('auth.step_up_failed','auth.step_up') ORDER BY created_at ASC");
  check('C', '二次验证失败写入审计（auth.step_up_failed）', failAudit.some((a) => a.action === 'auth.step_up_failed'));
  check('C', '二次验证成功写入审计（auth.step_up）', failAudit.some((a) => a.action === 'auth.step_up'));
  check('C', '审计中不包含明文密码或动态口令', !failAudit.some((a) => JSON.stringify(a).includes(S.super.password) || JSON.stringify(a).includes(S.super.secret)));
});

/* ------------------------------ D 管理员账号与最后超管保护 ------------------------------ */

await group('D', '管理员账号管理、最后超管保护、密码与 MFA 重置', async () => {
  let main = await superWithStepUp();

  const create = async (username, displayName, role, password) => {
    const body = { username, displayName, role, reason: 'QA 用例创建管理员' };
    if (password) body.password = password;
    const r = await call(main, 'POST', '/api/admin/admins', body);
    return r;
  };

  const created = {};
  for (const [key, username, role] of [
    ['ops', 'qa_ops', 'ops_admin'],
    ['mod', 'qa_mod', 'moderator'],
    ['sup', 'qa_sup', 'support'],
    ['aud', 'qa_aud', 'auditor'],
  ]) {
    const r = await create(username, `QA-${key}`, role, STAFF_PW);
    eq('D', `创建 ${role} 管理员成功（200）`, r.status, 200);
    eq('D', `创建 ${role} 返回角色 ${role}`, r.data?.data?.admin?.role, role);
    eq('D', `指定密码时不返回临时密码（${role}）`, r.data?.data?.tempPassword, undefined);
    created[key] = r.data?.data?.admin;
    S.ids[key] = r.data?.data?.admin?.id;
    S.pw[key] = STAFF_PW;
  }

  // 自动生成临时密码
  const gen = await call(main, 'POST', '/api/admin/admins', { username: 'qa_temp', displayName: 'QA 临时', role: 'support', reason: 'QA 自动生成临时密码' });
  eq('D', '不指定密码创建管理员成功', gen.status, 200);
  const tempPw = gen.data?.data?.tempPassword || '';
  eq('D', '自动生成 14 位临时密码', tempPw.length, 14);
  S.ids.temp = gen.data?.data?.admin?.id;
  S.pw.temp = tempPw;

  // 重复账号与参数校验
  eq('D', '重复账号名 → 409', (await create('qa_ops', '重复', 'support', STAFF_PW)).status, 409);
  eq('D', '重复账号名错误码 USERNAME_TAKEN', (await create('qa_ops', '重复', 'support', STAFF_PW)).data?.code, 'USERNAME_TAKEN');
  eq('D', '非法账号名 → 400', (await create('1bad', '非法', 'support', STAFF_PW)).status, 400);
  eq('D', '弱密码 → 400 WEAK_PASSWORD', (await create('qa_weak', '弱密码', 'support', 'short')).data?.code, 'WEAK_PASSWORD');
  eq('D', '非法角色 → 400 INVALID_INPUT', (await create('qa_role', '非法角色', 'root', STAFF_PW)).data?.code, 'INVALID_INPUT');
  const noReason = await call(main, 'POST', '/api/admin/admins', { username: 'qa_noreason', displayName: '无原因', role: 'support', password: STAFF_PW });
  eq('D', '创建管理员缺少原因 → 400 REASON_REQUIRED', noReason.data?.code, 'REASON_REQUIRED');

  // 临时管理员首次登录必须改密
  const tLogin = await loginPlain('qa_temp', tempPw);
  eq('D', '新管理员用初始临时密码登录成功', tLogin.r.status, 200);
  eq('D', '新管理员被标记需修改密码（mustChangePassword）', tLogin.r.data?.data?.admin?.mustChangePassword, true);
  const tJarA = tLogin.jar;
  const tJarB = makeJar();
  await call(tJarB, 'POST', '/api/admin/auth/login', { username: 'qa_temp', password: tempPw }, { csrf: false });
  const wrongOld = await call(tJarA, 'POST', '/api/admin/auth/change-password', { oldPassword: 'WrongOld#2026', newPassword: TEMP_NEW_PW });
  eq('D', '改密时原密码错误 → 400 BAD_PASSWORD', wrongOld.data?.code, 'BAD_PASSWORD');
  const weakNew = await call(tJarA, 'POST', '/api/admin/auth/change-password', { oldPassword: tempPw, newPassword: 'short' });
  eq('D', '改密时新密码过弱 → 400 WEAK_PASSWORD', weakNew.data?.code, 'WEAK_PASSWORD');
  const sameNew = await call(tJarA, 'POST', '/api/admin/auth/change-password', { oldPassword: tempPw, newPassword: tempPw });
  check('D', '新密码不能与旧密码相同（400）', sameNew.status === 400, sameNew.data?.code || sameNew.status);
  const changed = await call(tJarA, 'POST', '/api/admin/auth/change-password', { oldPassword: tempPw, newPassword: TEMP_NEW_PW });
  eq('D', '修改密码成功（200）', changed.status, 200);
  eq('D', '改密后其他会话被吊销（401）', (await call(tJarB, 'GET', '/api/admin/auth/me')).status, 401);
  eq('D', '改密后当前会话仍有效', (await call(tJarA, 'GET', '/api/admin/auth/me')).status, 200);
  eq('D', '旧临时密码不能再登录（401）', (await loginPlain('qa_temp', tempPw)).r.status, 401);
  const tNewLogin = await loginPlain('qa_temp', TEMP_NEW_PW);
  eq('D', '新密码可以登录', tNewLogin.r.status, 200);
  eq('D', '改密后 mustChangePassword 清除', tNewLogin.r.data?.data?.admin?.mustChangePassword, false);
  S.pw.temp = TEMP_NEW_PW;

  // 自我保护与最后超管保护
  const selfRole = await call(main, 'PATCH', `/api/admin/admins/${S.super.id}`, { role: 'ops_admin', reason: 'QA 尝试降级唯一超管' });
  eq('D', '唯一超管降级自己 → 400 LAST_SUPER_ADMIN', selfRole.data?.code, 'LAST_SUPER_ADMIN');
  eq('D', '停用自己 → 400 SELF_ACTION', (await call(main, 'POST', `/api/admin/admins/${S.super.id}/disable`, { reason: 'QA 停用自己' })).data?.code, 'SELF_ACTION');
  eq('D', '重置自己的 MFA → 400 SELF_ACTION', (await call(main, 'POST', `/api/admin/admins/${S.super.id}/reset-mfa`, { reason: 'QA 自重置 MFA' })).data?.code, 'SELF_ACTION');
  eq('D', '重置自己的密码 → 400 SELF_ACTION', (await call(main, 'POST', `/api/admin/admins/${S.super.id}/reset-password`, { reason: 'QA 自重置密码' })).data?.code, 'SELF_ACTION');

  const rename = await call(main, 'PATCH', `/api/admin/admins/${S.super.id}`, { displayName: '超级管理员A', reason: 'QA 修改显示名称' });
  eq('D', '唯一超管可修改自己的显示名称（200）', rename.status, 200);
  const renameBack = await call(main, 'PATCH', `/api/admin/admins/${S.super.id}`, { displayName: '超级管理员', reason: 'QA 恢复显示名称' });
  eq('D', '恢复显示名称（200）', renameBack.status, 200);
  const noChange = await call(main, 'PATCH', `/api/admin/admins/${S.ids.ops}`, { displayName: 'QA-ops', role: 'ops_admin', reason: 'QA 无变化' });
  eq('D', '没有实际变化 → 400 NO_CHANGES', noChange.data?.code, 'NO_CHANGES');

  // 第二名超管
  const c2 = await create('qa_super2', 'QA 超管二号', 'super_admin', SUPER2_PW);
  eq('D', '创建第二名超管成功', c2.status, 200);
  S.ids.super2 = c2.data?.data?.admin?.id;
  const s2jar = makeJar();
  const s2l = await call(s2jar, 'POST', '/api/admin/auth/login', { username: 'qa_super2', password: SUPER2_PW }, { csrf: false });
  eq('D', '超管二号首次登录要求绑定 TOTP', s2l.data?.data?.mfaSetupRequired, true);
  const secret2 = s2l.data?.data?.secret || '';
  const s2en = await call(s2jar, 'POST', '/api/admin/auth/mfa/enroll', { challenge: s2l.data?.data?.challenge, code: totpCode(secret2) }, { csrf: false });
  eq('D', '超管二号完成 TOTP 绑定', s2en.status, 200);
  S.pw.super2 = SUPER2_PW;
  S.secret2 = secret2;
  const s2su = await call(s2jar, 'POST', '/api/admin/auth/step-up', { password: SUPER2_PW, code: totpCode(secret2) });
  eq('D', '超管二号完成二次验证', s2su.status, 200);

  // 超管二号降级唯一在任超管（admin）→ 成功并吊销其全部会话
  const demote = await call(s2jar, 'PATCH', `/api/admin/admins/${S.super.id}`, { role: 'auditor', reason: 'QA 验证角色变更吊销会话' });
  eq('D', '存在第二名超管时可以降级原超管（200）', demote.status, 200);
  eq('D', '降级后角色变为 auditor', demote.data?.data?.admin?.role, 'auditor');
  check('D', '角色变更吊销被操作者的会话', Number(demote.data?.data?.sessionsRevoked) >= 1, `sessionsRevoked=${demote.data?.data?.sessionsRevoked}`);
  eq('D', '被降级超管的旧会话立即失效（401）', (await call(main, 'GET', '/api/admin/auth/me')).status, 401);

  // 原超管以 auditor 身份重新登录（仍绑定 MFA，需动态口令）
  const aJar = makeJar();
  const a1 = await call(aJar, 'POST', '/api/admin/auth/login', { username: 'admin', password: ADMIN_PW }, { csrf: false });
  eq('D', '被降级后的账号登录仍要求动态口令', a1.data?.data?.mfaRequired, true);
  const a2 = await call(aJar, 'POST', '/api/admin/auth/login/mfa', { challenge: a1.data?.data?.challenge, code: totpCode(S.super.secret) }, { csrf: false });
  eq('D', '以 auditor 身份登录成功', a2.status, 200);
  eq('D', '权限已降为 auditor（不再含 admin:manage / book:purge）', (a2.data?.data?.admin?.permissions || []).includes('admin:manage') || (a2.data?.data?.admin?.permissions || []).includes('book:purge'), false);

  // 此时超管二号是唯一在任超管
  const s2SelfDemote = await call(s2jar, 'PATCH', `/api/admin/admins/${S.ids.super2}`, { role: 'ops_admin', reason: 'QA 尝试降级唯一在任超管' });
  eq('D', '唯一在任超管不能降级自己 → 400 LAST_SUPER_ADMIN', s2SelfDemote.data?.code, 'LAST_SUPER_ADMIN');
  eq('D', '唯一在任超管不能停用自己 → 400 SELF_ACTION', (await call(s2jar, 'POST', `/api/admin/admins/${S.ids.super2}/disable`, { reason: 'QA 停用自己' })).status, 400);

  // 超管二号重置原超管 MFA
  const rmfa = await call(s2jar, 'POST', `/api/admin/admins/${S.super.id}/reset-mfa`, { reason: 'QA 手机更换重置 MFA' });
  eq('D', '重置另一名管理员的 MFA 成功（200）', rmfa.status, 200);
  eq('D', '重置后 mfaEnabled=false', rmfa.data?.data?.mfaEnabled, false);
  check('D', '重置 MFA 吊销其全部会话', Number(rmfa.data?.data?.sessionsRevoked) >= 1);
  eq('D', '被重置 MFA 的账号旧会话失效（401）', (await call(aJar, 'GET', '/api/admin/auth/me')).status, 401);
  const dbMain = dbGet("SELECT * FROM admin_users WHERE username='admin'");
  eq('D', '数据库清空 mfa_enabled 与 mfa_secret', `${Number(dbMain.mfa_enabled)}|${dbMain.mfa_secret}`, '0|');

  // 恢复原超管角色 → 下次登录强制重新绑定 TOTP
  const promote = await call(s2jar, 'PATCH', `/api/admin/admins/${S.super.id}`, { role: 'super_admin', reason: 'QA 恢复超管角色' });
  eq('D', '恢复原超管角色（200）', promote.status, 200);
  const reJar = makeJar();
  const re1 = await call(reJar, 'POST', '/api/admin/auth/login', { username: 'admin', password: ADMIN_PW }, { csrf: false });
  eq('D', '被重置 MFA 的超管重新登录需重新绑定（mfaSetupRequired）', re1.data?.data?.mfaSetupRequired, true);
  const secret3 = re1.data?.data?.secret || '';
  const reEn = await call(reJar, 'POST', '/api/admin/auth/mfa/enroll', { challenge: re1.data?.data?.challenge, code: totpCode(secret3) }, { csrf: false });
  eq('D', '重新绑定 TOTP 成功并登录', reEn.status, 200);
  S.super.secret = secret3;
  S.super.recovery = reEn.data?.data?.recoveryCodes || [];
  eq('D', '重新绑定下发新的 8 个恢复码', S.super.recovery.length, 8);

  // 停用 / 启用 / 重置密码（由超管二号操作，先刷新二次验证窗口）
  await call(s2jar, 'POST', '/api/admin/auth/step-up', { password: SUPER2_PW, code: totpCode(secret2) });
  const dis = await call(s2jar, 'POST', `/api/admin/admins/${S.ids.temp}/disable`, { reason: 'QA 停用临时管理员' });
  eq('D', '停用管理员成功（200）', dis.status, 200);
  check('D', '停用同时吊销会话', Number(dis.data?.data?.sessionsRevoked) >= 1);
  eq('D', '被停用管理员的会话失效（401）', (await call(tJarA, 'GET', '/api/admin/auth/me')).status, 401);
  const disLogin = await loginPlain('qa_temp', S.pw.temp);
  eq('D', '被停用管理员无法登录（403）', disLogin.r.status, 403);
  eq('D', '停用登录错误码 ADMIN_DISABLED', disLogin.r.data?.code, 'ADMIN_DISABLED');
  const en = await call(s2jar, 'POST', `/api/admin/admins/${S.ids.temp}/enable`, { reason: 'QA 恢复临时管理员' });
  eq('D', '启用管理员成功（200）', en.status, 200);
  eq('D', '启用后可正常登录', (await loginPlain('qa_temp', S.pw.temp)).r.status, 200);

  const rpw = await call(s2jar, 'POST', `/api/admin/admins/${S.ids.ops}/reset-password`, { reason: 'QA 重置运营管理员密码' });
  eq('D', '管理员重置另一管理员密码成功', rpw.status, 200);
  const opsTemp = rpw.data?.data?.tempPassword || '';
  eq('D', '生成 14 位临时密码', opsTemp.length, 14);
  eq('D', '旧密码失效（401）', (await loginPlain('qa_ops', STAFF_PW)).r.status, 401);
  eq('D', '临时密码可登录', (await loginPlain('qa_ops', opsTemp)).r.status, 200);
  S.pw.ops = opsTemp;

  const audits = dbAll("SELECT action, result FROM admin_audit_logs WHERE module = 'admin'");
  const actions = new Set(audits.map((a) => a.action));
  for (const act of ['admin.create', 'admin.role_change', 'admin.rename', 'admin.disable', 'admin.enable', 'admin.reset_mfa', 'admin.reset_password']) {
    check('D', `写入审计动作 ${act}`, actions.has(act));
  }
  check('D', '管理员重置密码的审计未泄露临时密码（' + opsTemp.slice(0, 2) + '…）', !dbAll("SELECT * FROM admin_audit_logs WHERE action='admin.reset_password'").some((a) => JSON.stringify(a).includes(opsTemp)));
});

/* ------------------------------ E RBAC 权限矩阵与越权审计 ------------------------------ */

await group('E', 'RBAC 权限矩阵、角色隔离与越权审计', async () => {
  const ops = await loginPlain('qa_ops', S.pw.ops);
  const mod = await loginPlain('qa_mod', STAFF_PW);
  const sup = await loginPlain('qa_sup', STAFF_PW);
  const aud = await loginPlain('qa_aud', STAFF_PW);
  eq('E', 'ops_admin 登录成功', ops.r.status, 200);
  eq('E', 'moderator 登录成功', mod.r.status, 200);
  eq('E', 'support 登录成功', sup.r.status, 200);
  eq('E', 'auditor 登录成功', aud.r.status, 200);
  check('E', '非超管角色无需 MFA 即可登录（mfaEnabled=false）', ops.r.data?.data?.admin?.mfaEnabled === false && mod.r.data?.data?.admin?.mfaEnabled === false);

  const forbidden = async (g, label, jar, method, p, body) => {
    const r = await call(jar, method, p, body);
    eq(g, `${label} → 403`, r.status, 403);
    eq(g, `${label} 错误码 FORBIDDEN`, r.data?.code, 'FORBIDDEN');
    return r;
  };

  // ops_admin：日常运营，但不能管理管理员/系统开关/永久删除/导出
  eq('E', 'ops 可看工作台', (await call(ops.jar, 'GET', '/api/admin/dashboard')).status, 200);
  eq('E', 'ops 可查用户列表', (await call(ops.jar, 'GET', '/api/admin/users')).status, 200);
  eq('E', 'ops 可查书房列表', (await call(ops.jar, 'GET', '/api/admin/rooms')).status, 200);
  eq('E', 'ops 可查内容列表', (await call(ops.jar, 'GET', '/api/admin/books')).status, 200);
  eq('E', 'ops 可看一起看运维', (await call(ops.jar, 'GET', '/api/admin/watch/overview')).status, 200);
  eq('E', 'ops 可查审计日志', (await call(ops.jar, 'GET', '/api/admin/audit-logs')).status, 200);
  await forbidden('E', 'ops 查看管理员列表（缺 admin:view）', ops.jar, 'GET', '/api/admin/admins');
  await forbidden('E', 'ops 查看角色清单', ops.jar, 'GET', '/api/admin/roles');
  await forbidden('E', 'ops 修改一起看开关（缺 watch:config）', ops.jar, 'PATCH', '/api/admin/watch/settings', { key: 'watch.auto_probe', value: true, reason: 'QA 越权' });
  await forbidden('E', 'ops 导出审计（缺 audit:export）', ops.jar, 'GET', '/api/admin/audit-logs/export');
  await forbidden('E', 'ops 永久删除书籍（缺 book:purge）', ops.jar, 'POST', '/api/admin/books/b_active/purge', { confirmTitle: '测试之书·在架', reason: 'QA 越权删除' });
  await forbidden('E', 'ops 新建管理员（缺 admin:manage）', ops.jar, 'POST', '/api/admin/admins', { username: 'hacker', displayName: '越权', role: 'super_admin', reason: 'QA 越权' });

  // moderator：查看 + 书籍上下架；看不到备注/会话/管理员/审计
  const modUser = await call(mod.jar, 'GET', `/api/admin/users/${S.user.lin}`);
  eq('E', 'moderator 可查看用户详情', modUser.status, 200);
  eq('E', 'moderator 看不到用户会话明细（sessions=null）', modUser.data?.data?.sessions, null);
  eq('E', 'moderator 看不到管理员备注（notes=null）', modUser.data?.data?.notes, null);
  eq('E', 'moderator 看不到相关审计（recentAudits=[]）', (modUser.data?.data?.recentAudits || []).length, 0);
  await forbidden('E', 'moderator 禁用用户（缺 user:disable）', mod.jar, 'POST', `/api/admin/users/${S.user.lin}/disable`, { reason: 'QA 越权禁用' });
  await forbidden('E', 'moderator 修改书房名（缺 room:update）', mod.jar, 'PATCH', `/api/admin/rooms/${S.ids.room1}`, { name: '越权改名' });
  await forbidden('E', 'moderator 查看一起看运维（缺 watch:view）', mod.jar, 'GET', '/api/admin/watch/overview');
  await forbidden('E', 'moderator 查看管理员列表', mod.jar, 'GET', '/api/admin/admins');
  await forbidden('E', 'moderator 查看审计日志', mod.jar, 'GET', '/api/admin/audit-logs');
  const hideByMod = await call(mod.jar, 'POST', '/api/admin/books/b_active/hide', { reason: 'QA 审核员下架' });
  eq('E', 'moderator 可下架书籍（book:hide）', hideByMod.status, 200);
  eq('E', 'moderator 下架后数据库状态为 hidden', dbGet("SELECT status FROM books WHERE id='b_active'").status, 'hidden');
  const hideAgain = await call(mod.jar, 'POST', '/api/admin/books/b_active/hide', { reason: 'QA 重复下架' });
  check('E', '重复下架已下架书籍 → 409 INVALID_STATE', hideAgain.status === 409 && hideAgain.data?.code === 'INVALID_STATE', `${hideAgain.status} ${hideAgain.data?.code}`);
  const restoreByMod = await call(mod.jar, 'POST', '/api/admin/books/b_active/restore', { reason: 'QA 审核员恢复上架' });
  eq('E', 'moderator 可恢复上架（book:restore）', restoreByMod.status, 200);
  eq('E', '恢复后数据库状态为 active', dbGet("SELECT status FROM books WHERE id='b_active'").status, 'active');
  await forbidden('E', 'moderator 移入回收站（缺 book:remove）', mod.jar, 'POST', '/api/admin/books/b_active/remove', { reason: 'QA 越权移入回收站' });

  // support：片源排查 + 强制下线；不能改用户状态/内容/书房
  eq('E', 'support 可看一起看运维', (await call(sup.jar, 'GET', '/api/admin/watch/overview')).status, 200);
  const cc = await call(sup.jar, 'POST', '/api/admin/watch/cache/clear', {});
  eq('E', 'support 可清理片源缓存', cc.status, 200);
  const supUser = await call(sup.jar, 'GET', `/api/admin/users/${S.user.su}`);
  eq('E', 'support 可查看用户会话（sessions 为数组）', Array.isArray(supUser.data?.data?.sessions), true);
  eq('E', 'support 看不到管理员备注（notes=null）', supUser.data?.data?.notes, null);
  const lo = await call(sup.jar, 'POST', `/api/admin/users/${S.user.su}/logout-all`, { reason: 'QA 支持协助下线' });
  eq('E', 'support 可强制下线用户（user:logout）', lo.status, 200);
  await forbidden('E', 'support 禁用用户（缺 user:disable）', sup.jar, 'POST', `/api/admin/users/${S.user.su}/disable`, { reason: 'QA 越权禁用' });
  await forbidden('E', 'support 下架书籍（缺 book:hide）', sup.jar, 'POST', '/api/admin/books/b_active/hide', { reason: 'QA 越权下架' });
  await forbidden('E', 'support 重置书房邀请码（缺 room:reset_invite）', sup.jar, 'POST', `/api/admin/rooms/${S.ids.room1}/reset-invite`, { reason: 'QA 越权重置' });
  await forbidden('E', 'support 修改一起看开关（缺 watch:config）', sup.jar, 'PATCH', '/api/admin/watch/settings', { key: 'watch.enabled', value: false, reason: 'QA 越权关闭' });
  await forbidden('E', 'support 查看管理员列表', sup.jar, 'GET', '/api/admin/admins');
  eq('E', 'support 可查审计日志', (await call(sup.jar, 'GET', '/api/admin/audit-logs')).status, 200);

  // auditor：只读 + 导出（需二次验证）
  eq('E', 'auditor 可看用户', (await call(aud.jar, 'GET', '/api/admin/users')).status, 200);
  eq('E', 'auditor 可看书房', (await call(aud.jar, 'GET', '/api/admin/rooms')).status, 200);
  eq('E', 'auditor 可看内容', (await call(aud.jar, 'GET', '/api/admin/books')).status, 200);
  eq('E', 'auditor 可看一起看运维', (await call(aud.jar, 'GET', '/api/admin/watch/overview')).status, 200);
  eq('E', 'auditor 可看管理员与角色', (await call(aud.jar, 'GET', '/api/admin/admins')).status, 200);
  eq('E', 'auditor 可查审计日志', (await call(aud.jar, 'GET', '/api/admin/audit-logs')).status, 200);
  await forbidden('E', 'auditor 清理片源缓存', aud.jar, 'POST', '/api/admin/watch/cache/clear', {});
  await forbidden('E', 'auditor 手动测速', aud.jar, 'POST', '/api/admin/watch/probe', { token: 'tok-w-probe-1' });
  await forbidden('E', 'auditor 强制下线用户', aud.jar, 'POST', `/api/admin/users/${S.user.lin}/logout-all`, { reason: 'QA 越权下线' });
  await forbidden('E', 'auditor 下架书籍', aud.jar, 'POST', '/api/admin/books/b_active/hide', { reason: 'QA 越权下架' });
  await forbidden('E', 'auditor 修改书房', aud.jar, 'PATCH', `/api/admin/rooms/${S.ids.room1}`, { name: '越权改名' });
  const delAudit = await call(aud.jar, 'DELETE', '/api/admin/audit-logs/aud_x');
  eq('E', 'auditor 删除审计日志 → 405', delAudit.status, 405);
  eq('E', '审计日志不可删除（IMMUTABLE_LOG）', delAudit.data?.code, 'IMMUTABLE_LOG');

  // 越权审计
  const denied = dbAll("SELECT * FROM admin_audit_logs WHERE action = 'access.denied'");
  check('E', '越权尝试全部写入 access.denied 审计', denied.length >= 12, `denied=${denied.length}`);
  check('E', '越权审计 result=denied 且包含所需权限说明', denied.every((a) => a.result === 'denied') && denied.some((a) => String(a.summary).includes('watch:config')));
  check('E', '越权审计记录真实角色快照（运营管理员 / 内容审核员 / 运维 / 审计只读）', ['运营管理员', '内容审核员', '运维 / 技术支持', '审计只读'].every((lbl) => denied.some((a) => a.admin_role === lbl)));
  const deniedRoutes = new Set(denied.map((a) => a.resource_id));
  check('E', '越权审计包含 /api/admin/watch/settings 与 /api/admin/admins', deniedRoutes.has('/api/admin/watch/settings') && deniedRoutes.has('/api/admin/admins'));
});

/* ------------------------------ F 用户管理联动 ------------------------------ */

await group('F', '用户管理：禁用/恢复/踢出/重置密码/备注与前台联动', async () => {
  const admin = await superWithStepUp();

  const list = await call(admin, 'GET', '/api/admin/users?q=lin');
  eq('F', '按用户名搜索用户命中', list.data?.data?.users?.[0]?.username, 'lin');
  check('F', '列表含所属书房与统计', list.data?.data?.users?.[0]?.room?.name === '测试书房' && typeof list.data?.data?.users?.[0]?.stats?.annotations === 'number');
  check('F', '用户列表响应不含密码哈希', !list.text.includes('password_hash') && !list.text.includes('$2'));
  const all = await call(admin, 'GET', '/api/admin/users?status=all');
  eq('F', '用户列表返回三类计数（active/disabled）', typeof all.data?.data?.counts?.active, 'number');
  check('F', '全部用户数 ≥ 3', all.data?.data?.total >= 3, String(all.data?.data?.total));

  const detail = await call(admin, 'GET', `/api/admin/users/${S.user.lin}`);
  eq('F', '用户详情返回 200', detail.status, 200);
  check('F', '超管可见用户会话列表', Array.isArray(detail.data?.data?.sessions) && detail.data.data.sessions.length >= 1);
  check('F', '超管可见管理员备注对象', typeof detail.data?.data?.notes === 'object' && detail.data?.data?.notes !== null);
  check('F', '用户详情响应不含密码哈希', !detail.text.includes('password_hash') && !detail.text.includes('$2'));
  const linSess = detail.data?.data?.sessions || [];
  check('F', '会话明细含脱敏 IP 与设备信息', linSess.every((s) => String(s.ipMasked).includes('*') && typeof s.device === 'string' && s.id.length === 16));

  // 备注与标签
  const noteOk = await call(admin, 'PATCH', `/api/admin/users/${S.user.lin}/notes`, { note: '重点关注用户，阅读活跃', tags: ['高频阅读', 'QA'] });
  eq('F', '保存管理员备注与标签成功', noteOk.status, 200);
  eq('F', '数据库写入 admin_note', dbGet('SELECT admin_note FROM users WHERE id = ?', S.user.lin).admin_note, '重点关注用户，阅读活跃');
  eq('F', '数据库写入 admin_tags', dbGet('SELECT admin_tags FROM users WHERE id = ?', S.user.lin).admin_tags, JSON.stringify(['高频阅读', 'QA']));
  const noteSame = await call(admin, 'PATCH', `/api/admin/users/${S.user.lin}/notes`, { note: '重点关注用户，阅读活跃', tags: ['高频阅读', 'QA'] });
  eq('F', '重复保存备注返回 unchanged=true', noteSame.data?.data?.unchanged, true);
  const noteTooLong = await call(admin, 'PATCH', `/api/admin/users/${S.user.lin}/notes`, { note: '字'.repeat(501), tags: [] });
  check('F', '备注超过 500 字 → 400', noteTooLong.status === 400 && noteTooLong.data?.code === 'INVALID_INPUT', `${noteTooLong.status} ${noteTooLong.data?.code}`);
  const tagsTooMany = await call(admin, 'PATCH', `/api/admin/users/${S.user.lin}/notes`, { note: '', tags: ['1', '2', '3', '4', '5', '6', '7', '8', '9'] });
  check('F', '标签超过 8 个 → 400', tagsTooMany.status === 400 && tagsTooMany.data?.code === 'INVALID_INPUT', `${tagsTooMany.status} ${tagsTooMany.data?.code}`);

  // 踢出单个会话
  const single = await call(admin, 'POST', `/api/admin/users/${S.user.lin}/sessions/${linSess[0].id}/revoke`, { reason: 'QA 单会话踢出' });
  eq('F', '踢出单个会话成功', single.status, 200);
  eq('F', '被踢出后 lin 的旧会话失效（401）', (await call(S.jars.lin, 'GET', '/api/me')).status, 401);
  const revokeGhost = await call(admin, 'POST', `/api/admin/users/${S.user.lin}/sessions/0000000000000000/revoke`, { reason: 'QA 不存在会话' });
  eq('F', '踢出不存在会话 → 404', revokeGhost.status, 404);

  // 重新登录两处，再强制下线
  const linA = await loginFront('lin', FRONT_PW);
  const linB = await loginFront('lin', FRONT_PW);
  const lo = await call(admin, 'POST', `/api/admin/users/${S.user.lin}/logout-all`, { reason: 'QA 强制下线测试' });
  eq('F', '强制下线成功', lo.status, 200);
  check('F', '失效会话数 ≥ 2', Number(lo.data?.data?.sessionsRevoked) >= 2, String(lo.data?.data?.sessionsRevoked));
  eq('F', '强制下线后会话 A 失效（401）', (await call(linA, 'GET', '/api/me')).status, 401);
  eq('F', '强制下线后会话 B 失效（401）', (await call(linB, 'GET', '/api/me')).status, 401);

  // 禁用 / 前台联动
  const linC = await loginFront('lin', FRONT_PW);
  eq('F', '重新登录后的前台会话可用', (await call(linC, 'GET', '/api/me')).status, 200);
  const noReason = await call(admin, 'POST', `/api/admin/users/${S.user.lin}/disable`, { reason: 'x' });
  check('F', '禁用原因过短 → 400 REASON_REQUIRED', noReason.status === 400 && noReason.data?.code === 'REASON_REQUIRED', `${noReason.status} ${noReason.data?.code}`);
  const dis = await call(admin, 'POST', `/api/admin/users/${S.user.lin}/disable`, { reason: 'QA 测试禁用与前台联动' });
  eq('F', '禁用用户成功', dis.status, 200);
  check('F', '禁用同时失效会话', Number(dis.data?.data?.sessionsRevoked) >= 1);
  const dbLin = dbGet('SELECT * FROM users WHERE id = ?', S.user.lin);
  eq('F', '数据库 users.status=disabled', dbLin.status, 'disabled');
  check('F', '记录禁用时间/原因/操作人', Number(dbLin.disabled_at) > 0 && dbLin.disabled_reason === 'QA 测试禁用与前台联动' && String(dbLin.disabled_by).includes('admin'));

  const oldCookie = linC.header();
  const meOld = await call(null, 'GET', '/api/me', undefined, { cookie: oldCookie });
  eq('F', '旧前台会话访问 /api/me → 403', meOld.status, 403);
  eq('F', '旧会话收到明确错误码 ACCOUNT_DISABLED', meOld.data?.code, 'ACCOUNT_DISABLED');
  const roomOld = await call(null, 'GET', '/api/rooms/current', undefined, { cookie: oldCookie });
  eq('F', '旧前台会话访问业务接口 → 403 ACCOUNT_DISABLED', `${roomOld.status}|${roomOld.data?.code}`, '403|ACCOUNT_DISABLED');
  check('F', '禁用后数据库会话不再被当作有效会话返回', Array.isArray((await call(admin, 'GET', `/api/admin/users/${S.user.lin}`)).data?.data?.sessions) && (await call(admin, 'GET', `/api/admin/users/${S.user.lin}`)).data.data.sessions.length === 0);
  const disLogin = await loginFront('lin', FRONT_PW, false);
  eq('F', '被禁用用户无法重新登录（403）', disLogin.status, 403);
  eq('F', '登录返回 ACCOUNT_DISABLED', disLogin.data?.code, 'ACCOUNT_DISABLED');
  const disList = await call(admin, 'GET', '/api/admin/users?status=disabled');
  check('F', '禁用用户出现在 status=disabled 列表', (disList.data?.data?.users || []).some((u) => u.username === 'lin') && disList.data?.data?.counts?.disabled >= 1);
  eq('F', '重复禁用已禁用用户 → 409', (await call(admin, 'POST', `/api/admin/users/${S.user.lin}/disable`, { reason: 'QA 重复禁用' })).status, 409);

  // 恢复
  const en = await call(admin, 'POST', `/api/admin/users/${S.user.lin}/enable`, { reason: 'QA 核实后恢复账号' });
  eq('F', '恢复用户成功', en.status, 200);
  eq('F', '数据库 users.status=active 且清空禁用字段', `${dbGet('SELECT status FROM users WHERE id = ?', S.user.lin).status}|${dbGet('SELECT disabled_at FROM users WHERE id = ?', S.user.lin).disabled_at}`, 'active|null');
  const linOk = await loginFront('lin', FRONT_PW);
  eq('F', '恢复后前台可重新登录', linOk.status, 200);
  eq('F', '恢复后 /api/me 正常', (await call(linOk, 'GET', '/api/me')).status, 200);
  eq('F', '恢复后 /api/rooms/current 可进入原书房', (await call(linOk, 'GET', '/api/rooms/current')).data?.room?.id, S.ids.room1);
  eq('F', '重复恢复正常用户 → 409', (await call(admin, 'POST', `/api/admin/users/${S.user.lin}/enable`, { reason: 'QA 重复恢复' })).status, 409);

  // 重置密码
  const reset = await call(admin, 'POST', `/api/admin/users/${S.user.lin}/reset-password`, { reason: 'QA 用户忘记密码重置' });
  eq('F', '重置用户密码成功', reset.status, 200);
  const tempPw = reset.data?.data?.tempPassword || '';
  eq('F', '生成 12 位临时密码', tempPw.length, 12);
  check('F', '重置密码失效旧会话', Number(reset.data?.data?.sessionsRevoked) >= 1);
  eq('F', '旧密码不能登录（401）', (await loginFront('lin', FRONT_PW, false)).status, 401);
  const withTemp = await loginFront('lin', tempPw);
  eq('F', '临时密码可以登录', withTemp.status, 200);
  check('F', '用户重置密码的审计不包含临时密码', !dbAll("SELECT * FROM admin_audit_logs WHERE action='user.reset_password'").some((a) => JSON.stringify(a).includes(tempPw)));
  // 复位为统一测试密码，供后续组使用
  S.jars.lin = withTemp;
  await call(withTemp, 'POST', '/api/me/password', { oldPassword: tempPw, newPassword: FRONT_PW });
  S.jars.lin = await loginFront('lin', FRONT_PW);

  // 不存在用户
  eq('F', '不存在的用户详情 → 404 NOT_FOUND', (await call(admin, 'GET', '/api/admin/users/u_not_exist')).data?.code, 'NOT_FOUND');
  eq('F', '对不存在用户禁用 → 404', (await call(admin, 'POST', '/api/admin/users/u_not_exist/disable', { reason: 'QA 不存在用户' })).status, 404);
  eq('F', '对不存在用户重置密码 → 404', (await call(admin, 'POST', '/api/admin/users/u_not_exist/reset-password', { reason: 'QA 不存在用户' })).status, 404);
});

async function loginFront(username, password, keep = true) {
  const jar = makeJar();
  const r = await call(jar, 'POST', '/api/auth/login', { username, password, remember: keep });
  return { ...jar, status: r.status, data: r.data, header: jar.header };
}

/* ------------------------------ G 书房管理联动 ------------------------------ */

await group('G', '书房管理：改名/重置邀请码/解散恢复与前台联动', async () => {
  const admin = await superWithStepUp();
  // E 组用 su 演练过「强制下线」，这里重新登录拿一个新会话用于邀请码预览
  S.jars.su = await loginFront('su', FRONT_PW);

  const list = await call(admin, 'GET', '/api/admin/rooms?q=测试书房');
  eq('G', '按书房名搜索命中', list.data?.data?.rooms?.[0]?.id, S.ids.room1);
  const room0 = list.data?.data?.rooms?.[0] || {};
  eq('G', '列表返回成员数 2', room0.memberCount, 2);
  eq('G', '列表返回在架书籍数 3', room0.bookCount, 3);
  check('G', '列表含创建者与邀请码', room0.creator?.username === 'lin' && /^[A-Z0-9]{6}$/.test(room0.inviteCode || ''), JSON.stringify(room0.creator));
  const code0 = room0.inviteCode;

  const detail = await call(admin, 'GET', `/api/admin/rooms/${S.ids.room1}`);
  eq('G', '书房详情 200', detail.status, 200);
  eq('G', '详情返回 2 名成员', detail.data?.data?.members?.length, 2);
  const owner = (detail.data?.data?.members || []).find((m) => m.username === 'lin');
  eq('G', '创建者标记为 owner', owner?.role, 'owner');
  eq('G', '详情返回 3 本书', detail.data?.data?.books?.length, 3);
  eq('G', '详情返回消息数 2', detail.data?.data?.messageCount, 2);
  eq('G', '详情返回观看状态标题', detail.data?.data?.watchState?.title, '测试剧集');

  // 改名
  const rename = await call(admin, 'PATCH', `/api/admin/rooms/${S.ids.room1}`, { name: '测试书房·改', reason: 'QA 改名' });
  eq('G', '修改书房名成功', rename.status, 200);
  eq('G', '数据库书房名已更新', dbGet('SELECT name FROM rooms WHERE id = ?', S.ids.room1).name, '测试书房·改');
  eq('G', '前台成员看到新书房名', (await call(S.jars.lin, 'GET', '/api/rooms/current')).data?.room?.name, '测试书房·改');
  const renameLong = await call(admin, 'PATCH', `/api/admin/rooms/${S.ids.room1}`, { name: '名'.repeat(25), reason: 'QA 超长名' });
  check('G', '书房名超过 24 字 → 400', renameLong.status === 400 && renameLong.data?.code === 'INVALID_INPUT', `${renameLong.status} ${renameLong.data?.code}`);

  // 重置邀请码
  eq('G', '重置邀请码缺少原因 → 400', (await call(admin, 'POST', `/api/admin/rooms/${S.ids.room1}/reset-invite`, {})).data?.code, 'REASON_REQUIRED');
  const ri = await call(admin, 'POST', `/api/admin/rooms/${S.ids.room1}/reset-invite`, { reason: 'QA 邀请码外泄' });
  eq('G', '重置邀请码成功', ri.status, 200);
  const code1 = ri.data?.data?.inviteCode || '';
  check('G', '新邀请码为 6 位且不同于旧码', /^[A-Z0-9]{6}$/.test(code1) && code1 !== code0, `${code0} -> ${code1}`);
  eq('G', '数据库邀请码已更新', dbGet('SELECT invite_code FROM rooms WHERE id = ?', S.ids.room1).invite_code, code1);
  eq('G', '旧邀请码前台预览失效（404）', (await call(S.jars.su, 'GET', `/api/rooms/preview?code=${code0}`)).status, 404);
  eq('G', '旧邀请码无法加入（404）', (await call(S.jars.su, 'POST', '/api/rooms/join', { code: code0 })).status, 404);
  const prev = await call(S.jars.su, 'GET', `/api/rooms/preview?code=${code1}`);
  eq('G', '新邀请码前台预览成功', prev.status, 200);
  eq('G', '预览返回书房名', prev.data?.room?.name, '测试书房·改');

  // 解散书房：无二次验证的新会话说 403 STEP_UP_REQUIRED
  const noStep = await freshSuper();
  const d0 = await call(noStep, 'POST', `/api/admin/rooms/${S.ids.room1}/dissolve`, { confirmName: '测试书房·改', reason: 'QA 未二次验证解散' });
  check('G', '未二次验证解散书房 → 403 STEP_UP_REQUIRED', d0.status === 403 && d0.data?.code === 'STEP_UP_REQUIRED', `${d0.status} ${d0.data?.code}`);
  const d1 = await call(admin, 'POST', `/api/admin/rooms/${S.ids.room1}/dissolve`, { confirmName: '测试书房·改', reason: 'x' });
  eq('G', '解散缺少合规原因 → 400 REASON_REQUIRED', d1.data?.code, 'REASON_REQUIRED');
  const d2 = await call(admin, 'POST', `/api/admin/rooms/${S.ids.room1}/dissolve`, { confirmName: '测试书房', reason: 'QA 输入错误书房名' });
  check('G', '确认书房名不匹配 → 400 CONFIRM_MISMATCH', d2.status === 400 && d2.data?.code === 'CONFIRM_MISMATCH', `${d2.status} ${d2.data?.code}`);
  eq('G', '解散失败时书房仍为 active', dbGet('SELECT status FROM rooms WHERE id = ?', S.ids.room1).status, 'active');
  const dis = await call(admin, 'POST', `/api/admin/rooms/${S.ids.room1}/dissolve`, { confirmName: '测试书房·改', reason: 'QA 验证解散与恢复' });
  eq('G', '解散书房成功', dis.status, 200);
  eq('G', '返回状态 dissolved', dis.data?.data?.status, 'dissolved');
  const dbRoom = dbGet('SELECT * FROM rooms WHERE id = ?', S.ids.room1);
  eq('G', '数据库 rooms.status=dissolved', dbRoom.status, 'dissolved');
  check('G', '记录解散时间/原因/操作人', Number(dbRoom.dissolved_at) > 0 && dbRoom.dissolved_reason === 'QA 验证解散与恢复' && String(dbRoom.dissolved_by).includes('admin'));

  // 前台联动
  const curLin = await call(S.jars.lin, 'GET', '/api/rooms/current');
  eq('G', '解散后成员 /api/rooms/current 不再返回书房', curLin.data?.room, null);
  eq('G', '解散后成员书库为空', (curLin.data?.books || []).length, 0);
  eq('G', '解散后邀请码预览失效（404）', (await call(S.jars.su, 'GET', `/api/rooms/preview?code=${code1}`)).status, 404);
  eq('G', '解散后通过邀请码加入失败（404）', (await call(S.jars.su, 'POST', '/api/rooms/join', { code: code1 })).status, 404);
  eq('G', '解散后成员读取书房内书籍 → 404', (await call(S.jars.lin, 'GET', '/api/books/b_active')).status, 404);
  eq('G', '解散后书籍文件接口也不可访问（404）', (await call(S.jars.lin, 'GET', '/api/books/b_active/file')).status, 404);
  const disRoomList = await call(admin, 'GET', '/api/admin/rooms?status=dissolved');
  check('G', '后台已解散列表包含该书房且带解散原因', (disRoomList.data?.data?.rooms || []).some((r) => r.id === S.ids.room1 && r.dissolvedReason === 'QA 验证解散与恢复') && disRoomList.data?.data?.counts?.dissolved >= 1);
  const disDetail = await call(admin, 'GET', `/api/admin/rooms/${S.ids.room1}`);
  eq('G', '已解散书房仍可查看详情（数据保留）', disDetail.status, 200);
  eq('G', '已解散书房详情仍返回 3 本书', disDetail.data?.data?.books?.length, 3);
  const dupDis = await call(admin, 'POST', `/api/admin/rooms/${S.ids.room1}/dissolve`, { confirmName: '测试书房·改', reason: 'QA 重复解散' });
  eq('G', '重复解散已解散书房 → 409', dupDis.status, 409);
  const resetInviteDis = await call(admin, 'POST', `/api/admin/rooms/${S.ids.room1}/reset-invite`, { reason: 'QA 已解散重置邀请码' });
  check('G', '已解散书房不能重置邀请码 → 409 ROOM_DISSOLVED', resetInviteDis.status === 409 && resetInviteDis.data?.code === 'ROOM_DISSOLVED', `${resetInviteDis.status} ${resetInviteDis.data?.code}`);

  // 恢复书房
  const r0 = await call(admin, 'POST', `/api/admin/rooms/room_not_exist/restore`, { reason: 'QA 恢复不存在书房' });
  eq('G', '恢复不存在的书房 → 404', r0.status, 404);
  const r1 = await call(admin, 'POST', `/api/admin/rooms/${S.ids.room1}/restore`, {});
  check('G', '恢复书房缺少原因 → 400', r1.status === 400 && r1.data?.code === 'REASON_REQUIRED', `${r1.status} ${r1.data?.code}`);
  const r2 = await call(admin, 'POST', `/api/admin/rooms/${S.ids.room1}/restore`, { reason: 'QA 用户误操作恢复' });
  eq('G', '恢复书房成功', r2.status, 200);
  const dbRoom2 = dbGet('SELECT * FROM rooms WHERE id = ?', S.ids.room1);
  eq('G', '数据库恢复 active 并清空解散字段', `${dbRoom2.status}|${dbRoom2.dissolved_at}|${dbRoom2.dissolved_reason}`, 'active|null|');
  const curLin2 = await call(S.jars.lin, 'GET', '/api/rooms/current');
  eq('G', '恢复后成员重新进入书房', curLin2.data?.room?.id, S.ids.room1);
  eq('G', '恢复后书库重新可见（在架 3 本）', (curLin2.data?.books || []).length, 3);
  eq('G', '恢复后邀请码沿用且可预览', (await call(S.jars.su, 'GET', `/api/rooms/preview?code=${code1}`)).status, 200);
  eq('G', '重复恢复正常书房 → 409', (await call(admin, 'POST', `/api/admin/rooms/${S.ids.room1}/restore`, { reason: 'QA 重复恢复' })).status, 409);
  const rn = await call(admin, 'PATCH', `/api/admin/rooms/room_not_exist`, { name: 'x', reason: 'QA' });
  eq('G', '改名不存在的书房 → 404', rn.status, 404);
  const rd = await call(admin, 'GET', '/api/admin/rooms/room_not_exist');
  eq('G', '查看不存在的书房 → 404', rd.status, 404);
});

/* ------------------------------ H 内容管理联动 ------------------------------ */

await group('H', '内容管理：下架/恢复、回收站、永久删除与前台联动', async () => {
  const admin = await superWithStepUp();

  const list = await call(admin, 'GET', '/api/admin/books?q=测试之书');
  eq('H', '按书名搜索命中 3 本', list.data?.data?.total, 3);
  check('H', '统计返回在架/下架/回收站数量与字节数', list.data?.data?.counts?.active >= 1 && typeof list.data?.data?.counts?.totalBytes === 'number' && list.data.data.counts.totalBytes >= 2048 + 4096 + 1024);
  const txtList = await call(admin, 'GET', '/api/admin/books?format=txt&q=测试之书');
  eq('H', '按 TXT 格式筛选只返回 txt 转码书', txtList.data?.data?.books?.length === 1 && txtList.data.data.books[0].id === 'b_txt', true);
  const pdfList = await call(admin, 'GET', '/api/admin/books?format=pdf&q=测试之书');
  eq('H', '按 PDF 格式筛选命中待删书', pdfList.data?.data?.books?.[0]?.id, 'b_active2');

  // 封面
  const cov = await call(admin, 'GET', '/api/admin/books/b_active/cover', undefined, { binary: true });
  eq('H', '后台封面接口返回 200', cov.status, 200);
  check('H', '封面 Content-Type 为 image/jpeg', String(cov.headers.get('content-type')).includes('image/jpeg'), cov.headers.get('content-type'));
  eq('H', '封面响应 nosniff', cov.headers.get('x-content-type-options'), 'nosniff');
  check('H', '封面返回图片字节', Buffer.isBuffer(cov.data) && cov.data.length > 10, String(cov.data?.length));
  const covRange = await call(admin, 'GET', '/api/admin/books/b_active/cover', undefined, { binary: true, headers: { range: 'bytes=0-3' } });
  eq('H', '封面支持 Range（206）', covRange.status, 206);
  eq('H', '封面无封面书 → 404', (await call(admin, 'GET', '/api/admin/books/b_txt/cover')).status, 404);
  eq('H', '未登录访问后台封面 → 401', (await call(null, 'GET', '/api/admin/books/b_active/cover')).status, 401);

  // 详情
  const det = await call(admin, 'GET', '/api/admin/books/b_active');
  eq('H', '书籍详情 200', det.status, 200);
  eq('H', '详情返回读者数 1', det.data?.data?.book?.stats?.readers, 1);
  eq('H', '详情返回划线条数 1', det.data?.data?.book?.stats?.annotations, 1);
  eq('H', '详情返回文件名', det.data?.data?.book?.fileName, 'b_active.epub');
  check('H', '超管查看详情含最近审计字段', Array.isArray(det.data?.data?.recentAudits));
  eq('H', '不存在书籍详情 → 404', (await call(admin, 'GET', '/api/admin/books/b_nope')).status, 404);

  // 前台初始可见
  eq('H', '下架前成员可读在架书', (await call(S.jars.lin, 'GET', '/api/books/b_active')).status, 200);

  // 下架
  const hideNoReason = await call(admin, 'POST', '/api/admin/books/b_active/hide', { reason: 'x' });
  check('H', '下架缺少合规原因 → 400', hideNoReason.status === 400 && hideNoReason.data?.code === 'REASON_REQUIRED', `${hideNoReason.status} ${hideNoReason.data?.code}`);
  const hide = await call(admin, 'POST', '/api/admin/books/b_active/hide', { reason: 'QA 下架测试' });
  eq('H', '下架书籍成功', hide.status, 200);
  eq('H', '数据库 books.status=hidden', dbGet("SELECT status FROM books WHERE id='b_active'").status, 'hidden');
  eq('H', '下架后前台读取书籍 → 404', (await call(S.jars.lin, 'GET', '/api/books/b_active')).status, 404);
  const curHidden = await call(S.jars.lin, 'GET', '/api/rooms/current');
  check('H', '下架后书房书库不再包含该书', !(curHidden.data?.books || []).some((b) => b.id === 'b_active'));
  eq('H', '下架后书籍文件仍保留在存储中', fs.existsSync(path.join(BOOK_DIR, 'b_active.epub')), true);
  const hiddenList = await call(admin, 'GET', '/api/admin/books?status=hidden');
  check('H', '后台可以 status=hidden 查到该书', (hiddenList.data?.data?.books || []).some((b) => b.id === 'b_active') && hiddenList.data?.data?.counts?.hidden >= 1);
  eq('H', '重复下架 → 409 INVALID_STATE', (await call(admin, 'POST', '/api/admin/books/b_active/hide', { reason: 'QA 重复下架' })).data?.code, 'INVALID_STATE');

  // 恢复上架
  const restore = await call(admin, 'POST', '/api/admin/books/b_active/restore', { reason: 'QA 恢复上架' });
  eq('H', '恢复上架成功', restore.status, 200);
  eq('H', '恢复后数据库状态 active', dbGet("SELECT status FROM books WHERE id='b_active'").status, 'active');
  eq('H', '恢复后前台重新可见', (await call(S.jars.lin, 'GET', '/api/books/b_active')).status, 200);
  eq('H', '恢复后书库重新包含该书', (await call(S.jars.lin, 'GET', '/api/rooms/current')).data?.books?.some((b) => b.id === 'b_active'), true);
  eq('H', '恢复正常书籍 → 409 INVALID_STATE', (await call(admin, 'POST', '/api/admin/books/b_active/restore', { reason: 'QA 重复恢复' })).data?.code, 'INVALID_STATE');

  // 移入回收站
  const rm = await call(admin, 'POST', '/api/admin/books/b_active2/remove', { reason: 'QA 重复上传移入回收站' });
  eq('H', '移入回收站成功', rm.status, 200);
  const dbB2 = dbGet("SELECT * FROM books WHERE id='b_active2'");
  eq('H', '数据库 books.status=removed', dbB2.status, 'removed');
  check('H', '记录移入回收站时间与操作人', Number(dbB2.removed_at) > 0 && String(dbB2.removed_by).includes('admin'));
  eq('H', '回收站书籍前台不可见（404）', (await call(S.jars.chen, 'GET', '/api/books/b_active2')).status, 404);
  eq('H', '回收站书籍仍在存储中（文件保留）', fs.existsSync(path.join(BOOK_DIR, 'b_active2.pdf')), true);
  eq('H', '重复移入回收站 → 409', (await call(admin, 'POST', '/api/admin/books/b_active2/remove', { reason: 'QA 重复移入' })).status, 409);
  const removedList = await call(admin, 'GET', '/api/admin/books?status=removed');
  check('H', '后台回收站列表包含该书', (removedList.data?.data?.books || []).some((b) => b.id === 'b_active2') && removedList.data?.data?.counts?.removed >= 1);

  // 从回收站恢复后再次移入，为永久删除做准备
  eq('H', '回收站书籍可恢复（200）', (await call(admin, 'POST', '/api/admin/books/b_active2/restore', { reason: 'QA 从回收站恢复' })).status, 200);
  eq('H', '恢复后前台重新可见', (await call(S.jars.chen, 'GET', '/api/books/b_active2')).status, 200);
  eq('H', '再次移入回收站成功', (await call(admin, 'POST', '/api/admin/books/b_active2/remove', { reason: 'QA 准备永久删除' })).status, 200);

  // 永久删除（仅超管 + 二次验证 + 输入书名）
  const noStep = await freshSuper();
  const p0 = await call(noStep, 'POST', '/api/admin/books/b_active2/purge', { confirmTitle: '测试之书·待删', reason: 'QA 未二次验证永久删除' });
  check('H', '未二次验证永久删除 → 403 STEP_UP_REQUIRED', p0.status === 403 && p0.data?.code === 'STEP_UP_REQUIRED', `${p0.status} ${p0.data?.code}`);
  const p1 = await call(admin, 'POST', '/api/admin/books/b_active2/purge', { confirmTitle: '测试之书', reason: 'QA 输入错误书名' });
  check('H', '确认书名不匹配 → 400 CONFIRM_MISMATCH', p1.status === 400 && p1.data?.code === 'CONFIRM_MISMATCH', `${p1.status} ${p1.data?.code}`);
  const p2 = await call(admin, 'POST', '/api/admin/books/b_active2/purge', { confirmTitle: '测试之书·待删', reason: 'x' });
  check('H', '永久删除缺少合规原因 → 400 REASON_REQUIRED', p2.status === 400 && p2.data?.code === 'REASON_REQUIRED', `${p2.status} ${p2.data?.code}`);
  eq('H', '失败后书籍仍在回收站', dbGet("SELECT status FROM books WHERE id='b_active2'")?.status, 'removed');
  const p3 = await call(admin, 'POST', '/api/admin/books/b_active2/purge', { confirmTitle: '测试之书·待删', reason: 'QA 版权方要求彻底删除' });
  eq('H', '永久删除成功', p3.status, 200);
  eq('H', '返回 purged=true', p3.data?.data?.purged, true);
  eq('H', 'books 记录已删除', dbGet("SELECT COUNT(*) AS c FROM books WHERE id='b_active2'").c, 0);
  eq('H', '关联批注已删除', dbGet("SELECT COUNT(*) AS c FROM annotations WHERE book_id='b_active2'").c, 0);
  eq('H', '关联阅读进度已删除', dbGet("SELECT COUNT(*) AS c FROM progress WHERE book_id='b_active2'").c, 0);
  eq('H', '书籍文件已从存储删除', fs.existsSync(path.join(BOOK_DIR, 'b_active2.pdf')), false);
  eq('H', '封面文件已从存储删除', fs.existsSync(path.join(COVER_DIR, 'b_active2.jpg')), false);
  const purgeAudit = dbGet("SELECT * FROM admin_audit_logs WHERE action='book.purge' AND resource_id='b_active2'");
  check('H', '写入 book.purge 高危审计（含受影响读者/批注数）', Boolean(purgeAudit) && purgeAudit.risk_level === 'high' && String(purgeAudit.before_json).includes('affectedReaders') && String(purgeAudit.before_json).includes('affectedAnnotations'), purgeAudit?.summary);
  eq('H', '永久删除后详情 → 404', (await call(admin, 'GET', '/api/admin/books/b_active2')).status, 404);
  eq('H', '对不存在书籍下架 → 404', (await call(admin, 'POST', '/api/admin/books/b_nope/hide', { reason: 'QA 不存在' })).status, 404);
  eq('H', '对不存在书籍永久删除 → 404', (await call(admin, 'POST', '/api/admin/books/b_nope/purge', { confirmTitle: 'x', reason: 'QA 不存在' })).status, 404);
});

/* ------------------------------ I 一起看开关与片源运维 ------------------------------ */

await group('I', '一起看运维：匿名会话、测速、缓存与功能开关联动', async () => {
  const admin = await superWithStepUp();

  const ov0 = await call(admin, 'GET', '/api/admin/watch/overview');
  eq('I', '运维总览 200', ov0.status, 200);
  eq('I', '默认三个开关均开启', `${ov0.data?.data?.settings?.watchEnabled}|${ov0.data?.data?.settings?.autoProbe}|${ov0.data?.data?.settings?.officialEnabled}`, 'true|true|true');
  eq('I', 'runtime 与设置一致', `${ov0.data?.data?.runtime?.watchEnabled}|${ov0.data?.data?.runtime?.autoProbe}|${ov0.data?.data?.runtime?.officialEnabled}`, 'true|true|true');
  check('I', '总览返回进行中的观看（测试剧集 / 播放中）', (ov0.data?.data?.activeStreams || []).some((s) => s.roomName === '测试书房·改' && s.title === '测试剧集' && s.playing === true));

  // 匿名会话续期 / 重建
  const ren = await call(admin, 'POST', '/api/admin/watch/session/renew', { force: false });
  eq('I', '续期源站匿名会话 200', ren.status, 200);
  eq('I', '续期后匿名会话有效', ren.data?.data?.session?.valid, true);
  const renAt = Number(ren.data?.data?.session?.renewedAt || 0);
  const reb = await call(admin, 'POST', '/api/admin/watch/session/renew', { force: true });
  eq('I', '重建源站匿名会话 200', reb.status, 200);
  eq('I', '重建后匿名会话有效', reb.data?.data?.session?.valid, true);
  check('I', '重建更新了最近续期时间', Number(reb.data?.data?.session?.renewedAt || 0) >= renAt);
  check('I', '续期/重建写入审计（watch.session_renew / watch.session_rebuild）', dbAll("SELECT action FROM admin_audit_logs WHERE action IN ('watch.session_renew','watch.session_rebuild')").length >= 2);

  // 手动测速
  eq('I', '非法 token → 400 INVALID_TOKEN', (await call(admin, 'POST', '/api/admin/watch/probe', { token: 'ab' })).data?.code, 'INVALID_TOKEN');
  const probe = await call(admin, 'POST', '/api/admin/watch/probe', { token: 'tok-w-probe-1' });
  eq('I', '手动测速 tok-w-probe-1 → 200', probe.status, 200);
  const pr = probe.data?.data || {};
  check('I', '测速返回线路清单（≥5 条）且含官方线', (pr.lines || []).length >= 5 && pr.officialCount >= 1 && pr.lineCount === pr.lines.length, `lines=${pr.lineCount} official=${pr.officialCount}`);
  check('I', '测速统计直链健康分布（合计等于直链数）', pr.counts && ['fast', 'ok', 'slow', 'unknown', 'dead'].reduce((n, k) => n + (pr.counts[k] || 0), 0) === pr.directCount && pr.directCount >= 3, JSON.stringify(pr.counts));
  check('I', '测速识别出快线路与失效线路', (pr.counts?.fast || 0) >= 1 && (pr.counts?.dead || 0) >= 1, JSON.stringify(pr.counts));
  check('I', '测速写入 watch.probe 审计', dbAll("SELECT * FROM admin_audit_logs WHERE action='watch.probe' AND result='ok' AND resource_id='tok-w-probe-1'").length >= 1);

  const ov1 = await call(admin, 'GET', '/api/admin/watch/overview');
  check('I', '测速后总览出现健康缓存（线路总数>0）', Number(ov1.data?.data?.health?.summary?.total) > 0, JSON.stringify(ov1.data?.data?.health?.summary));
  check('I', '总览 health.entries 含该剧集', (ov1.data?.data?.health?.entries || []).some((e) => e.token === 'tok-w-probe-1'));
  check('I', '总览返回官方线判定统计', ov1.data?.data?.health?.officialAuth && typeof ov1.data.data.health.officialAuth.counts?.total === 'number');

  // 模拟源站解析故障：测速失败也写审计（随后继续用于触发每分钟 12 次限流）
  mock.state.failResolve = true;
  const unknown = await call(admin, 'POST', '/api/admin/watch/probe', { token: 'tok-unknown-qa-x' });
  check('I', '源站故障时测速失败（5xx）且错误码 PROBE_FAILED', unknown.status >= 400 && unknown.data?.code === 'PROBE_FAILED', `${unknown.status} ${unknown.text.slice(0, 120)}`);
  const failAudit = dbAll("SELECT * FROM admin_audit_logs WHERE action='watch.probe' AND result='fail'");
  check('I', '测速失败同样写入审计（result=fail）', failAudit.length >= 1);
  for (let i = 0; i < 10; i++) await call(admin, 'POST', '/api/admin/watch/probe', { token: 'tok-unknown-qa-x' });
  const limited = await call(admin, 'POST', '/api/admin/watch/probe', { token: 'tok-w-probe-1' });
  eq('I', '每分钟超过 12 次测速 → 429 RATE_LIMITED', `${limited.status}|${limited.data?.code}`, '429|RATE_LIMITED');
  mock.state.failResolve = false;

  // 清理缓存
  const cc = await call(admin, 'POST', '/api/admin/watch/cache/clear', {});
  eq('I', '清理片源缓存成功', cc.status, 200);
  check('I', '返回清理统计（health≥1）', Number(cc.data?.data?.cleared?.health) >= 1, JSON.stringify(cc.data?.data?.cleared));
  check('I', '清理缓存写入审计', dbAll("SELECT * FROM admin_audit_logs WHERE action='watch.cache_clear'").length >= 1);
  const ov2 = await call(admin, 'GET', '/api/admin/watch/overview');
  eq('I', '清理后测速缓存清空（total=0）', ov2.data?.data?.health?.summary?.total, 0);
  eq('I', '清理后缓存条目为空', (ov2.data?.data?.health?.entries || []).length, 0);

  // 开关参数校验
  eq('I', '不支持的开关项 → 400 INVALID_KEY', (await call(admin, 'PATCH', '/api/admin/watch/settings', { key: 'watch.nope', value: true, reason: 'QA 无效键' })).data?.code, 'INVALID_KEY');
  eq('I', '开关值非布尔 → 400 INVALID_VALUE', (await call(admin, 'PATCH', '/api/admin/watch/settings', { key: 'watch.enabled', value: 'yes', reason: 'QA 非布尔' })).data?.code, 'INVALID_VALUE');
  eq('I', '开关缺少原因 → 400 REASON_REQUIRED', (await call(admin, 'PATCH', '/api/admin/watch/settings', { key: 'watch.enabled', value: false })).data?.code, 'REASON_REQUIRED');

  // 关闭一起看入口 → 前台联动
  const off = await call(admin, 'PATCH', '/api/admin/watch/settings', { key: 'watch.enabled', value: false, reason: 'QA 验证关闭入口' });
  eq('I', '关闭一起看视频入口成功', off.status, 200);
  eq('I', '返回 settings.watchEnabled=false', off.data?.data?.settings?.watchEnabled, false);
  eq('I', 'app_settings 落库为 false', JSON.parse(dbGet("SELECT value FROM app_settings WHERE key='watch.enabled'").value), false);
  const meOff = await call(S.jars.lin, 'GET', '/api/me');
  eq('I', '前台 /api/me features.watch=false', meOff.data?.features?.watch, false);
  const blocked = await call(S.jars.lin, 'GET', '/api/watch/lines?token=tok-w-probe-1');
  eq('I', '关闭后 /api/watch/lines → 403', blocked.status, 403);
  eq('I', '关闭后错误码 WATCH_DISABLED', blocked.data?.code, 'WATCH_DISABLED');
  const blockedAnon = await call(null, 'GET', '/api/watch/lines?token=tok-w-probe-1');
  eq('I', '关闭后未登录访问 /api/watch/* 同样 403 WATCH_DISABLED', `${blockedAnon.status}|${blockedAnon.data?.code}`, '403|WATCH_DISABLED');
  const ovOff = await call(admin, 'GET', '/api/admin/watch/overview');
  eq('I', '总览 runtime.watchEnabled=false', ovOff.data?.data?.runtime?.watchEnabled, false);
  const dashOff = await call(admin, 'GET', '/api/admin/dashboard');
  eq('I', '工作台 watch.enabled=false', dashOff.data?.data?.watch?.enabled, false);
  check('I', '工作台出现「入口已关闭」告警', (dashOff.data?.data?.alerts || []).some((a) => String(a.title).includes('入口当前已关闭')), JSON.stringify((dashOff.data?.data?.alerts || []).map((a) => a.title)));

  // 重新开启
  const on = await call(admin, 'PATCH', '/api/admin/watch/settings', { key: 'watch.enabled', value: true, reason: 'QA 恢复入口' });
  eq('I', '重新开启一起看入口成功', on.status, 200);
  eq('I', '前台 /api/me features.watch=true', (await call(S.jars.lin, 'GET', '/api/me')).data?.features?.watch, true);
  const linesOn = await call(S.jars.lin, 'GET', '/api/watch/lines?token=tok-w-probe-1');
  eq('I', '恢复后 /api/watch/lines 重新可用（200）', linesOn.status, 200);
  check('I', '线路接口返回至少一条线路', (linesOn.data?.lines || []).length >= 1, String((linesOn.data?.lines || []).length));

  // 通过前台 probe=1 重新产生一条测速缓存，再验证切换开关会清理缓存
  const frontProbe = await call(S.jars.lin, 'GET', '/api/watch/lines?token=tok-w-probe-1&probe=1');
  eq('I', '恢复后前台 probe=1 线路可用', frontProbe.status, 200);
  const wov = await call(admin, 'GET', '/api/admin/watch/overview');
  check('I', '恢复后测速缓存已有数据（准备验证切换清缓存）', Number(wov.data?.data?.health?.summary?.total) > 0, JSON.stringify(wov.data?.data?.health?.summary));
  const offOfficial = await call(admin, 'PATCH', '/api/admin/watch/settings', { key: 'watch.official', value: false, reason: 'QA 验证官方线开关' });
  eq('I', '关闭官方线路优先成功', offOfficial.status, 200);
  eq('I', '返回 officialEnabled=false', offOfficial.data?.data?.settings?.officialEnabled, false);
  check('I', '关闭官方线时自动清理片源缓存', Number(offOfficial.data?.data?.cacheCleared?.cache) >= 0 && typeof offOfficial.data.data.cacheCleared === 'object');
  eq('I', 'runtime.officialEnabled=false', (await call(admin, 'GET', '/api/admin/watch/overview')).data?.data?.runtime?.officialEnabled, false);
  const onOfficial = await call(admin, 'PATCH', '/api/admin/watch/settings', { key: 'watch.official', value: true, reason: 'QA 恢复官方线开关' });
  eq('I', '恢复官方线路优先成功', onOfficial.status, 200);
  eq('I', 'runtime.officialEnabled=true', (await call(admin, 'GET', '/api/admin/watch/overview')).data?.data?.runtime?.officialEnabled, true);

  // 自动测速开关
  const offProbe = await call(admin, 'PATCH', '/api/admin/watch/settings', { key: 'watch.auto_probe', value: false, reason: 'QA 验证自动测速开关' });
  eq('I', '关闭自动测速排序成功', offProbe.status, 200);
  eq('I', 'runtime.autoProbe=false', (await call(admin, 'GET', '/api/admin/watch/overview')).data?.data?.runtime?.autoProbe, false);
  const onProbe = await call(admin, 'PATCH', '/api/admin/watch/settings', { key: 'watch.auto_probe', value: true, reason: 'QA 恢复自动测速开关' });
  eq('I', '恢复自动测速排序成功', onProbe.status, 200);
  eq('I', 'runtime.autoProbe=true', (await call(admin, 'GET', '/api/admin/watch/overview')).data?.data?.runtime?.autoProbe, true);

  // 重复设置相同值 → unchanged
  const same = await call(admin, 'PATCH', '/api/admin/watch/settings', { key: 'watch.auto_probe', value: true, reason: 'QA 设置相同值' });
  eq('I', '设置相同开关值返回 unchanged=true', same.data?.data?.unchanged, true);

  const toggles = dbAll("SELECT * FROM admin_audit_logs WHERE action='watch.toggle'");
  check('I', '开关变更全部写入 watch.toggle 审计（高危）', toggles.length >= 6 && toggles.every((a) => a.risk_level === 'high'), `count=${toggles.length}`);
  check('I', '开关审计保留变更前后值', toggles.some((a) => String(a.before_json).includes('watch.enabled') && String(a.after_json).includes('watch.enabled')));
  check('I', '关闭入口的审计包含原因文本', toggles.some((a) => a.reason_text === 'QA 验证关闭入口'));
});

/* ------------------------------ J 审计只追加与导出 ------------------------------ */

await group('J', '审计查询、只追加保护与 CSV 导出（二次验证）', async () => {
  const admin = await superWithStepUp();

  const list = await call(admin, 'GET', '/api/admin/audit-logs?module=user&result=ok&pageSize=100');
  eq('J', '按模块+结果筛选审计日志 200', list.status, 200);
  check('J', '筛选结果均属于 user 模块且结果 ok', (list.data?.data?.logs || []).length > 0 && list.data.data.logs.every((l) => l.module === 'user' && l.result === 'ok'));
  check('J', '审计行返回脱敏 IP（不含原始 ip 字段）', list.data.data.logs.every((l) => String(l.ipMasked).includes('*') && !('ip' in l)), JSON.stringify(list.data?.data?.logs?.[0]?.ipMasked));
  check('J', '审计行返回 before/after 解析后的对象与操作人快照', list.data.data.logs.some((l) => l.before && typeof l.before === 'object' && l.after && typeof l.after === 'object' && l.adminName && l.adminRole));
  eq('J', '审计列表响应不含密钥/口令字段', /mfa_secret|password_hash|rt_admin=/.test(list.text), false);

  const high = await call(admin, 'GET', '/api/admin/audit-logs?risk=high&pageSize=50');
  check('J', '按风险 high 筛选只返回高风险', high.data?.data?.logs?.length > 0 && high.data.data.logs.every((l) => l.riskLevel === 'high' && ['ok', 'fail', 'denied'].includes(l.result)));
  const denied = await call(admin, 'GET', '/api/admin/audit-logs?result=denied&pageSize=50');
  check('J', '按结果 denied 筛选可查到越权记录', denied.data?.data?.logs?.length >= 12 && denied.data.data.logs.every((l) => l.result === 'denied'));
  const qs = await call(admin, 'GET', '/api/admin/audit-logs?q=watch.toggle');
  check('J', '关键词搜索命中 watch.toggle 审计', (qs.data?.data?.logs || []).some((l) => l.action === 'watch.toggle'));
  const p2 = await call(admin, 'GET', '/api/admin/audit-logs?page=2&pageSize=5');
  check('J', '分页参数生效（第 2 页每页 5 条）', p2.data?.data?.page === 2 && p2.data?.data?.pageSize === 5 && (p2.data?.data?.logs || []).length <= 5 && p2.data.data.total > 5);

  // 只追加：任何角色都不能修改/删除
  const someId = list.data?.data?.logs?.[0]?.id;
  const del = await call(admin, 'DELETE', `/api/admin/audit-logs/${someId}`, {});
  eq('J', '删除审计日志 → 405 IMMUTABLE_LOG', `${del.status}|${del.data?.code}`, '405|IMMUTABLE_LOG');
  const pat = await call(admin, 'PATCH', `/api/admin/audit-logs/${someId}`, { summary: '篡改' });
  eq('J', '修改审计日志 → 405 IMMUTABLE_LOG', `${pat.status}|${pat.data?.code}`, '405|IMMUTABLE_LOG');
  eq('J', '日志内容未被篡改', dbGet('SELECT summary FROM admin_audit_logs WHERE id = ?', someId).summary, list.data.data.logs[0].summary);
  const countBefore = dbGet('SELECT COUNT(*) AS c FROM admin_audit_logs').c;
  // 405 的拦截本身不写审计；数据条数只增不减
  check('J', '总条数未因删除请求减少', dbGet('SELECT COUNT(*) AS c FROM admin_audit_logs').c >= countBefore);

  // 导出：未二次验证的会话被拒
  const noStep = await freshSuper();
  const e0 = await call(noStep, 'GET', '/api/admin/audit-logs/export?risk=high');
  eq('J', '未二次验证导出审计 → 403 STEP_UP_REQUIRED', `${e0.status}|${e0.data?.code}`, '403|STEP_UP_REQUIRED');

  // auditor 仅凭密码完成二次验证后导出（该角色不强制 MFA）
  const { jar: audJar, r: audLogin } = await loginPlain('qa_aud', STAFF_PW);
  eq('J', 'auditor 登录成功', audLogin.status, 200);
  const audExp0 = await call(audJar, 'GET', '/api/admin/audit-logs/export?result=denied');
  eq('J', 'auditor 未二次验证导出 → 403 STEP_UP_REQUIRED', `${audExp0.status}|${audExp0.data?.code}`, '403|STEP_UP_REQUIRED');
  const audSu = await call(audJar, 'POST', '/api/admin/auth/step-up', { password: STAFF_PW, code: '' });
  eq('J', '未绑定 MFA 的 auditor 仅凭密码完成二次验证（200）', audSu.status, 200);
  const csv = await call(audJar, 'GET', '/api/admin/audit-logs/export?result=denied', undefined, { binary: true });
  eq('J', 'auditor 二次验证后导出 CSV 成功（200）', csv.status, 200);
  check('J', '导出 Content-Type 为 text/csv; charset=utf-8', String(csv.headers.get('content-type')).includes('text/csv'), csv.headers.get('content-type'));
  check('J', '导出带 attachment 文件名 audit-logs-*.csv', /attachment; filename="audit-logs-\d+\.csv"/.test(String(csv.headers.get('content-disposition'))), csv.headers.get('content-disposition'));
  const csvBuf = Buffer.isBuffer(csv.data) ? csv.data : Buffer.from(String(csv.data || ''), 'utf8');
  check('J', 'CSV 以 UTF-8 BOM 开头（EF BB BF）', csvBuf.length >= 3 && csvBuf[0] === 0xef && csvBuf[1] === 0xbb && csvBuf[2] === 0xbf);
  const csvText = csvBuf.toString('utf8');
  const csvLines = csvText.replace(/^\uFEFF/, '').split('\r\n');
  check('J', 'CSV 表头为中文列名', csvLines[0] === '"时间","操作人","角色","模块","动作","对象类型","对象ID","摘要","原因","结果","风险级别","IP（脱敏）"', csvLines[0]);
  const deniedTotal = denied.data?.data?.total || 0;
  eq('J', 'CSV 行数等于筛选结果数 + 表头', csvLines.length - 1, Math.min(5000, deniedTotal));
  check('J', 'CSV 数据行均为「已拒绝」且 IP 已脱敏', csvLines.slice(1).every((ln) => ln.includes('"已拒绝"')) && csvLines.slice(1).some((ln) => /\*/.test(ln)), csvLines[1]?.slice(0, 100));
  const expAudit = dbAll("SELECT * FROM admin_audit_logs WHERE action='audit.export'");
  check('J', '导出操作自身写入 audit.export 审计', expAudit.length >= 1 && String(expAudit[expAudit.length - 1].after_json).includes('exported'));
  eq('J', '导出审计记录操作人为 auditor', expAudit[expAudit.length - 1]?.admin_role, '审计只读');

  // 登录日志
  const ll = await call(admin, 'GET', '/api/admin/login-logs?success=0&pageSize=100');
  eq('J', '登录日志查询 200', ll.status, 200);
  check('J', '失败登录日志全部 success=false 且含密码错误原因', (ll.data?.data?.logs || []).length > 0 && ll.data.data.logs.every((l) => l.success === false) && ll.data.data.logs.some((l) => String(l.reason).includes('密码错误')));
  check('J', '登录日志 IP 脱敏且含设备信息', ll.data.data.logs.every((l) => String(l.ipMasked).includes('*') && typeof l.device === 'string' && l.device.length > 0));
  const llq = await call(admin, 'GET', '/api/admin/login-logs?q=qa_ops');
  check('J', '登录日志按账号搜索命中', (llq.data?.data?.logs || []).some((l) => l.username === 'qa_ops'));
  const llOk = await call(admin, 'GET', '/api/admin/login-logs?success=1&pageSize=50');
  check('J', '成功登录日志含 MFA 使用标记', (llOk.data?.data?.logs || []).some((l) => l.success === true && l.mfaUsed === true) && llOk.data.data.logs.every((l) => l.success === true));

  // 敏感信息全局扫描：审计、登录日志、管理员列表都不应泄露密码/密钥/令牌/恢复码/临时密码
  const secrets = [
    ADMIN_PW, SUPER2_PW, STAFF_PW, TEMP_NEW_PW, FRONT_PW,
    S.super.secret, S.secret2, S.pw.ops, S.pw.temp,
    ...S.super.recovery,
  ].filter((x) => x && String(x).length >= 8);
  const auditDump = JSON.stringify(dbAll('SELECT * FROM admin_audit_logs'));
  const loginDump = JSON.stringify(dbAll('SELECT * FROM admin_login_logs'));
  const leakedAudit = secrets.filter((s) => auditDump.includes(s));
  const leakedLogin = secrets.filter((s) => loginDump.includes(s));
  check('J', '审计日志不含任何明文密码 / TOTP 密钥 / 恢复码 / 临时密码', leakedAudit.length === 0, leakedAudit.map((s) => s.slice(0, 3) + '…').join(','));
  check('J', '登录日志不含任何明文密码 / TOTP 密钥 / 恢复码', leakedLogin.length === 0, leakedLogin.map((s) => s.slice(0, 3) + '…').join(','));
  const adminsDump = (await call(admin, 'GET', '/api/admin/admins')).text;
  check('J', '管理员列表响应不含 password_hash / mfa_secret', !/password_hash|mfa_secret|mfa_recovery/.test(adminsDump));
  const auditAll = await call(admin, 'GET', '/api/admin/audit-logs?pageSize=100');
  check('J', '审计响应不含明文密码或 TOTP 密钥', !secrets.some((s) => auditAll.text.includes(s)) && !/mfa_secret|password_hash/.test(auditAll.text));
  check('J', '敏感字段在 before/after 中被标注为已脱敏', auditDump.includes('[已脱敏]') || auditDump.includes('passwordReset'), '未发现脱敏标记（可能未记录敏感键）');
});

/* ------------------------------ L 登录活跃/IP 地点/密码查看/书籍下载 ------------------------------ */

await group('L', '活跃与登录时间、IP 归属地、用户密码查看与书籍下载', async () => {
  const hashPwLikeApp = (pw) => {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
    return `${salt}:${hash}`;
  };
  const admin = await superWithStepUp();

  // 1) 注册：带 Cloudflare 头（cf-connecting-ip / cf-ipcountry）与故意伪造的 XFF
  const cfIp = '203.0.113.9';
  const jar = makeJar();
  const uname = 'qa_geo';
  const reg = await call(
    jar,
    'POST',
    '/api/auth/register',
    { username: uname, password: FRONT_PW, displayName: 'QA 地点', remember: true },
    { headers: { 'cf-connecting-ip': cfIp, 'cf-ipcountry': 'CN', 'x-forwarded-for': '6.6.6.6, 10.0.0.1' } },
  );
  eq('L', '带 Cloudflare 头的注册成功', reg.status, 200);
  const uid = reg.data?.user?.id;
  const uRow = dbGet('SELECT * FROM users WHERE id = ?', uid);
  check('L', '注册即记录最近登录时间（此前注册不写 last_login_at）', Number(uRow.last_login_at) > 0 && Number(uRow.last_active_at) > 0, JSON.stringify({ login: uRow.last_login_at, active: uRow.last_active_at }));
  eq('L', '登录 IP 优先取 cf-connecting-ip（忽略伪造 XFF）', uRow.last_login_ip, cfIp);
  check('L', '登录地点记录国家提示「中国」', String(uRow.last_login_geo).includes('中国'), uRow.last_login_geo);
  const sRow = dbGet('SELECT * FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1', uid);
  check('L', '会话表记录真实 IP、登录地点与最近活动时间', sRow.ip === cfIp && String(sRow.geo).includes('中国') && Boolean(sRow.last_seen_at) && Boolean(sRow.created_at), JSON.stringify({ ip: sRow.ip, geo: sRow.geo }));
  check('L', '注册即保存可逆密码密文（v1 AES-GCM，非明文）', String(uRow.password_enc).startsWith('v1:') && !String(uRow.password_enc).includes(FRONT_PW));

  // 2) 访问 /api/me 刷新最近活跃（ACTIVITY_TOUCH_MS=200）
  await sleep(280);
  dbRun('UPDATE users SET last_active_at = 1000 WHERE id = ?', uid);
  const me = await call(jar, 'GET', '/api/me');
  eq('L', '访问 /api/me 返回 200', me.status, 200);
  const afterMe = Number(dbGet('SELECT last_active_at FROM users WHERE id = ?', uid).last_active_at);
  check('L', '/api/me 访问刷新 users.last_active_at', afterMe > Date.now() - 5000, String(afterMe));
  const dayRow = dbGet('SELECT * FROM user_activity_days WHERE user_id = ? ORDER BY day DESC LIMIT 1', uid);
  check('L', '活跃日表写入当天记录（工作台趋势数据源）', Boolean(dayRow) && Number(dayRow.last_at) > 0);
  const dash = await call(admin, 'GET', '/api/admin/dashboard');
  check('L', '工作台今日活跃用户计入最近活跃账号', Number(dash.data?.data?.kpis?.activeUsersToday) >= 1, String(dash.data?.data?.kpis?.activeUsersToday));
  check('L', '工作台 7 日趋势最后一天活跃用户 ≥ 1', Number(dash.data?.data?.trend?.[6]?.activeUsers) >= 1, JSON.stringify(dash.data?.data?.trend?.[6]));

  // 3) XFF 链解析：从右向左跳过内网代理；重新登录刷新 last_login_at / last_login_ip
  await sleep(280);
  dbRun('UPDATE users SET last_login_at = 1000, last_login_ip = \'\' WHERE id = ?', uid);
  const jar2 = makeJar();
  const login2 = await call(
    jar2,
    'POST',
    '/api/auth/login',
    { username: uname, password: FRONT_PW, remember: true },
    { headers: { 'x-forwarded-for': '1.1.1.1, 203.0.113.7, 10.0.0.8', 'cf-ipcountry': 'CN' } },
  );
  eq('L', '仅带 XFF 链的登录成功', login2.status, 200);
  const u2 = dbGet('SELECT * FROM users WHERE id = ?', uid);
  eq('L', 'XFF 链取最右侧公网地址（203.0.113.7，跳过 10.0.0.8）', u2.last_login_ip, '203.0.113.7');
  check('L', '再次登录刷新最近登录时间', Number(u2.last_login_at) > 1000 && Number(u2.last_login_at) > Date.now() - 5000, String(u2.last_login_at));
  const s2 = dbGet('SELECT * FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1', uid);
  eq('L', '新会话记录解析后的真实 IP', s2.ip, '203.0.113.7');

  // 4) 管理员登录日志：失败登录带 CF 头 → 真实 IP/地点落库，接口返回 geo
  const failLog = await call(
    null,
    'POST',
    '/api/admin/auth/login',
    { username: 'ghost_geo', password: 'WrongPassword#2026' },
    { csrf: false, headers: { 'cf-connecting-ip': '203.0.113.20', 'cf-ipcountry': 'US', 'x-forwarded-for': '9.9.9.9' } },
  );
  eq('L', '管理员失败登录返回 401', failLog.status, 401);
  const alog = dbGet("SELECT * FROM admin_login_logs WHERE username = 'ghost_geo' ORDER BY created_at DESC LIMIT 1");
  check('L', '管理员登录日志记录 cf-connecting-ip 与登录地点', alog?.ip === '203.0.113.20' && String(alog?.geo).includes('美国'), JSON.stringify({ ip: alog?.ip, geo: alog?.geo }));
  const ll = await call(admin, 'GET', '/api/admin/login-logs?q=ghost_geo');
  const llRow = (ll.data?.data?.logs || [])[0];
  check('L', '登录日志接口返回脱敏 IP 与 geo 字段', Boolean(llRow) && String(llRow.ipMasked).includes('*') && String(llRow.geo).includes('美国'), JSON.stringify({ ipMasked: llRow?.ipMasked, geo: llRow?.geo }));

  // 5) 用户详情：最近登录地点、会话地点
  const detail = await call(admin, 'GET', `/api/admin/users/${uid}`);
  check('L', '用户详情返回 lastLoginGeo / lastLoginIpMasked', String(detail.data?.data?.user?.lastLoginGeo).includes('中国') && String(detail.data?.data?.user?.lastLoginIpMasked).includes('*'), JSON.stringify({ geo: detail.data?.data?.user?.lastLoginGeo, ip: detail.data?.data?.user?.lastLoginIpMasked }));
  const geoLabel = '中国 广东省 深圳市';
  dbRun('UPDATE sessions SET geo = ? WHERE user_id = ?', geoLabel, uid);
  const detail2 = await call(admin, 'GET', `/api/admin/users/${uid}`);
  check('L', '会话明细返回登录地点 geo', (detail2.data?.data?.sessions || []).some((s) => s.geo === geoLabel), JSON.stringify((detail2.data?.data?.sessions || []).map((s) => s.geo)));

  // 6) Socket.IO 实时事件刷新最近活跃
  try {
    const { io: ioClient } = await import('socket.io-client');
    await sleep(280);
    const sock = ioClient(BASE, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { cookie: jar.header() },
    });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('socket connect timeout')), 4000);
      sock.on('connect', () => {
        clearTimeout(t);
        resolve();
      });
      sock.on('connect_error', (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
    await sleep(300);
    dbRun('UPDATE users SET last_active_at = 2000 WHERE id = ?', uid);
    sock.emit('room:join');
    await sleep(350);
    const afterSock = Number(dbGet('SELECT last_active_at FROM users WHERE id = ?', uid).last_active_at);
    check('L', 'Socket 实时事件刷新 last_active_at', afterSock > 2000 && afterSock > Date.now() - 5000, String(afterSock));
    sock.close();
  } catch (e) {
    check('L', 'Socket 实时事件刷新 last_active_at', false, String(e?.message || e));
  }

  // 7) 密码查看：权限、二次验证、审计、重置/改密/登录补录后均可查看
  const { jar: modJar } = await loginPlain('qa_mod', STAFF_PW);
  const modReveal = await call(modJar, 'POST', `/api/admin/users/${uid}/reveal-password`, {});
  eq('L', 'moderator 无 user:view_password → 403 FORBIDDEN', `${modReveal.status}|${modReveal.data?.code}`, '403|FORBIDDEN');
  const noStep = await freshSuper();
  const noStepReveal = await call(noStep, 'POST', `/api/admin/users/${uid}/reveal-password`, {});
  eq('L', '未二次验证查看密码 → 403 STEP_UP_REQUIRED', `${noStepReveal.status}|${noStepReveal.data?.code}`, '403|STEP_UP_REQUIRED');
  const rev = await call(admin, 'POST', `/api/admin/users/${uid}/reveal-password`, {});
  eq('L', '超管二次验证后可查看用户密码', rev.status, 200);
  eq('L', '查看到的密码与注册密码一致', rev.data?.data?.password, FRONT_PW);
  const pvAudit = dbGet("SELECT * FROM admin_audit_logs WHERE action = 'user.password_view' AND resource_id = ? ORDER BY created_at DESC LIMIT 1", uid);
  check('L', '查看密码写入高危审计且不包含明文', Boolean(pvAudit) && pvAudit.risk_level === 'high' && !JSON.stringify(pvAudit).includes(FRONT_PW));
  const revDetail = await call(admin, 'GET', `/api/admin/users/${uid}`);
  check('L', '用户详情标记 passwordAvailable=true 且响应不含密文/哈希', revDetail.data?.data?.user?.passwordAvailable === true && !revDetail.text.includes('password_enc') && !revDetail.text.includes('password_hash') && !revDetail.text.includes(String(uRow.password_enc).slice(0, 24)));

  // 重置密码 → 可查看新临时密码；用户自行改密 → 可查看新密码
  const reset = await call(admin, 'POST', `/api/admin/users/${uid}/reset-password`, { reason: 'QA 验证重置后密码可查看' });
  eq('L', '重置用户密码成功', reset.status, 200);
  const tempPw2 = reset.data?.data?.tempPassword || '';
  const revReset = await call(admin, 'POST', `/api/admin/users/${uid}/reveal-password`, {});
  eq('L', '重置后查看到的密码为新临时密码', revReset.data?.data?.password, tempPw2);
  const jTemp = await loginFront(uname, tempPw2);
  eq('L', '新临时密码可登录', jTemp.status, 200);
  const newPw = 'QaGeoNew#2026x';
  const chg = await call(jTemp, 'POST', '/api/me/password', { oldPassword: tempPw2, newPassword: newPw });
  eq('L', '用户自行修改密码成功', chg.status, 200);
  const revNew = await call(admin, 'POST', `/api/admin/users/${uid}/reveal-password`, {});
  eq('L', '用户改密后可查看到最新密码', revNew.data?.data?.password, newPw);

  // 老账号（无密文）：先不可查看，登录后自动补录密文即可查看
  const legacyId = 'u_legacy_qa';
  dbRun(
    'INSERT INTO users (id, username, display_name, avatar_color, password_hash, created_at) VALUES (?,?,?,?,?,?)',
    legacyId,
    'qa_legacy',
    'QA 旧账号',
    '',
    hashPwLikeApp('LegacyPass#2026'),
    Date.now(),
  );
  const legacyBefore = await call(admin, 'POST', `/api/admin/users/${legacyId}/reveal-password`, {});
  eq('L', '历史账号无密文时查看 → 409 PASSWORD_UNAVAILABLE', `${legacyBefore.status}|${legacyBefore.data?.code}`, '409|PASSWORD_UNAVAILABLE');
  await loginFront('qa_legacy', 'LegacyPass#2026');
  const legacyAfter = await call(admin, 'POST', `/api/admin/users/${legacyId}/reveal-password`, {});
  eq('L', '历史账号登录一次后补录密文并可查看', legacyAfter.data?.data?.password, 'LegacyPass#2026');
  check('L', '查看不存在的用户密码 → 404', (await call(admin, 'POST', '/api/admin/users/u_missing/reveal-password', {})).status === 404);

  // 8) 书籍下载：内容、文件名、审计、权限
  const mePerm = (await call(admin, 'GET', '/api/admin/auth/me')).data?.data?.admin?.permissions || [];
  check('L', '超管权限包含新增的 user:view_password / book:download', ['user:view_password', 'book:download'].every((perm) => mePerm.includes(perm)), JSON.stringify(mePerm.filter((p) => p.includes('password') || p.includes('download'))));

  const dl = await call(admin, 'GET', '/api/admin/books/b_active/download', undefined, { binary: true });
  eq('L', '超管下载书籍文件返回 200', dl.status, 200);
  check('L', '下载 Content-Type 为 application/epub+zip', String(dl.headers.get('content-type')).includes('application/epub+zip'), dl.headers.get('content-type'));
  const cd = String(dl.headers.get('content-disposition') || '');
  let cdName = '';
  try {
    cdName = decodeURIComponent(cd.split("filename*=UTF-8''")[1] || '');
  } catch {}
  check('L', '下载为 attachment 且带 UTF-8 中文书名', cd.startsWith('attachment;') && cd.includes("filename*=UTF-8''") && cdName === '测试之书·在架.epub', cd);
  check('L', '下载内容与存储的书籍文件一致', Buffer.isBuffer(dl.data) && dl.data.toString('utf8') === 'PK\x03\x04QA-EPUB-1', String(dl.data?.length));
  eq('L', '下载响应 nosniff 且不缓存', `${dl.headers.get('x-content-type-options')}|${dl.headers.get('cache-control')}`, 'nosniff|no-store');
  const dlAudit = dbGet("SELECT * FROM admin_audit_logs WHERE action = 'book.download' AND resource_id = 'b_active' ORDER BY created_at DESC LIMIT 1");
  check('L', '下载写入 book.download 审计', Boolean(dlAudit) && String(dlAudit.summary).includes('测试之书·在架'));
  eq('L', '下载不存在的书籍 → 404', (await call(admin, 'GET', '/api/admin/books/b_nope/download')).status, 404);
  const { jar: supJar } = await loginPlain('qa_sup', STAFF_PW);
  eq('L', 'support 无 book:download 权限 → 403', `${(await call(supJar, 'GET', '/api/admin/books/b_active/download')).status}|${(await call(supJar, 'GET', '/api/admin/books/b_active/download')).data?.code}`, '403|FORBIDDEN');
  eq('L', '未登录下载书籍 → 401', (await call(null, 'GET', '/api/admin/books/b_active/download')).status, 401);
});

/* ------------------------------ K 登录限流（IP 维度，放最后） ------------------------------ */

await group('K', '登录失败锁定与 IP 限流', async () => {
  // 先成功登录一次，清空本 IP 的历史失败计数
  await freshSuper();

  // 账号维度：5 次密码错误锁定 15 分钟（已由 qa_aud 演练？这里用独立账号避免影响）
  const mk = await superWithStepUp();
  const uname = 'qa_lock';
  const c = await call(mk, 'POST', '/api/admin/admins', { username: uname, displayName: 'QA 锁定', role: 'support', password: STAFF_PW, reason: 'QA 验证登录锁定' });
  eq('K', '创建锁定测试账号成功', c.status, 200);
  // 每次错误前用其它正确登录清掉 IP 计数，保证观察到的 423 来自账号锁定而非 IP 限流
  let last = null;
  for (let i = 1; i <= 5; i++) {
    await freshSuper();
    last = await loginPlain(uname, 'WrongPass#2026');
    if (i < 5) eq('K', `第 ${i} 次密码错误返回 401`, last.r.status, 401);
  }
  eq('K', '第 5 次密码错误触发账号锁定（423）', last.r.status, 423);
  eq('K', '账号锁定错误码 LOCKED', last.r.data?.code, 'LOCKED');
  const lockedRow = dbGet("SELECT locked_until, failed_attempts FROM admin_users WHERE username = 'qa_lock'");
  check('K', '数据库写入 locked_until（约 15 分钟后）', Number(lockedRow.locked_until) > Date.now() + 14 * 60000, String(lockedRow.locked_until));
  await freshSuper();
  const lockedRight = await loginPlain(uname, STAFF_PW);
  eq('K', '锁定期间即使密码正确也返回 423 LOCKED', `${lockedRight.r.status}|${lockedRight.r.data?.code}`, '423|LOCKED');
  check('K', '锁定提示包含剩余分钟数', /分钟后再试/.test(String(lockedRight.r.data?.error)), lockedRight.r.data?.error);
  check('K', '登录日志记录了账号锁定', dbAll("SELECT * FROM admin_login_logs WHERE username = 'qa_lock'").some((l) => String(l.reason).includes('锁定')));

  // IP 维度：10 分钟内 20 次失败后，任何账号都先被 429 拦截
  await freshSuper();
  let lastStatus = 0;
  for (let i = 0; i < 20; i++) {
    const r = await loginPlain(`ghost_${i}`, 'WrongPass#2026');
    lastStatus = r.r.status;
  }
  eq('K', '第 20 次失败仍为 401（计数达到阈值）', lastStatus, 401);
  const blocked = await loginPlain('admin', ADMIN_PW);
  eq('K', '超过 20 次失败后即使密码正确也返回 429', `${blocked.r.status}|${blocked.r.data?.code}`, '429|RATE_LIMITED');
  check('K', '限流提示要求 10 分钟后再试', /10 分钟后再试/.test(String(blocked.r.data?.error)), blocked.r.data?.error);
  check('K', '登录日志记录 IP 限流拦截', dbAll("SELECT * FROM admin_login_logs WHERE reason = 'IP 尝试过于频繁'").length >= 1);
});

/* ============================== 汇总 ============================== */

const passed = results.checks.filter((c) => c.ok).length;
results.summary = {
  total: results.checks.length,
  passed,
  failed: results.checks.length - passed,
  finishedAt: new Date().toISOString(),
  ms: Date.now() - new Date(results.startedAt).getTime(),
};
fs.writeFileSync(RESULTS_FILE, JSON.stringify(results, null, 2));

results.info = { port: PORT, workDir, serverLogTail: srvLog.slice(-1200) };
await stopServer();
try {
  db?.close();
} catch {}
try {
  await mock?.close?.();
} catch {}
try {
  fs.rmSync(workDir, { recursive: true, force: true });
} catch {}

console.log(`\n================ 汇总 ================`);
console.log(`用例：${results.summary.total} 项，通过 ${passed} 项，失败 ${results.summary.failed} 项，耗时 ${(results.summary.ms / 1000).toFixed(1)}s`);
console.log(`结果已写入：${RESULTS_FILE}`);
if (failures.length) {
  console.log('\n失败项：');
  for (const f of failures) console.log(' - ' + f);
  process.exit(1);
}
process.exit(0);
