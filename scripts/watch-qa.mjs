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
  cdp.handlers.push((msg) => {
    const who = pageName.get(msg.sessionId) || msg.sessionId || 'browser';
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
      if (/missing-retry\.mp4/.test(r.url)) {
        results.expectedNet404.push(`[${who}] ${r.status} ${r.url.slice(0, 120)}`);
        return;
      }
      results.netFails.push(`[${who}] ${r.status} ${r.url.slice(0, 140)}`);
    } else if (msg.method === 'Network.loadingFailed') {
      if (offlinePhase || msg.params.canceled) return;
      const t = msg.params.type;
      if (t === 'XHR' || t === 'Fetch') results.netFails.push(`[${who}] FAILED(${msg.params.errorText}) ${t}`);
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
      const tClick = nowMs();
      await clickSel(linPage.session, '#expand .ex-act .btn-primary');
      let first = null;
      let sawErr = false;
      while (nowMs() - tClick < 22000) {
        const [lv, cv] = await Promise.all([vid(linPage.session), vid(chenPage.session)]);
        if (lv?.err || cv?.err) sawErr = true;
        if (!first && lv && lv.readyState >= 2 && !lv.paused && lv.ct > 0.1) first = { ms: nowMs() - tClick, ct: lv.ct, dur: lv.dur, src: lv.src };
        if (first && cv && cv.readyState >= 2 && !cv.paused && cv.ct > 0.1) break;
        await sleep(80);
      }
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
      const chip = await ev(linPage.session, `(() => { const c = document.querySelector('.syncchip'); return c ? { cls: c.className, text: c.innerText.trim() } : null; })()`);
      check('B02', '同步状态胶囊正常（ok / 同步中）', chip && String(chip.cls).split(/\s+/).includes('ok') && chip.text.includes('同步中'), JSON.stringify(chip));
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
    await group('B07', '小幅偏差（0.55s）：轻微变速自动收敛，无需跳帧', async () => {
      await ev(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); v.currentTime = Math.max(0.1, v.currentTime - 0.55); })()`);
      await sleep(140);
      const p1 = await pairInfo();
      const start = nowMs();
      let convergedAt = null;
      let anyPaused = false;
      const samples = [];
      while (nowMs() - start < 10000) {
        const p = await pairInfo();
        samples.push(p.diff);
        if (p.chen?.paused || p.lin?.paused) anyPaused = true;
        if (p.absDiff <= 0.22) {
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
      results.info.softDrift = { initialDiff: p1.diff, convergedAt, samples: samples.slice(-8), settledAt, finalDiff: pEnd.diff, finalRate: pEnd.chen.rate, linRate: pEnd.lin.rate };
      check('B07', '人为制造 0.55s 偏差成功（初始差 ∈ [0.35, 0.8]）', p1.diff >= 0.35 && p1.diff <= 0.8, `初始差=${p1.diff}s`);
      check('B07', '未触发跳转，通过变速在 10s 内收敛到 ≤ 0.22s（修复前会一直停在 0.55s）', convergedAt !== null && convergedAt <= 10000, `收敛耗时=${convergedAt}ms，采样差=${samples.slice(-6).join('/')}`);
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
      await sleep(2600);
      const p = await pairInfo();
      const skew = await ev(chenPage.session, `Math.round(Date.now() - window.__qaRealNow())`);
      const chatText = await ev(chenPage.session, `(document.querySelector('.msgs') || {}).innerText || ''`);
      results.info.clockSkew = { skew, diff: p.diff };
      check('B11', '陈默端时钟确实偏移约 45s', skew >= 40000 && skew <= 50000, `偏移=${skew}ms`);
      check('B11', '时钟偏差下端仍自动起播并保持同步（差 ≤ 0.8s）', p.state?.playing === true && !p.chen.paused && p.absDiff <= 0.8, `林=${p.lin.ct}s 陈=${p.chen.ct}s 差=${p.diff}s`);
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
      await waitFor(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); return v.ended; })()`, { timeout: 6000, label: '陈默同步到结尾' });
      await sleep(450);
      const stEnd = await serverState();
      const chipEnd = await ev(linPage.session, `(document.querySelector('.syncchip') || {}).innerText || ''`);
      const chenEnd = await ev(chenPage.session, `(document.querySelector('.syncchip') || {}).innerText || ''`);
      check('B16', '两端都自然播完（ended）并同步暂停在结尾，服务端 playing=false', stEnd?.playing === false && stEnd.position >= 45, `serverPos=${stEnd?.position} playing=${stEnd?.playing}`);
      check('B16', '两端显示「已播完 · 两端同步」', /已播完/.test(chipEnd) && /已播完/.test(chenEnd), `${chipEnd} | ${chenEnd}`);

      const t0 = nowMs();
      await clickSel(linPage.session, '.ctl-row .iconbtn'); // 重播
      await waitFor(linPage.session, `(() => { const v = document.querySelector('video.w-video'); return !v.ended && !v.paused && v.currentTime > 0.1 && v.currentTime < 8; })()`, { timeout: 6000, label: '林小溪重播' });
      await waitFor(chenPage.session, `(() => { const v = document.querySelector('video.w-video'); return !v.ended && !v.paused && v.currentTime > 0.1 && v.currentTime < 8; })()`, { timeout: 6000, label: '陈默同步重播' });
      await sleep(1600);
      const p = await pairInfo();
      check('B16', '点击播放触发重播：两端从片头重新起播并同步（差 ≤ 0.8s）', p.state?.playing === true && p.lin.ct < 10 && !p.lin.ended && !p.chen.ended && p.absDiff <= 0.8, `林=${p.lin.ct}s 陈=${p.chen.ct}s 差=${p.diff}s 耗时=${nowMs() - t0}ms`);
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
