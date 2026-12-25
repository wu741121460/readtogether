/**
 * 一起看视频 · 逐项质量验证脚本（QA）
 *
 * 与 scripts/e2e-watch.mjs（真实源站冒烟）互补：本脚本用本地源站替身 + 隔离测试库，
 * 覆盖同步精度、换线/切集/重试、并发与乱序、重连、弱网、可访问性、移动端布局、权限与隔离等场景。
 *
 * 运行前提：已执行 npm run build；本机有无头 Edge/Chromium。
 * 运行：node scripts/watch-qa.mjs
 * 产物：screenshots/qa/*.png、screenshots/watch-qa-results.json
 * 可调环境变量：EDGE_PATH（浏览器路径）、QA_DEBUG_PORT（CDP 端口）、QA_MEDIA_DIR / QA_MEDIA_FILE（样例视频）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { io as ioClient } from 'socket.io-client';
import { startMockKanju } from './qa-mock-kanju.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const SHOTS = path.join(ROOT, 'screenshots', 'qa');
fs.mkdirSync(SHOTS, { recursive: true });
const MEDIA_DIR = process.env.QA_MEDIA_DIR || path.join(ROOT, 'scripts', 'fixtures');
const MEDIA_FILE = process.env.QA_MEDIA_FILE || 'qa-sample.mp4';
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const DEBUG_PORT = Number(process.env.QA_DEBUG_PORT || 9342);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowMs = () => Date.now();
const round = (n, d = 2) => (Number.isFinite(Number(n)) ? Number(Number(n).toFixed(d)) : null);
const abs = (n) => Math.abs(n);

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

const results = {
  startedAt: new Date().toISOString(),
  checks: [],
  groups: [],
  info: {},
  pageErrors: [],
  netFails: [],
  expectedNet404: [],
};
const failures = [];
function check(group, name, cond, detail = '') {
  const ok = Boolean(cond);
  results.checks.push({ group, name, ok, detail: String(detail ?? '').slice(0, 500) });
  console.log(`  ${ok ? '✅' : '❌'} [${group}] ${name}${detail !== '' ? ` — ${String(detail).slice(0, 240)}` : ''}`);
  if (!ok) failures.push(`${group}: ${name}${detail !== '' ? ` — ${String(detail).slice(0, 240)}` : ''}`);
  return ok;
}
async function group(id, title, fn) {
  const g = { id, title, start: nowMs(), ms: 0 };
  results.groups.push(g);
  console.log(`\n=== ${id} ${title} ===`);
  try {
    await fn();
  } catch (e) {
    g.error = String(e?.message || e);
    check(id, `${title}（步骤执行未中断）`, false, g.error.slice(0, 320));
    console.error('  ⚠ 组内异常:', g.error);
  }
  g.ms = nowMs() - g.start;
}

/* ============================== 运行环境 ============================== */

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt_watch_qa_'));
const DB_FILE = path.join(workDir, 'qa.db');
const DATA_DIR = path.join(workDir, 'data');
const PORT = await getFreePort();
const BASE = `http://127.0.0.1:${PORT}`;

const mock = await startMockKanju({ mediaDir: MEDIA_DIR, mediaFile: MEDIA_FILE });

let srv = null;
let srvLog = '';
async function startServer() {
  srv = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR,
      DATABASE_FILE: DB_FILE,
      DEMO_MODE: '1',
      COOKIE_SECURE: '0',
      KANJU_ORIGIN: mock.url,
      WATCH_DEBUG: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', (d) => (srvLog = (srvLog + d).slice(-12000)));
  srv.stderr.on('data', (d) => (srvLog = (srvLog + d).slice(-12000)));
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return;
    } catch {}
    await sleep(200);
  }
  throw new Error(`服务启动超时\n${srvLog.slice(-1500)}`);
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

function openDb() {
  const db = new DatabaseSync(DB_FILE);
  db.exec('PRAGMA busy_timeout = 4000');
  return db;
}
function seedDb() {
  const db = openDb();
  const t = nowMs();
  const user = db.prepare('INSERT OR IGNORE INTO users (id, username, display_name, avatar_color, password_hash, created_at) VALUES (?,?,?,?,?,?)');
  user.run('u-lin', 'lin', '林小溪', '', 'x', t);
  user.run('u-chen', 'chen', '陈默', '', 'x', t);
  user.run('u-su', 'su', '苏木', '', 'x', t);
  user.run('u-zhou', 'zhou', '周舟', '', 'x', t);
  const room = db.prepare('INSERT OR IGNORE INTO rooms (id, name, invite_code, created_by, created_at) VALUES (?,?,?,?,?)');
  room.run('r-a', '晚间书房', 'AAA111', 'u-lin', t);
  room.run('r-b', '周末书房', 'BBB222', 'u-su', t);
  const mem = db.prepare('INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at) VALUES (?,?,?)');
  mem.run('r-a', 'u-lin', t);
  mem.run('r-a', 'u-chen', t);
  mem.run('r-b', 'u-su', t);
  db.close();
}
function clearWatchTables() {
  const db = openDb();
  db.exec('DELETE FROM watch_state; DELETE FROM watch_messages;');
  db.close();
}

async function call(cookie, method, p, body) {
  const t0 = nowMs();
  let res;
  let text = '';
  try {
    res = await fetch(BASE + p, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    text = await res.text();
  } catch (e) {
    return { status: 0, json: null, text: String(e?.message || e), ms: nowMs() - t0 };
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, json, text, ms: nowMs() - t0 };
}

async function loginAs(as) {
  const r = await fetch(`${BASE}/api/demo-login?as=${as}&next=/`, { redirect: 'manual' });
  const sc = r.headers.get('set-cookie') || '';
  return sc.split(';')[0];
}

function connectSock(cookie) {
  return new Promise((resolve, reject) => {
    const s = ioClient(BASE, {
      transports: ['websocket'],
      extraHeaders: { Cookie: cookie },
      reconnection: false,
      forceNew: true,
      timeout: 6000,
    });
    const timer = setTimeout(() => reject(new Error('socket 连接超时')), 7000);
    s.on('connect', () => {
      clearTimeout(timer);
      resolve(s);
    });
    s.on('connect_error', (e) => {
      clearTimeout(timer);
      reject(new Error(`socket 连接失败: ${e?.message || e}`));
    });
  });
}
function emitAck(sock, ev, payload = {}) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ __timeout: true }), 6000);
    sock.emit(ev, payload, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

/* ============================== 启动 ============================== */

await startServer();
seedDb();
const linCookie = await loginAs('lin');
const chenCookie = await loginAs('chen');
const suCookie = await loginAs('su');
const zhouCookie = await loginAs('zhou');
const serverState = async () => (await call(linCookie, 'GET', '/api/watch/state')).json?.state || null;

/* ============================== A. API / 状态机 / 权限 ============================== */

await group('A01', '权限与基础校验（未登录 / 无书房 / 未知操作 / 非法参数）', async () => {
  const reqs = [
    ['GET', '/api/watch/state'],
    ['POST', '/api/watch/control'],
    ['GET', '/api/watch/messages'],
    ['GET', '/api/watch/detail?id=w-series'],
    ['GET', '/api/watch/lines?token=x'],
    ['GET', `/api/watch/img?u=${encodeURIComponent('https://i0.hdslb.com/a.jpg')}`],
    ['GET', '/api/watch/catalog'],
    ['GET', '/api/watch/search?q=test'],
  ];
  for (const [m, p] of reqs) {
    const r = await call(null, m, p, m === 'POST' ? { action: 'pause' } : undefined);
    check('A01', `未登录访问 ${m} ${p.split('?')[0]} → 401`, r.status === 401, `status=${r.status}`);
  }
  for (const [m, p, body] of [
    ['GET', '/api/watch/state'],
    ['GET', '/api/watch/messages'],
    ['GET', '/api/watch/detail?id=w-series'],
    ['GET', '/api/watch/lines?token=x'],
    ['POST', '/api/watch/control', { action: 'pause' }],
  ]) {
    const r = await call(zhouCookie, m, p, body);
    check('A01', `无书房用户访问 ${p.split('?')[0]} → 400`, r.status === 400, `status=${r.status} ${r.text.slice(0, 60)}`);
  }
  const cat = await call(zhouCookie, 'GET', '/api/watch/catalog');
  check('A01', '无书房用户仍可读取片库（只读开放）', cat.status === 200 && Array.isArray(cat.json?.items), `status=${cat.status}`);

  const idle = await call(linCookie, 'GET', '/api/watch/state');
  check('A01', '空闲态：/api/watch/state 返回 state=null', idle.status === 200 && idle.json?.state === null && Number.isFinite(idle.json?.serverNow), JSON.stringify(idle.json).slice(0, 100));
  const noPlay = await call(linCookie, 'POST', '/api/watch/control', { action: 'pause', position: 1 });
  check('A01', '无片可放时 pause → 409', noPlay.status === 409, `status=${noPlay.status} ${noPlay.text.slice(0, 60)}`);
  const unknown = await call(linCookie, 'POST', '/api/watch/control', { action: 'dance' });
  check('A01', '未知 action → 400', unknown.status === 400, `status=${unknown.status} ${unknown.text.slice(0, 60)}`);

  for (const u of ['http://127.0.0.1/a.png', 'https://evil.example/a.png', 'https://i0.hdslb.com.evil.com/a.png', 'not-a-url']) {
    const r = await call(linCookie, 'GET', `/api/watch/img?u=${encodeURIComponent(u)}`);
    check('A01', `封面代理拒绝非白名单地址 ${u.slice(0, 30)} → 400`, r.status === 400, `status=${r.status}`);
  }
  const badLines = await call(linCookie, 'GET', '/api/watch/lines?token=');
  check('A01', '缺集数 token 取线路 → 400', badLines.status === 400, `status=${badLines.status}`);
  const badStart = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'no-such-work', episode: 1 });
  const stillIdle = await serverState();
  check('A01', '起播不存在的片 → 4xx/5xx 且不污染状态', badStart.status >= 400 && stillIdle === null, `status=${badStart.status} state=${JSON.stringify(stillIdle)}`);
});

await group('A02', '起播同步语义：慢线路解析不吞片头、广播时间基准一致', async () => {
  const s = await connectSock(linCookie);
  const states = [];
  s.on('watch:state', (p) => states.push({ ...p, recvAt: nowMs() }));
  const hello = await emitAck(s, 'watch:hello', {});
  check('A02', 'socket 鉴权并加入观看房间', hello?.ok === true, JSON.stringify(hello));

  mock.state.slowAMs = 2300;
  const t0 = nowMs();
  const r = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-series', episode: 1 });
  mock.state.slowAMs = 0;
  const ms = nowMs() - t0;
  await sleep(350);
  const st = r.json?.state;
  results.info.startSlow = { ms, updatedAt: st?.updatedAt, serverNow: r.json?.serverNow, rev: st?.rev, broadcastStates: states.map((x) => ({ rev: x.state?.rev, drift: x.serverNow - (x.state?.updatedAt || 0) })) };
  check('A02', '慢线路起播成功（耗时已体现源站延迟）', r.status === 200 && ms >= 2100, `status=${r.status} ${ms}ms`);
  check('A02', '起播状态从 0 秒开始、lineKey/lineKind 正确', st && st.position === 0 && st.playing === true && st.episode === 1 && st.lineKey === 'official:main' && st.lineKind === 'mp4', JSON.stringify({ pos: st?.position, playing: st?.playing, line: st?.lineKey }));
  check('A02', 'updatedAt 取在源站解析完成之后（不把解析耗时算作已播时长）', st && st.updatedAt - t0 >= 2100 && r.json.serverNow - st.updatedAt <= 400, `updatedAt-t0=${st?.updatedAt - t0}ms, serverNow-updatedAt=${r.json?.serverNow - st?.updatedAt}ms`);
  const bcast = states.find((x) => x.state?.rev === st?.rev);
  check('A02', '广播的 serverNow 与 updatedAt 基准一致（偏差 ≤ 500ms）', bcast && bcast.serverNow - bcast.state.updatedAt <= 500, bcast ? `serverNow-updatedAt=${bcast.serverNow - bcast.state.updatedAt}ms` : '未收到广播');
  check('A02', '首次起播 rev = 1', st?.rev === 1, `rev=${st?.rev}`);
  s.close();
});

let revCursor = 1;
await group('A03', '播放控制：拖动 / 钳制 / 暂停冻结 / 继续 / 非法数值', async () => {
  let cur = await serverState();
  revCursor = cur.rev;

  const seek = await call(linCookie, 'POST', '/api/watch/control', { action: 'seek', position: 12.34 });
  check('A03', 'seek 12.34 → position=12.3、playing 不变、rev+1', seek.status === 200 && seek.json?.state?.position === 12.3 && seek.json.state.playing === true && seek.json.state.rev === revCursor + 1, JSON.stringify({ pos: seek.json?.state?.position, rev: seek.json?.state?.rev }));
  revCursor = seek.json?.state?.rev ?? revCursor;

  const neg = await call(linCookie, 'POST', '/api/watch/control', { action: 'seek', position: -5 });
  check('A03', 'seek 负数 → 钳制为 0', neg.json?.state?.position === 0, `pos=${neg.json?.state?.position}`);
  const huge = await call(linCookie, 'POST', '/api/watch/control', { action: 'seek', position: 999999 });
  check('A03', 'seek 超大值 → 钳制为 12 小时上限 43200', huge.json?.state?.position === 43200, `pos=${huge.json?.state?.position}`);
  const back = await call(linCookie, 'POST', '/api/watch/control', { action: 'seek', position: 5 });
  revCursor = back.json?.state?.rev ?? revCursor;
  check('A03', '恢复正常进度 5s 成功', back.json?.state?.position === 5 && back.json?.state?.playing === true, JSON.stringify({ pos: back.json?.state?.position, rev: back.json?.state?.rev }));

  // 非法 position（NaN）：不应把进度清 0，而是保持当前实时进度
  await sleep(700);
  const bad = await call(linCookie, 'POST', '/api/watch/control', { action: 'seek', position: 'abc' });
  check('A03', 'seek 非法数值 → 忽略并沿用当前实时进度（不归零）', bad.status === 200 && bad.json?.state?.position >= 5.4 && bad.json?.state?.position <= 7.5, `pos=${bad.json?.state?.position} (live≈${round(5 + 0.7 + 0.1)})`);
  revCursor = bad.json?.state?.rev ?? revCursor;

  const pause = await call(linCookie, 'POST', '/api/watch/control', { action: 'pause', position: 8.5 });
  check('A03', 'pause 8.5 → playing=false、position=8.5', pause.json?.state?.playing === false && pause.json?.state?.position === 8.5, JSON.stringify({ playing: pause.json?.state?.playing, pos: pause.json?.state?.position }));
  revCursor = pause.json?.state?.rev ?? revCursor;
  await sleep(700);
  const frozen = await serverState();
  check('A03', '暂停后进度冻结（700ms 后 position 仍为 8.5）', frozen.position === 8.5 && frozen.playing === false, `pos=${frozen.position}`);

  const play = await call(linCookie, 'POST', '/api/watch/control', { action: 'play', position: 8.5 });
  check('A03', 'play 8.5 → playing=true、position=8.5、rev+1', play.json?.state?.playing === true && play.json?.state?.position === 8.5 && play.json.state.rev === revCursor + 1, JSON.stringify({ playing: play.json?.state?.playing, pos: play.json?.state?.position, rev: play.json?.state?.rev }));
  revCursor = play.json?.state?.rev ?? revCursor;
  await sleep(600);
  const liveNow = await serverState();
  const liveCalc = liveNow.position + (nowMs() + 0 - liveNow.updatedAt) / 1000; // 近似：以本地时间估算（同机）
  check('A03', '继续播放后按 updatedAt 线性推进（600ms 后推算进度≈9.1s）', liveNow.position === 8.5 && liveCalc >= 9.0 && liveCalc <= 9.6, `anchor=${liveNow.position} 推算=${round(liveCalc)}`);

  // 不带 position 的 pause：使用当前实时进度而不是旧锚点
  const p2 = await call(linCookie, 'POST', '/api/watch/control', { action: 'pause' });
  check('A03', 'pause 不带 position：落在当前实时进度（≈9.1s），不回到旧锚点 8.5', p2.json?.state?.playing === false && p2.json?.state?.position >= 8.7 && p2.json?.state?.position <= 9.6, `pos=${p2.json?.state?.position}`);
  revCursor = p2.json?.state?.rev ?? revCursor;
  const resume = await call(linCookie, 'POST', '/api/watch/control', { action: 'play', position: p2.json.state.position });
  revCursor = resume.json?.state?.rev ?? revCursor;
  await sleep(400);
});

await group('A04', '换线路保留进度（含失效线路回退与客户端位置合理性校验）', async () => {
  const before = await serverState();
  const tCall = nowMs();
  const liveAtCall = before.position + (tCall - before.updatedAt) / 1000;
  const r = await call(linCookie, 'POST', '/api/watch/control', { action: 'line', lineKey: 'official:backup' });
  const st = r.json?.state;
  results.info.lineSwitch = { liveAtCall: round(liveAtCall), afterPos: st?.position, line: st?.lineKey, rev: st?.rev };
  check('A04', '换到官方线路 B 成功且仍为播放中', r.status === 200 && st?.lineKey === 'official:backup' && st?.playing === true && String(st?.url).includes('line=B'), JSON.stringify({ line: st?.lineKey, playing: st?.playing, url: String(st?.url || '').slice(-24) }));
  check('A04', '换线后进度接续实时位置（不回到旧锚点/开头）', st && st.position >= liveAtCall - 0.3 && st.position <= liveAtCall + 1.6, `liveAtCall≈${round(liveAtCall)} → after=${st?.position}`);
  revCursor = st?.rev ?? revCursor;

  const before2 = await serverState();
  const live2 = before2.position + (nowMs() - before2.updatedAt) / 1000;
  const fb = await call(linCookie, 'POST', '/api/watch/control', { action: 'line', lineKey: 'no-such-line' });
  const fbSt = fb.json?.state;
  check('A04', '所选线路不存在 → 回退到默认推荐线路（official:main），进度不丢', fb.status === 200 && fbSt?.lineKey === 'official:main' && fbSt.position >= live2 - 0.3 && fbSt.position <= live2 + 1.6, `line=${fbSt?.lineKey} pos=${fbSt?.position} (live≈${round(live2)})`);
  revCursor = fbSt?.rev ?? revCursor;

  // 暂停后测试客户端上报位置：合理采用、不合理忽略
  const p = await call(linCookie, 'POST', '/api/watch/control', { action: 'pause', position: 20.3 });
  revCursor = p.json?.state?.rev ?? revCursor;
  const good = await call(linCookie, 'POST', '/api/watch/control', { action: 'line', lineKey: 'official:backup', position: 20.6 });
  check('A04', '暂停态换线 + 客户端位置 20.6（与实时 20.3 相差 0.3s）→ 采用 20.6', good.json?.state?.position === 20.6 && good.json?.state?.playing === false, `pos=${good.json?.state?.position}`);
  revCursor = good.json?.state?.rev ?? revCursor;
  const far = await call(linCookie, 'POST', '/api/watch/control', { action: 'line', lineKey: 'official:main', position: 0 });
  check('A04', '换线时客户端上报 0（与实时 20.6 相差过大）→ 忽略，不被拉回开头', far.json?.state?.position === 20.6 && far.json?.state?.playing === false, `pos=${far.json?.state?.position}`);
  revCursor = far.json?.state?.rev ?? revCursor;
  const resume = await call(linCookie, 'POST', '/api/watch/control', { action: 'play', position: 20.6 });
  revCursor = resume.json?.state?.rev ?? revCursor;
});

await group('A05', '切集：重置进度、重复切集幂等、不存在的集报错', async () => {
  const ep2 = await call(linCookie, 'POST', '/api/watch/control', { action: 'episode', episode: 2 });
  check('A05', '切到第 2 集 → episode=2、position=0、playing=true、rev+1', ep2.status === 200 && ep2.json?.state?.episode === 2 && ep2.json?.state?.position === 0 && ep2.json?.state?.playing === true && ep2.json?.state?.rev === revCursor + 1, JSON.stringify({ ep: ep2.json?.state?.episode, pos: ep2.json?.state?.position, rev: ep2.json?.state?.rev }));
  revCursor = ep2.json?.state?.rev ?? revCursor;
  await sleep(500);

  const again = await call(linCookie, 'POST', '/api/watch/control', { action: 'episode', episode: 2 });
  check('A05', '重复切到正在播放的第 2 集 → 幂等（rev 不变、进度不回零）', again.status === 200 && again.json?.state?.rev === revCursor && again.json.state.position === 0 && again.json.state.episode === 2, JSON.stringify({ rev: again.json?.state?.rev, pos: again.json?.state?.position }));

  const ep3 = await call(linCookie, 'POST', '/api/watch/control', { action: 'episode', episode: 3 });
  check('A05', '切到第 3 集成功', ep3.json?.state?.episode === 3 && ep3.json?.state?.position === 0, JSON.stringify({ ep: ep3.json?.state?.episode, pos: ep3.json?.state?.position }));
  revCursor = ep3.json?.state?.rev ?? revCursor;

  const bad = await call(linCookie, 'POST', '/api/watch/control', { action: 'episode', episode: 99 });
  const after = await serverState();
  check('A05', '切到不存在的第 99 集 → 404 且状态保持第 3 集', bad.status === 404 && after.episode === 3 && after.rev === revCursor, `status=${bad.status} ep=${after.episode}`);

  const movie = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-movie', episode: 1 });
  check('A05', '起播电影（单集）成功：标题/集名/线路就绪', movie.status === 200 && movie.json?.state?.workId === 'w-movie' && movie.json?.state?.episode === 1 && movie.json?.state?.playing === true && movie.json?.state?.position === 0, JSON.stringify({ title: movie.json?.state?.title, ep: movie.json?.state?.episodeTitle, rev: movie.json?.state?.rev }));
  revCursor = movie.json?.state?.rev ?? revCursor;
});

await group('A06', '并发一致性：慢解析不覆盖并发拖动、并发请求串行提交不丢 rev', async () => {
  // 回到电视剧第 2 集（官方线路 B 起播，避免命中慢解析缓存）
  const start = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-series', episode: 2, lineKey: 'official:backup' });
  revCursor = start.json?.state?.rev ?? revCursor;
  await sleep(400);

  // 场景 1：慢解析的换线（retry=true 强制回源，tA 延迟 1500ms）进行中，另一端拖动到 30s
  mock.state.slowAMs = 1500;
  const t0 = nowMs();
  const pLine = call(linCookie, 'POST', '/api/watch/control', { action: 'line', lineKey: 'official:main', retry: true });
  await sleep(300);
  const seekR = await call(chenCookie, 'POST', '/api/watch/control', { action: 'seek', position: 30 });
  const lineR = await pLine;
  mock.state.slowAMs = 0;
  const lineMs = nowMs() - t0;
  const lineSt = lineR.json?.state;
  const seekSt = seekR.json?.state;
  const finalSt = await serverState();
  results.info.slowLineRace = { lineMs, seek: { rev: seekSt?.rev, pos: seekSt?.position }, line: { rev: lineSt?.rev, pos: lineSt?.position, line: lineSt?.lineKey }, final: { rev: finalSt?.rev, pos: finalSt?.position, line: finalSt?.lineKey } };
  check('A06', '并发场景：慢换线确实等待了源站（≥1400ms）', lineR.status === 200 && lineMs >= 1400, `lineMs=${lineMs} status=${lineR.status}`);
  check('A06', '并发场景：拖动先提交（rev+1，position=30）', seekR.status === 200 && seekSt?.position === 30 && seekSt.rev === revCursor + 1, JSON.stringify({ rev: seekSt?.rev, pos: seekSt?.position }));
  check('A06', '并发场景：后提交的换线基于最新状态合并（rev+2、line=main、position≈拖动后实时进度≈30+）', lineSt && lineSt.rev === revCursor + 2 && lineSt.lineKey === 'official:main' && lineSt.position >= 30 && lineSt.position <= 33, JSON.stringify({ rev: lineSt?.rev, pos: lineSt?.position, line: lineSt?.lineKey }));
  check('A06', '并发场景：最终状态与后提交响应一致（未被慢请求旧快照覆盖）', finalSt.rev === lineSt?.rev && finalSt.position === lineSt?.position && finalSt.lineKey === lineSt?.lineKey, JSON.stringify({ finalRev: finalSt.rev, pos: finalSt.position, line: finalSt.lineKey }));
  revCursor = finalSt.rev;

  // 场景 2：两端同时拖到不同位置，服务端必须串行化为两个严格递增的 rev
  for (let i = 0; i < 3; i++) {
    const before = await serverState();
    const p1 = call(linCookie, 'POST', '/api/watch/control', { action: 'seek', position: 10 + i * 2 });
    const p2 = call(chenCookie, 'POST', '/api/watch/control', { action: 'seek', position: 20 + i * 2 });
    const [r1, r2] = await Promise.all([p1, p2]);
    await sleep(120);
    const fin = await serverState();
    const revs = [r1.json?.state?.rev, r2.json?.state?.rev].sort((a, b) => a - b);
    const winner = r1.json?.state?.rev > r2.json?.state?.rev ? r1.json?.state : r2.json?.state;
    const okStatus = r1.status === 200 && r2.status === 200;
    check('A06', `并发拖动 #${i + 1}：两个提交拿到连续且不同的 rev（${before.rev + 1}/${before.rev + 2}）`, okStatus && revs[0] === before.rev + 1 && revs[1] === before.rev + 2, `revs=${JSON.stringify(revs)} before=${before.rev}`);
    check('A06', `并发拖动 #${i + 1}：最终状态 = 较新一次提交（无丢失更新）`, fin.rev === before.rev + 2 && fin.position === winner.position, `finalRev=${fin.rev} pos=${fin.position} winner=${winner?.position}`);
    revCursor = fin.rev;
  }
});

await group('A07', '聊天、弹幕消息与跨房间隔离', async () => {
  const linS = await connectSock(linCookie);
  const chenS = await connectSock(chenCookie);
  const suS = await connectSock(suCookie);
  const evs = { chenChat: [], suChat: [], suState: [], linState: [], linNotice: [] };
  chenS.on('watch:chat', (p) => evs.chenChat.push(p.message));
  suS.on('watch:chat', (p) => evs.suChat.push(p.message));
  suS.on('watch:state', (p) => evs.suState.push(p.state));
  linS.on('watch:state', (p) => evs.linState.push(p.state));
  linS.on('watch:notice', (p) => evs.linNotice.push(p));
  const h1 = await emitAck(linS, 'watch:hello', {});
  const h2 = await emitAck(chenS, 'watch:hello', {});
  const h3 = await emitAck(suS, 'watch:hello', {});
  check('A07', '三个账号 hello 均成功（各自所在书房）', h1?.ok && h2?.ok && h3?.ok, `${JSON.stringify([h1, h2, h3])}`);
  await sleep(150);

  const helloNotice = evs.linNotice.find((n) => n.kind === 'enter' && /陈默/.test(n.text || ''));
  check('A07', '陈默进入观看房间时，林小溪收到 enter 提示', !!helloNotice, helloNotice?.text || '未收到');

  const send1 = await emitAck(linS, 'watch:chat', { text: '  你好    世界  ' });
  await sleep(250);
  check('A07', '发送聊天：空白归一、返回消息与发送者信息', send1?.ok === true && send1.message?.text === '你好 世界' && send1.message?.userId === 'u-lin' && send1.message?.displayName === '林小溪', JSON.stringify(send1?.message));
  check('A07', '同房间陈默实时收到该消息', evs.chenChat.some((m) => m.id === send1.message?.id && m.text === '你好 世界'), evs.chenChat.map((m) => m.text).join('|'));
  await sleep(300);
  check('A07', '另一书房（苏木）收不到本房间聊天', !evs.suChat.some((m) => m.text === '你好 世界') && evs.suChat.length === 0, `suChat=${evs.suChat.length}`);

  const empty = await emitAck(linS, 'watch:chat', { text: '   ' });
  check('A07', '空白聊天被拒绝', empty?.ok === false && !!empty.error, JSON.stringify(empty));
  await sleep(300);
  const long = await emitAck(linS, 'watch:chat', { text: 'x'.repeat(260) });
  check('A07', '超长聊天截断为 200 字', long?.ok === true && long.message?.text?.length === 200, `len=${long?.message?.text?.length}`);
  await sleep(320);
  const rate1 = await emitAck(linS, 'watch:chat', { text: '连发一' });
  const rate2 = await emitAck(linS, 'watch:chat', { text: '连发二' });
  check('A07', '250ms 内连发第二条被限流提示', rate1?.ok === true && rate2?.ok === false && /快|缓/.test(rate2?.error || ''), `rate1=${rate1?.ok} rate2=${JSON.stringify(rate2)}`);
  await sleep(330);
  const xss = await emitAck(linS, 'watch:chat', { text: '<b>粗体</b><img src=x onerror="window.__xss=1">' });
  check('A07', '聊天原文按文本存储（不执行、不剥离）', xss?.ok === true && xss.message.text.includes('<img src=x'), xss?.message?.text);

  const hist = await call(linCookie, 'GET', '/api/watch/messages');
  const msgs = hist.json?.messages || [];
  const sorted = msgs.every((m, i) => i === 0 || msgs[i - 1].at <= m.at);
  check('A07', '聊天历史：按时间升序返回且含刚发送的消息', hist.status === 200 && sorted && msgs.some((m) => m.text === '你好 世界') && msgs.some((m) => m.text.startsWith('<b>粗体</b>')), `count=${msgs.length} sorted=${sorted}`);
  const suHist = await call(suCookie, 'GET', '/api/watch/messages');
  check('A07', '另一书房的聊天历史不含本房间消息', suHist.status === 200 && !(suHist.json?.messages || []).some((m) => m.text === '你好 世界'), `suCount=${suHist.json?.messages?.length}`);

  // 跨房间状态隔离：苏木在周末书房起播电影，不影响晚间书房状态，也不广播给林小溪
  const linBefore = await serverState();
  const linStateCountBefore = evs.linState.length;
  const suStart = await call(suCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-movie', episode: 1 });
  await sleep(450);
  const linAfter = await serverState();
  const suState = (await call(suCookie, 'GET', '/api/watch/state')).json?.state;
  check('A07', '苏木在另一书房起播成功（独立状态）', suStart.status === 200 && suStart.json?.state?.workId === 'w-movie' && suState?.workId === 'w-movie', `suEp=${suState?.workId}`);
  check('A07', '晚间书房状态不被另一书房影响（rev 与作品不变）', linAfter.rev === linBefore.rev && linAfter.workId === linBefore.workId, `before=${linBefore.rev}/${linBefore.workId} after=${linAfter.rev}/${linAfter.workId}`);
  check('A07', '另一书房的状态广播不会发给林小溪，苏木能收到自己的广播', evs.linState.length === linStateCountBefore && evs.suState.some((s) => s.workId === 'w-movie'), `lin=${evs.linState.length - linStateCountBefore} su=${evs.suState.length}`);
  linS.close();
  chenS.close();
  suS.close();
});

await group('A08', '自动重试链路：retry=true 绕过缓存向源站重新解析（同一线路可取到新地址）', async () => {
  mock.state.retryBad = {};
  mock.state.retryBadLeft = 1;
  mock.state.calls.length = 0;
  const bad = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-series', episode: 4, lineKey: 'official:retry' });
  const badSt = bad.json?.state;
  check('A08', '首次解析重试线路 → 得到源站返回的失效地址（模拟 CDN 地址失效）', bad.status === 200 && badSt?.lineKey === 'official:retry' && String(badSt?.url).includes('missing-retry.mp4'), String(badSt?.url || '').slice(-40));
  await sleep(700);

  const good = await call(linCookie, 'POST', '/api/watch/control', { action: 'line', lineKey: 'official:retry', retry: true, position: 0.7 });
  const goodSt = good.json?.state;
  const callsAfterGood = mock.state.calls.filter((c) => c === 'resolve-line:tRetry:4').length;
  check('A08', 'retry=true 换线：强制重新解析得到可用地址（不再返回坏缓存）', good.status === 200 && goodSt && String(goodSt.url).includes(MEDIA_FILE) && !String(goodSt.url).includes('missing-retry') && callsAfterGood === 2, `url=${String(goodSt?.url || '').slice(-40)} calls=${callsAfterGood}`);
  check('A08', '重试后保留当前进度（≈0.7s，未被清零）', goodSt && goodSt.position >= 0.5 && goodSt.position <= 1.1 && goodSt.playing === true, `pos=${goodSt?.position}`);

  const again = await call(linCookie, 'POST', '/api/watch/control', { action: 'line', lineKey: 'official:retry', retry: true, position: 1.0 });
  const callsAfterAgain = mock.state.calls.filter((c) => c === 'resolve-line:tRetry:4').length;
  check('A08', '再次 retry=true：每次都会回源取新地址（不命中旧缓存）', again.status === 200 && callsAfterAgain === 3 && again.json?.state?.url !== goodSt.url, `calls=${callsAfterAgain} changed=${again.json?.state?.url !== goodSt?.url}`);
});

await group('A09', '综艺选集（同号多集/长标题/分页）、线路完整性与友好错误文案', async () => {
  // 1) 分页：强制源站每页 2 条，服务端应翻页取全 6 集（综艺同一期号对应多条视频）
  mock.state.episodePageSize = 2;
  mock.state.calls.length = 0;
  const det = await call(linCookie, 'GET', '/api/watch/detail?id=w-variety');
  mock.state.episodePageSize = 0;
  const work = det.json?.work;
  const epCalls = mock.state.calls.filter((c) => c === 'episodes:w-variety').length;
  results.info.variety = { epCalls, total: work?.episodes?.length, episodeCount: work?.episodeCount, titles: (work?.episodes || []).map((e) => e.title) };
  check('A09', '源站分页（2 条/页）时服务端自动翻页取全 6 集', det.status === 200 && work?.episodes?.length === 6 && work?.episodeCount === 6 && epCalls === 3, `status=${det.status} eps=${work?.episodes?.length} episodeCount=${work?.episodeCount} pages=${epCalls}`);
  check('A09', '同号多集完整保留：编号序列 0,0,1,1,2,2 且各自 token 不同', JSON.stringify(work?.episodes?.map((e) => e.number)) === JSON.stringify([0, 0, 1, 1, 2, 2]) && new Set(work?.episodes?.map((e) => e.token)).size === 6, JSON.stringify(work?.episodes?.map((e) => `${e.number}:${e.title.slice(0, 14)}`)));
  check('A09', '综艺集标题按源站完整返回（长标题不被截断）', (work?.episodes || []).some((e) => e.title === '2026-10-10 第1期 上 正片 超长标题测试'), (work?.episodes || []).map((e) => e.title).join(' | '));

  // 2) 线路完整性：4 条官方 + 5 条第三方（10 条中按地址去重 1 条、同 provider 不同地址追加 #2 保留），不再截成 3+3
  const linesR = await call(linCookie, 'GET', '/api/watch/lines?token=tok-w-variety-3');
  const lines = linesR.json?.lines || [];
  const official = lines.filter((l) => l.official);
  const alt = lines.filter((l) => !l.official);
  const labels = lines.map((l) => l.label);
  results.info.linesFull = { count: lines.length, official: official.length, alt: alt.length, labels };
  check('A09', '线路返回全部条目：4 条官方 + 5 条第三方 = 9 条', linesR.status === 200 && lines.length === 9 && official.length === 4 && alt.length === 5, `count=${lines.length} official=${official.length} alt=${alt.length}`);
  check('A09', '官方线路推荐项排第一（selected）且全部保留', lines[0]?.selected === true && lines[0]?.key === 'official:main' && official.some((l) => l.label === '官方线路 B') && official.some((l) => l.label === '官方重试线') && official.some((l) => l.label === '慢速线路（模拟卡顿）'), official.map((l) => `${l.key}=${l.label}`).join(' | '));
  check('A09', '第三方 m3u8 线路全部保留（url_kind=unknown 但地址以 .m3u8 结尾也能识别）', alt.every((l) => l.kind === 'm3u8') && alt.some((l) => l.label === '备用线路 四'), alt.map((l) => `${l.key}:${l.kind}`).join(' | '));
  check('A09', '重复地址按播放地址去重（同地址不同 provider 不重复出现）', !labels.includes('备用线路 重复地址') && new Set(lines.map((l) => l.key)).size === lines.length, labels.join(' | '));
  check('A09', '同 provider 不同地址保留两条且 lineKey 唯一（追加 #2）', lines.some((l) => l.key === 'altone:m3u8#2' && l.label === '备用线路 一 · 备用域名'), lines.filter((l) => l.key.startsWith('altone')).map((l) => `${l.key}=${l.url.slice(-16)}`).join(' | '));

  // 3) 按 episodeToken 精确选集（同号 1 有两条：第1期 上 正片 / 第1期 下 正片）
  const s0 = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-variety', episode: 1, episodeToken: 'tok-w-variety-4', lineKey: 'official:main' });
  const st0 = s0.json?.state;
  check('A09', '起播指定 episodeToken：同号第 1 期里精确选中「第1期 下 正片」', s0.status === 200 && st0?.episodeToken === 'tok-w-variety-4' && st0?.episode === 1 && st0?.episodeTitle === '2026-10-10 第1期 下 正片' && st0?.playing === true && st0?.position === 0, JSON.stringify({ ep: st0?.episode, tok: st0?.episodeToken, title: st0?.episodeTitle }));

  const s1 = await call(linCookie, 'POST', '/api/watch/control', { action: 'episode', episode: 1, episodeToken: 'tok-w-variety-3' });
  const st1 = s1.json?.state;
  check('A09', '切到同号另一条（第1期 上 超长标题）：按 token 切换成功、进度归零、rev+1', s1.status === 200 && st1?.episodeToken === 'tok-w-variety-3' && st1?.episodeTitle === '2026-10-10 第1期 上 正片 超长标题测试' && st1?.position === 0 && st1?.rev === st0.rev + 1, JSON.stringify({ tok: st1?.episodeToken, title: st1?.episodeTitle, rev: st1?.rev }));

  await sleep(400);
  const same = await call(linCookie, 'POST', '/api/watch/control', { action: 'episode', episode: 1, episodeToken: 'tok-w-variety-3' });
  check('A09', '重复切同一 token → 幂等（rev 不变、不回到开头）', same.status === 200 && same.json?.state?.rev === st1.rev && same.json.state.position === 0, `rev=${same.json?.state?.rev} pos=${same.json?.state?.position}`);

  const badTok = await call(linCookie, 'POST', '/api/watch/control', { action: 'episode', episode: 1, episodeToken: 'tok-does-not-exist' });
  const afterBad = await serverState();
  check('A09', '切到不存在的 episodeToken → 404 且不会错误落到同号第一条', badTok.status === 404 && afterBad.episodeToken === 'tok-w-variety-3' && afterBad.rev === st1.rev, `status=${badTok.status} tok=${afterBad.episodeToken} msg=${badTok.json?.error}`);
  const badStart = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-variety', episode: 1, episodeToken: 'tok-does-not-exist' });
  check('A09', '起播不存在的 episodeToken → 404 且不猜测', badStart.status === 404 && /这一集/.test(badStart.json?.error || ''), `status=${badStart.status} msg=${badStart.json?.error || ''}`);

  // 4) 源站故障时的文案：说清发生了什么 + 怎么办（不再只有「源站接口返回 502」/「请求失败（502）」）
  mock.state.failSearchStatus = 502;
  const e502 = await call(linCookie, 'GET', '/api/watch/search?q=trigger502');
  mock.state.failSearchStatus = 404;
  const e404 = await call(linCookie, 'GET', '/api/watch/detail?id=trigger404');
  mock.state.failSearchStatus = 0;
  check('A09', '源站 5xx → 502 且文案说明「片源站暂时不稳定」并给出重试/换线路建议', e502.status === 502 && /片源站暂时不稳定（502）/.test(e502.json?.error || '') && /(重试|换一条线路)/.test(e502.json?.error || ''), `status=${e502.status} error=${e502.json?.error}`);
  check('A09', '源站 404 → 404 且文案说明「没有这部片或这一集」并给出换片/刷新建议', e404.status === 404 && /（404）/.test(e404.json?.error || '') && /(换一部片|刷新片库)/.test(e404.json?.error || ''), `status=${e404.status} error=${e404.json?.error}`);
});

await group('A12', '源站匿名会话：服务端自动创建并携带访客会话 Cookie，需会话的官方线路恢复可解析；会话失效自动重建', async () => {
  mock.state.officialLoginRequired = true; // 模拟真实源站：官方线要求有效会话（匿名会话接口可用）
  try {
    const anonCalls = () => mock.state.calls.filter((c) => c.startsWith('anonymous:')).length;
    // 1) 线路列表：带会话后官方线路可解析 → officialAuth=ok（不再是 login_required）
    const rl = await call(linCookie, 'GET', '/api/watch/lines?token=tok-w-login-1&auth=1');
    const rl2 = await call(linCookie, 'GET', '/api/watch/lines?token=tok-w-login-1');
    check('A12', '官方线要求会话时：线路列表判定 officialAuth=ok 且不带 auth 也返回缓存判定', rl.status === 200 && rl.json?.officialAuth === 'ok' && rl2.json?.officialAuth === 'ok', `status=${rl.status} officialAuth=${rl.json?.officialAuth} cached=${rl2.json?.officialAuth}`);
    // 2) 起播：直接落到官方推荐线（不再顺延到第三方直链）
    const st1 = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-login', episode: 1, episodeToken: 'tok-w-login-1' });
    const s1 = st1.json?.state;
    check('A12', '官方线要求会话时：起播走官方推荐线（official-login:main / 官方线路 A / mp4）', st1.status === 200 && s1?.playing === true && s1?.lineKey === 'official-login:main' && s1?.lineKind === 'mp4' && s1?.lineLabel === '官方线路 A', `status=${st1.status} line=${s1?.lineKey}/${s1?.lineKind}/${s1?.lineLabel} err=${st1.json?.error || ''}`);
    check('A12', '服务端向源站匿名会话接口创建会话（POST /v1/users/anonymous，anonymous_id 形如 web_<uuid>）', mock.state.anonSeq >= 1 && mock.state.anonSessions.size >= 1 && /^web_[0-9a-f-]{36}$/.test(String(mock.state.lastAnonId || '')), `anonSeq=${mock.state.anonSeq} sessions=${mock.state.anonSessions.size} lastAnonId=${mock.state.lastAnonId}`);
    // 3) 会话失效（源站清空已签发会话）：解析遇 401 自动重建匿名会话并重试成功
    const before = anonCalls();
    mock.state.anonSessions.clear();
    const st2 = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-offonly', episode: 1, episodeToken: 'tok-w-offonly-1' });
    const s2 = st2.json?.state;
    check('A12', '会话失效遇 401 自动重建会话并重试：官方线仍解析成功（official-only:main / mp4）', st2.status === 200 && s2?.playing === true && s2?.lineKey === 'official-only:main' && s2?.lineKind === 'mp4' && anonCalls() > before, `status=${st2.status} line=${s2?.lineKey}/${s2?.lineKind} 新建会话=${anonCalls() - before} err=${st2.json?.error || ''}`);
  } finally {
    mock.state.officialLoginRequired = false;
  }
});

await group('A11', '线路测速与排序：/api/watch/lines?probe=1 标出 流畅/较慢/超时/不可用 并重排；官方受限时默认挑最快的健康直链', async () => {
  const t0 = nowMs();
  const r = await call(linCookie, 'GET', '/api/watch/lines?token=tok-w-probe-1&probe=1');
  const ms = nowMs() - t0;
  const lines = r.json?.lines || [];
  const official = lines.filter((l) => l.official);
  const alts = lines.filter((l) => !l.official);
  const byLabel = Object.fromEntries(alts.map((l) => [l.label, l]));
  results.info.probeLines = { ms, status: r.status, order: lines.map((l) => `${l.label}:${l.health?.status || '-'}:${l.health?.kbps || 0}`), probedAt: r.json?.probedAt };
  check('A11', '线路列表完整（1 官方 + 4 直链）且带 probedAt', r.status === 200 && official.length === 1 && alts.length === 4 && Number(r.json?.probedAt) > 0, `status=${r.status} official=${official.length} alt=${alts.length} probedAt=${r.json?.probedAt}`);
  check('A11', '测速结果：快线路=fast、慢线路=slow、超时线路=unknown、404 坏线路=dead', byLabel['快线路']?.health?.status === 'fast' && byLabel['慢线路']?.health?.status === 'slow' && byLabel['超时线路']?.health?.status === 'unknown' && byLabel['坏线路（404）']?.health?.status === 'dead', alts.map((l) => `${l.label}=${l.health?.status}/${l.health?.kbps}KB/s`).join(' | '));
  check('A11', '排序：官方推荐线仍第一；直链按 快线路 → 慢线路 → 超时线路 → 坏线路（实测能跑的慢线优先于探测超时的线，坏线沉底）', lines[0]?.official === true && lines[0]?.selected === true && alts.map((l) => l.label).join('>') === '快线路>慢线路>超时线路>坏线路（404）', lines.map((l) => l.label).join(' > '));
  const r2 = await call(linCookie, 'GET', '/api/watch/lines?token=tok-w-probe-1&probe=1');
  check('A11', '5 分钟内重复测速命中缓存（probedAt 不变、响应很快）', r2.status === 200 && r2.json?.probedAt === r.json?.probedAt && nowMs() - t0 < 12000, `p1=${r.json?.probedAt} p2=${r2.json?.probedAt}`);
  const r3 = await call(linCookie, 'GET', '/api/watch/lines?token=tok-w-probe-1');
  const a3 = (r3.json?.lines || []).filter((l) => !l.official);
  check('A11', '不带 probe 的线路请求也会附带已缓存的测速结果并保持排序', a3.map((l) => l.label).join('>') === '快线路>慢线路>超时线路>坏线路（404）' && a3[0]?.health?.status === 'fast' && a3[3]?.health?.status === 'dead', a3.map((l) => `${l.label}=${l.health?.status}`).join(' | '));
  check('A11', '官方线路可解析时线路列表标明 officialAuth=ok（前端不显示「需登录」角标）', r.json?.officialAuth === 'ok', `officialAuth=${r.json?.officialAuth}`);

  // 官方线需登录（401）：模拟「匿名会话接口不可用且旧会话已失效」→ 拿不到可用会话，默认起播应跳过坏线/慢线，直接选实测最快的健康直链（已有测速缓存）
  mock.state.anonSessions.clear();
  mock.state.anonymousDown = true;
  mock.state.officialLoginRequired = true;
  const st1 = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-probe', episode: 1, episodeToken: 'tok-w-probe-1' });
  const s1 = st1.json?.state;
  check('A11', '官方线 401 且已有测速结果：默认起播直接选最快的健康直链（快线路），不落到排在前面的坏线', st1.status === 200 && s1?.lineKey === 'altfast:m3u8' && s1?.lineKind === 'm3u8' && s1?.lineLabel === '快线路' && /\/probe\/fast\/index\.m3u8/.test(String(s1?.url || '')), `status=${st1.status} line=${s1?.lineKey}/${s1?.lineLabel} err=${st1.json?.error || ''}`);

  // 新的一集没有测速缓存：官方线 401 时先现场测速（含 3s 慢线超时）再挑最快的健康直链
  const t1 = nowMs();
  const st2 = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-probe', episode: 2, episodeToken: 'tok-w-probe-2' });
  const ms2 = nowMs() - t1;
  const s2 = st2.json?.state;
  check('A11', '官方线 401 且无测速缓存：先现场测速再选线，仍选中最快的健康直链（快线路，避开坏线/慢线）', st2.status === 200 && s2?.lineKey === 'altfast:m3u8' && s2?.lineLabel === '快线路' && /\/probe\/fast\/index\.m3u8/.test(String(s2?.url || '')) && ms2 >= 1500, `status=${st2.status} ${ms2}ms line=${s2?.lineKey}/${s2?.lineLabel} err=${st2.json?.error || ''}`);
  mock.state.officialLoginRequired = false;
  mock.state.anonymousDown = false;

  // 用户明确指定的直链仍原样生效（不被测速排序覆盖）
  const st3 = await call(linCookie, 'POST', '/api/watch/control', { action: 'line', lineKey: 'altslow:m3u8', position: 0 });
  const s3 = st3.json?.state;
  check('A11', '用户明确指定第三方直链时仍原样使用所选线路（不被测速排序覆盖）', st3.status === 200 && s3?.lineKey === 'altslow:m3u8' && s3?.lineLabel === '慢线路', `status=${st3.status} line=${s3?.lineKey}/${s3?.lineLabel}`);
});

/* ============================== A13 登录态保持（持久 cookie / 滑动续期 / 过期与登出） ============================== */
await group('A13', '登录态保持：记住我（30 天持久 cookie 与滑动续期）vs 仅本次会话（无 Max-Age、12 小时）、过期提示与登出清理', async () => {
  const sessRow = (token) => {
    const db = openDb();
    try {
      return db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
    } finally {
      db.close();
    }
  };
  const setExpiry = (token, at) => {
    const db = openDb();
    try {
      db.prepare('UPDATE sessions SET expires_at = ? WHERE token = ?').run(at, token);
    } finally {
      db.close();
    }
  };
  const rawFetch = async (method, p, body, cookie) => {
    const res = await fetch(BASE + p, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
    let json = null;
    const text = await res.text();
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, setCookies, json, text };
  };
  const sidOf = (setCookies) => {
    const m = /rt_sid=([^;]+)/.exec(setCookies.find((c) => c.startsWith('rt_sid=')) || '');
    return m ? m[1] : '';
  };
  const DAY = 24 * 3600 * 1000;

  // 1) 注册默认 = 保持登录
  const ra = await rawFetch('POST', '/api/auth/register', { username: 'authqa1', password: '123456', displayName: '甲' });
  const scA = ra.setCookies.join(' | ');
  const tokA = sidOf(ra.setCookies);
  const rowA = sessRow(tokA);
  check('A13', '注册（默认保持登录）：下发 rt_sid，HttpOnly + SameSite=Lax + Path=/，Max-Age=2592000（30 天）', ra.status === 200 && /HttpOnly/i.test(scA) && /SameSite=Lax/i.test(scA) && /Path=\//i.test(scA) && /Max-Age=2592000/i.test(scA) && tokA.length === 64, scA);
  check('A13', '注册默认会话入库 remember=1，过期时间约 30 天后', Boolean(rowA) && Number(rowA.remember) === 1 && Math.abs(Number(rowA.expires_at) - (nowMs() + 30 * DAY)) < 60_000, rowA ? `remember=${rowA.remember} days=${((rowA.expires_at - nowMs()) / DAY).toFixed(4)}` : 'no row');
  const meA = await rawFetch('GET', '/api/me', undefined, `rt_sid=${tokA}`);
  check('A13', '带持久 cookie 访问 /api/me → 200 且返回本人', meA.status === 200 && meA.json?.user?.username === 'authqa1', `status=${meA.status}`);

  // 2) remember:false = 仅本次浏览器会话
  const rb = await rawFetch('POST', '/api/auth/register', { username: 'authqa2', password: '123456', remember: false });
  const scB = rb.setCookies.join(' | ');
  const tokB = sidOf(rb.setCookies);
  const rowB = sessRow(tokB);
  check('A13', '注册 remember:false：cookie 不带 Max-Age/Expires（关闭浏览器即失效），仍带 HttpOnly', rb.status === 200 && /rt_sid=/.test(scB) && !/Max-Age/i.test(scB) && !/Expires/i.test(scB) && /HttpOnly/i.test(scB), scB);
  check('A13', 'remember:false 会话入库 remember=0，服务端有效期约 12 小时', Boolean(rowB) && Number(rowB.remember) === 0 && Math.abs(Number(rowB.expires_at) - (nowMs() + 12 * 3600 * 1000)) < 60_000, rowB ? `remember=${rowB.remember} hours=${((rowB.expires_at - nowMs()) / 3600000).toFixed(3)}` : 'no row');

  // 3) 登录接口的 remember 开关 + 错误密码
  const l1 = await rawFetch('POST', '/api/auth/login', { username: 'authqa1', password: '123456', remember: false });
  const scL1 = l1.setCookies.join(' | ');
  const tokL1 = sidOf(l1.setCookies);
  const l2 = await rawFetch('POST', '/api/auth/login', { username: 'authqa1', password: '123456', remember: true });
  const scL2 = l2.setCookies.join(' | ');
  const tokL2 = sidOf(l2.setCookies);
  check('A13', '登录 remember:false → 无 Max-Age 的会话 cookie；remember:true → Max-Age=2592000 的持久 cookie 且返回 remember=true', l1.status === 200 && /rt_sid=/.test(scL1) && !/Max-Age/i.test(scL1) && l2.status === 200 && /Max-Age=2592000/i.test(scL2) && l2.json?.remember === true && Boolean(tokL1) && Boolean(tokL2), `${scL1} || ${scL2}`);
  const bad = await rawFetch('POST', '/api/auth/login', { username: 'authqa1', password: 'wrong-pass' });
  check('A13', '密码错误仍返回 401「用户名或密码错误」且不下发 cookie', bad.status === 401 && /用户名或密码错误/.test(bad.json?.error || '') && bad.setCookies.length === 0, `status=${bad.status} setCookie=${bad.setCookies.join('|')}`);

  // 4) 滑动续期：持久会话剩 2 天（< 15 天阈值）→ /api/me 触发续期，重发 30 天 cookie 并延长库内过期时间
  setExpiry(tokL2, nowMs() + 2 * DAY);
  const renew = await rawFetch('GET', '/api/me', undefined, `rt_sid=${tokL2}`);
  const rowRenew = sessRow(tokL2);
  const scRenew = renew.setCookies.join(' | ');
  check('A13', '滑动续期（保持登录）：临期访问 /api/me 自动重发同一 token 的 30 天持久 cookie', renew.status === 200 && /rt_sid=([^;]+)/.exec(scRenew)?.[1] === tokL2 && /Max-Age=2592000/i.test(scRenew), scRenew);
  check('A13', '滑动续期：库内 expires_at 被推后到约 30 天后（活跃用户不会被动掉线）', Boolean(rowRenew) && Math.abs(Number(rowRenew.expires_at) - (nowMs() + 30 * DAY)) < 60_000, rowRenew ? `days=${((rowRenew.expires_at - nowMs()) / DAY).toFixed(4)}` : 'no row');

  // 5) 新鲜会话不重复续期（避免每个请求都写库/重发 cookie）
  const fresh = await rawFetch('GET', '/api/me', undefined, `rt_sid=${tokA}`);
  check('A13', '有效期充足（剩余 > 一半）时不续期、不重复下发 Set-Cookie', fresh.status === 200 && fresh.setCookies.length === 0, `status=${fresh.status} setCookie=${fresh.setCookies.join('|')}`);

  // 6) 仅本次会话的滑动续期：仍不带 Max-Age（不把会话 cookie 误升级为持久 cookie）
  setExpiry(tokB, nowMs() + 1 * 3600 * 1000);
  const renewB = await rawFetch('GET', '/api/me', undefined, `rt_sid=${tokB}`);
  const rowRenewB = sessRow(tokB);
  const scRenewB = renewB.setCookies.join(' | ');
  check('A13', '仅本次会话临期续期：重发 cookie 仍无 Max-Age，服务端推后到约 12 小时', renewB.status === 200 && /rt_sid=/.test(scRenewB) && !/Max-Age/i.test(scRenewB) && Boolean(rowRenewB) && Math.abs(Number(rowRenewB.expires_at) - (nowMs() + 12 * 3600 * 1000)) < 60_000, scRenewB);

  // 7) 过期：401 + 过期文案 + 清 cookie + 清理会话行
  setExpiry(tokL2, nowMs() - 1000);
  const exp = await rawFetch('GET', '/api/me', undefined, `rt_sid=${tokL2}`);
  const scExp = exp.setCookies.join(' | ');
  check('A13', '会话过期：/api/me → 401 code=SESSION_EXPIRED「登录状态已过期，请重新登录」并清除 cookie', exp.status === 401 && exp.json?.code === 'SESSION_EXPIRED' && /已过期/.test(exp.json?.error || '') && /rt_sid=;/i.test(scExp), `status=${exp.status} json=${JSON.stringify(exp.json)} cookie=${scExp}`);
  check('A13', '过期会话行被顺手清理（不再占用数据库）', !sessRow(tokL2), JSON.stringify(sessRow(tokL2) || null));

  // 8) 未登录 / 伪造 token
  const none = await rawFetch('GET', '/api/me');
  check('A13', '没有任何 cookie：/api/me → 401 code=NO_SESSION「未登录」且不下发清除 cookie', none.status === 401 && none.json?.code === 'NO_SESSION' && none.setCookies.length === 0, `status=${none.status} json=${JSON.stringify(none.json)}`);
  const forged = await rawFetch('GET', '/api/me', undefined, 'rt_sid=deadbeef');
  check('A13', '伪造/已登出的 token：401 code=SESSION_EXPIRED 并清除该无效 cookie', forged.status === 401 && forged.json?.code === 'SESSION_EXPIRED' && /rt_sid=;/i.test(forged.setCookies.join(' | ')), `status=${forged.status} cookie=${forged.setCookies.join('|')}`);

  // 9) 登出：删库 + 清 cookie
  const out = await rawFetch('POST', '/api/auth/logout', {}, `rt_sid=${tokL1}`);
  const afterOut = await rawFetch('GET', '/api/me', undefined, `rt_sid=${tokL1}`);
  check('A13', '登出：清除 cookie 并删除服务端会话，旧 token 立即失效', out.status === 200 && /rt_sid=;/i.test(out.setCookies.join(' | ')) && !sessRow(tokL1) && afterOut.status === 401, `logoutSc=${out.setCookies.join('|')} after=${afterOut.status}`);
});

/* ============================== 浏览器前重置：清观看状态并重启服务（清空源站适配缓存） ============================== */
clearWatchTables();
mock.state.slowAMs = 0;
mock.state.resolveDelayMs = 0;
mock.state.retryBad = {};
mock.state.retryBadLeft = 1;
mock.state.calls.length = 0;
await stopServer();
await startServer();
{
  const s = await call(linCookie, 'GET', '/api/watch/state');
  if (s.status !== 200 || s.json?.state !== null) console.warn('⚠ 重置后状态检查异常:', s.status, s.text.slice(0, 120));
}

/* ============================== B. 浏览器端到端 ============================== */
let edge = null;
let cdp = null;
let offlinePhase = false;
const pageName = new Map();

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.handlers = [];
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev2) => {
      let msg;
      try {
        msg = JSON.parse(ev2.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error.data || '')})`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const h of this.handlers) h(msg);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
}

function hookEvents() {
  const reqUrls = new Map(); // requestId -> url（失败时便于定位）
  cdp.handlers.push((msg) => {
    const who = pageName.get(msg.sessionId) || msg.sessionId || 'browser';
    if (msg.method === 'Network.requestWillBeSent') {
      if (msg.params?.requestId && reqUrls.size < 500) reqUrls.set(msg.params.requestId, String(msg.params.request?.url || '').slice(0, 180));
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params?.exceptionDetails;
      results.pageErrors.push(`[${who}] ${(d?.exception?.description || d?.text || 'exception').slice(0, 300)}`);
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      if (msg.params.type !== 'error') return;
      const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 300);
      if (/Failed to load resource|net::ERR|ERR_INTERNET_DISCONNECTED/i.test(text)) return;
      results.pageErrors.push(`[${who}] console.error: ${text}`);
    } else if (msg.method === 'Network.responseReceived') {
      const r = msg.params.response;
      if (r.status < 400 || /favicon/.test(r.url)) return;
      // B26 登录态用例会有预期的 /api/me 401（登录过期 / 失效 cookie），单独归入预期列表
      if (/missing-retry\.mp4/.test(r.url) || (r.status === 401 && /^https?:\/\/[^/]+\/api\/me(?:\?|$)/.test(r.url))) {
        results.expectedNet404.push(`[${who}] ${r.status} ${r.url.slice(0, 120)}`);
        return;
      }
      results.netFails.push(`[${who}] ${r.status} ${r.url.slice(0, 140)}`);
    } else if (msg.method === 'Network.loadingFailed') {
      if (offlinePhase || msg.params.canceled) return;
      const t = msg.params.type;
      const url = reqUrls.get(msg.params.requestId) || '';
      // 测试替身里第三方 m3u8 都是不可解析的假域名（只验证服务端选线/下发给 hls.js，不在真实网络加载），解析失败属预期
      if (/example-hls\.test/.test(url)) return;
      if (t === 'XHR' || t === 'Fetch') results.netFails.push(`[${who}] FAILED(${msg.params.errorText}) ${t} ${url}`);
    }
  });
}

async function ev(session, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, session);
  if (r.exceptionDetails) {
    throw new Error(`eval 失败: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}\n${expression.slice(0, 200)}`);
  }
  return r.result?.value;
}
async function waitFor(session, expr, { timeout = 15000, label = '', interval = 160 } = {}) {
  const start = nowMs();
  let last;
  while (nowMs() - start < timeout) {
    try {
      const v = await ev(session, `(async () => Boolean(await (${expr})))()`);
      if (v) return true;
    } catch (e) {
      last = e;
    }
    await sleep(interval);
  }
  throw new Error(`等待超时(${timeout}ms): ${label || expr}${last ? ` (${String(last.message).slice(0, 100)})` : ''}`);
}
async function setInput(session, selector, value) {
  return ev(
    session,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('input not found: ' + ${JSON.stringify(selector)});
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return el.value;
    })()`,
  );
}
async function clickSel(session, sel) {
  const ok = await ev(session, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
  if (!ok) throw new Error(`未找到可点击元素: ${sel}`);
  return ok;
}
async function clickByText(session, sel, text) {
  const ok = await ev(session, `(() => { const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find(e => (e.textContent || '').includes(${JSON.stringify(text)})); if (!el) return false; el.click(); return true; })()`);
  if (!ok) throw new Error(`未找到文本为「${text}」的 ${sel}`);
  return ok;
}
async function shot(session, name) {
  await sleep(250);
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }, session);
  fs.writeFileSync(path.join(SHOTS, name), Buffer.from(data, 'base64'));
  console.log('  📸', name);
}
async function newPage(label, { width = 1280, height = 860, dpr = 1, mobile = false } = {}) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: false });
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  pageName.set(sessionId, label);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Network.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile }, sessionId);
  return { session: sessionId, targetId, browserContextId, label };
}
async function pressKey(session, key, code, vk) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, session);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, session);
}

const vid = (session) =>
  ev(
    session,
    `(() => {
      const v = document.querySelector('video.w-video');
      if (!v) return null;
      const src = v.currentSrc || v.src || '';
      return {
        src: src.slice(-70),
        hasSrc: src.length > 0,
        readyState: v.readyState,
        paused: v.paused,
        ended: v.ended,
        ct: +v.currentTime.toFixed(2),
        dur: Number.isFinite(v.duration) ? +v.duration.toFixed(2) : 0,
        rate: +v.playbackRate.toFixed(3),
        err: v.error ? v.error.code : 0,
      };
    })()`,
  );

let linPage = null;
let chenPage = null;

async function openWatch(page, as) {
  await cdp.send('Page.navigate', { url: `${BASE}/api/demo-login?as=${as}&next=${encodeURIComponent('/')}` }, page.session);
  await waitFor(page.session, `document.querySelector('.tabbar')`, { timeout: 20000, label: `${as} 首页加载` });
  await clickByText(page.session, '.tabbar .tab-btn', '娱乐');
  await waitFor(page.session, `document.querySelector('.fun-card-link')`, { timeout: 8000, label: `${as} 娱乐天地` });
  await clickSel(page.session, '.fun-card-link');
  await waitFor(page.session, `document.querySelector('.watch-view') && document.querySelectorAll('.grid .card:not(.sk)').length > 0`, { timeout: 20000, label: `${as} 进入一起看视频` });
}

async function ensureExpand(page, title) {
  const session = page.session;
  const cur = await ev(session, `(() => { const ex = document.querySelector('#expand'); return { open: !!ex, title: ex && ex.querySelector('.ex-head b') ? ex.querySelector('.ex-head b').textContent.trim() : '' }; })()`);
  if (cur.open && cur.title === title) return;
  if (cur.open) {
    await clickSel(session, '#expand .x');
    await sleep(250);
  }
  const clicked = await ev(session, `(() => { const c = [...document.querySelectorAll('.grid .card:not(.sk)')].find(b => ((b.querySelector('.c-title') || {}).textContent || '').trim() === ${JSON.stringify(title)}); if (!c) return false; c.click(); return true; })()`);
  if (!clicked) throw new Error(`片库中未找到卡片「${title}」`);
  await waitFor(
    session,
    // 同作品同集正在播放时主按钮是禁用的「✓ 正在播放中」，展开完成同样成立
    `(() => { const ex = document.querySelector('#expand'); const b = ex && ex.querySelector('.ex-act .btn-primary'); const t = ex && ex.querySelector('.ex-head b'); return !!(ex && t && t.textContent.trim() === ${JSON.stringify(title)} && b && !ex.querySelector('.ex-state') && (!b.disabled || /正在播放中/.test(b.innerText))); })()`,
    { timeout: 15000, label: `展开「${title}」并读取选集/线路` },
  );
}

async function pairInfo() {
  const [lv, cv] = await Promise.all([vid(linPage.session), vid(chenPage.session)]);
  const st = await serverState();
  return { lin: lv, chen: cv, diff: round((lv?.ct ?? 0) - (cv?.ct ?? 0), 2), absDiff: round(Math.abs((lv?.ct ?? 0) - (cv?.ct ?? 0)), 2), state: st };
}

// 启动无头浏览器
if (!fs.existsSync(EDGE)) {
  check('B00', '找到无头浏览器（Edge/Chromium）', false, EDGE);
} else {
  const profileDir = path.join(os.tmpdir(), 'rt-edge-watchqa-' + nowMs());
  console.log('启动无头 Edge…');
  edge = spawn(
    EDGE,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-features=msEdgeSidebarV2',
      '--autoplay-policy=no-user-gesture-required',
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  let wsUrl = '';
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      const j = await r.json();
      if (j.webSocketDebuggerUrl) {
        wsUrl = j.webSocketDebuggerUrl;
        break;
      }
    } catch {}
    await sleep(300);
  }
  if (!wsUrl) throw new Error('无法连接无头 Edge 调试端口');
  cdp = new CDP(wsUrl);
  await cdp.connect();
  hookEvents();

  try {
    /* ---------- B01 进入观看页空闲态 ---------- */
    await group('B01', '进入一起看视频：空闲态、片库与在线状态', async () => {
      linPage = await newPage('lin');
      chenPage = await newPage('chen');
      await openWatch(linPage, 'lin');
      await waitFor(linPage.session, `document.querySelector('.grid .card:not(.sk) img') === null || [...document.querySelectorAll('.grid .card:not(.sk) img')].every(i => i.complete)`, { timeout: 5000 }).catch(() => {});
      await openWatch(chenPage, 'chen');
      await waitFor(linPage.session, `(document.querySelector('.wtitle .wsub') || {}).innerText.includes('2 人在线')`, { timeout: 8000, label: '林小溪看到 2 人在线' });
      const idle = await ev(
        linPage.session,
        `(() => { const q = (s) => document.querySelector(s); return { hash: location.hash, idle: !!q('.p-idle'), stageIdle: q('.stage').classList.contains('idle'), chipHidden: !q('.syncchip'), cards: [...document.querySelectorAll('.grid .card:not(.sk) .c-title')].map((e) => e.innerText.trim()), overflowX: document.documentElement.scrollWidth - innerWidth, sub: (q('.wtitle .wsub') || {}).innerText.trim(), videoOpacity: getComputedStyle(q('video.w-video')).opacity }; })()`,
      );
      results.info.idle = idle;
      check('B01', '进入后处于空闲待机（黑屏待机层、无同步胶囊）', idle.hash === '#/watch' && idle.idle && idle.stageIdle && idle.chipHidden && idle.videoOpacity === '0', JSON.stringify({ hash: idle.hash, idle: idle.idle, chipHidden: idle.chipHidden }));
      check('B01', '本地源站片库卡片正常渲染（测试剧场 / 测试电影）', idle.cards.includes('测试剧场') && idle.cards.includes('测试电影'), idle.cards.join('、'));
      check('B01', '两人同书房在线状态显示正常', idle.sub.includes('2 人在线'), idle.sub);
      check('B01', '桌面 1280 宽无横向溢出', idle.overflowX <= 1, `overflowX=${idle.overflowX}`);
      await shot(linPage.session, 'qa-01-idle.png');
    });

    /* ---------- B02 慢线路起播：不吞片头 + 两端自动同步 ---------- */
    await group('B02', '起播：慢源站解析不吞片头，另一端自动跟上', async () => {
      mock.state.slowAMs = 2400;
      await ensureExpand(linPage, '测试剧场');
      // 页内 25ms 定时记录「首次可播」瞬间，避免 CDP 轮询受机器负载影响而高估首次可播时的 currentTime
      await ev(linPage.session, `(() => { window.__qaFirstPlay = null; const t0 = performance.now(); const timer = setInterval(() => { const v = document.querySelector('video.w-video'); if (v && v.readyState >= 2 && !v.paused && v.currentTime > 0.1) { window.__qaFirstPlay = { ms: Math.round(performance.now() - t0), ct: +v.currentTime.toFixed(2), dur: +v.duration.toFixed(2), src: v.currentSrc || v.src }; clearInterval(timer); } }, 25); setTimeout(() => clearInterval(timer), 20000); return true; })()`);
      const tClick = nowMs();
      await clickSel(linPage.session, '#expand .ex-act .btn-primary');
      let first = null;
      let sawErr = false;
      while (nowMs() - tClick < 22000) {
        const [lv, cv] = await Promise.all([vid(linPage.session), vid(chenPage.session)]);
        if (lv?.err || cv?.err) sawErr = true;
        if (!first) first = await ev(linPage.session, `window.__qaFirstPlay`);
        if (first && cv && cv.readyState >= 2 && !cv.paused && cv.ct > 0.1) break;
        await sleep(80);
      }
      if (!first) first = await ev(linPage.session, `window.__qaFirstPlay`);
      mock.state.slowAMs = 0;
      await sleep(1700);
      const p = await pairInfo();
      results.info.startSlow = { first, pair: { diff: p.diff, linCt: p.lin?.ct, chenCt: p.chen?.ct, dur: p.lin?.dur } };
      check('B02', '两端都开始播放（无媒体错误、拿到约 52s 的片源）', first && p.lin && p.chen && !sawErr && p.lin.dur >= 45 && p.chen.dur >= 45, JSON.stringify({ first, dur: p.lin?.dur, sawErr }));
      check('B02', '点击起播确实经历了慢解析（耗时 ≥ 2200ms）', first && first.ms >= 2200, `${first?.ms}ms`);
      check('B02', '起播位置接近片头（慢解析耗时未被算进播放进度，首次可播时 < 1.6s）', first && first.ct > 0 && first.ct < 1.6, `首次可播 currentTime=${first?.ct}s（修复前约 2.6s）`);
      await waitFor(linPage.session, `(document.querySelector('.pmeta .now') || {}).innerText.includes('正在看：《测试剧场》第1集')`, { timeout: 5000, label: '林小溪播放信息' });
      await waitFor(chenPage.session, `(document.querySelector('.pmeta .now') || {}).innerText.includes('正在看：《测试剧场》第1集')`, { timeout: 5000, label: '陈默播放信息' });
      check('B02', '初始同步偏差 ≤ 0.8s（两端都实际在播）', p.lin && p.chen && !p.lin.paused && !p.chen.paused && p.state?.playing === true && p.absDiff <= 0.8, `林=${p.lin?.ct}s 陈=${p.chen?.ct}s 差=${p.diff}s`);
      // 缓冲/加载瞬间胶囊会暂时隐藏，等待其稳定出现后再断言状态
      const chipOk = await waitFor(linPage.session, `(() => { const c = document.querySelector('.syncchip'); return !!(c && String(c.className).split(/\\s+/).includes('ok') && c.innerText.includes('同步中')); })()`, { timeout: 2500 }).then(() => true).catch(() => false);
      const chip = await ev(linPage.session, `(() => { const c = document.querySelector('.syncchip'); return c ? { cls: c.className, text: c.innerText.trim() } : null; })()`);
      check('B02', '同步状态胶囊正常（ok / 同步中）', chipOk && chip && String(chip.cls).split(/\s+/).includes('ok') && chip.text.includes('同步中'), JSON.stringify(chip));
      await shot(linPage.session, 'qa-02-playing-synced.png');
    });

    /* ---------- B03 暂停 / 继续 ---------- */
    await group('B03', '暂停与继续：两端同步冻结与恢复', async () => {
      await clickSel(linPage.session, '.ctl-row .iconbtn');
      await waitFor(linPage.session, `document.querySelector('video.w-video').paused`, { timeout: 4000, label: '林小溪暂停' });
      await waitFor(chenPage.session, `document.querySelector('video.w-video').paused`, { timeout: 4000, label: '陈默同步暂停' });
      await sleep(280);
      const p1 = await pairInfo();
      check('B03', '暂停后两端均 paused、服务端 playing=false、位置一致（差 ≤ 0.5s）', p1.lin.paused && p1.chen.paused && p1.state?.playing === false && p1.absDiff <= 0.5, JSON.stringify({ linP: p1.lin.paused, chenP: p1.chen.paused, diff: p1.diff, playing: p1.state?.playing }));
      const chipPaused = await waitFor(linPage.session, `(document.querySelector('.syncchip') || {}).innerText.includes('已暂停')`, { timeout: 2500 }).then(() => true).catch(() => false);
      check('B03', '暂停态显示「已暂停 · 两端同步」', chipPaused, await ev(linPage.session, `(document.querySelector('.syncchip') || {}).innerText || ''`));
      const ct0 = p1.chen.ct;
      await sleep(650);
      const cv = await vid(chenPage.session);
      check('B03', '暂停后本地进度冻结（650ms 移动 < 0.15s）', Math.abs(cv.ct - ct0) < 0.15, `${ct0}s → ${cv.ct}s`);
      await clickSel(linPage.session, '.ctl-row .iconbtn');
      await waitFor(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !v.paused; })()`, { timeout: 4000, label: '林小溪继续' });
      await waitFor(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); return !v.paused && v.currentTime > ${ct0} + 0.2; })()`, { timeout: 5000, label: '陈默同步继续' });
      await sleep(1600);
      const p2 = await pairInfo();
      check('B03', '继续后两端同步播放（差 ≤ 0.8s）', p2.state?.playing === true && !p2.lin.paused && !p2.chen.paused && p2.absDiff <= 0.8, `林=${p2.lin.ct}s 陈=${p2.chen.ct}s 差=${p2.diff}s`);
    });

    /* ---------- B04 拖动进度条 ---------- */
    await group('B04', '拖动进度条：两端同步跳转', async () => {
      const lv0 = await vid(linPage.session);
      const dur = lv0.dur;
      await ev(
        linPage.session,
        `(() => { const bar = document.querySelector('.bar'); const r = bar.getBoundingClientRect(); const x = r.left + r.width * 0.4; const y = r.top + r.height / 2; const f = (t) => bar.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 9, pointerType: 'mouse', button: 0, buttons: t === 'pointerup' ? 0 : 1 })); f('pointerdown'); f('pointermove'); f('pointerup'); return { x, y, w: r.width }; })()`,
      );
      await sleep(1900);
      const p = await pairInfo();
      const target = dur * 0.4;
      check('B04', '服务端位置落到约 40% 处（±1.5s）', p.state && p.state.position >= target - 1.5 && p.state.position <= target + 1.5, `target≈${round(target)}s，server=${p.state?.position}s`);
      check('B04', '两端都跳到目标附近且保持同步（差 ≤ 0.8s）', p.absDiff <= 0.8 && Math.abs(p.lin.ct - target) <= 3 && Math.abs(p.chen.ct - target) <= 3 && !p.lin.paused && !p.chen.paused, `林=${p.lin.ct}s 陈=${p.chen.ct}s 差=${p.diff}s`);
    });

    /* ---------- B05 换线路保留进度 ---------- */
    await group('B05', '换线路：保留当前进度、不回到开头、两端同步切到新源', async () => {
      await ensureExpand(linPage, '测试剧场');
      const before = await pairInfo();
      await ev(linPage.session, `(() => { const b = [...document.querySelectorAll('#expand .srcs .src')].find((x) => x.textContent.includes('官方线路 B')); if (!b) throw new Error('未找到线路 B'); b.click(); })()`);
      await waitFor(linPage.session, `(() => { const b = document.querySelector('#expand .ex-act .btn-primary'); return b && !b.disabled && /^换到/.test(b.innerText.trim()); })()`, { timeout: 5000, label: '按钮变为换到线路 B' });
      await clickSel(linPage.session, '#expand .ex-act .btn-primary');
      await waitFor(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return (v.currentSrc || '').includes('line=B') && v.readyState >= 2 && !v.paused; })()`, { timeout: 9000, label: '林小溪切到线路 B 播放' });
      await waitFor(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); return (v.currentSrc || '').includes('line=B') && v.readyState >= 2 && !v.paused; })()`, { timeout: 9000, label: '陈默切到线路 B 播放' });
      await sleep(2200);
      const after = await pairInfo();
      results.info.lineSwitch = { beforeCt: before.lin.ct, afterCt: after.lin.ct, chenCt: after.chen.ct, serverPos: after.state?.position, lineKey: after.state?.lineKey };
      check('B05', '换线成功：服务端记录 official:backup 且仍为播放中', after.state?.lineKey === 'official:backup' && after.state?.playing === true, `line=${after.state?.lineKey}`);
      check('B05', '换线保留进度（新位置的 currentTime 不小于换线前，且未回到开头）', after.lin.ct >= before.lin.ct + 0.8 && after.lin.ct > 12 && after.state.position > 12, `换线前=${before.lin.ct}s → 换线后=${after.lin.ct}s，server=${after.state?.position}s`);
      check('B05', '换线后两端同步（差 ≤ 0.8s）', after.absDiff <= 0.8 && !after.chen.paused, `林=${after.lin.ct}s 陈=${after.chen.ct}s 差=${after.diff}s`);
      await shot(linPage.session, 'qa-03-after-line-switch.png');
    });

    /* ---------- B06 下一集 ---------- */
    await group('B06', '下一集：两端同步切到第 2 集并从片头起播', async () => {
      const st0 = await serverState();
      await ev(linPage.session, `(document.querySelector('#expand .x') || { click() {} }).click()`);
      await sleep(300);
      await clickSel(linPage.session, 'button[aria-label="下一集（两端同步）"]');
      await waitFor(linPage.session, `(async () => { const j = await fetch('/api/watch/state').then((r) => r.json()); return !!(j.state && j.state.episode === ${st0.episode + 1} && j.state.playing); })()`, { timeout: 16000, label: '服务端切到下一集' });
      await waitFor(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return v.readyState >= 2 && !v.paused && v.currentTime > 0.12 && v.currentTime < 12; })()`, { timeout: 10000, label: '林小溪播放下一集' });
      await waitFor(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); return v.readyState >= 2 && !v.paused && v.currentTime > 0.12 && v.currentTime < 12; })()`, { timeout: 10000, label: '陈默播放下一集' });
      await sleep(1800);
      const p = await pairInfo();
      const titles = await Promise.all([ev(linPage.session, `document.querySelector('.p-title').innerText.replace(/\\s+/g, ' ')`), ev(chenPage.session, `document.querySelector('.p-title').innerText.replace(/\\s+/g, ' ')`)]);
      check('B06', `服务端切到第 ${st0.episode + 1} 集并从 0 起播`, p.state?.episode === st0.episode + 1 && p.state?.playing === true && p.state?.position < 6, JSON.stringify({ ep: p.state?.episode, pos: p.state?.position }));
      check('B06', '两端都从新一集片头播放并保持同步（差 ≤ 0.8s）', p.lin.ct > 0 && p.lin.ct < 12 && p.absDiff <= 0.8 && !p.chen.paused, `林=${p.lin.ct}s 陈=${p.chen.ct}s 差=${p.diff}s`);
      check('B06', '两端播放标题都更新为新一集', titles.every((t) => /第2集/.test(t)), titles.join(' | ').slice(0, 120));
    });

    /* ---------- B07 小幅偏差：变速软追赶 ---------- */
    await group('B07', '小幅偏差（0.55s，超出 0.5s 宽容带）：仅用 ≤8% 的轻微变速柔和收敛，不跳帧', async () => {
      await ev(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); v.currentTime = Math.max(0.1, v.currentTime - 0.55); })()`);
      await sleep(140);
      const p1 = await pairInfo();
      const start = nowMs();
      let convergedAt = null;
      let anyPaused = false;
      let maxRateDev = 0;
      const samples = [];
      while (nowMs() - start < 10000) {
        const p = await pairInfo();
        samples.push(p.diff);
        maxRateDev = Math.max(maxRateDev, Math.abs(p.chen.rate - 1), Math.abs(p.lin.rate - 1));
        if (p.chen?.paused || p.lin?.paused) anyPaused = true;
        if (p.absDiff <= 0.25) {
          convergedAt = nowMs() - start;
          break;
        }
        await sleep(320);
      }
      let settledAt = null;
      let pEnd = await pairInfo();
      const tSettle = nowMs();
      while (nowMs() - tSettle < 6000) {
        pEnd = await pairInfo();
        if (Math.abs(pEnd.chen.rate - 1) <= 0.004 && Math.abs(pEnd.lin.rate - 1) <= 0.004 && pEnd.absDiff <= 0.3) {
          settledAt = nowMs() - tSettle;
          break;
        }
        await sleep(220);
      }
      results.info.softDrift = { initialDiff: p1.diff, convergedAt, maxRateDev, samples: samples.slice(-8), settledAt, finalDiff: pEnd.diff, finalRate: pEnd.chen.rate, linRate: pEnd.lin.rate };
      check('B07', '人为制造 0.55s 偏差成功（初始差 ∈ [0.35, 0.8]）', p1.diff >= 0.35 && p1.diff <= 0.8, `初始差=${p1.diff}s`);
      check('B07', '全程变速偏移 ≤ 8%，通过变速在 10s 内收敛到 ≤ 0.25s（不跳画面）', convergedAt !== null && convergedAt <= 10000 && maxRateDev <= 0.085, `收敛耗时=${convergedAt}ms 最大速率偏移=${maxRateDev.toFixed(3)} 采样差=${samples.slice(-6).join('/')}`);
      check('B07', '追赶过程两端均保持播放（不暂停/不卡住）', !anyPaused && !pEnd.chen.paused && !pEnd.lin.paused, `anyPaused=${anyPaused}`);
      check('B07', '收敛后两端速度回到 1.0 倍速，末端偏差 ≤ 0.3s', settledAt !== null && Math.abs(pEnd.chen.rate - 1) <= 0.004 && Math.abs(pEnd.lin.rate - 1) <= 0.004 && pEnd.absDiff <= 0.3, `settledAt=${settledAt}ms rate=${pEnd.chen.rate}/${pEnd.lin.rate} 末端差=${pEnd.diff}s`);
    });

    /* ---------- B08 大幅偏差：自动硬对齐 + 提示 ---------- */
    await group('B08', '大幅偏差（约 3.2s）：自动跳转对齐并给出提示', async () => {
      await ev(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); v.currentTime = Math.max(0.1, v.currentTime - 3.2); })()`);
      const start = nowMs();
      let convergedAt = null;
      let toastSeen = '';
      while (nowMs() - start < 6000) {
        const snack = await ev(chenPage.session, `(document.querySelector('#snack') || {}).innerText || ''`);
        if (/进度偏差已自动对齐/.test(snack)) toastSeen = snack.trim();
        const p = await pairInfo();
        if (p.absDiff <= 0.45) {
          convergedAt = nowMs() - start;
          break;
        }
        await sleep(180);
      }
      let settledAt = null;
      let pEnd = await pairInfo();
      const tSettle = nowMs();
      while (nowMs() - tSettle < 6000) {
        pEnd = await pairInfo();
        if (Math.abs(pEnd.chen.rate - 1) <= 0.004 && Math.abs(pEnd.lin.rate - 1) <= 0.004 && pEnd.absDiff <= 0.45) {
          settledAt = nowMs() - tSettle;
          break;
        }
        await sleep(220);
      }
      results.info.hardDrift = { convergedAt, toastSeen, settledAt, finalDiff: pEnd.diff, finalRate: pEnd.chen.rate, linRate: pEnd.lin.rate };
      check('B08', '3.5s 内自动对齐到 ≤ 0.45s', convergedAt !== null && convergedAt <= 3500, `收敛耗时=${convergedAt}ms 末端差=${pEnd.diff}s`);
      check('B08', '对齐时显示「进度偏差已自动对齐」轻提示', /进度偏差已自动对齐/.test(toastSeen), toastSeen || '未捕获到提示');
      check('B08', '对齐后两端仍在播放且速度恢复 1.0', !pEnd.lin.paused && !pEnd.chen.paused && Math.abs(pEnd.chen.rate - 1) <= 0.004 && Math.abs(pEnd.lin.rate - 1) <= 0.004 && pEnd.absDiff <= 0.45, `settledAt=${settledAt} rate=${pEnd.chen.rate}/${pEnd.lin.rate} diff=${pEnd.diff}s`);
    });

    /* ---------- B23 宽容带：≤0.5s 偏差完全不干预、不打扰 ---------- */
    await group('B23', '宽容带（≤0.5s）：约 0.3s 偏差不做任何纠正，不变速、不跳跃、胶囊保持绿色无「一键对齐」', async () => {
      // 先等 B08 的巡检结果刷新与「已自动对齐」残留提示消失，避免把上一用例的提示算到本用例头上
      await sleep(700);
      for (let i = 0; i < 12; i++) {
        const snack = await ev(chenPage.session, `(document.querySelector('#snack') || {}).innerText || ''`);
        if (!/自动对齐/.test(snack)) break;
        await sleep(260);
      }
      // 以「服务端时间轴推算的期望进度」为参照，把陈默调后约 0.3s（落在 0.5s 宽容带内）；
      // 注意不能用林小溪的本地播放点当参照——她本身可能就在宽容带内（≤0.5s）略有偏差，叠加后会超出 0.5s。
      // 摆位竞态：设置 currentTime 时若恰好 seek 略慢或上一轮软追赶还没收尾，偏差会瞬时越过 0.5s 触发正常的软追赶；
      // 这里等到陈默 seek 落地、软追赶收尾（两端都回到 1.0x）且偏差确实落在 0.15~0.5s 再开始计时，最多重摆 3 次。
      let p0 = null;
      let chip0 = '';
      for (let attempt = 0; attempt < 3; attempt++) {
        const stRef = await serverState();
        const expRef = Math.max(0, Number(stRef.position || 0) + (stRef.playing ? ((Date.now() - Number(stRef.updatedAt || Date.now())) / 1000) * (Number(stRef.speed) || 1) : 0));
        await ev(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); v.currentTime = Math.max(0.1, ${expRef} - 0.3); })()`);
        const tSeek = nowMs();
        let n0 = NaN;
        let rates1 = false;
        for (;;) {
          await sleep(300);
          p0 = await pairInfo();
          chip0 = await ev(chenPage.session, `(document.querySelector('.syncchip') || {}).innerText || ''`);
          n0 = Number((chip0.match(/偏差\s*([\d.]+)s/) || [])[1]);
          rates1 = Math.abs(p0.chen.rate - 1) < 0.004 && Math.abs(p0.lin.rate - 1) < 0.004;
          if (rates1 && Number.isFinite(n0) && n0 >= 0.15 && n0 <= 0.5 && Math.abs(p0.diff) <= 0.52) break;
          // 软追赶已把偏差拉得过小，或等待超时 → 退出本轮重新摆位
          if (nowMs() - tSeek > 3200 || (rates1 && Number.isFinite(n0) && n0 < 0.15 && nowMs() - tSeek > 900)) break;
        }
        if (rates1 && Number.isFinite(n0) && n0 >= 0.15 && n0 <= 0.5) break;
        await sleep(400);
      }
      const start = nowMs();
      let maxRateDev = 0;
      let sawAlign = false;
      let sawWarn = false;
      let sawToast = false;
      let sawPaused = false;
      let chipFinal = '';
      let p = p0;
      while (nowMs() - start < 2800) {
        p = await pairInfo();
        maxRateDev = Math.max(maxRateDev, Math.abs(p.chen.rate - 1), Math.abs(p.lin.rate - 1));
        if (p.chen?.paused || p.lin?.paused) sawPaused = true;
        const ui = await ev(chenPage.session, `(() => { const c = document.querySelector('.syncchip'); return { cls: c ? c.className : '', text: c ? c.innerText.trim() : '', align: !!document.querySelector('.alignbtn'), snack: (document.querySelector('#snack') || {}).innerText || '' }; })()`);
        if (ui.align) sawAlign = true;
        if (String(ui.cls).split(/\s+/).includes('warn')) sawWarn = true;
        if (/自动对齐/.test(ui.snack)) sawToast = true;
        chipFinal = ui.text;
        await sleep(260);
      }
      const chipNum = (chipFinal.match(/偏差\s*([\d.]+)s/) || [])[1];
      results.info.toleranceBand = { initialDiff: p0.diff, finalDiff: p.diff, chip0, chipFinal, chipNum, maxRateDev, sawAlign, sawWarn, sawToast, sawPaused };
      check('B23', '陈默端进入宽容带：胶囊显示偏差 0.2~0.5s 且为绿色「同步中」', /同步中/.test(chip0) && chipNum !== undefined && Number(chipNum) >= 0.2 && Number(chipNum) <= 0.5, `chip0=${chip0} chipNum=${chipNum}`);
      check('B23', '宽容带内不纠正：2.8s 内不变速（两端保持 1.0 倍速）、偏差基本不变、两端持续播放', maxRateDev <= 0.004 && Math.abs(Math.abs(p.diff) - Math.abs(p0.diff)) <= 0.12 && !sawPaused && !p.chen.paused && !p.lin.paused && Math.abs(p.diff) <= 0.55, `rateDev=${maxRateDev} ${p0.diff}→${p.diff} paused=${sawPaused}`);
      check('B23', '不跳转也不打扰：无「一键对齐」按钮、无自动对齐提示、胶囊保持绿色（非 warn）', !sawAlign && !sawToast && !sawWarn, `align=${sawAlign} toast=${sawToast} warn=${sawWarn}`);
    });

    /* ---------- B09 断线重连：补状态 + 补聊天 ---------- */
    await group('B09', '断线重连：离线期间的暂停与聊天在重连后自动补齐', async () => {
      offlinePhase = true;
      await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }, chenPage.session);
      await sleep(800);
      // 林小溪在陈默离线期间暂停并发言
      await clickSel(linPage.session, '.ctl-row .iconbtn');
      await waitFor(linPage.session, `document.querySelector('video.w-video').paused`, { timeout: 4000, label: '林小溪离线期间暂停' });
      await setInput(linPage.session, '.chat-f input', '离线期间的消息');
      await clickSel(linPage.session, '.chat-f .cf-send');
      await sleep(1300);
      offlinePhase = false;
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, chenPage.session);
      const t0 = nowMs();
      let syncedAt = null;
      let last = null;
      while (nowMs() - t0 < 25000) {
        const cv = await vid(chenPage.session);
        const chatText = await ev(chenPage.session, `(document.querySelector('.msgs') || {}).innerText || ''`);
        last = { paused: cv?.paused, ct: cv?.ct, hasMsg: chatText.includes('离线期间的消息') };
        if (cv && cv.paused && chatText.includes('离线期间的消息')) {
          const p = await pairInfo();
          if (p.absDiff <= 0.7) {
            syncedAt = nowMs() - t0;
            break;
          }
        }
        await sleep(350);
      }
      await sleep(300);
      const pEnd = await pairInfo();
      results.info.reconnect = { syncedAt, last, diff: pEnd.diff, statePlaying: pEnd.state?.playing };
      check('B09', '重连后 25s 内追平：陈默进入暂停态、与林小溪位置一致（差 ≤ 0.7s）', syncedAt !== null && pEnd.lin.paused && pEnd.chen.paused && pEnd.absDiff <= 0.7 && pEnd.state?.playing === false, JSON.stringify({ syncedAt, paused: pEnd.chen.paused, diff: pEnd.diff, last }));
      check('B09', '重连后补齐离线期间错过的聊天消息', /离线期间的消息/.test(await ev(chenPage.session, `(document.querySelector('.msgs') || {}).innerText || ''`)), '');
      // 恢复播放，供后续用例继续
      await clickSel(linPage.session, '.ctl-row .iconbtn');
      await waitFor(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !v.paused; })()`, { timeout: 4000, label: '林小溪恢复播放' });
      await waitFor(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); return !v.paused; })()`, { timeout: 5000, label: '陈默重连后恢复播放' });
      await sleep(1500);
      const p2 = await pairInfo();
      check('B09', '重连状态下继续播放：两端重新同步（差 ≤ 0.8s）', p2.state?.playing === true && !p2.chen.paused && p2.absDiff <= 0.8, `林=${p2.lin.ct}s 陈=${p2.chen.ct}s 差=${p2.diff}s`);
    });

    /* ---------- B10 乱序响应：旧状态不会覆盖新状态 ---------- */
    await group('B10', '乱序响应防护：迟到的暂停响应不会把已恢复的播放拉回暂停', async () => {
      await ev(
        linPage.session,
        `(() => { window.__qaOrigFetch = window.fetch; let delayNext = true; window.fetch = async (...args) => { const input = args[0]; const u = typeof input === 'string' ? input : (input && input.url) || ''; const isControl = u.includes('/api/watch/control'); const r = await window.__qaOrigFetch(...args); if (isControl && delayNext) { delayNext = false; const clone = r.clone(); await new Promise((res) => setTimeout(res, 1700)); return clone; } return r; }; })()`,
      );
      const p0 = await pairInfo();
      await clickSel(linPage.session, '.ctl-row .iconbtn'); // 暂停（其 HTTP 响应被延迟）
      await waitFor(linPage.session, `document.querySelector('video.w-video').paused`, { timeout: 3000, label: '林小溪首次暂停（走广播）' });
      await sleep(550);
      await clickSel(linPage.session, '.ctl-row .iconbtn'); // 重新播放
      await waitFor(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !v.paused; })()`, { timeout: 4000, label: '林小溪重新播放' });
      await sleep(1550); // 此时延迟的旧响应（暂停）已经到达
      const p1 = await pairInfo();
      const label = await ev(linPage.session, `(document.querySelector('.ctl-row .iconbtn[aria-label]') || {}).getAttribute ? document.querySelector('.ctl-row .iconbtn[aria-label]').getAttribute('aria-label') : '文本缺失'`);
      const chip = await ev(linPage.session, `(document.querySelector('.syncchip') || {}).innerText || ''`);
      await ev(linPage.session, `(() => { if (window.__qaOrigFetch) { window.fetch = window.__qaOrigFetch; delete window.__qaOrigFetch; } })()`);
      results.info.outOfOrder = { p0: p0.lin?.ct, p1: p1.lin?.ct, paused: p1.lin?.paused, statePlaying: p1.state?.playing, label, chip };
      check('B10', '迟到旧响应到达后仍保持播放（video 未暂停、按钮为「暂停」）', p1.lin && !p1.lin.paused && !p1.chen.paused && /暂停/.test(label), JSON.stringify({ paused: p1.lin?.paused, label }));
      check('B10', '服务端与本地状态一致：playing=true、进度继续前进、胶囊不显示已暂停', p1.state?.playing === true && p1.lin.ct > p0.lin.ct + 0.6 && !/已暂停/.test(chip), `ct ${p0.lin?.ct}→${p1.lin?.ct} chip=${chip}`);
    });

    /* ---------- B11 客户端时钟偏差 ---------- */
    await group('B11', '客户端时钟快 45s：仍能按服务器时间正确同步并保留历史消息', async () => {
      // 只有整页重新加载（换 query 触发新文档）才会执行 addScriptToEvaluateOnNewDocument；仅改 hash 属于同文档导航不会生效
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => { const realNow = Date.now.bind(Date); window.__qaRealNow = realNow; Date.now = () => realNow() + 45000; })();` }, chenPage.session);
      await cdp.send('Page.navigate', { url: `${BASE}/?clock=1#/watch` }, chenPage.session);
      await waitFor(chenPage.session, `document.querySelector('.watch-view') && document.querySelector('video.w-video')`, { timeout: 15000, label: '时钟偏移页加载观看页' });
      await waitFor(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); return typeof window.__qaRealNow === 'function' && v.readyState >= 2 && !v.paused && v.currentTime > 0.15; })()`, { timeout: 12000, label: '时钟偏移页自动播放' });
      await sleep(1200);
      // 变速追赶需要几秒才收敛：轮询到偏差 ≤ 0.8s 或 6s 超时，取最终样本（避免固定时刻采样的偶发抖动）
      const tSettle = nowMs();
      let p = await pairInfo();
      let settleMs = nowMs() - tSettle;
      while (nowMs() - tSettle < 6000) {
        if (p.state?.playing === true && !p.chen.paused && p.absDiff <= 0.8) break;
        await sleep(250);
        p = await pairInfo();
        settleMs = nowMs() - tSettle;
      }
      const skew = await ev(chenPage.session, `Math.round(Date.now() - window.__qaRealNow())`);
      const chatText = await ev(chenPage.session, `(document.querySelector('.msgs') || {}).innerText || ''`);
      results.info.clockSkew = { skew, diff: p.diff, settleMs };
      check('B11', '陈默端时钟确实偏移约 45s', skew >= 40000 && skew <= 50000, `偏移=${skew}ms`);
      check('B11', '时钟偏差下端仍自动起播并保持同步（差 ≤ 0.8s）', p.state?.playing === true && !p.chen.paused && p.absDiff <= 0.8, `林=${p.lin.ct}s 陈=${p.chen.ct}s 差=${p.diff}s 收敛耗时=${settleMs}ms`);
      check('B11', '重进观看页仍能看到历史聊天（离线期间的消息）', chatText.includes('离线期间的消息'), chatText.replace(/\s+/g, ' ').slice(0, 80));
    });

    /* ---------- B12 坏线路自动重试（force 重解析） ---------- */
    await group('B12', '失效片源自动重试：首次 404 → 强制重解析新地址 → 两端恢复播放', async () => {
      mock.state.retryBad = {};
      mock.state.retryBadLeft = 1;
      await ensureExpand(linPage, '测试剧场');
      await ev(linPage.session, `(() => { const b = [...document.querySelectorAll('#expand .eps .ep')].find((x) => x.textContent.trim() === '3'); if (!b) throw new Error('未找到第 3 集'); b.click(); })()`);
      await waitFor(linPage.session, `(() => { const b = document.querySelector('#expand .ex-act .btn-primary'); return b && !b.disabled && /切到/.test(b.innerText.trim()) && b.innerText.includes('第3集'); })()`, { timeout: 9000, label: '选集后按钮就绪' });
      await ev(linPage.session, `(() => { const b = [...document.querySelectorAll('#expand .srcs .src')].find((x) => x.textContent.includes('官方重试线')); if (!b) throw new Error('未找到重试线'); b.click(); })()`);
      await waitFor(linPage.session, `(() => { const b = document.querySelector('#expand .ex-act .btn-primary'); return b && /^切到/.test(b.innerText.trim()) && b.innerText.includes('官方重试线'); })()`, { timeout: 5000, label: '按钮显示 切到第3集·官方重试线' });
      const t0 = nowMs();
      await clickSel(linPage.session, '#expand .ex-act .btn-primary');
      let recoveredAt = null;
      let callsAtRecover = null;
      let last = null;
      const retryCalls = () => mock.state.calls.filter((c) => c === 'resolve-line:tRetry:3').length;
      while (nowMs() - t0 < 16000) {
        const st = await serverState();
        const [lv, cv] = await Promise.all([vid(linPage.session), vid(chenPage.session)]);
        const errShown = await ev(linPage.session, `!!document.querySelector('.w-error')`);
        last = { ep: st?.episode, line: st?.lineKey, url: String(st?.url || '').slice(-36), linCt: lv?.ct, chenCt: cv?.ct, paused: cv?.paused, errShown };
        const goodUrl = st && String(st.url || '').includes(MEDIA_FILE) && !String(st.url || '').includes('missing-retry');
        if (st && st.episode === 3 && st.lineKey === 'official:retry' && goodUrl && lv && cv && lv.readyState >= 2 && cv.readyState >= 2 && !lv.paused && !cv.paused && lv.ct > 0.15 && cv.ct > 0.1) {
          recoveredAt = nowMs() - t0;
          callsAtRecover = retryCalls();
          break;
        }
        await sleep(250);
      }
      await sleep(1900);
      const pEnd = await pairInfo();
      const errEnd = await ev(linPage.session, `!!document.querySelector('.w-error')`);
      const calls = retryCalls();
      results.info.retryRecovery = { recoveredAt, callsAtRecover, calls, last, diffEnd: pEnd.diff };
      // 首次切换解析 1 次（返回坏地址）+ 两端各自自动重试一次（各触发 force 重解析）= 实际 2~3 次；恢复后不得继续增长（不循环）
      check('B12', '首次解析拿到失效地址后仅触发有限次强制重解析（2~3 次）且恢复后不再增长', calls >= 2 && calls <= 3 && calls === callsAtRecover, `resolve-line:tRetry:3 恢复时=${callsAtRecover} 次，结束时=${calls} 次；last=${JSON.stringify(last)}`);
      check('B12', '自动重试后两端成功恢复播放（16s 内、最终无错误遮罩）', recoveredAt !== null && !errEnd && pEnd.state?.url && String(pEnd.state.url).includes(MEDIA_FILE) && !pEnd.chen.paused, `恢复耗时=${recoveredAt}ms err=${errEnd} url=${String(pEnd.state?.url || '').slice(-32)}`);
      check('B12', '恢复后两端同步（差 ≤ 0.9s）且服务端为第 3 集/重试线', pEnd.state?.episode === 3 && pEnd.state?.lineKey === 'official:retry' && pEnd.absDiff <= 0.9, `ep=${pEnd.state?.episode} line=${pEnd.state?.lineKey} 差=${pEnd.diff}s`);
    });

    /* ---------- B13 可访问性与键盘操作 ---------- */
    await group('B13', '可访问性：进度条可聚焦/键盘可调、图标按钮有可读名称', async () => {
      const a11y = await ev(
        linPage.session,
        `(() => { const bar = document.querySelector('.bar'); const btns = [...document.querySelectorAll('.ctl-row .iconbtn')]; return { tabIndex: bar.tabIndex, role: bar.getAttribute('role'), valuetext: bar.getAttribute('aria-valuetext'), valuenow: bar.getAttribute('aria-valuenow'), labels: btns.map((b) => b.getAttribute('aria-label') || b.getAttribute('title') || ''), chatInput: (document.querySelector('.chat-f input') && document.querySelector('.chat-f input').getAttribute('aria-label')) || '', danmuPressed: (document.querySelector('.ch-opt') && document.querySelector('.ch-opt').getAttribute('aria-pressed')) || '', snackRole: document.querySelector('#snack').getAttribute('role'), snackLive: document.querySelector('#snack').getAttribute('aria-live') }; })()`,
      );
      results.info.a11y = a11y;
      check('B13', '进度条 role=slider、tabIndex=0、带 aria-valuetext（mm:ss / mm:ss）', a11y.role === 'slider' && a11y.tabIndex === 0 && /\d+:\d{2} \/ \d+:\d{2}/.test(a11y.valuetext || '') && Number.isFinite(Number(a11y.valuenow)), JSON.stringify({ role: a11y.role, tabIndex: a11y.tabIndex, valuetext: a11y.valuetext }));
      check('B13', '播放/下一集/静音/全屏按钮均有可读名称', a11y.labels.length >= 4 && a11y.labels.every((x) => x && x.length >= 2), a11y.labels.join(' | '));
      check('B13', '聊天输入框有 aria-label、弹幕开关有 aria-pressed、轻提示为 aria-live 区域', !!a11y.chatInput && a11y.danmuPressed === 'true' && a11y.snackRole === 'status' && a11y.snackLive === 'polite', JSON.stringify({ chatInput: a11y.chatInput, danmuPressed: a11y.danmuPressed, snackRole: a11y.snackRole }));

      const st0 = await serverState();
      const t0 = nowMs();
      await ev(linPage.session, `document.querySelector('.bar').focus()`);
      const focused = await ev(linPage.session, `document.activeElement === document.querySelector('.bar')`);
      await pressKey(linPage.session, 'ArrowRight', 'ArrowRight', 39);
      await sleep(450);
      const st1 = await serverState();
      const liveAtKey = st0.position + (st0.playing ? (t0 + 150 - st0.updatedAt) / 1000 : 0);
      const delta = st1.position - liveAtKey;
      await sleep(900);
      const p = await pairInfo();
      check('B13', '进度条可聚焦并响应 → 键：单次前进约 5s，且两端同步跳转', focused && st1.position > st0.position + 3.2 && delta >= 3.4 && delta <= 7.2 && p.absDiff <= 0.9 && Math.abs(p.lin.ct - st1.position) < 6, `focused=${focused} position ${st0.position}→${st1.position}（相对按键时实时进度 ${round(delta)}s） 差=${p.diff}s`);
    });

    /* ---------- B14 移动端布局 ---------- */
    await group('B14', '移动端 390px / 360px：无溢出、控件不被裁切', async () => {
      for (const vp of [
        { w: 390, h: 844, dpr: 2 },
        { w: 360, h: 800, dpr: 2 },
      ]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.w, height: vp.h, deviceScaleFactor: vp.dpr, mobile: true }, chenPage.session);
        await sleep(900);
        const m = await ev(
          chenPage.session,
          `(() => { const stage = document.querySelector('.stage').getBoundingClientRect(); const btns = [...document.querySelectorAll('.ctl-row .iconbtn')].map((b) => { const r = b.getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height), label: b.getAttribute('aria-label') || '' }; }); const bar = document.querySelector('.bar').getBoundingClientRect(); const chat = document.querySelector('.w-chat').getBoundingClientRect(); const time = document.querySelector('.ctl-row .time').getBoundingClientRect(); return { innerW: innerWidth, overflowX: Math.max(document.documentElement.scrollWidth - innerWidth, 0), stage: { l: Math.round(stage.left), r: Math.round(stage.right), t: Math.round(stage.top), b: Math.round(stage.bottom) }, btns, barH: Math.round(bar.height), chatW: Math.round(chat.width), time: { l: Math.round(time.left), r: Math.round(time.right) } }; })()`,
        );
        const outside = m.btns.filter((b) => b.l < m.stage.l - 1 || b.r > m.stage.r + 1 || b.t < m.stage.t - 1 || b.b > m.stage.b + 1);
        const small = m.btns.filter((b) => b.w < 30 || b.h < 30);
        results.info[`mobile${vp.w}`] = { overflowX: m.overflowX, outside, small, barH: m.barH, chatW: m.chatW, stage: m.stage };
        check('B14', `移动端 ${vp.w}px：页面无横向溢出`, m.overflowX <= 1, `overflowX=${m.overflowX}`);
        check('B14', `移动端 ${vp.w}px：所有控制按钮完整落在播放器范围内（无裁切）`, outside.length === 0, `outside=${JSON.stringify(outside)} stage=${JSON.stringify(m.stage)}`);
        check('B14', `移动端 ${vp.w}px：控制按钮可点尺寸 ≥ 30×30，聊天框不超宽`, small.length === 0 && m.chatW <= vp.w, `small=${JSON.stringify(small)} chatW=${m.chatW}`);
        if (vp.w === 360) await shot(chenPage.session, 'qa-04-mobile-360.png');
      }
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false }, chenPage.session);
      await sleep(700);
    });

    /* ---------- B15 聊天 XSS（DOM 转义） ---------- */
    await group('B15', '聊天 XSS：HTML/脚本片段按纯文本展示，不执行', async () => {
      const payload = '<img src=x onerror="window.__xss=1">';
      await setInput(linPage.session, '.chat-f input', payload);
      await clickSel(linPage.session, '.chat-f .cf-send');
      await waitFor(chenPage.session, `[...document.querySelectorAll('.msgs .ln')].some((e) => e.innerText.includes('<img src=x'))`, { timeout: 7000, label: '陈默收到含标签文本的消息' });
      const x = await ev(
        chenPage.session,
        `(() => { const ln = [...document.querySelectorAll('.msgs .ln')].find((e) => e.innerText.includes('<img src=x')); return { text: ln ? ln.querySelector('.tx').textContent : '', imgs: document.querySelectorAll('.msgs img').length, xss: window.__xss === undefined ? 'undefined' : String(window.__xss) }; })()`,
      );
      check('B15', '消息原文按文本展示（不生成 img 元素、不执行 onerror）', x.text === payload && x.imgs === 0 && x.xss === 'undefined', JSON.stringify(x));
    });

    /* ---------- B16 播完与重播 ---------- */
    await group('B16', '播放结束：两端停在结尾并显示已播完；重播从 0 同步起播', async () => {
      await ev(linPage.session, `document.querySelector('.bar').focus()`);
      await pressKey(linPage.session, 'End', 'End', 35);
      await waitFor(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return v.ended; })()`, { timeout: 6000, label: '林小溪播放到结尾' });
      // 陈默端：同步巡检可能已收到「对端在结尾暂停」的状态而先停在结尾附近（此时 UI 已显示「已播完」），
      // 也可能自己自然播完触发 ended —— 两种都算到达结尾，避免竞态误报
      await waitFor(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); return v.ended || (v.paused && v.duration > 0 && v.currentTime >= v.duration - 0.7); })()`, { timeout: 6000, label: '陈默同步到结尾' });
      await sleep(450);
      const stEnd = await serverState();
      const chipEnd = await ev(linPage.session, `(document.querySelector('.syncchip') || {}).innerText || ''`);
      const chenEnd = await ev(chenPage.session, `(document.querySelector('.syncchip') || {}).innerText || ''`);
      const chenEndState = await ev(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); return { ended: v.ended, paused: v.paused, ct: +v.currentTime.toFixed(2), dur: +v.duration.toFixed(2), chip: (document.querySelector('.syncchip') || {}).innerText || '' }; })()`);
      check('B16', '两端都到达结尾（林小溪 ended；陈默 ended 或已同步停在结尾）并同步暂停，服务端 playing=false', stEnd?.playing === false && stEnd.position >= 45 && chenEndState.paused === true && chenEndState.ct >= chenEndState.dur - 0.8, `serverPos=${stEnd?.position} playing=${stEnd?.playing} 陈默=${JSON.stringify(chenEndState)}`);
      check('B16', '两端显示「已播完 · 两端同步」', /已播完/.test(chipEnd) && /已播完/.test(chenEnd), `${chipEnd} | ${chenEnd}`);

      const t0 = nowMs();
      await clickSel(linPage.session, '.ctl-row .iconbtn'); // 重播
      await waitFor(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !v.ended && !v.paused && v.currentTime > 0.1 && v.currentTime < 8; })()`, { timeout: 6000, label: '林小溪重播' });
      await waitFor(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); return !v.ended && !v.paused && v.currentTime > 0.1 && v.currentTime < 8; })()`, { timeout: 6000, label: '陈默同步重播' });
      await sleep(1600);
      const p = await pairInfo();
      check('B16', '点击播放触发重播：两端从片头重新起播并同步（差 ≤ 0.8s）', p.state?.playing === true && p.lin.ct < 10 && !p.lin.ended && !p.chen.ended && p.absDiff <= 0.8, `林=${p.lin.ct}s 陈=${p.chen.ct}s 差=${p.diff}s 耗时=${nowMs() - t0}ms`);
    });

    /* ---------- B18 综艺选集 UI：同号多集不全部高亮 + 长标题展示 ---------- */
    await group('B18', '综艺选集：同一期号多条视频不再同时点亮，按钮显示完整标题，线路全部列出', async () => {
      await ensureExpand(linPage, '测试综艺');
      const info = await ev(
        linPage.session,
        `(() => { const eps = [...document.querySelectorAll('#expand .eps .ep')]; const on = eps.filter((b) => b.classList.contains('on')); const r0 = eps[0] && eps[0].getBoundingClientRect(); const r2 = eps[2] && eps[2].getBoundingClientRect(); return { count: eps.length, wide: !!document.querySelector('#expand .eps.wide'), labels: eps.map((b) => b.innerText.trim()), titles: eps.map((b) => b.title), onCount: on.length, onLabel: on.map((b) => b.innerText.trim()), h0: Math.round(r0 ? r0.height : 0), w2: Math.round(r2 ? r2.width : 0), lineCount: document.querySelectorAll('#expand .srcs .src').length, srcLabels: [...document.querySelectorAll('#expand .srcs .src b')].map((b) => b.innerText.trim()), meta: (document.querySelector('#expand .ex-t .m') || {}).innerText || '' }; })()`,
      );
      results.info.varietyUi = info;
      check('B18', '综艺选集展示全部 6 条且为宽按钮布局，按钮文字是完整集标题（不再只是单个数字）', info.count === 6 && info.wide && info.labels[2] === '2026-10-10 第1期 上 正片 超长标题测试' && info.labels.every((x) => x.length > 4), JSON.stringify({ count: info.count, wide: info.wide, labels: info.labels }));
      check('B18', '默认只点亮 1 集（同号多集不再全部高亮）', info.onCount === 1, `on=${info.onCount} ${JSON.stringify(info.onLabel)}`);
      check('B18', '长标题按钮完整可悬停查看（title 未截断）且为单行宽条', info.titles.some((t) => t.includes('超长标题测试')) && info.w2 >= 120 && info.h0 <= 40, `w2=${info.w2} h0=${info.h0} title=${info.titles[2]}`);
      check('B18', '选源列表完整展示 9 条线路（4 官方 + 5 备用，均带名称）', info.lineCount === 9 && info.srcLabels.includes('官方线路 A') && info.srcLabels.includes('官方线路 B') && info.srcLabels.includes('慢速线路（模拟卡顿）') && info.srcLabels.some((x) => x.includes('备用线路 四')), `lineCount=${info.lineCount} src=${info.srcLabels.join('/')}`);

      // 选中同号另一条（第1期 下 正片），确认只有它被高亮
      await ev(linPage.session, `(() => { const b = [...document.querySelectorAll('#expand .eps .ep')].find((x) => x.innerText.trim() === '2026-10-10 第1期 下 正片'); if (!b) throw new Error('未找到 第1期 下 正片'); b.click(); })()`);
      await waitFor(linPage.session, `(() => { const b = [...document.querySelectorAll('#expand .eps .ep')].find((x) => x.innerText.trim() === '2026-10-10 第1期 下 正片'); const on = [...document.querySelectorAll('#expand .eps .ep.on')]; return !!(b && b.classList.contains('on') && on.length === 1 && /第1期 下 正片/.test((document.querySelector('#expand .ex-act .btn-primary') || {}).innerText || '')); })()`, { timeout: 9000, label: '选中第1期 下 正片' });
      const on2 = await ev(linPage.session, `[...document.querySelectorAll('#expand .eps .ep.on')].map((b) => b.innerText.trim())`);
      check('B18', '点击同号另一条后仅该条高亮（on 仍为 1）', on2.length === 1 && on2[0] === '2026-10-10 第1期 下 正片', JSON.stringify(on2));
      // 截图前把展开的选集卡片滚进视口，便于人工核对按钮文案/高亮/线路列表
      await ev(linPage.session, `(() => { const el = document.querySelector('#expand'); if (el) el.scrollIntoView({ block: 'center' }); return true; })()`);
      await sleep(400);
      await shot(linPage.session, 'qa-06-variety-expand.png');
      await ev(linPage.session, `(() => { window.scrollTo(0, 0); return true; })()`);

      await clickSel(linPage.session, '#expand .ex-act .btn-primary');
      await waitFor(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return v.readyState >= 2 && !v.paused && v.currentTime > 0.15; })()`, { timeout: 12000, label: '林小溪起播综艺' });
      await waitFor(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); return v.readyState >= 2 && !v.paused && v.currentTime > 0.15; })()`, { timeout: 12000, label: '陈默跟上综艺' });
      await sleep(1500);
      const st = await serverState();
      const [linTitle, chenTitle] = await Promise.all([
        ev(linPage.session, `(document.querySelector('.p-title') || {}).innerText.replace(/\\s+/g, ' ')`),
        ev(chenPage.session, `(document.querySelector('.p-title') || {}).innerText.replace(/\\s+/g, ' ')`),
      ]);
      const p = await pairInfo();
      check('B18', '起播的是所选 token 对应的那一集（服务端 episodeToken=tok-w-variety-4，标题为第1期 下 正片）', st?.workId === 'w-variety' && st?.episodeToken === 'tok-w-variety-4' && st?.episodeTitle === '2026-10-10 第1期 下 正片' && st?.playing === true, JSON.stringify({ tok: st?.episodeToken, title: st?.episodeTitle }));
      check('B18', '两端播放标题显示完整集名且同步（差 ≤ 0.8s）', /第1期 下 正片/.test(linTitle || '') && /第1期 下 正片/.test(chenTitle || '') && p.absDiff <= 0.8, `${linTitle} | ${chenTitle} 差=${p.diff}`);
    });

    /* ---------- B19 劣质线路卡顿看护：提示面板 + 自动换线 + 手动换线 ---------- */
    await group('B19', '劣质线路卡顿：不显示误导偏差、约 6s 给换线面板、约 18s 自动换回官方线，面板可手动换线', async () => {
      await ensureExpand(linPage, '测试综艺');
      await ev(linPage.session, `(() => { const b = [...document.querySelectorAll('#expand .srcs .src')].find((x) => x.textContent.includes('慢速线路（模拟卡顿）')); if (!b) throw new Error('未找到慢速线路'); b.click(); return true; })()`);
      await waitFor(linPage.session, `(() => { const b = document.querySelector('#expand .ex-act .btn-primary'); return !!(b && !b.disabled && /^换到/.test(b.innerText.trim()) && b.innerText.includes('慢速线路')); })()`, { timeout: 5000, label: '按钮变为换到慢速线路' });
      const tSwitch = nowMs();
      await clickSel(linPage.session, '#expand .ex-act .btn-primary');
      await waitFor(linPage.session, `!!document.querySelector('.w-stall')`, { timeout: 9500, label: '林小溪出现卡顿面板' });
      const panelAt = nowMs() - tSwitch;
      const ui = await ev(linPage.session, `(() => { const s = document.querySelector('.w-stall'); const btn = [...document.querySelectorAll('.w-stall .w-error-act button')].map((b) => b.innerText.trim()); const chip = document.querySelector('.syncchip'); const align = document.querySelector('.alignbtn'); return { text: s ? s.innerText.replace(/\\s+/g, ' ') : '', btns: btn, chipHidden: !chip, alignHidden: !align }; })()`);
      check('B19', '切到劣质线路后约 6s 出现「这条线路加载有点慢」面板（含换一条线路/再等等/重新加载）', panelAt >= 5500 && panelAt <= 9500 && /加载有点慢/.test(ui.text) && ui.btns.includes('换一条线路') && ui.btns.includes('再等等') && ui.btns.includes('重新加载'), `出现于 ${panelAt}ms；btns=${ui.btns.join('/')}`);
      check('B19', '卡顿期间不显示误导性的偏差胶囊与「一键对齐」按钮', ui.chipHidden === true && ui.alignHidden === true, `chipHidden=${ui.chipHidden} alignHidden=${ui.alignHidden}`);
      await waitFor(chenPage.session, `!!document.querySelector('.w-stall')`, { timeout: 4000, label: '陈默也出现卡顿面板' });
      await shot(linPage.session, 'qa-07-stall-panel.png');

      // 约 18s 自动换回推荐官方线并恢复
      const tAuto = nowMs();
      let autoAt = null;
      let stAuto = null;
      while (nowMs() - tAuto < 14000) {
        const st = await serverState();
        const [lv, cv] = await Promise.all([vid(linPage.session), vid(chenPage.session)]);
        if (st && st.lineKey === 'official:main' && String(st.url || '').includes(MEDIA_FILE) && lv && cv && lv.readyState >= 2 && cv.readyState >= 2 && !lv.paused && !cv.paused && lv.ct > 0.15 && cv.ct > 0.1) {
          autoAt = nowMs() - tAuto;
          stAuto = st;
          break;
        }
        await sleep(250);
      }
      const stallGone = await ev(linPage.session, `!document.querySelector('.w-stall') && !document.querySelector('.w-error')`);
      await sleep(1700);
      const p1 = await pairInfo();
      results.info.stallAuto = { panelAt, autoAt, line: stAuto?.lineKey, pos: stAuto?.position, diff: p1.diff };
      check('B19', '卡住约 18s 后自动换回推荐官方线（official:main）并恢复播放，面板消失', autoAt !== null && stAuto?.lineKey === 'official:main' && stallGone === true, `面板出现=${panelAt}ms 自动恢复于面板后 ${autoAt}ms line=${stAuto?.lineKey} pos=${stAuto?.position}`);
      check('B19', '自动换线后两端同步播放（差 ≤ 0.9s）', !p1.lin.paused && !p1.chen.paused && p1.absDiff <= 0.9, `林=${p1.lin.ct}s 陈=${p1.chen.ct}s 差=${p1.diff}s`);

      // 第二轮：手动点「换一条线路」（该集已用过自动换线，这次只验证手动按钮）
      await ensureExpand(linPage, '测试综艺');
      await ev(linPage.session, `(() => { const b = [...document.querySelectorAll('#expand .srcs .src')].find((x) => x.textContent.includes('慢速线路（模拟卡顿）')); if (!b) throw new Error('未找到慢速线路'); b.click(); return true; })()`);
      await waitFor(linPage.session, `(() => { const b = document.querySelector('#expand .ex-act .btn-primary'); return !!(b && !b.disabled && /^换到/.test(b.innerText.trim())); })()`, { timeout: 5000, label: '再次选中慢速线路' });
      await clickSel(linPage.session, '#expand .ex-act .btn-primary');
      await waitFor(linPage.session, `!!document.querySelector('.w-stall')`, { timeout: 9500, label: '再次出现卡顿面板' });
      await ev(linPage.session, `(() => { const b = [...document.querySelectorAll('.w-stall .w-error-act button')].find((x) => x.innerText.includes('换一条线路')); if (!b) throw new Error('未找到换一条线路按钮'); b.click(); return true; })()`);
      let manualAt = null;
      const tM = nowMs();
      while (nowMs() - tM < 8000) {
        const st = await serverState();
        const [lv, cv] = await Promise.all([vid(linPage.session), vid(chenPage.session)]);
        if (st?.lineKey === 'official:main' && lv && cv && lv.readyState >= 2 && cv.readyState >= 2 && !lv.paused && !cv.paused && lv.ct > 0.1 && cv.ct > 0.1) {
          manualAt = nowMs() - tM;
          break;
        }
        await sleep(250);
      }
      const toastTxt = await ev(linPage.session, `(document.querySelector('#snack') || {}).innerText || ''`);
      results.info.stallManual = { manualAt, toast: toastTxt.trim() };
      check('B19', '点击「换一条线路」后 8s 内切回官方线并恢复两端播放（提示已换到）', manualAt !== null && /已换到/.test(toastTxt), `耗时=${manualAt}ms toast=${toastTxt.trim()}`);
    });

    /* ---------- B20 全屏弹幕输入 ---------- */
    await group('B20', '全屏模式：底部紧凑弹幕输入框可发送（两端可见、不影响播放），退出全屏后移除', async () => {
      const fsOk = await ev(linPage.session, `(async () => { const el = document.querySelector('.stage'); if (document.fullscreenElement !== el) await el.requestFullscreen(); await new Promise((r) => setTimeout(r, 350)); return document.fullscreenElement === el; })()`);
      await waitFor(linPage.session, `!!document.querySelector('.stage .fs-chat')`, { timeout: 4000, label: '全屏弹幕输入框出现' });
      // 先唤醒一次控制栏，确保后续测量时还没到自动隐藏时间
      await ev(linPage.session, `document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }))`);
      const box = await ev(
        linPage.session,
        `(() => { const f = document.querySelector('.fs-chat'); const r = f.getBoundingClientRect(); const stage = document.querySelector('.stage').getBoundingClientRect(); const inp = f.querySelector('input'); const btn = f.querySelector('button'); const cs = getComputedStyle(f); return { w: Math.round(r.width), h: Math.round(r.height), l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom), vw: innerWidth, vh: innerHeight, stageB: Math.round(stage.bottom), opacity: +cs.opacity, placeholder: inp.placeholder, btn: btn.innerText.trim(), within: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight }; })()`,
      );
      results.info.fsChat = { fsOk, box };
      check('B20', '进入全屏后舞台底部出现紧凑弹幕输入框（宽 ≤ 360、高 ≤ 44、默认半透明不抢画面）', fsOk === true && box.w <= 360 && box.h <= 44 && box.opacity <= 0.6 && box.within === true && box.btn === '发送', JSON.stringify(box));
      check('B20', '输入框落在全屏画面内并位于底部控制栏上方', box.b <= box.vh && box.b <= box.stageB, `bottom=${box.b} stageBottom=${box.stageB} vh=${box.vh}`);
      await shot(linPage.session, 'qa-08-fullscreen-chat.png');

      await ev(linPage.session, `(() => { const i = document.querySelector('.fs-chat input'); i.focus(); return true; })()`);
      await sleep(320);
      const focusOpacity = await ev(linPage.session, `+getComputedStyle(document.querySelector('.fs-chat')).opacity`);
      check('B20', '聚焦输入框后变清晰（opacity ≥ 0.9）', focusOpacity >= 0.9, `opacity=${focusOpacity}`);

      const msg = '全屏弹幕测试消息';
      await setInput(linPage.session, '.fs-chat input', msg);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' }, linPage.session);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, linPage.session);
      await waitFor(chenPage.session, `[...document.querySelectorAll('.msgs .ln')].some((e) => e.innerText.includes(${JSON.stringify(msg)}))`, { timeout: 7000, label: '陈默收到全屏发送的弹幕' });
      // 发送端本地列表与弹幕层是异步渲染的，等待其落地后再统一采样（避免与广播回包竞态）
      await waitFor(linPage.session, `[...document.querySelectorAll('.msgs .ln')].some((e) => e.innerText.includes(${JSON.stringify(msg)}))`, { timeout: 5000, label: '林小溪本地出现该消息' });
      await waitFor(linPage.session, `document.querySelectorAll('.danmu-layer .danmu').length >= 1`, { timeout: 4000, label: '林小溪弹幕层出现飞过弹幕' }).catch(() => {});
      const after = await ev(linPage.session, `(() => { const f = document.querySelector('.fs-chat'); const v = document.querySelector('video.w-video'); return { cleared: f ? f.querySelector('input').value : 'closed', stillFs: document.fullscreenElement === document.querySelector('.stage'), playing: v ? !v.paused : false, danmu: document.querySelectorAll('.danmu-layer .danmu').length, chat: (document.querySelector('.msgs') || {}).innerText.includes(${JSON.stringify(msg)}) }; })()`);
      check('B20', '全屏内回车发送成功：输入框清空、两端都收到消息、保持全屏且视频继续播放', after.cleared === '' && after.chat === true && after.playing === true && after.stillFs === true, JSON.stringify(after));
      check('B20', '发送后弹幕层有飞过的弹幕', after.danmu >= 1, `danmu=${after.danmu}`);

      await ev(linPage.session, `document.exitFullscreen()`);
      await waitFor(linPage.session, `!document.fullscreenElement && !document.querySelector('.fs-chat')`, { timeout: 4000, label: '退出全屏后输入框移除' });
      check('B20', '退出全屏后全屏输入框自动移除（聊天栏输入框仍在）', await ev(linPage.session, `!!document.querySelector('.chat-f input')`), 'ok');
      await sleep(500);
    });

    /* ---------- B21 全屏沉浸：控制栏 / 弹幕框自动收起 ---------- */
    await group('B21', '全屏播放无操作 3.5s 自动收起进度条/控制栏/弹幕框，点一下画面恢复；暂停或输入弹幕时不收起；弹幕框贴着进度条上方', async () => {
      // 测试片已播放较久时先重置到开头，避免在全屏用例中途自然播完
      const needRestart = await ev(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !v || v.ended || !(v.duration > 0) || v.duration - v.currentTime < 25; })()`);
      if (needRestart) {
        const curSt = await serverState();
        await call(linCookie, 'POST', '/api/watch/control', { action: 'seek', position: 0 });
        if (!curSt?.playing) await call(linCookie, 'POST', '/api/watch/control', { action: 'play', position: 0 });
        await waitFor(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !!v && !v.paused && v.ended === false && v.currentTime < 15; })()`, { timeout: 9000, label: 'B21 前把测试片重置到开头（保证有足够播放时长）' });
        await sleep(300);
      }
      const playing = await ev(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !!v && !v.paused && !v.ended; })()`);
      check('B21', '进入全屏前视频处于播放中（自动收起只针对播放态）', playing === true, `playing=${playing}`);
      const fsOk = await ev(linPage.session, `(async () => { const el = document.querySelector('.stage'); if (document.fullscreenElement !== el) await el.requestFullscreen(); await new Promise((r) => setTimeout(r, 350)); return document.fullscreenElement === el; })()`);
      await waitFor(linPage.session, `!!document.querySelector('.stage .fs-chat')`, { timeout: 4000, label: '全屏弹幕框出现' });
      const geom = await ev(linPage.session, `(() => { const f = document.querySelector('.fs-chat'); const c = document.querySelector('.p-ctl'); const bar = document.querySelector('.bar'); const fr = f.getBoundingClientRect(); const br = bar.getBoundingClientRect(); const pr = c.getBoundingClientRect(); return { fsOk: document.fullscreenElement === document.querySelector('.stage'), inCtl: c.contains(f), chatBottom: Math.round(fr.bottom), barTop: Math.round(br.top), ctlBottom: Math.round(pr.bottom), vh: innerHeight }; })()`);
      results.info.fsIdle = { geom };
      check('B21', '全屏弹幕框收在底部控制区内、紧贴进度条上方（不再悬在画面中下部遮挡字幕）', geom.fsOk === true && geom.inCtl === true && geom.chatBottom <= geom.barTop + 1 && geom.ctlBottom >= geom.vh - 2, JSON.stringify(geom));
      const tWake = nowMs();
      await ev(linPage.session, `document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }))`);
      await sleep(1500);
      const mid = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); return { idle: st.classList.contains('fs-idle'), ctl: +getComputedStyle(document.querySelector('.p-ctl')).opacity }; })()`);
      check('B21', '无操作 1.5s 时控制栏仍显示（不会一进全屏就消失）', mid.idle === false && mid.ctl >= 0.9, JSON.stringify(mid));
      await waitFor(linPage.session, `document.querySelector('.stage').classList.contains('fs-idle')`, { timeout: 9000, label: '全屏控制栏自动隐藏' });
      const hideAt = nowMs() - tWake;
      await sleep(420);
      const hid = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const c = document.querySelector('.p-ctl'); const f = document.querySelector('.fs-chat'); const t = document.querySelector('.p-top'); const v = document.querySelector('video.w-video'); return { idle: st.classList.contains('fs-idle'), ctl: +getComputedStyle(c).opacity, top: +getComputedStyle(t).opacity, chat: +getComputedStyle(f).opacity, ctlPE: getComputedStyle(c).pointerEvents, chatPE: getComputedStyle(f).pointerEvents, playing: v ? !v.paused : false, stillFs: document.fullscreenElement === st }; })()`);
      results.info.fsIdle.hidden = { ...hid, hideAt };
      check('B21', '播放中无操作约 3.5s（3.3~6s）后进度条/控制栏/标题栏/弹幕框整体淡出（opacity≈0 且不可点击），视频继续播放', hideAt >= 3300 && hideAt <= 6000 && hid.idle === true && hid.ctl <= 0.05 && hid.top <= 0.05 && hid.chat <= 0.05 && hid.ctlPE === 'none' && hid.chatPE === 'none' && hid.playing === true && hid.stillFs === true, `hideAt=${hideAt}ms ${JSON.stringify(hid)}`);
      await shot(linPage.session, 'qa-09-fs-clean.png');
      await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); (document.querySelector('video.w-video') || st).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); return true; })()`);
      await sleep(420);
      const shown = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const c = document.querySelector('.p-ctl'); const f = document.querySelector('.fs-chat'); return { idle: st.classList.contains('fs-idle'), ctl: +getComputedStyle(c).opacity, chat: +getComputedStyle(f).opacity, ctlPE: getComputedStyle(c).pointerEvents, playing: !document.querySelector('video.w-video').paused }; })()`);
      results.info.fsIdle.shown = shown;
      check('B21', '点一下画面立即恢复进度条/控制栏/弹幕框（不误触暂停，视频仍在播放）', shown.idle === false && shown.ctl >= 0.9 && shown.chat >= 0.3 && shown.ctlPE !== 'none' && shown.playing === true, JSON.stringify(shown));
      await shot(linPage.session, 'qa-10-fs-controls.png');
      await ev(linPage.session, `(() => { document.querySelector('.fs-chat input').focus(); return true; })()`);
      await sleep(4200);
      const typing = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const f = document.querySelector('.fs-chat'); return { idle: st.classList.contains('fs-idle'), chat: +getComputedStyle(f).opacity, focused: document.activeElement === f.querySelector('input') }; })()`);
      check('B21', '光标停在弹幕框里时无操作 4.2s 也不收起输入框（方便打字）', typing.idle === false && typing.focused === true && typing.chat >= 0.9, JSON.stringify(typing));
      // 暂停后不应继续自动隐藏
      await ev(linPage.session, `(() => { document.querySelector('.ctl-row .iconbtn').click(); return true; })()`);
      await waitFor(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); return !!v && v.paused; })()`, { timeout: 6000, label: '对端随暂停停下' });
      await sleep(4300);
      const paused = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const c = document.querySelector('.p-ctl'); const chip = (document.querySelector('.syncchip') || {}).innerText || ''; return { idle: st.classList.contains('fs-idle'), ctl: +getComputedStyle(c).opacity, chip: chip.trim() }; })()`);
      check('B21', '暂停状态不自动收起控制栏（4.3s 后仍显示「已暂停 · 两端同步」）', paused.idle === false && paused.ctl >= 0.9 && /已暂停/.test(paused.chip), JSON.stringify(paused));
      await ev(linPage.session, `(() => { document.querySelector('.ctl-row .iconbtn').click(); return true; })()`);
      await waitFor(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !!v && !v.paused; })()`, { timeout: 6000, label: '恢复播放' });
      await ev(linPage.session, `document.exitFullscreen()`);
      await waitFor(linPage.session, `!document.fullscreenElement && !document.querySelector('.fs-chat')`, { timeout: 4000, label: '退出全屏' });
      const after = await ev(linPage.session, `({ fsIdleCls: document.querySelector('.stage').classList.contains('fs-idle'), chatInput: !!document.querySelector('.chat-f input') })`);
      check('B21', '退出全屏后不残留自动隐藏状态，普通聊天输入框正常', after.fsIdleCls === false && after.chatInput === true, JSON.stringify(after));
    });

    /* ---------- B22 手机横屏全屏布局与自动隐藏 ---------- */
    await group('B22', '手机横屏全屏（844×390）：底栏压薄、弹幕框不悬在画面中；无操作自动隐藏只剩干净画面，轻触恢复', async () => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 2, mobile: true }, linPage.session);
      await sleep(400);
      const fsOk2 = await ev(linPage.session, `(async () => { const el = document.querySelector('.stage'); if (document.fullscreenElement !== el) await el.requestFullscreen(); await new Promise((r) => setTimeout(r, 450)); return document.fullscreenElement === el; })()`);
      await waitFor(linPage.session, `!!document.querySelector('.stage .fs-chat')`, { timeout: 4000, label: '手机横屏全屏弹幕框' });
      const tWake2 = nowMs();
      await ev(linPage.session, `(() => { document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); return true; })()`);
      await sleep(300);
      const m = await ev(linPage.session, `(() => { const st = document.querySelector('.stage').getBoundingClientRect(); const c = document.querySelector('.p-ctl').getBoundingClientRect(); const f = document.querySelector('.fs-chat').getBoundingClientRect(); const bar = document.querySelector('.bar').getBoundingClientRect(); const t = document.querySelector('.p-top').getBoundingClientRect(); return { vw: innerWidth, vh: innerHeight, stageH: Math.round(st.height), ctlTop: Math.round(c.top), ctlH: Math.round(c.height), chatW: Math.round(f.width), chatH: Math.round(f.height), chatB: Math.round(f.bottom), barT: Math.round(bar.top), topH: Math.round(t.height), chatOpacity: +getComputedStyle(document.querySelector('.fs-chat')).opacity }; })()`);
      results.info.fsMobile = { fsOk: fsOk2, m };
      check('B22', '手机横屏全屏：底栏压薄、弹幕框为小号胶囊（宽 ≤ 250、高 ≤ 36）且紧贴进度条上方、在画面内', fsOk2 === true && m.vw === 844 && m.vh === 390 && m.stageH >= 389 && m.chatW <= 250 && m.chatH <= 36 && m.chatB <= m.barT + 1 && m.ctlH <= 115 && m.chatOpacity <= 0.5, JSON.stringify(m));
      await shot(linPage.session, 'qa-11-mobile-fs-controls.png');
      await waitFor(linPage.session, `document.querySelector('.stage').classList.contains('fs-idle')`, { timeout: 9000, label: '手机全屏控制栏自动隐藏' });
      const hideAt2 = nowMs() - tWake2;
      await sleep(420);
      const mh = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const c = document.querySelector('.p-ctl'); const t = document.querySelector('.p-top'); return { idle: st.classList.contains('fs-idle'), ctl: +getComputedStyle(c).opacity, top: +getComputedStyle(t).opacity, playing: !document.querySelector('video.w-video').paused }; })()`);
      results.info.fsMobile.hidden = { ...mh, hideAt: hideAt2 };
      check('B22', '手机横屏全屏无操作约 3.5s 后进度条/控制栏/标题/弹幕框整体隐藏，仅剩画面与飞过弹幕，视频继续播放', hideAt2 >= 3300 && hideAt2 <= 6000 && mh.idle === true && mh.ctl <= 0.05 && mh.top <= 0.05 && mh.playing === true, `hideAt=${hideAt2}ms ${JSON.stringify(mh)}`);
      await shot(linPage.session, 'qa-12-mobile-fs-clean.png');
      await ev(linPage.session, `(() => { document.querySelector('video.w-video').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' })); return true; })()`);
      await sleep(420);
      const mr = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const c = document.querySelector('.p-ctl'); return { idle: st.classList.contains('fs-idle'), ctl: +getComputedStyle(c).opacity, playing: !document.querySelector('video.w-video').paused }; })()`);
      check('B22', '手机横屏轻触画面恢复控制栏与弹幕框，且不会暂停播放', mr.idle === false && mr.ctl >= 0.9 && mr.playing === true, JSON.stringify(mr));
      await ev(linPage.session, `document.exitFullscreen()`);
      await waitFor(linPage.session, `!document.fullscreenElement && !document.querySelector('.fs-chat')`, { timeout: 4000, label: '退出手机全屏' });
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false }, linPage.session);
      await sleep(500);
    });

    /* ---------- B24 页面内全屏兜底（iPhone Safari 不支持元素全屏） ---------- */
    await group('B24', 'iPhone 等不支持 Fullscreen API 的浏览器：点全屏进入页面内全屏（铺满视口、保留控制栏/弹幕/聊天），同样自动隐藏并正常退出', async () => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 2, mobile: true }, linPage.session);
      await sleep(380);
      const needRestart = await ev(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !v || v.ended || !(v.duration > 0) || v.duration - v.currentTime < 22; })()`);
      if (needRestart) {
        const curSt = await serverState();
        await call(linCookie, 'POST', '/api/watch/control', { action: 'seek', position: 0 });
        if (!curSt?.playing) await call(linCookie, 'POST', '/api/watch/control', { action: 'play', position: 0 });
        await waitFor(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !!v && !v.paused && v.ended === false && v.currentTime < 12; })()`, { timeout: 9000, label: 'B24 前把测试片重置到开头（保证有足够播放时长）' });
        await sleep(300);
      }
      const playingBefore = await ev(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !!v && !v.paused && !v.ended; })()`);
      check('B24', '进入页面内全屏前视频处于播放中', playingBefore === true, `playing=${playingBefore}`);
      try {
        // 模拟 iPhone Safari：元素上没有 requestFullscreen / webkitRequestFullscreen
        await ev(linPage.session, `(() => {
          const st = document.querySelector('.stage');
          try { st.requestFullscreen = undefined; } catch {}
          try { st.webkitRequestFullscreen = undefined; } catch {}
          document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
          return true;
        })()`);
        await sleep(150);
        await ev(linPage.session, `(() => { const b = document.querySelector('.ctl-row button[aria-label="全屏"]'); if (b) b.click(); return !!b; })()`);
        await waitFor(linPage.session, `document.querySelector('.stage').classList.contains('fs-css') && !!document.querySelector('.stage .fs-chat')`, { timeout: 4000, label: '进入页面内全屏' });
        const g = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const r = st.getBoundingClientRect(); const c = document.querySelector('.p-ctl').getBoundingClientRect(); const f = document.querySelector('.fs-chat').getBoundingClientRect(); const v = document.querySelector('video.w-video'); return { cls: st.className, pos: getComputedStyle(st).position, l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), vw: innerWidth, vh: innerHeight, ctlH: Math.round(c.height), chatW: Math.round(f.width), chatH: Math.round(f.height), bodyCls: document.body.classList.contains('watch-css-fs'), htmlOv: document.documentElement.style.overflow, playing: !v.paused, fsChat: !!document.querySelector('.fs-chat') }; })()`);
        results.info.iosFsFallback = { geom: g };
        check('B24', '无 Fullscreen API 时点全屏进入页面内全屏：stage fixed 铺满 844×390 视口、锁住页面滚动、出现全屏弹幕框', String(g.cls).includes('fs-css') && g.pos === 'fixed' && g.l === 0 && g.t === 0 && g.w === 844 && g.h === 390 && g.vw === 844 && g.vh === 390 && g.bodyCls === true && g.htmlOv === 'hidden' && g.fsChat === true, JSON.stringify(g));
        check('B24', '页面内全屏沿用手机横屏压薄控制区：控制栏 ≤115、弹幕框 ≤250×36，视频继续播放', g.ctlH <= 115 && g.chatW <= 250 && g.chatH <= 36 && g.playing === true, JSON.stringify(g));
        await shot(linPage.session, 'qa-13-ios-fs-fallback.png');
        const tWake = nowMs();
        await ev(linPage.session, `(() => { document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); return true; })()`);
        await waitFor(linPage.session, `document.querySelector('.stage').classList.contains('fs-idle')`, { timeout: 9000, label: '页面内全屏控制栏自动隐藏' });
        const hideAt = nowMs() - tWake;
        await sleep(420);
        const hid = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const c = document.querySelector('.p-ctl'); const t = document.querySelector('.p-top'); const f = document.querySelector('.fs-chat'); return { idle: st.classList.contains('fs-idle'), stillCss: st.classList.contains('fs-css'), ctl: +getComputedStyle(c).opacity, top: +getComputedStyle(t).opacity, chat: +getComputedStyle(f).opacity, playing: !document.querySelector('video.w-video').paused }; })()`);
        results.info.iosFsFallback.hidden = { ...hid, hideAt };
        check('B24', '页面内全屏无操作约 3.5s 同样自动隐藏控制栏/标题/弹幕框，视频继续播放', hideAt >= 3300 && hideAt <= 6000 && hid.idle === true && hid.stillCss === true && hid.ctl <= 0.05 && hid.top <= 0.05 && hid.chat <= 0.05 && hid.playing === true, `hideAt=${hideAt}ms ${JSON.stringify(hid)}`);
        await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); (document.querySelector('video.w-video') || st).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' })); return true; })()`);
        await sleep(420);
        await ev(linPage.session, `(() => { const b = document.querySelector('.ctl-row button[aria-label="退出全屏"]'); if (b) b.click(); return !!b; })()`);
        await waitFor(linPage.session, `!document.querySelector('.stage').classList.contains('fs-css') && !document.querySelector('.fs-chat') && !document.body.classList.contains('watch-css-fs')`, { timeout: 4000, label: '退出页面内全屏' });
        const after = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); return { fsCss: st.classList.contains('fs-css'), pos: getComputedStyle(st).position, bodyCls: document.body.classList.contains('watch-css-fs'), htmlOv: document.documentElement.style.overflow, fsChat: !!document.querySelector('.fs-chat'), chatInput: !!document.querySelector('.chat-f input'), playing: !document.querySelector('video.w-video').paused }; })()`);
        results.info.iosFsFallback.after = after;
        check('B24', '再点一次全屏按钮正常退出：移除页面内全屏样式与弹幕框、恢复页面滚动，视频仍播放', after.fsCss === false && after.pos === 'relative' && after.bodyCls === false && after.htmlOv === '' && after.fsChat === false && after.chatInput === true && after.playing === true, JSON.stringify(after));

        // 另一类浏览器：Fullscreen API 存在但调用被拒绝（Promise reject）→ 同样自动降级
        await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); st.requestFullscreen = () => Promise.reject(new Error('denied')); st.webkitRequestFullscreen = undefined; document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); return true; })()`);
        await sleep(150);
        await ev(linPage.session, `(() => { const b = document.querySelector('.ctl-row button[aria-label="全屏"]'); if (b) b.click(); return !!b; })()`);
        await waitFor(linPage.session, `document.querySelector('.stage').classList.contains('fs-css') && !!document.querySelector('.stage .fs-chat')`, { timeout: 4000, label: '原生全屏被拒绝后降级为页面内全屏' });
        const rej = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); return { fsCss: st.classList.contains('fs-css'), fsChat: !!document.querySelector('.fs-chat'), playing: !document.querySelector('video.w-video').paused }; })()`);
        check('B24', 'Fullscreen API 存在但被拒绝（reject）时也自动降级为页面内全屏，绝不「点了没反应」', rej.fsCss === true && rej.fsChat === true && rej.playing === true, JSON.stringify(rej));
        await ev(linPage.session, `(() => { const b = document.querySelector('.ctl-row button[aria-label="退出全屏"]'); if (b) b.click(); return !!b; })()`);
        await waitFor(linPage.session, `!document.querySelector('.stage').classList.contains('fs-css') && !document.querySelector('.fs-chat')`, { timeout: 4000, label: '退出降级全屏' });
      } finally {
        await ev(linPage.session, `(() => {
          const st = document.querySelector('.stage');
          if (st) { try { delete st.requestFullscreen; } catch {} try { delete st.webkitRequestFullscreen; } catch {} }
          document.body.classList.remove('watch-css-fs');
          document.documentElement.style.overflow = '';
          document.body.style.overflow = '';
          document.body.style.overscrollBehavior = '';
          return true;
        })()`).catch(() => {});
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false }, linPage.session).catch(() => {});
        await sleep(450);
      }
    });

    /* ---------- B25 手动「旋转屏幕」按钮（竖屏点一下旋转 90° 铺满，再点转回；不自动旋转） ---------- */
    await group('B25', '手动「旋转屏幕」按钮（虚拟横屏视口）：竖屏（390×844，无元素全屏 API）点全屏保持竖屏不自动旋转；点旋转按钮后整个舞台按横屏视口重排（宽高对调铺满、fs-land 横屏布局、contain 完整显示不裁切、可拖进度条），再点转回竖屏；退出全屏/设备真横屏自动复位；旋转后布局与真实横屏一致；横屏视口不显示按钮', async () => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, linPage.session);
      await sleep(420);
      const needRestartR = await ev(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !v || v.ended || !(v.duration > 0) || v.duration - v.currentTime < 24; })()`);
      if (needRestartR) {
        const curSt = await serverState();
        await call(linCookie, 'POST', '/api/watch/control', { action: 'seek', position: 0 });
        if (!curSt?.playing) await call(linCookie, 'POST', '/api/watch/control', { action: 'play', position: 0 });
        await waitFor(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !!v && !v.paused && v.ended === false && v.currentTime < 12; })()`, { timeout: 9000, label: 'B25 前把测试片重置到开头（保证有足够播放时长）' });
        await sleep(300);
      }
      try {
        await ev(linPage.session, `(() => {
          try { localStorage.removeItem('rt_watch_rot_tip'); } catch {}
          const st = document.querySelector('.stage');
          try { st.requestFullscreen = undefined; } catch {}
          try { st.webkitRequestFullscreen = undefined; } catch {}
          document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
          return true;
        })()`);
        await sleep(140);
        const pre = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const r = st.getBoundingClientRect(); const v = document.querySelector('video.w-video'); const rb = document.querySelector('.ctl-row button[aria-label="旋转屏幕"]'); return { vw: innerWidth, vh: innerHeight, w: Math.round(r.width), h: Math.round(r.height), pos: getComputedStyle(st).position, cls: st.className, rot: st.dataset.rot, btn: !!rb, pressed: rb ? rb.getAttribute('aria-pressed') : null, svg: rb ? !!rb.querySelector('svg') : false, tr: getComputedStyle(st).transform }; })()`);
        check('B25', '竖屏页面内出现「旋转屏幕」按钮（带图标、未按下）；旋转前舞台为普通 16:9 页面布局', pre.vw === 390 && pre.vh === 844 && pre.btn === true && pre.pressed === 'false' && pre.svg === true && pre.rot === '0' && pre.pos === 'relative' && !String(pre.cls).includes('fs-rot') && pre.tr === 'none' && pre.w <= 390 && pre.h < 300, JSON.stringify(pre));

        // 点全屏：应保持竖屏全屏（不自动旋转）——验证本次自动旋转更新已回退
        await ev(linPage.session, `(() => { const b = document.querySelector('.ctl-row button[aria-label="全屏"]'); if (b) b.click(); return !!b; })()`);
        await waitFor(linPage.session, `(() => { const st = document.querySelector('.stage'); return st.classList.contains('fs-css') && !!document.querySelector('.fs-chat'); })()`, { timeout: 4000, label: '进入页面内全屏' });
        await sleep(900); // 留足时间确认不会自己转起来
        const up = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const r = st.getBoundingClientRect(); const v = document.querySelector('video.w-video'); const rb = document.querySelector('.ctl-row .rotbtn'); return { cls: st.className, rot: st.dataset.rot, l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), ow: st.offsetWidth, oh: st.offsetHeight, tr: getComputedStyle(st).transform, fit: getComputedStyle(v).objectFit, btn: rb ? rb.getAttribute('aria-label') : '', pressed: rb ? rb.getAttribute('aria-pressed') : null, bodyRot: document.body.classList.contains('watch-fs-rot') }; })()`);
        results.info.rotBtn = { up };
        check('B25', '竖屏点全屏后保持竖屏全屏、不自动旋转：舞台正放铺满 390×844（本地 390×844、transform none、视频 contain），旋转按钮仍在且显示「旋转屏幕」', String(up.cls).includes('fs-css') && !String(up.cls).includes('fs-rot') && !String(up.cls).includes('fs-land') && up.rot === '0' && up.l === 0 && up.t === 0 && up.w === 390 && up.h === 844 && up.ow === 390 && up.oh === 844 && up.tr === 'none' && up.fit === 'contain' && up.btn === '旋转屏幕' && up.pressed === 'false' && up.bodyRot === false, JSON.stringify(up));

        // 点旋转按钮 → 顺时针转 90° 铺满整屏
        await ev(linPage.session, `(() => { document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); return true; })()`);
        await sleep(280);
        await ev(linPage.session, `(() => { const b = document.querySelector('.ctl-row .rotbtn'); if (b) b.click(); return !!b; })()`);
        await waitFor(linPage.session, `(() => { const st = document.querySelector('.stage'); return st.classList.contains('fs-rot') && st.dataset.rot === '1'; })()`, { timeout: 3000, label: '点旋转按钮进入旋转全屏' });
        await sleep(300);
        const g = await ev(linPage.session, `(() => {
          const st = document.querySelector('.stage');
          const r = st.getBoundingClientRect(); const cs = getComputedStyle(st);
          const v = document.querySelector('video.w-video'); const vr = v.getBoundingClientRect(); const vs = getComputedStyle(v);
          const b = document.querySelector('.bar'); const br = b.getBoundingClientRect();
          const c = document.querySelector('.p-ctl'); const cr = c.getBoundingClientRect();
          const f = document.querySelector('.fs-chat'); const fr = f ? f.getBoundingClientRect() : null;
          const sn = document.getElementById('snack');
          const rb = document.querySelector('.ctl-row .rotbtn');
          return {
            cls: st.className, tr: cs.transform, ow: st.offsetWidth, oh: st.offsetHeight,
            l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
            vw: innerWidth, vh: innerHeight, bodyRot: document.body.classList.contains('watch-fs-rot'),
            htmlOv: document.documentElement.style.overflow, playing: !v.paused,
            fit: vs.objectFit, vnat: [v.videoWidth, v.videoHeight],
            vl: Math.round(vr.left), vt: Math.round(vr.top), vW: Math.round(vr.width), vH: Math.round(vr.height),
            bar: { ow: b.offsetWidth, oh: b.offsetHeight, w: Math.round(br.width), h: Math.round(br.height), l: Math.round(br.left), t: Math.round(br.top) },
            ctl: { ow: c.offsetWidth, oh: c.offsetHeight, w: Math.round(cr.width), h: Math.round(cr.height), l: Math.round(cr.left), r: Math.round(cr.right), t: Math.round(cr.top), b: Math.round(cr.bottom) },
            chat: f ? { ow: f.offsetWidth, oh: f.offsetHeight, w: Math.round(fr.width), h: Math.round(fr.height) } : null,
            btn: rb ? rb.getAttribute('aria-label') : '', pressed: rb ? rb.getAttribute('aria-pressed') : null,
            snackOn: !!sn && sn.classList.contains('on'), snackTxt: sn ? sn.innerText : '', snackTr: sn ? getComputedStyle(sn).transform : '',
          };
        })()`);
        results.info.rotBtn.enter = g;
        const is90 = (tr) => { const m = String(tr).match(/matrix\(([^)]+)\)/); if (!m) return false; const [a, b] = m[1].split(',').map(Number); return Math.abs(a) < 0.01 && Math.abs(b - 1) < 0.01; };
        check('B25', '点旋转按钮后顺时针旋转 90° 铺满整屏：视觉矩形恰为 0,0,390,844，元素本地尺寸 844×390（宽高对调）、transform 为 90° 旋转，按钮变为「转回竖屏方向」已按下', String(g.cls).includes('fs-rot') && is90(g.tr) && g.ow === 844 && g.oh === 390 && g.l === 0 && g.t === 0 && g.w === 390 && g.h === 844 && g.vw === 390 && g.vh === 844 && g.bodyRot === true && g.htmlOv === 'hidden' && g.playing === true && g.btn === '转回竖屏方向' && g.pressed === 'true', JSON.stringify(g));
        check('B25', '旋转后按横屏视口完整重排（fs-land）：舞台启用横屏布局，视频 object-fit: contain 完整显示不裁切（与系统横屏一致），首次旋转提示可见且转 90° 贴合横屏方向', String(g.cls).includes('fs-land') && g.fit === 'contain' && g.vnat[0] > g.vnat[1] && g.vl === 0 && g.vt === 0 && g.vW === 390 && g.vH === 844 && g.snackOn === true && /已旋转为横屏全屏/.test(g.snackTxt) && is90(g.snackTr), JSON.stringify({ cls: g.cls, fit: g.fit, vl: g.vl, vt: g.vt, vW: g.vW, vH: g.vH, snackOn: g.snackOn, snackTxt: g.snackTxt, snackTr: g.snackTr }));
        check('B25', '旋转后按横屏紧凑布局（与系统横屏同一套规则）：进度条视觉上竖向（本地宽约 820）、控制栏贴横屏底部通长 844 高 ≤120、全屏弹幕框 240×34 保留', g.bar.ow >= 760 && g.bar.oh <= 22 && g.bar.w <= 24 && Math.abs(g.bar.h - g.bar.ow) <= 3 && g.ctl.ow === 844 && g.ctl.l === 0 && g.ctl.t === 0 && g.ctl.b === 844 && g.ctl.oh <= 120 && g.chat && g.chat.ow === 240 && g.chat.w <= 40 && g.chat.h === 240, JSON.stringify({ bar: g.bar, ctl: g.ctl, chat: g.chat }));
        await shot(linPage.session, 'qa-14-rotate-btn-fs.png');

        // 旋转状态下拖进度条：真实鼠标输入在视觉竖向进度条 60% 处拖动（验证按旋转后的坐标轴换算）
        await ev(linPage.session, `(() => { document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); return true; })()`);
        await sleep(320);
        const br = await ev(linPage.session, `(() => { const b = document.querySelector('.bar'); const r = b.getBoundingClientRect(); const v = document.querySelector('video.w-video'); return { l: r.left, t: r.top, w: r.width, h: r.height, dur: v.duration, ct: v.currentTime, idle: document.querySelector('.stage').classList.contains('fs-idle') }; })()`);
        const bx = Math.round(br.l + br.w / 2);
        const y25 = Math.round(br.t + br.h * 0.25);
        const y60 = Math.round(br.t + br.h * 0.6);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: bx, y: y25 }, linPage.session);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: bx, y: y25, button: 'left', buttons: 1, clickCount: 1 }, linPage.session);
        for (const k of [0.3, 0.38, 0.46, 0.54, 0.6]) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: bx, y: Math.round(br.t + br.h * k), button: 'left', buttons: 1 }, linPage.session);
          await sleep(40);
        }
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: bx, y: y60, button: 'left', buttons: 0, clickCount: 1 }, linPage.session);
        await sleep(700);
        const stAfterDrag = await serverState();
        const target = br.dur * 0.6;
        results.info.rotBtn.drag = { dur: br.dur, before: br.ct, target, pos: stAfterDrag?.position, idle: br.idle, barW: br.w };
        check('B25', '旋转后拖进度条方向正确：在视觉竖向进度条 60% 处拖动 → 两端同步跳到全片约 60%（±3.5s）；拖动前控制栏被唤醒', br.idle === false && Math.abs(stAfterDrag.position - target) <= 3.5, `dur=${br.dur?.toFixed?.(1)} target=${target.toFixed(1)} pos=${stAfterDrag?.position?.toFixed?.(1)} idle=${br.idle}`);

        // 再点一次旋转按钮 → 转回竖屏（仍在全屏）
        await ev(linPage.session, `(() => { document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); return true; })()`);
        await sleep(300);
        await ev(linPage.session, `(() => { const b = document.querySelector('.ctl-row .rotbtn'); if (b) b.click(); return !!b; })()`);
        await waitFor(linPage.session, `(() => { const st = document.querySelector('.stage'); return st.classList.contains('fs-css') && !st.classList.contains('fs-rot') && st.dataset.rot === '0'; })()`, { timeout: 3000, label: '再点旋转按钮转回竖屏' });
        await sleep(300);
        const backUp = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const r = st.getBoundingClientRect(); const v = document.querySelector('video.w-video'); const rb = document.querySelector('.ctl-row .rotbtn'); return { cls: st.className, rot: st.dataset.rot, l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), ow: st.offsetWidth, oh: st.offsetHeight, tr: getComputedStyle(st).transform, fit: getComputedStyle(v).objectFit, bodyRot: document.body.classList.contains('watch-fs-rot'), btn: rb ? rb.getAttribute('aria-label') : '', pressed: rb ? rb.getAttribute('aria-pressed') : null }; })()`);
        results.info.rotBtn.backUpright = backUp;
        check('B25', '再点旋转按钮转回竖屏：留在全屏但取消旋转（舞台正放 390×844、transform none、视频恢复 contain、轻提示方向复位、按钮恢复「旋转屏幕」）', String(backUp.cls).includes('fs-css') && !String(backUp.cls).includes('fs-rot') && backUp.rot === '0' && backUp.l === 0 && backUp.t === 0 && backUp.w === 390 && backUp.h === 844 && backUp.ow === 390 && backUp.oh === 844 && backUp.tr === 'none' && backUp.fit === 'contain' && backUp.bodyRot === false && backUp.btn === '旋转屏幕' && backUp.pressed === 'false', JSON.stringify(backUp));

        // 旋转中退出全屏 → 恢复普通竖屏页面
        await ev(linPage.session, `(() => { document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); return true; })()`);
        await sleep(280);
        await ev(linPage.session, `(() => { const b = document.querySelector('.ctl-row .rotbtn'); if (b) b.click(); return !!b; })()`);
        await waitFor(linPage.session, `document.querySelector('.stage').classList.contains('fs-rot')`, { timeout: 3000, label: '再次旋转全屏' });
        await sleep(260);
        await ev(linPage.session, `(() => { const b = document.querySelector('.ctl-row button[aria-label="退出全屏"]'); if (b) b.click(); return !!b; })()`);
        await waitFor(linPage.session, `(() => { const st = document.querySelector('.stage'); return !st.classList.contains('fs-css') && !st.classList.contains('fs-rot') && st.dataset.rot === '0'; })()`, { timeout: 4000, label: '旋转态下退出全屏' });
        await sleep(340);
        const ex = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const r = st.getBoundingClientRect(); const cs = getComputedStyle(st); const v = document.querySelector('video.w-video'); return { cls: st.className, tr: cs.transform, pos: cs.position, l: Math.round(r.left), w: Math.round(r.width), h: Math.round(r.height), ratio: +(r.width / r.height).toFixed(3), bodyRot: document.body.classList.contains('watch-fs-rot'), htmlOv: document.documentElement.style.overflow, fsChat: !!document.querySelector('.fs-chat'), playing: !v.paused }; })()`);
        results.info.rotBtn.exit = ex;
        check('B25', '旋转态下退出全屏：旋转与全屏样式全部移除、恢复竖屏页面 16:9 布局（transform none）、轻提示复位、滚动恢复、视频继续播放', !String(ex.cls).includes('fs-rot') && !String(ex.cls).includes('fs-css') && ex.tr === 'none' && ex.pos === 'relative' && ex.w > 300 && ex.w <= 390 && Math.abs(ex.ratio - 16 / 9) < 0.04 && ex.bodyRot === false && ex.htmlOv === '' && ex.fsChat === false && ex.playing === true, JSON.stringify(ex));

        // 不在全屏时直接点旋转按钮：一步进入旋转全屏
        await ev(linPage.session, `(() => { document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); return true; })()`);
        await sleep(220);
        await ev(linPage.session, `(() => { const b = document.querySelector('.ctl-row .rotbtn'); if (b) b.click(); return !!b; })()`);
        await waitFor(linPage.session, `(() => { const st = document.querySelector('.stage'); const r = st.getBoundingClientRect(); return st.classList.contains('fs-css') && st.classList.contains('fs-rot') && Math.round(r.width) === 390 && Math.round(r.height) === 844; })()`, { timeout: 4000, label: '页面内直接点旋转按钮进入旋转全屏' });
        await sleep(320);
        const direct = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const r = st.getBoundingClientRect(); const v = document.querySelector('video.w-video'); return { fsCss: st.classList.contains('fs-css'), fsRot: st.classList.contains('fs-rot'), w: Math.round(r.width), h: Math.round(r.height), fit: getComputedStyle(v).objectFit, playing: !v.paused }; })()`);
        results.info.rotBtn.direct = direct;
        check('B25', '不在全屏时直接点「旋转屏幕」：自动进入全屏并旋转铺满整屏（390×844、视频 contain 完整显示、继续播放）', direct.fsCss === true && direct.fsRot === true && direct.w === 390 && direct.h === 844 && direct.fit === 'contain' && direct.playing === true, JSON.stringify(direct));
        await shot(linPage.session, 'qa-15-rotate-btn-direct.png');

        // 设备真的变成横屏（用户开了系统自动旋转并横过手机）→ 自动取消 CSS 旋转，由真实横屏接管
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 2, mobile: true }, linPage.session);
        await waitFor(linPage.session, `(() => { const st = document.querySelector('.stage'); const r = st.getBoundingClientRect(); return st.classList.contains('fs-css') && !st.classList.contains('fs-rot') && Math.round(r.width) === 844 && Math.round(r.height) === 390; })()`, { timeout: 4000, label: '视口变横屏后自动取消旋转' });
        await sleep(300);
        const land = await ev(linPage.session, `(() => { const st = document.querySelector('.stage'); const r = st.getBoundingClientRect(); const cs = getComputedStyle(st); const v = document.querySelector('video.w-video'); const b = document.querySelector('.bar'); const c = document.querySelector('.p-ctl'); const f = document.querySelector('.fs-chat'); return { rot: st.classList.contains('fs-rot'), fsLand: st.classList.contains('fs-land'), fsCss: st.classList.contains('fs-css'), tr: cs.transform, l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), fit: getComputedStyle(v).objectFit, barW: Math.round(b.getBoundingClientRect().width), barH: Math.round(b.getBoundingClientRect().height), ctlH: Math.round(c.getBoundingClientRect().height), chatW: f ? Math.round(f.getBoundingClientRect().width) : 0, bodyRot: document.body.classList.contains('watch-fs-rot'), rotBtn: !!document.querySelector('.ctl-row .rotbtn'), playing: !v.paused }; })()`);
        results.info.rotBtn.landscape = land;
        check('B25', '设备真实变为横屏（844×390）时自动取消旋转：舞台回归 844×390 正放铺满、启用 fs-land 横屏布局、视频 contain、进度条恢复横向、轻提示方向复位、继续播放；横屏视口下旋转按钮隐藏', land.rot === false && land.fsLand === true && land.fsCss === true && land.tr === 'none' && land.l === 0 && land.t === 0 && land.w === 844 && land.h === 390 && land.fit === 'contain' && land.barW > land.barH * 10 && land.bodyRot === false && land.rotBtn === false && land.playing === true, JSON.stringify(land));
        check('B25', '旋转后的虚拟横屏布局与真实横屏完全一致：同一套 fs-land 规则，控制栏高度与弹幕框宽度逐像素相同，画面均为 contain 完整显示', String(g.cls).includes('fs-land') && land.fsLand === true && land.ctlH === g.ctl.oh && land.chatW === g.chat.ow && land.ctlH <= 115 && land.fit === 'contain' && g.fit === 'contain', JSON.stringify({ realCtlH: land.ctlH, rotCtlH: g.ctl.oh, realChatW: land.chatW, rotChatW: g.chat.ow }));

        // 收尾：退出全屏
        await ev(linPage.session, `(() => { document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true })); return true; })()`);
        await sleep(280);
        await ev(linPage.session, `(() => { const b = document.querySelector('.ctl-row button[aria-label="退出全屏"]'); if (b) b.click(); return !!b; })()`);
        await waitFor(linPage.session, `(() => { const st = document.querySelector('.stage'); return !st.classList.contains('fs-css') && !st.classList.contains('fs-rot'); })()`, { timeout: 4000, label: '收尾退出全屏' });
      } finally {
        await ev(linPage.session, `(() => {
          const st = document.querySelector('.stage');
          if (st) { try { delete st.requestFullscreen; } catch {} try { delete st.webkitRequestFullscreen; } catch {} }
          const ex = document.querySelector('.ctl-row button[aria-label="退出全屏"]');
          if (ex) ex.click();
          document.body.classList.remove('watch-fs-rot');
          return true;
        })()`).catch(() => {});
        await sleep(320);
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false }, linPage.session).catch(() => {});
        await sleep(460);
      }
    });

    /* ---------- B26 登录态保持（真实登录页 + cookie 持久化 / 记住用户名） ---------- */
    await group('B26', '登录页「保持登录」：默认勾选→30 天持久 cookie；取消→会话 cookie；刷新不掉线；记住用户名与勾选项；过期后登录页给出提示', async () => {
      const auth = await newPage('auth', { width: 390, height: 844, mobile: true });
      await cdp.send('Page.navigate', { url: `${BASE}/` }, auth.session);
      await waitFor(auth.session, `document.querySelector('.auth-page form.auth-card')`, { timeout: 12000, label: '登录页加载' });
      const ui0 = await ev(auth.session, `(() => { const cb = document.querySelector('.auth-remember input[type=checkbox]'); const u = document.querySelector('.auth-card input[name=username]'); const p = document.querySelector('.auth-card input[name=password]'); const f = document.querySelector('.auth-card'); return { cb: !!cb, checked: cb?.checked, label: (document.querySelector('.auth-remember') || {}).innerText || '', uname: u?.getAttribute('autocomplete'), pwd: p?.getAttribute('autocomplete'), names: !!u && !!p, formOk: f?.tagName === 'FORM' && f?.getAttribute('method') === 'post', note: (document.querySelector('.auth-note') || {}).innerText || '', overflow: document.documentElement.scrollWidth <= window.innerWidth + 1, focused: document.activeElement === u }; })()`);
      check('B26', '登录页新增「保持登录」勾选框（默认勾选）并说明 30 天免登录；账号/密码框有 name 与标准 autocomplete（便于密码管理器保存与自动填充）', ui0.cb && ui0.checked === true && /保持登录/.test(ui0.label) && /30 天/.test(ui0.label) && ui0.uname === 'username' && ui0.pwd === 'current-password' && ui0.names && ui0.formOk, JSON.stringify(ui0));
      check('B26', '登录页提示密码由密码管理器保存；390px 竖屏无横向溢出；无历史记录时自动聚焦用户名输入框', /密码管理器/.test(ui0.note) && ui0.overflow && ui0.focused === true, JSON.stringify({ note: ui0.note.slice(-44), overflow: ui0.overflow, focused: ui0.focused }));
      await shot(auth.session, 'qa-16-login-remember.png');

      // 准备一个可登录且已加入书房的账号（走公开注册接口 + 直接把新账号加入演示书房 r-a）
      await fetch(`${BASE}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'authui', password: '123456', displayName: '界面登录' }) });
      {
        const db = openDb();
        try {
          const u = db.prepare('SELECT id FROM users WHERE username = ?').get('authui');
          if (u) db.prepare('INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at) VALUES (?,?,?)').run('r-a', u.id, nowMs());
        } finally {
          db.close();
        }
      }

      const cookiesOf = async () => (await cdp.send('Storage.getCookies', { browserContextId: auth.browserContextId })).cookies.filter((c) => c.name === 'rt_sid');
      const submitLogin = async (user, pass) => {
        await setInput(auth.session, '.auth-card input[name=username]', user);
        await setInput(auth.session, '.auth-card input[name=password]', pass);
        await ev(auth.session, `document.querySelector('.auth-card .btn-primary').click()`);
        await waitFor(auth.session, `!document.querySelector('.auth-page') && !document.querySelector('.boot') && !!document.querySelector('.tabbar')`, { timeout: 15000, label: '登录成功进入首页' });
      };

      // 取消「保持登录」→ 浏览器会话 cookie
      await ev(auth.session, `document.querySelector('.auth-remember input[type=checkbox]').click()`);
      const offHint = await ev(auth.session, `document.querySelector('.auth-remember').innerText`);
      await submitLogin('authui', '123456');
      const c1 = await cookiesOf();
      const ls1 = await ev(auth.session, `({ user: localStorage.getItem('rt_last_user'), rem: localStorage.getItem('rt_remember'), dump: JSON.stringify(Object.assign({}, localStorage)) })`);
      check('B26', '取消「保持登录」后提示变为「仅本次有效」；登录成功得到会话 cookie（无过期时间、HttpOnly），本地只记用户名与勾选状态，不存密码', /仅本次有效/.test(offHint) && c1.length === 1 && c1[0].session === true && c1[0].httpOnly === true && ls1.user === 'authui' && ls1.rem === '0' && !ls1.dump.includes('123456'), JSON.stringify({ offHint, cookie: c1.map((c) => ({ session: c.session, httpOnly: c.httpOnly })), ls: { user: ls1.user, rem: ls1.rem } }));

      // 刷新仍在登录态（会话 cookie 在本次浏览器会话内有效）
      await cdp.send('Page.reload', {}, auth.session);
      await waitFor(auth.session, `!!document.querySelector('.tabbar') && !document.querySelector('.auth-page')`, { timeout: 15000, label: '刷新后仍登录' });
      check('B26', '刷新页面仍保持登录（不会一刷新就掉线）', true, 'tabbar 已渲染且无登录页');

      // 退出登录 → 回到登录页：用户名回填、密码为空且自动聚焦、「保持登录」沿用取消状态、cookie 已清
      await clickByText(auth.session, '.tabbar .tab-btn', '我的');
      await waitFor(auth.session, `!!document.querySelector('.me-logout-btn')`, { timeout: 8000, label: '我的页' });
      await clickSel(auth.session, '.me-logout-btn');
      await waitFor(auth.session, `!!document.querySelector('.auth-page form.auth-card')`, { timeout: 10000, label: '回到登录页' });
      await sleep(300);
      const back = await ev(auth.session, `(() => { const cb = document.querySelector('.auth-remember input[type=checkbox]'); const u = document.querySelector('.auth-card input[name=username]'); const p = document.querySelector('.auth-card input[name=password]'); return { checked: cb?.checked, user: u?.value, pass: p?.value, focusPwd: document.activeElement === p, cookie: document.cookie }; })()`);
      check('B26', '退出登录后：用户名自动回填为上次账号、密码框为空且自动聚焦、「保持登录」沿用上次取消状态，cookie 已清除', back.checked === false && back.user === 'authui' && back.pass === '' && back.focusPwd === true && !/rt_sid=/.test(back.cookie), JSON.stringify(back));

      // 勾选「保持登录」重新登录 → 30 天持久 cookie
      await ev(auth.session, `document.querySelector('.auth-remember input[type=checkbox]').click()`);
      await setInput(auth.session, '.auth-card input[name=password]', '123456');
      await ev(auth.session, `document.querySelector('.auth-card .btn-primary').click()`);
      await waitFor(auth.session, `!document.querySelector('.auth-page') && !document.querySelector('.boot') && !!document.querySelector('.tabbar')`, { timeout: 15000, label: '勾选保持登录后进入首页' });
      const c2 = await cookiesOf();
      const ls2 = await ev(auth.session, `localStorage.getItem('rt_remember')`);
      const days2 = c2[0] ? (c2[0].expires * 1000 - Date.now()) / 86400000 : 0;
      check('B26', '勾选「保持登录」重新登录：rt_sid 变为持久 cookie（session=false、约 30 天过期、HttpOnly + SameSite=Lax），并记住勾选状态', c2.length === 1 && c2[0].session === false && days2 > 29.5 && days2 <= 30.1 && c2[0].httpOnly === true && c2[0].sameSite === 'Lax' && ls2 === '1', JSON.stringify({ cookie: c2.map((c) => ({ session: c.session, days: +((c.expires * 1000 - Date.now()) / 86400000).toFixed(2), sameSite: c.sameSite, httpOnly: c.httpOnly })), ls2 }));

      // 携带失效登录态打开网站：登录页给出「登录已过期」提示
      const expiredPage = await newPage('auth-expired', { width: 390, height: 844, mobile: true });
      await cdp.send('Page.navigate', { url: `${BASE}/` }, expiredPage.session);
      await waitFor(expiredPage.session, `!!document.querySelector('.auth-page')`, { timeout: 12000, label: '新会话打开登录页' });
      await cdp.send('Network.setCookie', { name: 'rt_sid', value: 'expired-token-for-ui', url: BASE + '/', path: '/' }, expiredPage.session).catch(() => {});
      await cdp.send('Page.reload', {}, expiredPage.session);
      await waitFor(expiredPage.session, `!document.querySelector('.boot') && !!document.querySelector('.auth-page')`, { timeout: 12000, label: '过期后回到登录页' });
      await sleep(500);
      const notice = await ev(expiredPage.session, `({ notice: (document.querySelector('.auth-notice') || {}).innerText || '', hasAuth: !!document.querySelector('.auth-page') })`);
      check('B26', '携带失效登录态打开网站：自动回到登录页并提示「登录状态已过期，请重新登录」', /登录状态已过期/.test(notice.notice) && notice.hasAuth === true, JSON.stringify(notice));
    });

    /* ---------- B17 返回书房与外层 UI / 页面健康度 ---------- */
    await group('B17', '返回书房：外层 UI 正常、全程无页面异常与非预期网络失败', async () => {
      await clickSel(linPage.session, '.backbtn');
      await waitFor(linPage.session, `location.hash === '#/' && !document.querySelector('.watch-view') && document.querySelector('.fun-foot')`, { timeout: 8000, label: '返回娱乐天地' });
      const back = await ev(linPage.session, `({ hash: location.hash, sign: (document.querySelector('.fun-sign') || {}).innerText || '', hasFoot: !!document.querySelector('.fun-foot') })`);
      check('B17', '返回娱乐天地成功，底部「西窗烛」仍在', back.hash === '#/' && back.sign === '西窗烛' && back.hasFoot, JSON.stringify(back));
      await shot(linPage.session, 'qa-05-final.png');
      results.info.pageErrors = results.pageErrors.slice();
      results.info.expectedNet404 = results.expectedNet404.slice();
      check('B17', '全程无未捕获页面异常 / console.error', results.pageErrors.length === 0, results.pageErrors.slice(0, 3).join(' || '));
      check('B17', '全程无非预期网络失败（失效重试线 404 为预期，已单列）', results.netFails.length === 0 && results.expectedNet404.length >= 1, `netFails=${JSON.stringify(results.netFails.slice(0, 3))} expected404=${results.expectedNet404.length}`);
    });

    /* ---------- A10 官方线路需登录（401）：自动顺延直链，全部不可用才报错 ---------- */
    await group('A10', '官方线路需登录（401 playback_user_session_required）时自动顺延到第三方直链，全部不可用才报错并说明原因', async () => {
      // 先在浏览器里离开观看页，避免 A10 通过接口切换房间状态时，仍停留在观看页的陈默端去加载测试替身的假 m3u8 域名
      await clickSel(chenPage.session, '.backbtn').catch(() => {});
      await waitFor(chenPage.session, `location.hash === '#/' && !document.querySelector('.watch-view')`, { timeout: 6000, label: '陈默返回娱乐天地' }).catch(() => {});
      mock.state.anonSessions.clear();
      mock.state.anonymousDown = true;
      mock.state.officialLoginRequired = true;
      const rlCalls = () => mock.state.calls.filter((c) => c.startsWith('resolve-line:')).length;
      try {
        // 1) 默认推荐线是官方线（official:main），resolve-line 返回 401 → 自动顺延到第一条第三方 m3u8 直链
        const r0 = rlCalls();
        const st1 = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-login', episode: 1, episodeToken: 'tok-w-login-1' });
        const s1 = st1.json?.state;
        results.info.officialFallback = { start: s1 && { line: s1.lineKey, kind: s1.lineKind, label: s1.lineLabel, url: String(s1.url || '').slice(0, 90) } };
        check('A10', '官方线 401 时默认起播自动顺延到第三方 m3u8 直链（不再 502）', st1.status === 200 && s1?.workId === 'w-login' && s1?.playing === true && s1?.episodeToken === 'tok-w-login-1' && s1?.lineKind === 'm3u8' && /\.m3u8/.test(String(s1?.url || '')) && s1?.lineKey === 'altlogin:m3u8' && s1?.lineLabel === '备用线路 甲' && rlCalls() - r0 >= 1, `status=${st1.status} line=${s1?.lineKey}/${s1?.lineKind} label=${s1?.lineLabel} 官方尝试=${rlCalls() - r0} err=${st1.json?.error || ''}`);

        // 2) 用户明确选了官方线路 B（同样 401）→ 仍然自动回退到直链可播，而不是直接报错
        const st2 = await call(linCookie, 'POST', '/api/watch/control', { action: 'line', lineKey: 'official-login:backup', position: 0 });
        const s2 = st2.json?.state;
        check('A10', '明确选官方线路 B 遇 401 时自动回退到直链，状态不是官方线路且可播', st2.status === 200 && s2?.playing === true && s2?.lineKind === 'm3u8' && s2?.lineKey === 'altlogin:m3u8' && s2?.lineLabel === '备用线路 甲' && s2?.lineKey !== 'official-login:backup', `status=${st2.status} line=${s2?.lineKey}/${s2?.lineKind} label=${s2?.lineLabel} err=${st2.json?.error || ''}`);

        // 3) 切集时指定官方线路：顺延直链，集切换成功
        const st3 = await call(linCookie, 'POST', '/api/watch/control', { action: 'episode', episode: 2, episodeToken: 'tok-w-login-2', lineKey: 'official-login:main' });
        const s3 = st3.json?.state;
        check('A10', '切集并指定官方线路遇 401：集切换成功且落在直链上', st3.status === 200 && s3?.episode === 2 && s3?.episodeToken === 'tok-w-login-2' && s3?.episodeTitle === '第2集' && s3?.lineKind === 'm3u8' && /\.m3u8/.test(String(s3?.url || '')) && s3?.lineKey === 'altlogin:m3u8' && s3?.playing === true, `status=${st3.status} ep=${s3?.episode} tok=${s3?.episodeToken} line=${s3?.lineKey}/${s3?.lineKind}`);

        // 4) 用户明确选了直链：原样返回所选线路，不被其它线路覆盖
        const st4 = await call(linCookie, 'POST', '/api/watch/control', { action: 'line', lineKey: 'altlogin:m3u8', position: 0 });
        const s4 = st4.json?.state;
        check('A10', '明确选择第三方直链时原样使用所选线路（altlogin:m3u8 / 备用线路 甲）', st4.status === 200 && s4?.lineKey === 'altlogin:m3u8' && s4?.lineLabel === '备用线路 甲' && s4?.lineKind === 'm3u8', `status=${st4.status} line=${s4?.lineKey} label=${s4?.lineLabel}`);

        // 4.5) 线路列表接口能识别本集官方线路要求登录片源站（供前端「需登录」角标与慢线建议避开官方线）
        const rlA = await call(linCookie, 'GET', '/api/watch/lines?token=tok-w-login-1&auth=1');
        const rlA2 = await call(linCookie, 'GET', '/api/watch/lines?token=tok-w-login-1');
        check('A10', '线路列表标明本集官方线路需登录片源站（officialAuth=login_required），官方线仍保留在列表中，不带 auth 也返回已缓存判定', rlA.status === 200 && rlA.json?.officialAuth === 'login_required' && rlA2.json?.officialAuth === 'login_required' && (rlA.json?.lines || []).filter((l) => l.official).length >= 2, `status=${rlA.status} officialAuth=${rlA.json?.officialAuth} cached=${rlA2.json?.officialAuth} official=${(rlA.json?.lines || []).filter((l) => l.official).length}`);

        // 5) 只有官方线的作品：全部线路都 401 → 502，文案写明「要求登录」且给出换备用线路的建议，不污染当前状态
        const st5 = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-offonly', episode: 1, episodeToken: 'tok-w-offonly-1' });
        const after5 = await serverState();
        const msg5 = String(st5.json?.error || '');
        results.info.officialAllBlocked = { status: st5.status, error: msg5 };
        check('A10', '纯官方线作品全部 401 → 502 且文案说明「要求登录」并建议换备用线路，当前状态不被污染', st5.status === 502 && /登录/.test(msg5) && /备用线路/.test(msg5) && after5?.workId === 'w-login' && after5?.episodeToken === 'tok-w-login-2', `status=${st5.status} error=${msg5} stateWork=${after5?.workId}`);

        // 6) 已确认官方线受限后，默认起播直接走直链，不再反复请求官方 resolve-line
        const before6 = rlCalls();
        const st6 = await call(linCookie, 'POST', '/api/watch/control', { action: 'start', workId: 'w-login', episode: 3, episodeToken: 'tok-w-login-3' });
        const s6 = st6.json?.state;
        check('A10', '记住官方线受限后，再次默认起播直接落到直链（不再空等官方 401）', st6.status === 200 && s6?.lineKey === 'altlogin:m3u8' && s6?.lineKind === 'm3u8' && rlCalls() === before6, `status=${st6.status} line=${s6?.lineKey} 新增官方尝试=${rlCalls() - before6}`);
      } finally {
        mock.state.officialLoginRequired = false;
        mock.state.anonymousDown = false;
      }
    });
  } finally {
    try {
      if (cdp?.ws) cdp.ws.close();
    } catch {}
    try {
      edge.kill();
    } catch {}
    await sleep(300);
  }
}


/* ============================== 汇总 ============================== */
await stopServer();
await mock.close();
results.finishedAt = new Date().toISOString();
results.summary = {
  total: results.checks.length,
  passed: results.checks.filter((c) => c.ok).length,
  failed: results.checks.filter((c) => !c.ok).length,
  groups: results.groups.length,
};
fs.writeFileSync(path.join(SHOTS, '..', 'watch-qa-results.json'), JSON.stringify(results, null, 2));
console.log('\n========== 汇总 ==========');
console.log(`检查项 ${results.summary.total} 个：通过 ${results.summary.passed}，失败 ${results.summary.failed}，分组 ${results.summary.groups}`);
if (results.pageErrors.length) console.log(`页面错误 ${results.pageErrors.length} 条:`), results.pageErrors.slice(0, 10).forEach((x) => console.log('   ', x));
if (results.netFails.length) console.log(`非预期网络失败 ${results.netFails.length} 条:`), results.netFails.slice(0, 10).forEach((x) => console.log('   ', x));
if (failures.length) {
  console.log('\n失败清单:');
  failures.forEach((f) => console.log('  ❌', f));
}
if (!results.summary.total) process.exitCode = 1;
process.exitCode = failures.length || results.pageErrors.length || results.netFails.length ? 1 : 0;
