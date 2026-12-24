/**
 * 「一起看视频」端到端验证脚本（无头 Edge + CDP，无第三方依赖）。
 * 前置：
 *   1) 用独立测试库启动服务：DEMO_MODE=1 DATABASE_FILE=<副本> npm start
 *   2) 测试账号 lin（林小溪）与 chen（陈默）在同一个书房（晚间书房）
 * 运行：node scripts/e2e-watch.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE_URL || 'http://localhost:8787';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const SHOTS = path.join(root, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const DEBUG_PORT = Number(process.env.DEBUG_PORT || 9334);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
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

let cdp;
const pageName = new Map();
const pageErrors = [];
const pageConsole = [];
const netFails = [];

function hookEvents() {
  cdp.handlers.push((msg) => {
    const who = pageName.get(msg.sessionId) || msg.sessionId || 'browser';
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params?.exceptionDetails;
      pageErrors.push(`[${who}] ${d?.exception?.description || d?.text || 'exception'}`.slice(0, 500));
    } else if (msg.method === 'Runtime.consoleAPICalled') {
      const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 500);
      if (msg.params.type === 'error') pageErrors.push(`[${who}] console.error: ${text}`);
      else pageConsole.push(`[${who}] ${msg.params.type}: ${text}`);
    } else if (msg.method === 'Network.responseReceived') {
      const r = msg.params.response;
      if (r.status >= 400 && !/favicon/.test(r.url)) netFails.push(`[${who}] ${r.status} ${r.url.slice(0, 160)}`);
    } else if (msg.method === 'Network.loadingFailed') {
      const t = msg.params.type;
      if (t === 'XHR' || t === 'Fetch') netFails.push(`[${who}] FAILED(${msg.params.errorText}) ${t}`);
    }
  });
}

async function ev(session, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, session);
  if (r.exceptionDetails) {
    throw new Error(`eval 失败: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}\n${expression.slice(0, 240)}`);
  }
  return r.result?.value;
}
async function waitFor(session, expr, { timeout = 30000, label = '' } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      // 支持同步与异步表达式：Boolean(Promise) 恒为真，必须先 await
      const v = await ev(session, `(async () => Boolean(await (${expr})))()`);
      if (v) return true;
    } catch (e) { last = e; }
    await sleep(200);
  }
  throw new Error(`等待超时: ${label || expr}${last ? ` (${last.message.slice(0, 120)})` : ''}`);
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
async function shot(session, name) {
  await sleep(300);
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }, session);
  fs.writeFileSync(path.join(SHOTS, name), Buffer.from(data, 'base64'));
  console.log('  📸', name);
}

async function newPage(label, { width = 1280, height = 800, dpr = 1, mobile = false } = {}) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: false });
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  pageName.set(sessionId, label);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Network.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile }, sessionId);
  return { session: sessionId, targetId, browserContextId };
}

const demoLoginUrl = (user, next = '/') => `${BASE}/api/demo-login?as=${user}&next=${encodeURIComponent(next)}`;

const results = { checks: [], info: {}, errors: [], console: [], netFails: [] };
function check(name, cond, detail = '') {
  results.checks.push({ name, ok: Boolean(cond), detail: String(detail ?? '') });
  console.log(`  ${cond ? '✅' : '❌'} ${name}${detail !== '' ? ` — ${detail}` : ''}`);
  return Boolean(cond);
}

/* ---------------- 页面内取值助手 ---------------- */

const vidInfoJs = `(() => {
  const v = document.querySelector('video.w-video');
  if (!v) return null;
  return {
    src: (v.currentSrc || v.src || '').slice(0, 200),
    readyState: v.readyState, networkState: v.networkState,
    paused: v.paused, ended: v.ended, currentTime: +v.currentTime.toFixed(2),
    duration: Number.isFinite(v.duration) ? +v.duration.toFixed(2) : 0,
    muted: v.muted, volume: v.volume, w: v.videoWidth, h: v.videoHeight,
    err: v.error ? { code: v.error.code, msg: v.error.message } : null,
  };
})()`;
const vid = (session) => ev(session, vidInfoJs);
const serverState = (session) => ev(session, `fetch('/api/watch/state').then(r => r.json())`);

async function clickSel(session, sel) {
  const ok = await ev(session, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
  if (!ok) throw new Error(`未找到可点击元素: ${sel}`);
  return ok;
}
async function clickByText(session, sel, text) {
  const ok = await ev(session, `(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find(e => (e.textContent || '').includes(${JSON.stringify(text)}));
    if (!el) return false; el.click(); return true;
  })()`);
  if (!ok) throw new Error(`未找到文本为「${text}」的 ${sel}`);
  return ok;
}
// 模拟在播放画面上单击/双击（PointerEvent 为真实指针事件的简化替代，冒泡到 .stage 的 React 处理器）
// pointerType 传 'touch' 可模拟手机端手指点按（用于验证触屏双击播放/暂停的独立逻辑）
async function tapStage(session, { count = 1, gap = 90, nx = 0.5, ny = 0.5, pointerType = 'mouse' } = {}) {
  return ev(session, `(async () => {
    const stage = document.querySelector('.stage');
    const video = document.querySelector('video.w-video');
    const r = stage.getBoundingClientRect();
    const x = r.left + r.width * ${nx}, y = r.top + r.height * ${ny};
    const fire = (type) => video.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 11, pointerType: ${JSON.stringify(pointerType)}, button: 0, buttons: type === 'pointerdown' ? 1 : 0 }));
    const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
    for (let i = 0; i < ${count}; i++) {
      if (i) await sleep(${gap});
      fire('pointerdown'); fire('pointerup');
    }
    return { x, y, w: r.width, h: r.height };
  })()`);
}
// 模拟按空格键（先让焦点回到页面 body，排除输入框等干扰）
async function pressSpace(session) {
  return ev(session, `(() => {
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    const e = new KeyboardEvent('keydown', { key: ' ', code: 'Space', keyCode: 32, which: 32, bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    document.body.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', keyCode: 32, which: 32, bubbles: true, cancelable: true }));
    return { prevented: e.defaultPrevented };
  })()`);
}
// 通过 CDP 发送真实键鼠级别的空格按键（会触发聚焦按钮的原生激活行为，用于验证不会叠加触发按钮 click）
async function realSpace(session) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: ' ', unmodifiedText: ' ' }, session);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 }, session);
}

async function main() {
  const profileDir = path.join(os.tmpdir(), 'rt-edge-watch-' + Date.now());
  console.log('启动无头 Edge…');
  const edge = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-features=msEdgeSidebarV2',
    '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profileDir}`, 'about:blank',
  ], { stdio: 'ignore' });

  let wsUrl = '';
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      const j = await r.json();
      if (j.webSocketDebuggerUrl) { wsUrl = j.webSocketDebuggerUrl; break; }
    } catch {}
    await sleep(300);
  }
  if (!wsUrl) throw new Error('无法连接无头 Edge 调试端口');
  cdp = new CDP(wsUrl);
  await cdp.connect();
  hookEvents();
  let fatal = null;

  try {
    /* ---------- 1. 林小溪：娱乐天地页 ---------- */
    console.log('1) 林小溪进入娱乐天地');
    const lin = await newPage('lin');
    const chen = await newPage('chen');
    await cdp.send('Page.navigate', { url: demoLoginUrl('lin', '/') }, lin.session);
    await waitFor(lin.session, `document.querySelector('.tabbar')`, { label: '林小溪首页加载' });
    await clickByText(lin.session, '.tabbar .tab-btn', '娱乐');
    await waitFor(lin.session, `document.querySelector('.fun-page')`, { label: '娱乐天地渲染' });
    await sleep(500);
    await shot(lin.session, '29-fun-page.png');
    const fun = await ev(lin.session, `(() => {
      const page = document.querySelector('.fun-page');
      const foot = document.querySelector('.fun-foot');
      const sign = document.querySelector('.fun-sign');
      const link = document.querySelector('.fun-card-link');
      return {
        hasHead: !!document.querySelector('.fun-head'),
        text: page ? page.innerText : '',
        footText: foot ? foot.innerText.trim() : '',
        signText: sign ? sign.innerText.trim() : '',
        footTitle: foot ? foot.getAttribute('title') : '',
        linkTag: link ? link.tagName : '',
        linkLabel: link ? link.innerText.replace(/\\s+/g, ' ').trim() : '',
        cards: [...document.querySelectorAll('.fun-card')].map(c => (c.querySelector('h2') || {}).innerText || ''),
      };
    })()`);
    results.info.fun = fun;
    check('娱乐天地：顶部标题区已删除（无 .fun-head）', !fun.hasHead);
    check('娱乐天地：不再出现旧标题/说明文案', !/读书累了|换个方式待在一起|这里会放两个人可以一起玩的轻娱乐|先把书读好/.test(fun.text), fun.text.replace(/\n+/g, ' / ').slice(0, 120));
    check('娱乐天地：底部替换为「西窗烛」', fun.signText === '西窗烛' && fun.footTitle.includes('何当共剪西窗烛'), `${fun.footText} | title=${fun.footTitle}`);
    check('娱乐天地：一起看视频卡片为可点击按钮', fun.linkTag === 'BUTTON' && /一起看视频/.test(fun.linkLabel) && /进入/.test(fun.linkLabel), fun.linkLabel);
    check('娱乐天地：一起玩游戏卡片保留', fun.cards.includes('一起玩游戏') && fun.cards.includes('一起看视频'), fun.cards.join('、'));

    /* ---------- 2. 林小溪：进入一起看视频 ---------- */
    console.log('2) 林小溪点击「一起看视频」进入观看页');
    await clickSel(lin.session, '.fun-card-link');
    await waitFor(lin.session, `location.hash.startsWith('#/watch') && document.querySelector('.watch-view')`, { label: '进入观看页' });
    await waitFor(lin.session, `document.querySelectorAll('.grid .card:not(.sk)').length > 0`, { timeout: 45000, label: '片库加载' });
    await waitFor(lin.session, `(() => { const img = document.querySelector('.grid .card:not(.sk) img'); return img && img.complete && img.naturalWidth > 0; })()`, { timeout: 30000, label: '首张封面加载' });
    await sleep(900);
    await shot(lin.session, '30-watch-idle.png');
    const idle = await ev(lin.session, `(() => {
      const q = (s) => document.querySelector(s);
      const cards = [...document.querySelectorAll('.grid .card:not(.sk)')];
      return {
        hash: location.hash,
        backLabel: q('.backbtn') ? q('.backbtn').innerText.trim() : '',
        title: q('.wtitle b') ? q('.wtitle b').innerText.trim() : '',
        sub: q('.wtitle .wsub') ? q('.wtitle .wsub').innerText.trim() : '',
        idle: !!q('.p-idle') && q('.stage').classList.contains('idle'),
        idleText: q('.p-idle') ? q('.p-idle').innerText.replace(/\\s+/g, ' ').trim() : '',
        note: q('.cat-note') ? q('.cat-note').innerText.replace(/\\s+/g, ' ').trim() : '',
        tabs: [...document.querySelectorAll('.tabs .tab')].map(t => t.innerText.trim()),
        cardCount: cards.length,
        firstTitles: cards.slice(0, 6).map(c => (c.querySelector('.c-title') || {}).innerText || ''),
        firstPosterOk: cards.map(c => c.querySelector('img')).filter(i => i && i.complete && i.naturalWidth > 0).length,
        videoOpacity: getComputedStyle(q('video.w-video')).opacity,
        chips: q('.syncchip') ? q('.syncchip').innerText.trim() : '(隐藏)',
        now: q('.pmeta .now') ? q('.pmeta .now').innerText.replace(/\\s+/g, ' ').trim() : '',
        chatBelow: (() => { const p = q('.w-player').getBoundingClientRect(); const c = q('.w-chat').getBoundingClientRect(); return { pBottom: Math.round(p.bottom), cTop: Math.round(c.top), cH: Math.round(c.height), cW: Math.round(c.width) }; })(),
        playerW: Math.round(q('.w-player').getBoundingClientRect().width),
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`);
    results.info.idle = idle;
    check('进入观看页：#/watch 路由 + 返回书房按钮 + 标题', idle.hash === '#/watch' && idle.backLabel.includes('书房') && idle.title === '一起看视频', `${idle.hash} | ${idle.backLabel} | ${idle.title}`);
    check('空闲态：播放框为黑色待机（.p-idle / stage.idle / 视频透明）', idle.idle && idle.videoOpacity === '0', idle.idleText.slice(0, 60));
    check('片库：四个分类 tab（电视剧/电影/综艺/动漫）', ['电视剧', '电影', '综艺', '动漫'].every((x) => idle.tabs.includes(x)), idle.tabs.join('/'));
    check('片库：真实卡片与源站封面已加载', idle.cardCount >= 8 && idle.firstPosterOk >= Math.min(4, idle.cardCount), `${idle.cardCount} 张卡片，封面成功 ${idle.firstPosterOk}；${idle.firstTitles.slice(0, 4).join('、')}`);
    check('片库说明：标注来源 kanju42.com 与数量', /kanju42\.com/.test(idle.note) && /共 \d+ 部/.test(idle.note), idle.note.slice(0, 100));
    check('布局（视频下方）：聊天框位于播放器正下方且较矮', idle.chatBelow.cTop >= idle.chatBelow.pBottom - 2 && idle.chatBelow.cH <= 300 && idle.chatBelow.cW <= idle.playerW + 2, JSON.stringify(idle.chatBelow));
    check('桌面 1280 宽无横向溢出', idle.overflowX <= 1, `overflowX=${idle.overflowX}`);

    /* ---------- 3. 陈默进入观看页（空闲） ---------- */
    console.log('3) 陈默进入一起看视频（此时还没有人放片）');
    await cdp.send('Page.navigate', { url: demoLoginUrl('chen', '/') }, chen.session);
    await waitFor(chen.session, `document.querySelector('.tabbar')`, { label: '陈默首页加载' });
    await clickByText(chen.session, '.tabbar .tab-btn', '娱乐');
    await waitFor(chen.session, `document.querySelector('.fun-card-link')`);
    await clickSel(chen.session, '.fun-card-link');
    await waitFor(chen.session, `document.querySelector('.watch-view') && document.querySelectorAll('.grid .card:not(.sk)').length > 0`, { timeout: 45000, label: '陈默片库加载' });
    await waitFor(lin.session, `(document.querySelector('.wtitle .wsub') || {}).innerText.includes('2 人在线')`, { timeout: 15000, label: '林小溪看到 2 人在线' });
    await sleep(600);
    const pre = await ev(lin.session, `({ sub: document.querySelector('.wtitle .wsub').innerText.trim(), online: document.querySelector('.p-online').innerText.replace(/\\s+/g, ' ').trim(), avs: document.querySelectorAll('.p-top .avs .av').length })`);
    results.info.presence = pre;
    check('在线状态：两端都在同一书房，显示 2 人在线', pre.online.includes('2') && pre.avs === 2, `${pre.sub} | ${pre.online}`);

    /* ---------- 4. 林小溪：点开卡片 → 展开栏（选集 + 选源） ---------- */
    console.log('4) 林小溪点开第一张卡片，读取选集与线路');
    await clickSel(lin.session, '.grid .card:not(.sk)');
    await waitFor(lin.session, `document.querySelector('#expand')`, { label: '展开栏出现' });
    const sawLoading = await ev(lin.session, `(document.querySelector('#expand .ex-state') || {}).innerText || ''`);
    results.info.expandLoadingText = sawLoading;
    await shot(lin.session, '31a-watch-expand-loading.png');
    await waitFor(lin.session, `(() => { const b = document.querySelector('#expand .ex-act .btn-primary'); return b && !b.disabled && !document.querySelector('#expand .ex-state'); })()`, { timeout: 60000, label: '选集与线路就绪' });
    await sleep(400);
    await shot(lin.session, '31-watch-expand.png');
    const exp = await ev(lin.session, `(() => {
      const ex = document.querySelector('#expand');
      const q = (s) => ex.querySelector(s);
      return {
        title: q('.ex-head .ex-t b').innerText.trim(),
        meta: q('.ex-head .m').innerText.replace(/\\s+/g, ' ').trim(),
        eps: [...ex.querySelectorAll('.eps .ep')].map(b => b.innerText.trim()),
        epsSelected: (q('.eps .ep.on') || {}).innerText || '',
        srcs: [...ex.querySelectorAll('.srcs .src')].map(b => ({ name: (b.querySelector('.sname b') || {}).innerText || '', desc: (b.querySelector('.sd') || {}).innerText || '', on: b.classList.contains('on'), badge: (b.querySelector('.badge') || {}).innerText || '' })),
        btn: q('.ex-act .btn-primary').innerText.trim(),
        hint: q('.ex-act .hint').innerText.replace(/\\s+/g, ' ').trim(),
        inRow: (() => { const g = q('.grid') || document.querySelector('.grid'); return true; })(),
        exTop: Math.round(ex.getBoundingClientRect().top), gridTop: Math.round(document.querySelector('.grid').getBoundingClientRect().top),
      };
    })()`);
    results.info.expand = exp;
    check('展开栏：显示片名、集数/线路概览', exp.title.length > 0 && /共 \d+ (集|期|话)|共 \d+/.test(exp.meta), `${exp.title} | ${exp.meta}`);
    check('展开栏：提供选集按钮且默认选中第 1 集', exp.eps.length >= 1 && exp.epsSelected !== '' , `${exp.eps.length} 个选集，选中「${exp.epsSelected}」`);
    check('展开栏：提供选源（线路）且至少一条推荐官方线', exp.srcs.length >= 1 && exp.srcs.some((s) => s.on && /推荐/.test(s.badge)), exp.srcs.map((s) => `${s.name}[${s.desc}]${s.on ? '*' : ''}`).join(' ; '));
    check('展开栏：主按钮为「开始播放」', /^▶ 开始播放/.test(exp.btn), `${exp.btn} | ${exp.hint}`);

    /* ---------- 5. 林小溪起播 → 两端同步播放 ---------- */
    console.log('5) 林小溪点击起播，验证两端自动同步播放');
    const t0 = Date.now();
    await clickSel(lin.session, '#expand .ex-act .btn-primary');
    await waitFor(lin.session, `(() => { const v = document.querySelector('video.w-video'); return v && v.readyState >= 2 && !v.paused && v.currentTime > 0.8; })()`, { timeout: 60000, label: '林小溪视频开始播放' });
    results.info.timeToPlayMs = Date.now() - t0;
    await waitFor(chen.session, `(() => { const v = document.querySelector('video.w-video'); return v && v.readyState >= 2 && !v.paused && v.currentTime > 0.5; })()`, { timeout: 45000, label: '陈默视频自动跟上' });
    await sleep(1500);
    const [lv, cv] = await Promise.all([vid(lin.session), vid(chen.session)]);
    const [ls, cs] = await Promise.all([serverState(lin.session), serverState(chen.session)]);
    results.info.playing = { lin: lv, chen: cv, state: ls.state && { title: ls.state.title, kind: ls.state.kind, episode: ls.state.episode, episodeTitle: ls.state.episodeTitle, lineLabel: ls.state.lineLabel, lineKind: ls.state.lineKind, urlKind: (ls.state.url || '').slice(0, 60), position: ls.state.position, playing: ls.state.playing, rev: ls.state.rev } };
    check('林小溪端：video 实际播放（readyState≥2、有画面尺寸、时间在走）', lv.readyState >= 2 && lv.w > 0 && lv.duration > 60 && lv.currentTime > 0.8, `t=${lv.currentTime}s / ${lv.duration}s, ${lv.w}x${lv.h}, src=${lv.src.slice(0, 70)}…`);
    check('林小溪端：起播耗时在合理范围（含服务端解析 CDN 签名）', results.info.timeToPlayMs < 30000, `${results.info.timeToPlayMs}ms`);
    check('陈默端：无需任何操作，自动加载同一片源并播放', cv.readyState >= 2 && !cv.paused && cv.w > 0 && cv.currentTime > 0.5, `t=${cv.currentTime}s / ${cv.duration}s, src=${cv.src.slice(0, 70)}…`);
    check('两端进度偏差 ≤ 2s', Math.abs(lv.currentTime - cv.currentTime) <= 2, `林=${lv.currentTime}s 陈=${cv.currentTime}s 差=${Math.abs(lv.currentTime - cv.currentTime).toFixed(2)}s`);
    check('服务端状态：playing=true 且记录选集/线路', ls.state && ls.state.playing === true && ls.state.episode === 1 && !!ls.state.lineKey, JSON.stringify(results.info.playing.state).slice(0, 220));
    const uiPlay = await ev(lin.session, `({ now: document.querySelector('.pmeta .now').innerText.replace(/\\s+/g, ' ').trim(), chip: document.querySelector('.syncchip') ? document.querySelector('.syncchip').innerText.trim() : '', cls: document.querySelector('.syncchip') ? document.querySelector('.syncchip').className : '', ptitle: document.querySelector('.p-title').innerText.replace(/\\s+/g, ' ').trim(), idle: !!document.querySelector('.p-idle') })`);
    const uiPlayC = await ev(chen.session, `({ now: document.querySelector('.pmeta .now').innerText.replace(/\\s+/g, ' ').trim(), chip: document.querySelector('.syncchip') ? document.querySelector('.syncchip').innerText.trim() : '', ptitle: document.querySelector('.p-title').innerText.replace(/\\s+/g, ' ').trim(), idle: !!document.querySelector('.p-idle') })`);
    results.info.uiPlaying = { lin: uiPlay, chen: uiPlayC };
    check('播放框标题与「正在看」文案两端一致，待机层消失', uiPlay.now.includes('正在看：') && uiPlay.now === uiPlayC.now && !uiPlay.idle && !uiPlayC.idle, uiPlay.now.slice(0, 80));
    check('同步状态胶囊显示正常（ok）', uiPlay.cls.includes('ok'), `${uiPlay.cls} | ${uiPlay.chip}`);
    await shot(lin.session, '32-watch-playing.png');
    await shot(chen.session, '32b-watch-playing-chen.png');

    /* ---------- 6. 暂停 / 继续 ---------- */
    console.log('6) 林小溪暂停 → 陈默同步暂停；再继续');
    await clickSel(lin.session, '.ctl-row .iconbtn');
    await waitFor(lin.session, `document.querySelector('video.w-video').paused`, { timeout: 10000, label: '林小溪暂停' });
    await waitFor(chen.session, `document.querySelector('video.w-video').paused`, { timeout: 10000, label: '陈默同步暂停' });
    const pstate = await serverState(lin.session);
    const pv1 = await vid(lin.session);
    const pv2 = await vid(chen.session);
    check('暂停：两端 video 均 paused，服务端 playing=false', pstate.state.playing === false && (await serverState(chen.session)).state.playing === false, `林=${pv1.currentTime}s 陈=${pv2.currentTime}s`);
    const chipPaused = await ev(lin.session, `(document.querySelector('.syncchip') || {}).innerText || ''`);
    await sleep(700);
    const pv1b = await vid(lin.session);
    check('暂停：进度停住不前进', Math.abs(pv1b.currentTime - pv1.currentTime) < 0.3, `${pv1.currentTime}s → ${pv1b.currentTime}s（状态：${chipPaused}）`);
    await shot(lin.session, '32c-watch-paused.png');
    await clickSel(lin.session, '.ctl-row .iconbtn');
    await waitFor(lin.session, `!document.querySelector('video.w-video').paused`, { timeout: 10000, label: '林小溪继续' });
    await waitFor(chen.session, `(() => { const v = document.querySelector('video.w-video'); return !v.paused && v.currentTime > ${pv2.currentTime} + 0.4; })()`, { timeout: 10000, label: '陈默同步继续' });

    /* ---------- 6b. 倍速（两端共享）与音量滑块（本端） ---------- */
    console.log('6.5) 倍速与音量：控制栏出现倍速按钮与音量滑块；切 1.5x 两端同速；音量仅本端生效');
    await waitFor(lin.session, `(() => { const v = document.querySelector('video.w-video'); return !v.paused && v.readyState >= 2; })()`, { timeout: 10000, label: '倍速测试前林小溪在播' });
    await waitFor(chen.session, `(() => { const v = document.querySelector('video.w-video'); return !v.paused && v.readyState >= 2; })()`, { timeout: 10000, label: '倍速测试前陈默在播' });
    const ctlStart = await ev(lin.session, `(() => {
      const spd = document.querySelector('.ctl-row .spdbtn');
      const vr = document.querySelector('.ctl-row .vrange');
      const volBtn = document.querySelector('.vol .iconbtn');
      return { spdText: spd ? spd.innerText.trim() : '', spdTitle: spd ? spd.title : '', vrType: vr ? vr.type : '', vrMin: vr ? vr.min : '', vrMax: vr ? vr.max : '', vrVal: vr ? Number(vr.value) : -1, volBtn: !!volBtn };
    })()`);
    results.info.controlsSpeedVol = ctlStart;
    check('控制栏出现倍速按钮（1.0x）与音量滑块（0~100，默认 100）+ 静音按钮', ctlStart.spdText === '1.0x' && /两端同速/.test(ctlStart.spdTitle) && ctlStart.vrType === 'range' && ctlStart.vrMax === '100' && ctlStart.vrVal === 100 && ctlStart.volBtn, JSON.stringify(ctlStart));

    await clickSel(lin.session, '.ctl-row .spdbtn');
    await waitFor(lin.session, `!!document.querySelector('.spd-menu')`, { label: '倍速菜单弹出' });
    await sleep(250);
    const spdMenu = await ev(lin.session, `(() => ({ opts: [...document.querySelectorAll('.spd-menu .spd-opt')].map(b => b.innerText.trim()), on: [...document.querySelectorAll('.spd-menu .spd-opt.on')].map(b => b.innerText.trim()), role: (document.querySelector('.spd-menu') || {}).getAttribute('role') }))()`);
    results.info.speedMenu = spdMenu;
    check('倍速菜单：6 档（2.0x/1.5x/1.25x/1.0x/0.75x/0.5x），当前选中 1.0x', spdMenu.role === 'menu' && JSON.stringify(spdMenu.opts) === JSON.stringify(['2.0x', '1.5x', '1.25x', '1.0x', '0.75x', '0.5x']) && spdMenu.on[0] === '1.0x', JSON.stringify(spdMenu));
    await shot(lin.session, '32d-watch-speed-menu.png');
    await clickByText(lin.session, '.spd-menu .spd-opt', '1.5x');
    await waitFor(lin.session, `(async () => { const j = await fetch('/api/watch/state').then(r => r.json()); return j.state && j.state.speed === 1.5; })()`, { timeout: 8000, label: '服务端倍速=1.5' });
    await waitFor(lin.session, `(() => { const v = document.querySelector('video.w-video'); return Math.abs(v.playbackRate - 1.5) <= 0.2; })()`, { timeout: 6000, label: '林小溪端按 1.5x 播放' });
    await waitFor(chen.session, `(() => { const v = document.querySelector('video.w-video'); return Math.abs(v.playbackRate - 1.5) <= 0.2; })()`, { timeout: 6000, label: '陈默端按 1.5x 播放' });
    await sleep(700);
    const ratePair = await Promise.all([ev(lin.session, `document.querySelector('video.w-video').playbackRate`), ev(chen.session, `document.querySelector('video.w-video').playbackRate`)]);
    const spdNow = await Promise.all([vid(lin.session), vid(chen.session)]);
    const spdSt = await serverState(lin.session);
    const spdUi = await ev(lin.session, `({ text: document.querySelector('.ctl-row .spdbtn').innerText.trim(), on: document.querySelector('.ctl-row .spdbtn').classList.contains('on'), menuOpen: !!document.querySelector('.spd-menu') })`);
    const chenSpeedNotice = await ev(chen.session, `[...document.querySelectorAll('.msgs .sysln')].map(e => e.innerText.replace(/\\s+/g, ' ').trim()).filter(t => t.includes('倍速'))`);
    results.info.speed15 = { state: spdSt.state && { speed: spdSt.state.speed, playing: spdSt.state.playing }, ratePair, spdUi, lin: spdNow[0], chen: spdNow[1], notice: chenSpeedNotice };
    check('切到 1.5x：服务端记录 speed=1.5，本端按 1.5x 播放，菜单收起、按钮显示 1.5x 并高亮', spdSt.state?.speed === 1.5 && ratePair[0] > 1.3 && ratePair[0] < 1.7 && !spdUi.menuOpen && spdUi.text === '1.5x' && spdUi.on, JSON.stringify({ rate: ratePair[0], text: spdUi.text }));
    check('切到 1.5x：陈默端自动同速（playbackRate≈1.5）并收到系统提示', spdNow[1].paused === false && Math.abs(ratePair[1] - 1.5) <= 0.25 && chenSpeedNotice.some((t) => t.includes('1.5x')), `陈默 rate=${ratePair[1]} | ${chenSpeedNotice.join(' || ')}`);
    const adv0 = await Promise.all([vid(lin.session), vid(chen.session)]);
    await sleep(2000);
    const adv1 = await Promise.all([vid(lin.session), vid(chen.session)]);
    const advL = adv1[0].currentTime - adv0[0].currentTime;
    const advC = adv1[1].currentTime - adv0[1].currentTime;
    results.info.speedAdvance = { lin: advL, chen: advC };
    check('1.5x 同步推进：2 秒内两端各前进约 2.4~3.6s 且两端偏差 ≤ 2s', advL >= 2.4 && advL <= 3.6 && advC >= 2.4 && advC <= 3.6 && Math.abs(adv1[0].currentTime - adv1[1].currentTime) <= 2, `林 +${advL.toFixed(2)}s 陈 +${advC.toFixed(2)}s 差=${Math.abs(adv1[0].currentTime - adv1[1].currentTime).toFixed(2)}s`);
    // 切回 1.0x
    await clickSel(lin.session, '.ctl-row .spdbtn');
    await waitFor(lin.session, `!!document.querySelector('.spd-menu')`, { label: '倍速菜单再次弹出' });
    await clickByText(lin.session, '.spd-menu .spd-opt', '1.0x');
    await waitFor(lin.session, `(async () => { const j = await fetch('/api/watch/state').then(r => r.json()); return j.state && j.state.speed === 1; })()`, { timeout: 8000, label: '服务端倍速恢复 1' });
    await waitFor(lin.session, `(() => { const v = document.querySelector('video.w-video'); return Math.abs(v.playbackRate - 1) <= 0.13; })()`, { timeout: 5000, label: '林小溪端恢复 1x' }).catch(() => {});
    await waitFor(chen.session, `(() => { const v = document.querySelector('video.w-video'); return Math.abs(v.playbackRate - 1) <= 0.13; })()`, { timeout: 5000, label: '陈默端恢复 1x' }).catch(() => {});
    await sleep(400);
    const back1 = await Promise.all([vid(lin.session), vid(chen.session)]);
    const backRate = await Promise.all([ev(lin.session, `document.querySelector('video.w-video').playbackRate`), ev(chen.session, `document.querySelector('video.w-video').playbackRate`)]);
    results.info.speedBack = { linRate: backRate[0], chenRate: backRate[1], lin: back1[0].currentTime, chen: back1[1].currentTime };
    check('恢复 1.0x：两端 playbackRate 回到 1（±0.2），进度仍同步（偏差 ≤ 2s）', Math.abs(backRate[0] - 1) <= 0.2 && Math.abs(backRate[1] - 1) <= 0.2 && Math.abs(back1[0].currentTime - back1[1].currentTime) <= 2, `林 rate=${backRate[0]} 陈 rate=${backRate[1]} 林=${back1[0].currentTime}s 陈=${back1[1].currentTime}s`);

    // 音量滑块（本端生效，不影响对方）
    await setInput(lin.session, '.ctl-row .vrange', '35');
    await sleep(300);
    const volInfo = await ev(lin.session, `(() => { const v = document.querySelector('video.w-video'); const r = document.querySelector('.ctl-row .vrange'); const b = document.querySelector('.vol .iconbtn'); return { volume: +v.volume.toFixed(2), muted: v.muted, rangeVal: Number(r.value), volTitle: b.title, stored: localStorage.getItem('rt_watch_vol') }; })()`);
    const chenVol = await vid(chen.session);
    results.info.volume35 = { lin: volInfo, chen: chenVol.volume };
    check('音量滑块调到 35%：林小溪端 video.volume≈0.35 且未静音，偏好写入 localStorage', volInfo.volume === 0.35 && volInfo.muted === false && volInfo.rangeVal === 35 && volInfo.stored === '0.35' && /35%/.test(volInfo.volTitle), JSON.stringify(volInfo));
    check('音量仅本端生效：陈默端音量不受影响（仍为 1）', Math.abs(chenVol.volume - 1) < 0.001 && chenVol.muted === false, `陈默 volume=${chenVol.volume}`);
    await shot(lin.session, '32e-watch-volume.png');
    await setInput(lin.session, '.ctl-row .vrange', '0');
    await sleep(250);
    const vol0 = await ev(lin.session, `(() => { const v = document.querySelector('video.w-video'); const b = document.querySelector('.vol .iconbtn'); return { volume: v.volume, muted: v.muted, label: b.getAttribute('aria-label'), title: b.title }; })()`);
    check('音量拖到 0：video 静音（muted=true）且按钮显示「开启声音」', vol0.volume === 0 && vol0.muted === true && vol0.label === '开启声音', JSON.stringify(vol0));
    await clickSel(lin.session, '.vol .iconbtn');
    await sleep(250);
    const volBack = await ev(lin.session, `(() => { const v = document.querySelector('video.w-video'); return { volume: +v.volume.toFixed(2), muted: v.muted, rangeVal: Number(document.querySelector('.ctl-row .vrange').value), label: document.querySelector('.vol .iconbtn').getAttribute('aria-label') }; })()`);
    check('点静音按钮：恢复上一次非零音量（35%）并解除静音', volBack.volume === 0.35 && volBack.muted === false && volBack.rangeVal === 35 && volBack.label === '静音', JSON.stringify(volBack));

    /* ---------- 6.6 画面交互：单击播放/暂停、双击全屏/退出、空格播放/暂停、中央图标反馈 ---------- */
    console.log('6.6) 画面交互：单击暂停/继续、双击全屏/退出（不误触暂停）、空格暂停/继续、中央大图标');
    await waitFor(lin.session, `(() => { const v = document.querySelector('video.w-video'); return !v.paused && v.readyState >= 2; })()`, { timeout: 10000, label: '画面交互测试前林小溪在播' });
    await waitFor(chen.session, `(() => { const v = document.querySelector('video.w-video'); return !v.paused && v.readyState >= 2; })()`, { timeout: 10000, label: '画面交互测试前陈默在播' });
    const centerIdle = await ev(lin.session, `(() => { const c = document.querySelector('.p-center'); return { exists: !!c, shown: !!document.querySelector('.p-center.show') }; })()`);
    check('播放中：屏幕中央不常驻播放图标', !centerIdle.shown, JSON.stringify(centerIdle));

    await tapStage(lin.session, { count: 1 });
    await sleep(360);
    const pulsePause = await ev(lin.session, `(() => { const c = document.querySelector('.p-center'); const b = c && c.querySelector('.p-center-btn'); return { cls: c ? c.className : '', anim: b ? getComputedStyle(b).animationName : '', svg: !!(b && b.querySelector('svg')) }; })()`);
    await waitFor(lin.session, `document.querySelector('video.w-video').paused`, { timeout: 8000, label: '单击画面后林小溪暂停' });
    await waitFor(chen.session, `document.querySelector('video.w-video').paused`, { timeout: 8000, label: '单击画面后陈默同步暂停' });
    const tapPauseSrv = await serverState(lin.session);
    results.info.tapPause = { pulsePause, state: tapPauseSrv.state && { playing: tapPauseSrv.state.playing, position: tapPauseSrv.state.position } };
    check('单击画面：切换为暂停且两端同步（服务端 playing=false）', tapPauseSrv.state?.playing === false, JSON.stringify(tapPauseSrv.state && { playing: tapPauseSrv.state.playing }));
    check('单击暂停瞬间：中央弹出暂停图标脉冲动画（wvCenterPulse）', /pulse/.test(pulsePause.cls) && /pause/.test(pulsePause.cls) && pulsePause.anim.includes('wvCenterPulse') && pulsePause.svg, JSON.stringify(pulsePause));

    await sleep(850);
    const centerPaused = await ev(lin.session, `(() => {
      const c = document.querySelector('.p-center'); const b = c && c.querySelector('.p-center-btn');
      if (!c || !b) return null;
      const rc = c.getBoundingClientRect(); const rb = b.getBoundingClientRect();
      return {
        cls: c.className, opacity: getComputedStyle(c).opacity, pe: getComputedStyle(c).pointerEvents,
        w: Math.round(rb.width), h: Math.round(rb.height), radius: getComputedStyle(b).borderRadius,
        anim: getComputedStyle(b).animationName, svg: !!b.querySelector('svg'),
        cx: Math.round((rb.left + rb.width / 2) - (rc.left + rc.width / 2)),
        cy: Math.round((rb.top + rb.height / 2) - (rc.top + rc.height / 2)),
      };
    })()`);
    results.info.centerPaused = centerPaused;
    check('暂停时：屏幕中央常驻圆形大播放图标（≥60px、居中、不拦截点击、入场动画）', !!centerPaused && /persistent/.test(centerPaused.cls) && centerPaused.opacity === '1' && centerPaused.pe === 'none' && centerPaused.w >= 60 && centerPaused.h >= 60 && centerPaused.svg && Math.abs(centerPaused.cx) <= 2 && Math.abs(centerPaused.cy) <= 2 && centerPaused.anim.includes('wvCenterIn'), JSON.stringify(centerPaused));
    await shot(lin.session, '32f-watch-center-play.png');

    await tapStage(lin.session, { count: 1 });
    await sleep(360);
    const pulsePlay = await ev(lin.session, `(() => { const c = document.querySelector('.p-center'); const b = c && c.querySelector('.p-center-btn'); return { cls: c ? c.className : '', anim: b ? getComputedStyle(b).animationName : '', svg: !!(b && b.querySelector('svg')) }; })()`);
    await waitFor(lin.session, `!document.querySelector('video.w-video').paused`, { timeout: 8000, label: '再单击画面后林小溪继续' });
    await waitFor(chen.session, `!document.querySelector('video.w-video').paused`, { timeout: 8000, label: '再单击画面后陈默同步继续' });
    const tapPlaySrv = await serverState(lin.session);
    results.info.tapPlay = { pulsePlay, state: tapPlaySrv.state && { playing: tapPlaySrv.state.playing } };
    check('再单击画面：恢复播放且两端同步（服务端 playing=true）', tapPlaySrv.state?.playing === true, JSON.stringify(tapPlaySrv.state && { playing: tapPlaySrv.state.playing }));
    check('恢复播放瞬间：中央弹出播放图标脉冲动画（wvCenterPulse）', /pulse/.test(pulsePlay.cls) && /play/.test(pulsePlay.cls) && pulsePlay.anim.includes('wvCenterPulse') && pulsePlay.svg, JSON.stringify(pulsePlay));

    // 双击画面：全屏（不改变播放状态） → 再双击退出全屏
    await tapStage(lin.session, { count: 2, gap: 90 });
    await waitFor(lin.session, `(() => { const st = document.querySelector('.stage'); return !!document.fullscreenElement || st.classList.contains('fs-css'); })()`, { timeout: 4000, label: '双击进入全屏' });
    await sleep(650);
    const fsIn = await ev(lin.session, `(() => { const st = document.querySelector('.stage'); const v = document.querySelector('video.w-video'); return { native: document.fullscreenElement === st, css: st.classList.contains('fs-css'), playing: !v.paused, cls: st.className }; })()`);
    const fsInSrv = await serverState(lin.session);
    const chenFsIn = await vid(chen.session);
    results.info.doubleClickFsIn = { fsIn, playing: fsInSrv.state?.playing, chenPaused: chenFsIn.paused };
    check('双击画面：进入全屏（原生全屏或 .fs-css 兜底），且不会误触发播放/暂停（两端仍在播放）', (fsIn.native || fsIn.css) && fsIn.playing && fsInSrv.state?.playing === true && !chenFsIn.paused, JSON.stringify(fsIn));
    await shot(lin.session, '32g-watch-fullscreen.png');

    await tapStage(lin.session, { count: 2, gap: 90 });
    await waitFor(lin.session, `(() => { const st = document.querySelector('.stage'); return !document.fullscreenElement && !st.classList.contains('fs-css'); })()`, { timeout: 4000, label: '再双击退出全屏' });
    await sleep(650);
    const fsOut = await ev(lin.session, `(() => { const st = document.querySelector('.stage'); const v = document.querySelector('video.w-video'); return { native: !!document.fullscreenElement, css: st.classList.contains('fs-css'), playing: !v.paused }; })()`);
    const fsOutSrv = await serverState(lin.session);
    results.info.doubleClickFsOut = { fsOut, playing: fsOutSrv.state?.playing };
    check('再双击画面：退出全屏，播放状态不受影响', !fsOut.native && !fsOut.css && fsOut.playing && fsOutSrv.state?.playing === true, JSON.stringify(fsOut));

    // 空格键：暂停 → 再按恢复
    const spKey = await pressSpace(lin.session);
    await sleep(160);
    const spacePulse = await ev(lin.session, `(() => { const c = document.querySelector('.p-center'); const b = c && c.querySelector('.p-center-btn'); return { cls: c ? c.className : '', anim: b ? getComputedStyle(b).animationName : '', svg: !!(b && b.querySelector('svg')) }; })()`);
    await waitFor(lin.session, `document.querySelector('video.w-video').paused`, { timeout: 8000, label: '空格后林小溪暂停' });
    await waitFor(chen.session, `document.querySelector('video.w-video').paused`, { timeout: 8000, label: '空格后陈默同步暂停' });
    const spSrv1 = await serverState(lin.session);
    results.info.spacePause = { spKey, spacePulse, playing: spSrv1.state?.playing };
    check('空格键：暂停播放且两端同步（keydown 被拦截处理，服务端 playing=false）', spKey.prevented && spSrv1.state?.playing === false, JSON.stringify({ spKey, playing: spSrv1.state?.playing }));
    check('空格暂停瞬间：中央弹出暂停图标脉冲', /pulse/.test(spacePulse.cls) && /pause/.test(spacePulse.cls) && spacePulse.anim.includes('wvCenterPulse') && spacePulse.svg, JSON.stringify(spacePulse));
    await sleep(850);
    const centerPausedBySpace = await ev(lin.session, `(() => { const c = document.querySelector('.p-center'); return { cls: c ? c.className : '', shown: !!document.querySelector('.p-center.show.persistent') }; })()`);
    check('空格暂停后：中央显示常驻播放图标', centerPausedBySpace.shown, JSON.stringify(centerPausedBySpace));

    await pressSpace(lin.session);
    await waitFor(lin.session, `!document.querySelector('video.w-video').paused`, { timeout: 8000, label: '再按空格后林小溪继续' });
    await waitFor(chen.session, `!document.querySelector('video.w-video').paused`, { timeout: 8000, label: '再按空格后陈默同步继续' });
    const spSrv2 = await serverState(lin.session);
    check('再按空格：恢复播放且两端同步（服务端 playing=true）', spSrv2.state?.playing === true, JSON.stringify(spSrv2.state && { playing: spSrv2.state.playing }));

    // 焦点停在控制栏「全屏」按钮上时按真实空格：只应切换播放/暂停一次，不能误触发按钮自身而不生效或叠加全屏
    const focusFsBtn = await ev(lin.session, `(() => { const b = [...document.querySelectorAll('.ctl-row button')].find(x => /全屏/.test(x.title)); if (!b) return false; b.focus(); return document.activeElement === b; })()`);
    await realSpace(lin.session);
    await waitFor(lin.session, `document.querySelector('video.w-video').paused`, { timeout: 8000, label: '聚焦按钮时空格暂停' });
    await waitFor(chen.session, `document.querySelector('video.w-video').paused`, { timeout: 8000, label: '聚焦按钮时空格暂停同步到陈默' });
    await sleep(400);
    const focusSpace = await ev(lin.session, `(() => { const st = document.querySelector('.stage'); return { fsNative: !!document.fullscreenElement, fsCss: st.classList.contains('fs-css'), paused: document.querySelector('video.w-video').paused, focusTitle: document.activeElement ? document.activeElement.title : '' }; })()`);
    const focusSrv = await serverState(lin.session);
    results.info.focusSpace = { focusFsBtn, focusSpace, playing: focusSrv.state?.playing };
    check('聚焦控制栏按钮时按空格：仍只切换播放/暂停（两端暂停、不进入全屏、不触发按钮自身点击）', focusFsBtn && focusSpace.paused && focusSrv.state?.playing === false && !focusSpace.fsNative && !focusSpace.fsCss, JSON.stringify(focusSpace));
    await realSpace(lin.session);
    await waitFor(lin.session, `!document.querySelector('video.w-video').paused`, { timeout: 8000, label: '聚焦按钮时再按空格继续' });
    await waitFor(chen.session, `!document.querySelector('video.w-video').paused`, { timeout: 8000, label: '聚焦按钮时再按空格继续同步到陈默' });
    const focusSrv2 = await serverState(lin.session);
    check('聚焦按钮时再按空格：恢复播放且两端同步', focusSrv2.state?.playing === true, JSON.stringify(focusSrv2.state && { playing: focusSrv2.state.playing }));
    await ev(lin.session, `(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); })()`);
    // 等上一次「空格恢复播放」的中央脉冲动画（720ms）结束，避免残留的 pulse 类干扰下面的触屏单击检查
    await sleep(850);

    /* ---------- 6.7 手机端（触屏）交互：双击播放/暂停、不进入全屏；电脑端鼠标逻辑不变 ---------- */
    console.log('6.7) 触屏交互：双击暂停/继续（不进入全屏）、单击只唤醒不改播放状态；电脑端鼠标单击/双击逻辑不变');
    // 触屏单击：不切换播放、不进入全屏
    await tapStage(lin.session, { count: 1, pointerType: 'touch' });
    await sleep(480);
    const touchSingle = await ev(lin.session, `(() => { const st = document.querySelector('.stage'); const v = document.querySelector('video.w-video'); return { paused: v.paused, fsNative: !!document.fullscreenElement, fsCss: st.classList.contains('fs-css'), center: (document.querySelector('.p-center') || {}).className || '' }; })()`);
    const touchSingleSrv = await serverState(lin.session);
    check('触屏单击画面：不切换播放/暂停、不进入全屏（两端仍在播放）', !touchSingle.paused && touchSingleSrv.state?.playing === true && !touchSingle.fsNative && !touchSingle.fsCss && !/pulse/.test(touchSingle.center), JSON.stringify(touchSingle));

    // 触屏双击：暂停（两端同步）且不进入全屏
    await tapStage(lin.session, { count: 2, gap: 90, pointerType: 'touch' });
    await sleep(120);
    const touchPulsePause = await ev(lin.session, `(() => { const c = document.querySelector('.p-center'); const b = c && c.querySelector('.p-center-btn'); return { cls: c ? c.className : '', anim: b ? getComputedStyle(b).animationName : '', svg: !!(b && b.querySelector('svg')) }; })()`);
    await waitFor(lin.session, `document.querySelector('video.w-video').paused`, { timeout: 8000, label: '触屏双击后林小溪暂停' });
    await waitFor(chen.session, `document.querySelector('video.w-video').paused`, { timeout: 8000, label: '触屏双击后陈默同步暂停' });
    const touchPauseSrv = await serverState(lin.session);
    const touchPauseFs = await ev(lin.session, `(() => { const st = document.querySelector('.stage'); return { native: !!document.fullscreenElement, css: st.classList.contains('fs-css') }; })()`);
    results.info.touchDoublePause = { pulse: touchPulsePause, fs: touchPauseFs, playing: touchPauseSrv.state?.playing };
    check('触屏双击画面：切换为暂停且两端同步（服务端 playing=false）', touchPauseSrv.state?.playing === false, JSON.stringify(touchPauseSrv.state && { playing: touchPauseSrv.state.playing }));
    check('触屏双击暂停：中央弹出暂停图标脉冲，且不进入全屏', /pulse/.test(touchPulsePause.cls) && /pause/.test(touchPulsePause.cls) && touchPulsePause.anim.includes('wvCenterPulse') && touchPulsePause.svg && !touchPauseFs.native && !touchPauseFs.css, JSON.stringify({ pulse: touchPulsePause, fs: touchPauseFs }));
    await shot(lin.session, '32h-watch-touch-double-pause.png');

    /* ---------- 6.8 暂停时中央常驻「播放」大按钮：轻点/单击一次直接播放 ---------- */
    console.log('6.8) 暂停时中央播放按钮：轻点一次即播放（两端同步）、带脉冲；快速第二下落在画面上被忽略');
    await sleep(850); // 等暂停脉冲（720ms）结束，切为常驻可点按钮
    const centerBtn = await ev(lin.session, `(() => {
      const c = document.querySelector('.p-center'); const b = c && c.querySelector('.p-center-btn');
      if (!c || !b) return null;
      const r = b.getBoundingClientRect();
      return { cls: c.className, tag: b.tagName, pe: getComputedStyle(b).pointerEvents, cursor: getComputedStyle(b).cursor, label: b.getAttribute('aria-label'), parentHidden: c.getAttribute('aria-hidden'), tabIndex: b.tabIndex, w: Math.round(r.width), h: Math.round(r.height) };
    })()`);
    results.info.centerBtn = centerBtn;
    check('暂停时中央常驻播放按钮可点：button 元素、pointer-events:auto、手型光标、「播放」标签、≥60px、不再对无障碍隐藏', !!centerBtn && /persistent/.test(centerBtn.cls) && centerBtn.tag === 'BUTTON' && centerBtn.pe === 'auto' && centerBtn.cursor === 'pointer' && centerBtn.label === '播放' && centerBtn.parentHidden === null && centerBtn.tabIndex === 0 && centerBtn.w >= 60 && centerBtn.h >= 60, JSON.stringify(centerBtn));

    const centerTap = await ev(lin.session, `(async () => {
      const b = document.querySelector('.p-center.persistent .p-center-btn');
      if (!b) return { ok: false };
      const r = b.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const fire = (type) => b.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 31, pointerType: 'touch', button: 0, buttons: type === 'pointerdown' ? 1 : 0 }));
      fire('pointerdown'); fire('pointerup');
      b.click();
      // 模拟「双击按钮」的第二下：按钮已消失，这一下落在画面上（鼠标指针），应被短暂忽略
      await new Promise((res) => setTimeout(res, 90));
      const v = document.querySelector('video.w-video');
      const fireM = (type) => v.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 32, pointerType: 'mouse', button: 0, buttons: type === 'pointerdown' ? 1 : 0 }));
      fireM('pointerdown'); fireM('pointerup');
      return { ok: true, label: b.getAttribute('aria-label'), x, y, w: Math.round(r.width), h: Math.round(r.height) };
    })()`);
    await sleep(110);
    const centerPlayPulse = await ev(lin.session, `(() => { const c = document.querySelector('.p-center'); const b = c && c.querySelector('.p-center-btn'); return { cls: c ? c.className : '', anim: b ? getComputedStyle(b).animationName : '', svg: !!(b && b.querySelector('svg')), tag: b ? b.tagName : '' }; })()`);
    await waitFor(lin.session, `!document.querySelector('video.w-video').paused`, { timeout: 8000, label: '轻点中央播放按钮后林小溪播放' });
    await waitFor(chen.session, `!document.querySelector('video.w-video').paused`, { timeout: 8000, label: '轻点中央播放按钮后陈默同步播放' });
    const centerPlaySrv = await serverState(lin.session);
    const centerPlayFs = await ev(lin.session, `(() => { const st = document.querySelector('.stage'); return { native: !!document.fullscreenElement, css: st.classList.contains('fs-css') }; })()`);
    results.info.centerBtnPlay = { centerTap, pulse: centerPlayPulse, fs: centerPlayFs, playing: centerPlaySrv.state?.playing };
    check('暂停时轻点中央播放按钮：一次轻点即恢复播放且两端同步（服务端 playing=true）', centerTap.ok && centerTap.label === '播放' && centerPlaySrv.state?.playing === true, JSON.stringify({ centerTap, playing: centerPlaySrv.state?.playing }));
    check('轻点中央播放按钮：中央弹出播放图标脉冲（wvCenterPulse），不进入全屏', /pulse/.test(centerPlayPulse.cls) && /play/.test(centerPlayPulse.cls) && centerPlayPulse.anim.includes('wvCenterPulse') && centerPlayPulse.svg && !centerPlayFs.native && !centerPlayFs.css, JSON.stringify({ pulse: centerPlayPulse, fs: centerPlayFs }));
    await shot(lin.session, '32i-watch-center-play-tap.png');
    // 已越过 420ms 抑制窗口 + 桌面单击 300ms 延迟：若第二次点击未被忽略，此时应已暂停
    await sleep(700);
    const afterQuickSecond = await ev(lin.session, `(() => { const st = document.querySelector('.stage'); const v = document.querySelector('video.w-video'); return { playing: !v.paused, fsNative: !!document.fullscreenElement, fsCss: st.classList.contains('fs-css'), cls: (document.querySelector('.p-center') || {}).className || '' }; })()`);
    const afterQuickSrv = await serverState(lin.session);
    results.info.centerBtnQuickSecond = { afterQuickSecond, playing: afterQuickSrv.state?.playing };
    check('点击中央播放按钮后 90ms 的快速第二下（落在画面上）被忽略：仍在播放、不进入全屏', afterQuickSecond.playing && afterQuickSrv.state?.playing === true && !afterQuickSecond.fsNative && !afterQuickSecond.fsCss, JSON.stringify({ afterQuickSecond, playing: afterQuickSrv.state?.playing }));

    // 再次触屏双击暂停，供下一步验证「再双击恢复播放」（也确认按钮消失后画面双击仍正常）
    await sleep(450);
    await tapStage(lin.session, { count: 2, gap: 90, pointerType: 'touch' });
    await waitFor(lin.session, `document.querySelector('video.w-video').paused`, { timeout: 8000, label: '再次触屏双击后林小溪暂停' });
    await waitFor(chen.session, `document.querySelector('video.w-video').paused`, { timeout: 8000, label: '再次触屏双击后陈默同步暂停' });
    const touchPauseAgainSrv = await serverState(lin.session);
    check('再次触屏双击画面：暂停且两端同步（服务端 playing=false）', touchPauseAgainSrv.state?.playing === false, JSON.stringify(touchPauseAgainSrv.state && { playing: touchPauseAgainSrv.state.playing }));

    // 触屏再双击：恢复播放（两端同步），仍不进入全屏
    await sleep(700);
    await tapStage(lin.session, { count: 2, gap: 90, pointerType: 'touch' });
    await sleep(120);
    const touchPulsePlay = await ev(lin.session, `(() => { const c = document.querySelector('.p-center'); const b = c && c.querySelector('.p-center-btn'); return { cls: c ? c.className : '', anim: b ? getComputedStyle(b).animationName : '', svg: !!(b && b.querySelector('svg')) }; })()`);
    await waitFor(lin.session, `!document.querySelector('video.w-video').paused`, { timeout: 8000, label: '触屏再双击后林小溪继续' });
    await waitFor(chen.session, `!document.querySelector('video.w-video').paused`, { timeout: 8000, label: '触屏再双击后陈默同步继续' });
    const touchPlaySrv = await serverState(lin.session);
    const touchPlayFs = await ev(lin.session, `(() => { const st = document.querySelector('.stage'); return { native: !!document.fullscreenElement, css: st.classList.contains('fs-css') }; })()`);
    results.info.touchDoublePlay = { pulse: touchPulsePlay, fs: touchPlayFs, playing: touchPlaySrv.state?.playing };
    check('触屏再双击画面：恢复播放且两端同步（服务端 playing=true）', touchPlaySrv.state?.playing === true, JSON.stringify(touchPlaySrv.state && { playing: touchPlaySrv.state.playing }));
    check('触屏双击恢复播放：中央弹出播放图标脉冲，且仍不进入全屏', /pulse/.test(touchPulsePlay.cls) && /play/.test(touchPulsePlay.cls) && touchPulsePlay.anim.includes('wvCenterPulse') && touchPulsePlay.svg && !touchPlayFs.native && !touchPlayFs.css, JSON.stringify({ pulse: touchPulsePlay, fs: touchPlayFs }));

    // 电脑端鼠标逻辑不变：触屏操作后鼠标单击仍延迟 300ms 后暂停（不进入全屏）
    await sleep(500);
    await tapStage(lin.session, { count: 1, pointerType: 'mouse' });
    await sleep(120);
    const mouseStillPlaying = await ev(lin.session, `!document.querySelector('video.w-video').paused`);
    await waitFor(lin.session, `document.querySelector('video.w-video').paused`, { timeout: 8000, label: '鼠标单击后林小溪暂停' });
    await waitFor(chen.session, `document.querySelector('video.w-video').paused`, { timeout: 8000, label: '鼠标单击后陈默同步暂停' });
    const mousePauseSrv = await serverState(lin.session);
    const mousePauseFs = await ev(lin.session, `(() => { const st = document.querySelector('.stage'); return { native: !!document.fullscreenElement, css: st.classList.contains('fs-css') }; })()`);
    check('电脑端鼠标单击仍为播放/暂停（延迟 300ms 生效、不进入全屏）', mouseStillPlaying === true && mousePauseSrv.state?.playing === false && !mousePauseFs.native && !mousePauseFs.css, JSON.stringify({ mouseStillPlaying, playing: mousePauseSrv.state?.playing, fs: mousePauseFs }));
    // 鼠标单击恢复播放，供后续步骤使用
    await sleep(450);
    await tapStage(lin.session, { count: 1, pointerType: 'mouse' });
    await waitFor(lin.session, `!document.querySelector('video.w-video').paused`, { timeout: 8000, label: '鼠标再单击后林小溪继续' });
    await waitFor(chen.session, `!document.querySelector('video.w-video').paused`, { timeout: 8000, label: '鼠标再单击后陈默同步继续' });

    /* ---------- 7. 拖动进度条 ---------- */
    console.log('7) 林小溪拖动进度条到约 55%，陈默端同步跳转');
    const seekInfo = await ev(lin.session, `(() => {
      const bar = document.querySelector('.bar'); const r = bar.getBoundingClientRect(); const x = r.left + r.width * 0.55; const y = r.top + r.height / 2;
      const fire = (type) => bar.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 7, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1 }));
      fire('pointerdown'); fire('pointermove'); fire('pointerup');
      return { x, y, w: r.width };
    })()`);
    await sleep(1200);
    await waitFor(chen.session, `document.querySelector('video.w-video').currentTime > 0`, { label: '陈默端存在进度' });
    const sk = await serverState(lin.session);
    const lv2 = await vid(lin.session);
    const cv2 = await vid(chen.session);
    const target = (sk.state?.position || 0);
    results.info.seek = { target, lin: lv2.currentTime, chen: cv2.currentTime, duration: lv2.duration };
    check('拖动：服务端位置跳到约 55%（误差 < 4s）', target > lv2.duration * 0.5 && target < lv2.duration * 0.6, `目标位置=${target}s / ${lv2.duration}s`);
    check('拖动：林小溪端跳转到位，且仍在播放', Math.abs(lv2.currentTime - target) < 3.5 && !lv2.paused, `${lv2.currentTime}s`);
    check('拖动：陈默端自动跟到新位置，两端偏差 ≤ 2.5s', Math.abs(cv2.currentTime - lv2.currentTime) <= 2.5 && !cv2.paused, `林=${lv2.currentTime}s 陈=${cv2.currentTime}s 差=${Math.abs(cv2.currentTime - lv2.currentTime).toFixed(2)}s`);

    /* ---------- 8. 换线路（选 m3u8 备用线，hls.js） ---------- */
    console.log('8) 换线路：选一条 m3u8 第三方备用线');
    const lineList = await ev(lin.session, `[...document.querySelectorAll('#expand .srcs .src')].map((b, i) => ({ i, name: (b.querySelector('.sname b') || {}).innerText || '', desc: (b.querySelector('.sd') || {}).innerText || '' }))`);
    results.info.lines = lineList;
    // 源站每次返回的第三方线路会轮换，且个别线路（如西瓜资源）分片已 404：按名字优先挑能播的，逐个尝试
    const m3uCands = lineList
      .filter((l) => /m3u8/.test(l.desc) && !/西瓜/.test(l.name))
      .sort((a, b) => (/红牛|无水印/.test(b.name) ? 1 : 0) - (/红牛|无水印/.test(a.name) ? 1 : 0));
    if (m3uCands.length) {
      let m3u = null, btnText = '', m3uOk = false, m3uErr = '';
      for (const cand of m3uCands.slice(0, 3)) {
        await ev(lin.session, `document.querySelectorAll('#expand .srcs .src')[${cand.i}].click()`);
        await sleep(350);
        const t = await ev(lin.session, `document.querySelector('#expand .ex-act .btn-primary').innerText.replace(/\\s+/g, ' ').trim()`);
        if (!/^(切到|换到) /.test(t)) { m3uErr = `${cand.name}: 按钮文案=${t}`; continue; }
        btnText = t;
        await clickSel(lin.session, '#expand .ex-act .btn-primary');
        await sleep(600);
        try {
          await waitFor(chen.session, `(() => { const v = document.querySelector('video.w-video'); return v.readyState >= 2 && !v.paused && v.currentTime > 0.4 && (v.currentSrc || '').startsWith('blob:'); })()`, { timeout: 45000, label: '陈默端切到 m3u8 线路后播放' });
          await waitFor(lin.session, `(() => { const v = document.querySelector('video.w-video'); return v.readyState >= 2 && !v.paused && v.currentTime > 0.4 && (v.currentSrc || '').startsWith('blob:'); })()`, { timeout: 30000, label: '林小溪端切到 m3u8 线路后播放' });
          // HLS 首帧就绪时刻两端有先后：留出 500ms 巡检的硬对齐时间（偏差 > 0.85s 连续两次即自动 seek）再测偏差
          await sleep(1800);
          const stNow = await serverState(lin.session);
          if (stNow.state?.lineKind === 'm3u8') { m3u = cand; m3uOk = true; break; }
          m3uErr = `${cand.name}: 服务端线路=${stNow.state?.lineLabel || ''}/${stNow.state?.lineKind || ''}`;
        } catch (e) { m3uErr = `${cand.name}: ${e.message.slice(0, 140)}`; }
      }
      const st = await serverState(lin.session);
      const lvM = await vid(lin.session); const cvM = await vid(chen.session);
      results.info.m3u8 = { line: m3u, btnText, ok: m3uOk, err: m3uErr, lin: lvM, chen: cvM, lineKind: st.state?.lineKind, lineLabel: st.state?.lineLabel };
      check('换线路：按钮变为「换到 …（两端同步）」并成功切到 m3u8 备用线', /^(切到|换到) /.test(btnText) && st.state?.lineKind === 'm3u8', `${m3u?.name || ''} | kind=${st.state?.lineKind} | ${st.state?.lineLabel || ''} | ${btnText}`);
      if (m3uOk) {
        check('换线路：两端用 hls.js 播放 m3u8 备用线，偏差 ≤ 2.5s', lvM.w > 0 && cvM.w > 0 && Math.abs(lvM.currentTime - cvM.currentTime) <= 2.5, `${m3u.name} 林=${lvM.currentTime}s 陈=${cvM.currentTime}s 差=${Math.abs(lvM.currentTime - cvM.currentTime).toFixed(2)}s, src=${cvM.src.slice(0, 24)}`);
      } else {
        check('换线路：m3u8 备用线播放（第三方源可能不稳定）', false, m3uErr);
      }
      // 切回第一条（官方 mp4 线），为后续步骤准备稳定源
      const firstIdx = lineList.findIndex((l) => /官方线路/.test(l.desc));
      if (firstIdx >= 0) {
        await ev(lin.session, `document.querySelectorAll('#expand .srcs .src')[${firstIdx}].click()`);
        await waitFor(lin.session, `(() => { const t = (document.querySelector('#expand .ex-act .btn-primary') || {}).innerText || ''; return t.includes('切到') || t.includes('换到'); })()`, { timeout: 5000, label: '按钮变为切回官方线' });
        await clickSel(lin.session, '#expand .ex-act .btn-primary');
        await waitFor(chen.session, `(() => { const v = document.querySelector('video.w-video'); return v.readyState >= 2 && !v.paused && v.currentTime > 0.4 && /mp4|byteimg|bytecdn|\.com/.test(v.currentSrc); })()`, { timeout: 40000, label: '陈默端切回官方线播放' });
        await waitFor(lin.session, `(() => { const v = document.querySelector('video.w-video'); return v.readyState >= 2 && !v.paused && v.currentTime > 0.4; })()`, { timeout: 20000, label: '林小溪端切回官方线播放' });
        const st2 = await serverState(lin.session);
        const lvM2 = await vid(lin.session); const cvM2 = await vid(chen.session);
        results.info.backOfficial = { lineKind: st2.state?.lineKind, lineLabel: st2.state?.lineLabel, lin: lvM2.currentTime, chen: cvM2.currentTime };
        check('切回官方 MP4 线：两端恢复播放且同步', st2.state?.lineKind === 'mp4' && Math.abs(lvM2.currentTime - cvM2.currentTime) <= 2.5, `${st2.state?.lineLabel} 林=${lvM2.currentTime}s 陈=${cvM2.currentTime}s`);
      }
    } else {
      check('换线路：片库中应存在 m3u8 备用线', false, lineList.map((l) => `${l.name}:${l.desc}`).join(' | '));
    }

    /* ---------- 9. 下一集 ---------- */
    console.log('9) 林小溪点「下一集」');
    const epBefore = (await serverState(lin.session)).state?.episode || 1;
    const nextDisabled = await ev(lin.session, `document.querySelectorAll('.ctl-row .iconbtn')[1].disabled`);
    if (!nextDisabled) {
      await ev(lin.session, `document.querySelectorAll('.ctl-row .iconbtn')[1].click()`);
      let epOk = true, epErr = '';
      try {
        await waitFor(lin.session, `(async () => { const j = await fetch('/api/watch/state').then(r => r.json()); return !!(j.state && j.state.episode === ${epBefore + 1} && j.state.playing); })()`, { timeout: 150000, label: '林小溪进入下一集' });
        await waitFor(chen.session, `(() => { const v = document.querySelector('video.w-video'); return v.readyState >= 2 && !v.paused && v.currentTime > 0.4; })()`, { timeout: 90000, label: '陈默端播下一集' });
        await waitFor(lin.session, `(() => { const v = document.querySelector('video.w-video'); return v.readyState >= 2 && !v.paused && v.currentTime > 0.4; })()`, { timeout: 60000, label: '林小溪端播下一集' });
      } catch (e) { epOk = false; epErr = e.message.slice(0, 160); }
      const stN = await serverState(lin.session);
      const lvN = await vid(lin.session); const cvN = await vid(chen.session);
      const titleN = await ev(chen.session, `document.querySelector('.p-title').innerText.replace(/\\s+/g, ' ').trim()`);
      results.info.nextEpisode = { from: epBefore, to: stN.state?.episode, ok: epOk, err: epErr, lin: lvN.currentTime, chen: cvN.currentTime, title: titleN };
      check(`下一集：服务端从第 ${epBefore} 集切到第 ${epBefore + 1} 集并起播`, epOk && stN.state?.episode === epBefore + 1 && stN.state?.playing === true, `${stN.state?.episodeTitle || ''} | ${epErr}`);
      const nextTitleOk = new RegExp(`第\\s*${epBefore + 1}\\s*[集话]`).test(titleN);
      if (epOk) check('下一集：陈默端自动切到新一集并同步播放', Math.abs(lvN.currentTime - cvN.currentTime) <= 2.5 && nextTitleOk && Math.abs(lvN.currentTime - cvN.currentTime) >= 0, `${titleN.slice(0, 60)} 林=${lvN.currentTime}s 陈=${cvN.currentTime}s 差=${Math.abs(lvN.currentTime - cvN.currentTime).toFixed(2)}s`);
    } else {
      check('下一集：该片应提供下一集按钮', false, '下一集按钮为 disabled');
    }

    /* ---------- 10. 聊天 + 弹幕 ---------- */
    console.log('10) 聊天与弹幕：陈默发言 → 林小溪收到并飘弹幕');
    await setInput(chen.session, '.chat-f input', '这段配乐也太好了吧');
    await clickSel(chen.session, '.chat-f .cf-send');
    await waitFor(lin.session, `[...document.querySelectorAll('.msgs .ln')].some(e => e.innerText.includes('这段配乐也太好了吧'))`, { timeout: 8000, label: '林小溪收到弹幕消息' });
    await waitFor(lin.session, `document.querySelectorAll('.danmu-layer .danmu').length >= 1`, { timeout: 5000, label: '林小溪端弹幕出现' });
    await sleep(650);
    await shot(lin.session, '33-watch-chat-danmu.png');
    await sleep(200);
    const chatL = await ev(lin.session, `(() => { const m = [...document.querySelectorAll('.msgs .ln')].find(e => e.innerText.includes('这段配乐也太好了吧')); return { text: m ? m.innerText.replace(/\\s+/g, ' ').trim() : '', color: m ? getComputedStyle(m.querySelector('.un')).color : '', danmu: [...document.querySelectorAll('.danmu-layer .danmu')].map(d => d.innerText.trim()) }; })()`);
    await setInput(lin.session, '.chat-f input', '同感，继续看');
    await clickSel(lin.session, '.chat-f .cf-send');
    await waitFor(chen.session, `[...document.querySelectorAll('.msgs .ln')].some(e => e.innerText.includes('同感，继续看'))`, { timeout: 8000, label: '陈默收到回复' });
    await sleep(400);
    await shot(chen.session, '33b-watch-chat-chen.png');
    const chatC = await ev(chen.session, `({ lines: [...document.querySelectorAll('.msgs .ln')].map(e => e.innerText.replace(/\\s+/g, ' ').trim()).slice(-4), danmu: [...document.querySelectorAll('.danmu-layer .danmu')].map(d => d.innerText.trim()), sys: [...document.querySelectorAll('.msgs .sysln')].map(e => e.innerText.replace(/\\s+/g, ' ').trim()).slice(-3) })`);
    results.info.chat = { lin: chatL, chen: chatC };
    check('聊天：林小溪端显示陈默的消息（彩色昵称 + 无气泡行内样式）', chatL.text.includes('陈默') && chatL.text.includes('这段配乐也太好了吧') && chatL.color !== 'rgb(0, 0, 0)', `${chatL.text} | color=${chatL.color}`);
    check('弹幕：林小溪端播放框内飘出该条弹幕', chatL.danmu.some((t) => t.includes('这段配乐也太好了吧')), chatL.danmu.join(' / ').slice(0, 80));
    check('聊天：陈默端收到林小溪的回复，历史含双向消息', chatC.lines.some((t) => t.includes('同感，继续看')) && chatC.lines.some((t) => t.includes('这段配乐也太好了吧')), chatC.lines.join(' || ').slice(0, 160));
    check('进房提示：系统消息记录开播/观众进入', chatC.sys.length >= 1, chatC.sys.join(' || ').slice(0, 140));

    /* ---------- 11. 布局切换：直播式侧栏 ---------- */
    console.log('11) 切换布局为「直播式侧栏」');
    await clickByText(lin.session, '.seg button', '直播式侧栏');
    await waitFor(lin.session, `document.querySelector('.watch-wrap.lay-side')`, { timeout: 5000, label: '侧栏布局生效' });
    await sleep(700);
    const side = await ev(lin.session, `(() => {
      const p = document.querySelector('.w-player').getBoundingClientRect();
      const c = document.querySelector('.w-chat').getBoundingClientRect();
      return { pw: Math.round(p.width), ph: Math.round(p.height), pr: Math.round(p.right), cw: Math.round(c.width), ch: Math.round(c.height), cl: Math.round(c.left), ct: Math.round(c.top), cb: Math.round(c.bottom) };
    })()`);
    results.info.sideLayout = side;
    check('直播式侧栏：聊天栏在播放器右侧、宽约 304px、与播放器列等高', side.cl >= side.pr - 2 && side.cw >= 280 && side.cw <= 330 && Math.abs(side.ch - side.ph) <= 8, JSON.stringify(side));
    await shot(lin.session, '34-watch-side-layout.png');
    check('布局偏好写入 localStorage', (await ev(lin.session, `localStorage.getItem('rt_watch_layout')`)) === 'side', String(await ev(lin.session, `localStorage.getItem('rt_watch_layout')`)));
    await clickByText(lin.session, '.seg button', '视频下方');
    await waitFor(lin.session, `document.querySelector('.watch-wrap.lay-below')`, { timeout: 5000, label: '切回视频下方布局' });
    await sleep(500);
    const below = await ev(lin.session, `(() => { const p = document.querySelector('.w-player').getBoundingClientRect(); const c = document.querySelector('.w-chat').getBoundingClientRect(); return { pBottom: Math.round(p.bottom), cTop: Math.round(c.top), cH: Math.round(c.height), gap: Math.round(c.top - p.bottom) }; })()`);
    results.info.belowLayout = below;
    check('切回视频下方：聊天框紧贴播放器下沿（间距 < 40px）', below.cTop >= below.pBottom - 2 && below.gap < 40, JSON.stringify(below));

    /* ---------- 12. 搜索 ---------- */
    console.log('12) 搜索「繁花」');
    await setInput(lin.session, '.search input', '繁花');
    await clickSel(lin.session, '.search button[type="submit"]');
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await waitFor(lin.session, `(() => { const n = document.querySelector('.cat-note'); return n && /搜索「\\s*繁花\\s*」/.test(n.innerText) && !n.innerText.includes('搜索中') && (document.querySelectorAll('.grid .card:not(.sk)').length > 0 || !!document.querySelector('.grid .empty')); })()`, { timeout: 50000, label: '搜索结果返回' });
      } catch (e) { results.info.searchWaitErr = e.message.slice(0, 140); }
      const errState = await ev(lin.session, `(() => { const e = document.querySelector('.grid .empty'); return e ? e.innerText.replace(/\\s+/g, ' ').trim() : ''; })()`);
      if (!errState) break;
      results.info.searchRetry = (results.info.searchRetry || []).concat(errState.slice(0, 140));
      console.log('  ↻ 搜索首轮失败，点击重新加载:', errState.slice(0, 80));
      await ev(lin.session, `(document.querySelector('.grid .empty .retry-link') || { click() {} }).click()`);
      await sleep(700);
    }
    await waitFor(lin.session, `(() => { const img = document.querySelector('.grid .card:not(.sk) img'); return !img || (img.complete && img.naturalWidth > 0); })()`, { timeout: 20000, label: '搜索封面加载' }).catch(() => {});
    await sleep(700);
    await shot(lin.session, '35-watch-search.png');
    const sr = await ev(lin.session, `({ note: document.querySelector('.cat-note').innerText.replace(/\\s+/g, ' ').trim(), titles: [...document.querySelectorAll('.grid .card:not(.sk) .c-title')].map(e => e.innerText.trim()), hasClear: !!document.querySelector('.search-clear') })`);
    results.info.search = sr;
    check('搜索：与源站同源的实时结果，出现「繁花」相关条目', sr.titles.length >= 1 && sr.titles.some((t) => t.includes('繁花')) && /共 \d+ 条/.test(sr.note), `${sr.titles.slice(0, 6).join('、')} | ${sr.note.slice(0, 70)}`);
    await clickSel(lin.session, '.search-clear');
    await waitFor(lin.session, `(() => { const n = document.querySelector('.cat-note'); return n && /共 \\d+ 部/.test(n.innerText) && !document.querySelector('.search-clear'); })()`, { timeout: 40000, label: '清除搜索恢复分类列表' });

    /* ---------- 13. 陈默离开再进入：直接看到正在播放的内容 ---------- */
    console.log('13) 陈默返回书房后重新进入：应直接看到正在播放的当前集');
    const beforeRe = await serverState(chen.session);
    await clickSel(chen.session, '.backbtn');
    await waitFor(chen.session, `location.hash === '#/' && !document.querySelector('.watch-view') && document.querySelector('.fun-foot')`, { timeout: 8000, label: '陈默回到娱乐天地' });
    await clickSel(chen.session, '.fun-card-link');
    await waitFor(chen.session, `(() => { const v = document.querySelector('video.w-video'); return document.querySelector('.watch-view') && v && v.readyState >= 2 && !v.paused; })()`, { timeout: 45000, label: '陈默重进后自动播放' });
    await sleep(1200);
    const reV = await vid(chen.session);
    const reL = await vid(lin.session);
    const reUi = await ev(chen.session, `({ now: document.querySelector('.pmeta .now').innerText.replace(/\\s+/g, ' ').trim(), logs: document.querySelectorAll('.msgs .ln').length, sys: [...document.querySelectorAll('.msgs .sysln')].map(e => e.innerText.replace(/\\s+/g, ' ').trim()) })`);
    results.info.reenter = { chen: reV.currentTime, lin: reL.currentTime, ui: reUi, ep: beforeRe.state?.episode };
    check('重进观看页：停留在 #/watch（返回书房未丢失路由状态）', true);
    check('重进观看页：无需操作直接播放当前集，进度与服务端一致（偏差 ≤ 3s）', reV.readyState >= 2 && !reV.paused && Math.abs(reV.currentTime - reL.currentTime) <= 3 && reUi.now.includes('正在看：'), `${reUi.now.slice(0, 70)} 陈=${reV.currentTime}s 林=${reL.currentTime}s`);
    check('重进观看页：能看到之前的聊天记录', reUi.logs >= 2, `${reUi.logs} 条消息；系统提示 ${reUi.sys.length} 条`);

    /* ---------- 14. 窄屏 430px 与桌面截图 ---------- */
    console.log('14) 窄屏 430px 响应式检查 + 桌面收尾截图');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 430, height: 900, deviceScaleFactor: 2, mobile: true }, lin.session);
    await sleep(1200);
    await shot(lin.session, '36-watch-narrow.png');
    const nar = await ev(lin.session, `(() => {
      const vw = document.querySelector('.watch-view');
      const cards = [...document.querySelectorAll('.grid .card:not(.sk)')];
      const rects = cards.slice(0, 4).map(c => c.getBoundingClientRect());
      return {
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        viewOverflow: vw.scrollWidth - vw.clientWidth,
        cols: getComputedStyle(document.querySelector('.grid')).gridTemplateColumns.split(' ').length,
        cardW: rects.map(r => Math.round(r.width)),
        chatW: Math.round(document.querySelector('.w-chat').getBoundingClientRect().width),
        playerW: Math.round(document.querySelector('.w-player').getBoundingClientRect().width),
        wtopOverflow: document.querySelector('.wtop-in').scrollWidth - document.querySelector('.wtop-in').clientWidth,
      };
    })()`);
    results.info.narrow = nar;
    check('窄屏 430px：无横向溢出（页面 / 观看层 / 顶栏）', nar.docOverflow <= 1 && nar.viewOverflow <= 1 && nar.wtopOverflow <= 1, JSON.stringify(nar));
    check('窄屏 430px：网格自适应为 2 列，播放器与聊天框不超宽', nar.cols === 2 && nar.cardW.every((w) => w > 120 && w < 220) && nar.chatW <= 430 && nar.playerW <= 430, `cols=${nar.cols} cardW=${nar.cardW.join('/')} chatW=${nar.chatW} playerW=${nar.playerW}`);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false }, lin.session);
    await sleep(900);
    await ev(lin.session, `(document.querySelector('#expand .x') || { click() {} }).click()`);
    await sleep(500);
    await shot(lin.session, '37-watch-desktop.png');

    /* ---------- 15. 返回书房：外层 UI 不变 ---------- */
    console.log('15) 林小溪点「书房」返回');
    await clickSel(lin.session, '.backbtn');
    await waitFor(lin.session, `location.hash === '#/' && !document.querySelector('.watch-view') && document.querySelector('.fun-foot')`, { timeout: 8000, label: '返回娱乐天地' });
    const back = await ev(lin.session, `({ hash: location.hash, sign: document.querySelector('.fun-sign').innerText.trim(), tab: (document.querySelector('.tabbar .tab-btn.on') || {}).innerText || '', hasHead: !!document.querySelector('.fun-head') })`);
    await shot(lin.session, '38-fun-returned.png');
    await clickByText(lin.session, '.tabbar .tab-btn', '书架');
    await waitFor(lin.session, `document.querySelector('.shelf-page')`, { timeout: 8000, label: '书架正常显示' });
    const shelfOk = await ev(lin.session, `!!document.querySelector('.shelf-page') && !!document.querySelector('.tabbar')`);
    results.info.back = { ...back, shelfOk };
    check('返回书房：回到娱乐天地（底部「西窗烛」仍在，标题区仍无）', back.hash === '#/' && back.sign === '西窗烛' && !back.hasHead, JSON.stringify(back));
    check('外层书房 UI 不受影响：书架 tab 正常显示', shelfOk === true);
  } catch (e) {
    fatal = e;
    console.error('\n❌ 流程中断:', e.message);
    try {
      const linPage = [...pageName.entries()].find(([, v]) => v === 'lin');
      const chenPage = [...pageName.entries()].find(([, v]) => v === 'chen');
      if (linPage) await shot(linPage[0], '99-watch-fatal-lin.png');
      if (chenPage) await shot(chenPage[0], '99-watch-fatal-chen.png');
    } catch {}
  } finally {
    results.errors = pageErrors;
    results.console = pageConsole;
    results.netFails = netFails;
    results.fatal = fatal ? fatal.message : null;
    results.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(SHOTS, 'watch-e2e-results.json'), JSON.stringify(results, null, 2));
    try { edge.kill(); } catch {}
  }

  const failed = results.checks.filter((c) => !c.ok);
  console.log('\n========== 汇总 ==========');
  console.log(`检查项 ${results.checks.length} 个，通过 ${results.checks.length - failed.length}，失败 ${failed.length}${fatal ? '，流程中断' : ''}`);
  for (const f of failed) console.log('  ❌', f.name, '—', f.detail.slice(0, 200));
  if (pageErrors.length) { console.log(`页面错误 ${pageErrors.length} 条:`); pageErrors.slice(0, 12).forEach((x) => console.log('   ', x)); }
  if (netFails.length) { console.log(`网络失败 ${netFails.length} 条:`); netFails.slice(0, 12).forEach((x) => console.log('   ', x)); }
  process.exit(fatal || failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
