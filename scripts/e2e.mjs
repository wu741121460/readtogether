/**
 * 端到端演示与自动验证脚本（无头 Edge + CDP，无第三方依赖）。
 * 前置：服务已启动（DEMO_MODE=1），且已执行 seed。
 * 运行：node scripts/e2e.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE_URL || 'http://localhost:8787';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const seed = JSON.parse(fs.readFileSync(path.join(root, 'data', 'samples', 'seed.json'), 'utf8'));
const EPUB = seed.books.epub;
const TXT = seed.books.txt;
const PDF = seed.books.pdf;
const SHOTS = path.join(root, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const DEBUG_PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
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
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        console.log('  [page exception]', d?.exception?.description || d?.text);
      } else if (msg.method === 'Runtime.consoleAPICalled' && (process.env.DEBUG_PAGE || ['error', 'warning'].includes(msg.params?.type))) {
        console.log('  [page console.' + msg.params.type + ']', (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 400));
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
async function ev(session, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, session);
  if (r.exceptionDetails) {
    throw new Error(`eval 失败: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}\n${expression.slice(0, 240)}`);
  }
  return r.result?.value;
}
async function waitFor(session, expr, { timeout = 25000, label = '' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      if (await ev(session, `Boolean(${expr})`)) return true;
    } catch {}
    await sleep(160);
  }
  throw new Error(`等待超时: ${label || expr}`);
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
  await sleep(350);
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }, session);
  const file = path.join(SHOTS, name);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  console.log('  📸', name);
}

let lastPage = null;
async function newPage({ width = 390, height = 844, dpr = 2, mobile = true } = {}) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: false });
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  lastPage = { session: sessionId };
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile }, sessionId);
  return { session: sessionId, targetId, browserContextId };
}

const demoLoginUrl = (user, next = '/') => `${BASE}/api/demo-login?as=${user}&next=${encodeURIComponent(next)}`;

async function openBookAs(page, user, bookId) {
  await cdp.send('Page.navigate', { url: demoLoginUrl(user, `/#/book/${bookId}`) }, page.session);
}

function annotationScript(bookId, p) {
  return `(async () => {
    const rt = window.__rt;
    const contents = rt.rendition.getContents()[0];
    const doc = contents.document;
    const p = doc.querySelectorAll('p')[${p.para}];
    if (!p) throw new Error('paragraph ${p.para} not found');
    const text = ${JSON.stringify(p.text)};
    const idx = p.textContent.indexOf(text);
    if (idx < 0) throw new Error('text not found: ' + text + ' in ' + p.textContent.slice(0, 40));
    const range = doc.createRange();
    range.setStart(p.firstChild, idx);
    range.setEnd(p.firstChild, idx + text.length);
    const cfi = contents.cfiFromRange(range);
    const res = await fetch('/api/books/${bookId}/annotations', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: ${JSON.stringify(p.type || 'highlight')}, cfi, text, note: ${JSON.stringify(p.note || '')}, color: ${JSON.stringify(p.color || 'yellow')}, tags: ${JSON.stringify(p.tags || [])}, visibility: ${JSON.stringify(p.visibility || 'shared')} })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(JSON.stringify(data));
    return { id: data.annotation.id, cfi };
  })()`;
}

async function main() {
  const profileDir = path.join(os.tmpdir(), 'rt-edge-profile-' + Date.now());
  console.log('启动无头 Edge…');
  const edge = spawn(EDGE, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-features=msEdgeSidebarV2',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profileDir}`,
    'about:blank',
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

  const results = {};
  try {
    /* ---------- 1. 登录页（匿名） ---------- */
    console.log('1) 登录页');
    const anon = await newPage();
    await cdp.send('Page.navigate', { url: BASE + '/' }, anon.session);
    await waitFor(anon.session, `document.querySelector('.auth-page')`);
    await sleep(600);
    await shot(anon.session, '01-login.png');

    /* ---------- 2. 苏木：打开 EPUB、写标注、读到后面 ---------- */
    console.log('2) 苏木打开 EPUB 并添加标注');
    const su = await newPage();
    await openBookAs(su, 'su', EPUB);
    await waitFor(su.session, `window.__rt && window.__rt.isReady && window.__rt.isReady()`, { label: '苏木阅读器就绪' });
    await sleep(500);
    // 回到第一章，保证脚本可重复运行
    await ev(su.session, `window.__rt.rendition.display('text/ch001.xhtml').then(() => true)`);
    await sleep(900);
    await ev(su.session, annotationScript(EPUB, { para: 0, text: '芳草鲜美，落英缤纷', type: 'highlight', color: 'yellow', tags: ['开篇'] }));
    await ev(su.session, annotationScript(EPUB, { para: 1, text: '土地平旷，屋舍俨然，有良田、美池、桑竹之属。', type: 'note', color: 'green', tags: ['待验证', '共读'], note: '豁然开朗的那一段，像极了我们第一次一起读的那个晚上。' }));
    await sleep(300);
    await ev(su.session, `(async () => {
      const rt = window.__rt;
      const cfi = rt.rendition.currentLocation().start.cfi;
      const res = await fetch('/api/books/${EPUB}/annotations', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ type:'bookmark', cfi, text:'', color:'blue', tags:[], visibility:'shared' }) });
      return (await res.json()).annotation.id;
    })()`);
    // 苏木往后读到约 62%
    await ev(su.session, `window.__rt.rendition.display(0.62).then(() => true)`);
    await sleep(1200);
    results.suPercent = await ev(su.session, `Math.round((window.__rt.rendition.currentLocation().start.percentage || 0) * 100)`);
    console.log('  苏木进度:', results.suPercent + '%');

    /* ---------- 3. 林溪：书架页 ---------- */
    console.log('3) 林溪的书架');
    const lin = await newPage();
    await cdp.send('Page.navigate', { url: demoLoginUrl('lin', '/') }, lin.session);
    await waitFor(lin.session, `document.querySelector('.shelf-page') && document.querySelector('.continue-card')`, { label: '书架加载' });
    await sleep(900);
    await shot(lin.session, '02-shelf.png');

    /* ---------- 4. 林溪：打开同一本书（从第一页开始） ---------- */
    console.log('4) 林溪打开同一本 EPUB');
    await ev(lin.session, `location.hash = '#/book/${EPUB}'`);
    await waitFor(lin.session, `window.__rt && window.__rt.isReady && window.__rt.isReady()`, { label: '林溪阅读器就绪' });
    await sleep(900);
    await waitFor(lin.session, `document.querySelector('.partner-pill.online')`, { timeout: 6000, label: '对方在线状态' }).catch(() => console.log('  (对方在线状态未出现，继续)'));
    await waitFor(lin.session, `document.querySelector('.legend-partner.online')`, { timeout: 6000, label: '底部常驻在线状态' }).catch(() => console.log('  (底部在线状态未出现，继续)'));

    // 读书时（菜单收起态）底部始终显示对方是否在线：苏木离开阅读页 → 离线；重新进入 → 在线
    const linFooterPresence = () => ev(lin.session, `(() => {
      const el = document.querySelector('.legend-partner');
      const st = document.querySelector('.legend-partner-state');
      return { text: el ? el.innerText : '', state: st ? st.innerText.trim() : '', online: !!el && el.classList.contains('online'), menus: document.querySelector('.reader').className };
    })()`);
    const readerPresenceOnline = await linFooterPresence();
    await shot(lin.session, '03a-reader-partner-online.png');
    await ev(su.session, `location.hash = '#/'`);
    await waitFor(su.session, `document.querySelector('.shelf-page') && !document.querySelector('.reader')`, { label: '苏木离开阅读页' });
    let readerPresenceOffline = null;
    for (let i = 0; i < 50; i++) {
      const p = await linFooterPresence();
      if (!p.online && p.state === '离线') { readerPresenceOffline = p; break; }
      await sleep(150);
    }
    await shot(lin.session, '03b-reader-partner-offline.png');
    await ev(su.session, `location.hash = '#/book/${EPUB}'`);
    await waitFor(su.session, `window.__rt && window.__rt.isReady && window.__rt.isReady()`, { timeout: 30000, label: '苏木重新进入共读' });
    await waitFor(su.session, `document.querySelector('.reader-top') && document.querySelector('.legend-partner.online')`, { timeout: 8000, label: '苏木阅读器就绪' });
    let readerPresenceAgain = null;
    for (let i = 0; i < 50; i++) {
      const p = await linFooterPresence();
      if (p.online && p.state === '在线') { readerPresenceAgain = p; break; }
      await sleep(150);
    }
    results.readerPresence = {
      online: readerPresenceOnline,
      offline: readerPresenceOffline,
      again: readerPresenceAgain,
      ok: Boolean(readerPresenceOnline.online && readerPresenceOnline.state === '在线' && /menus-closed/.test(readerPresenceOnline.menus) && readerPresenceOffline && readerPresenceOffline.state === '离线' && /menus-closed/.test(readerPresenceOffline.menus) && readerPresenceAgain && readerPresenceAgain.online && readerPresenceAgain.state === '在线'),
    };
    console.log('  阅读中底部在线状态:', results.readerPresence.ok ? '通过 ✓' : '未通过 ✗', JSON.stringify({ online: readerPresenceOnline.state, offline: readerPresenceOffline && readerPresenceOffline.state, again: readerPresenceAgain && readerPresenceAgain.state }));
    await sleep(600);

    // 林溪的划线 / 想法（含一条私密）
    await ev(lin.session, annotationScript(EPUB, { para: 1, text: '黄发垂髫，并怡然自乐。', type: 'note', color: 'pink', tags: ['喜欢'], note: '这句颜色真好，像水彩画里的黄昏。' }));
    await ev(lin.session, annotationScript(EPUB, { para: 0, text: '忽逢桃花林，夹岸数百步', type: 'highlight', color: 'blue', tags: ['灵感'], visibility: 'private', note: '' }));
    await sleep(1400);
    await sleep(1200);
    results.badgeCount = await ev(lin.session, `(() => { const b = document.querySelector('.reader-bar .badge'); return b ? b.innerText : '0'; })()`);
    console.log('  笔记角标数:', results.badgeCount);
    await shot(lin.session, '03-reader.png');

    /* ---------- 5. 选中文字 → 划线工具条 ---------- */
    console.log('5) 选中文字与划线工具条');
    const selected = await ev(lin.session, `(() => {
      const rt = window.__rt;
      const contents = rt.rendition.getContents()[0];
      const doc = contents.document;
      const p = doc.querySelectorAll('p')[0];
      const text = '复前行，欲穷其林。';
      const idx = p.textContent.indexOf(text);
      if (idx < 0) return 'not-found';
      const range = doc.createRange();
      range.setStart(p.firstChild, idx);
      range.setEnd(p.firstChild, idx + text.length);
      const sel = contents.window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      return sel.toString();
    })()`);
    console.log('  已选中:', selected);
    await waitFor(lin.session, `document.querySelector('.sel-bar')`, { timeout: 5000, label: '划线工具条' });
    await sleep(300);
    await shot(lin.session, '04-selection.png');
    // 点击第一个颜色 → 直接划线
    const beforeCount = await ev(lin.session, `fetch('/api/books/${EPUB}/annotations').then(r => r.json()).then(d => d.annotations.length)`);
    await ev(lin.session, `document.querySelector('.sel-bar .sel-dot').click()`);
    await sleep(900);
    const afterCount = await ev(lin.session, `fetch('/api/books/${EPUB}/annotations').then(r => r.json()).then(d => d.annotations.length)`);
    results.quickHighlight = { before: beforeCount, after: afterCount, ok: afterCount === beforeCount + 1 };
    console.log('  点击色块快速划线:', results.quickHighlight);
    await ev(lin.session, `(() => { const c = window.__rt.rendition.getContents()[0]; c.window.getSelection().removeAllRanges(); })()`);
    await sleep(2600); // 等提示消失再截笔记面板

    /* ---------- 6. 笔记面板 ---------- */
    console.log('6) 笔记面板');
    await ev(lin.session, `document.querySelectorAll('.reader-bar .bar-btn')[1].click()`);
    await waitFor(lin.session, `document.querySelector('.sheet .note-card')`, { label: '笔记面板' });
    await sleep(600);
    await shot(lin.session, '05-notes.png');
    results.noteCount = await ev(lin.session, `document.querySelectorAll('.sheet .note-card').length`);
    await ev(lin.session, `document.querySelector('.sheet .sheet-head .icon-btn').click()`);
    await sleep(400);

    /* ---------- 7. 设置面板 ---------- */
    console.log('7) 设置面板与主题切换');
    await ev(lin.session, `document.querySelectorAll('.reader-bar .bar-btn')[3].click()`);
    await waitFor(lin.session, `document.querySelector('.sheet .theme-swatches')`);
    await sleep(500);
    await shot(lin.session, '06-settings.png');
    // 切到「米黄」再截一张阅读页
    await ev(lin.session, `document.querySelectorAll('.sheet .swatch')[1].click()`);
    await sleep(300);
    await ev(lin.session, `document.querySelector('.sheet .sheet-head .icon-btn').click()`);
    await sleep(700);
    await shot(lin.session, '07-reader-sepia.png');
    // 切回纸白
    await ev(lin.session, `document.querySelectorAll('.reader-bar .bar-btn')[3].click()`);
    await sleep(300);
    await ev(lin.session, `document.querySelectorAll('.sheet .swatch')[0].click()`);
    await sleep(200);
    await ev(lin.session, `document.querySelector('.sheet .sheet-head .icon-btn').click()`);
    await sleep(500);

    /* ---------- 8. 实时翻页同步 ---------- */
    console.log('8) 实时翻页同步验证');
    const linBefore = await ev(lin.session, `window.__rt.preciseCfi()`);
    const suSelfBeforeTxt = await ev(su.session, `(() => { const el = document.querySelector('.legend-me'); return el ? el.innerText.trim() : ''; })()`);
    await ev(lin.session, `window.__rt.rendition.next().then(() => true)`);
    await sleep(1800);
    const linAfter = await ev(lin.session, `window.__rt.preciseCfi()`);
    const suAfter = await ev(su.session, `window.__rt.preciseCfi()`);
    results.sync = { linBefore: linBefore.slice(-30), linAfter: linAfter.slice(-30), suAfter: suAfter.slice(-30), ok: linAfter === suAfter && linAfter !== linBefore };
    console.log('  翻页同步:', results.sync.ok ? '通过 ✓' : '未通过 ✗', results.sync);

    // 8b. 跟随方（苏木）被带动后，应把自己的新进度回写给林溪界面
    await sleep(700);
    const suSelfAfterTxt = await ev(su.session, `(() => { const el = document.querySelector('.legend-me'); return el ? el.innerText.trim() : ''; })()`);
    const linSeesSuTxt = await ev(lin.session, `(() => { const el = document.querySelector('.legend-partner'); return el ? el.innerText.replace(/\\s+/g, ' ').trim() : ''; })()`);
    const pctNum = (s) => Number((/(\d+)%/.exec(s) || [])[1] || -1);
    results.followerEcho = {
      suSelfBefore: suSelfBeforeTxt,
      suSelfAfter: suSelfAfterTxt,
      linSeesSu: linSeesSuTxt,
      ok: pctNum(suSelfAfterTxt) > 0 && pctNum(suSelfAfterTxt) === pctNum(linSeesSuTxt) && pctNum(suSelfAfterTxt) !== pctNum(suSelfBeforeTxt),
    };
    console.log('  跟随方进度回写:', results.followerEcho.ok ? '通过 ✓' : '未通过 ✗', results.followerEcho);
    await sleep(400);
    await shot(lin.session, '14-follow-echo.png');
    if (process.env.DEBUG_RT) {
      const dbg = await ev(su.session, `(async () => {
        const r = window.__rt.rendition; const m = r.manager;
        const target = ${JSON.stringify(linAfter)};
        const out = { delta: m.layout.delta, scrollLeft: m.container.scrollLeft, pageCfi: r.currentLocation().start.cfi, target };
        const section = r.book.spine.get(target);
        out.sectionHref = section && section.href;
        try {
          const view0 = m.views.find(section);
          out.before = { hasView: !!view0, scrollLeft: m.container.scrollLeft };
          if (view0) { out.locOfBefore = view0.locationOf(target); out.rangeBefore = (() => { const rg = view0.contents.range(target); return rg ? rg.getBoundingClientRect().toJSON() : null; })(); }
        } catch (e) { out.beforeErr = e.message; }
        await r.display(target);
        await new Promise(res => setTimeout(res, 400));
        out.afterDirect = { cfi: r.currentLocation().start.cfi, scrollLeft: m.container.scrollLeft, delta: m.layout.delta };
        try {
          const view = m.views.find(section);
          out.viewFound = !!view;
          if (view) { out.locOf = view.locationOf(target); out.viewWidth = view.width(); }
          const contents = r.getContents()[0];
          const range = contents.range(target);
          out.rangeRect = range ? range.getBoundingClientRect().toJSON() : null;
          out.containerRect = m.container.getBoundingClientRect().toJSON();
          out.scrollWidth = m.container.scrollWidth;
        } catch (e) { out.err = e.message; }
        return JSON.stringify(out);
      })()`);
      console.log('DEBUG_RT', dbg);
    }

    /* ---------- 9. 暂停跟随 / 恢复跟随 ---------- */
    console.log('9) 暂停跟随与恢复跟随');
    await ev(lin.session, `document.querySelector('.follow-toggle').click()`);
    await sleep(300);
    const pausedToggleText = await ev(lin.session, `document.querySelector('.follow-toggle').innerText.trim()`);
    await ev(su.session, `window.__rt.rendition.display(0.8).then(() => true)`);
    await sleep(1600);
    const linPausedP = await ev(lin.session, `window.__rt.preciseCfi()`);
    const bannerText = await ev(lin.session, `document.querySelector('.follow-banner') ? document.querySelector('.follow-banner').innerText : ''`);
    const su80P = await ev(su.session, `window.__rt.preciseCfi()`);
    results.pause = { stayed: linPausedP !== su80P, bannerShown: !!bannerText, banner: bannerText.replace(/\n/g, ' '), pausedToggleText, togglePaused: pausedToggleText.includes('恢复跟随') };
    await shot(lin.session, '08-paused.png');
    await ev(lin.session, `document.querySelector('.follow-banner button').click()`);
    await sleep(2000);
    const linResumedP = await ev(lin.session, `window.__rt.preciseCfi()`);
    const su80After = await ev(su.session, `window.__rt.preciseCfi()`);
    const resumedToggleText = await ev(lin.session, `document.querySelector('.follow-toggle').innerText.trim()`);
    results.resume = { ok: linResumedP === su80After, linResumedP: linResumedP.slice(-30), su80P: su80After.slice(-30), resumedToggleText, toggleFollowing: resumedToggleText.includes('跟随中') };
    console.log('  暂停/恢复:', results.pause, results.resume);

    /* ---------- 10. 回到书架（含对方进度） ---------- */
    console.log('10) 书架快照（对方在读）');
    await ev(lin.session, `location.hash = '#/'`);
    await waitFor(lin.session, `document.querySelector('.shelf-page') && !document.querySelector('.reader')`);
    await sleep(900);
    await shot(lin.session, '09-shelf-active.png');

    /* ---------- 11. PDF：渲染与按页同步 ---------- */
    console.log('11) PDF 阅读与按页同步');
    await ev(lin.session, `location.hash = '#/book/${PDF}'`);
    await waitFor(lin.session, `(() => { const c = document.querySelector('.pdf-canvas'); return c && c.width > 0 && document.querySelector('.pdf-page-chip'); })()`, { label: 'PDF 渲染' });
    await sleep(600);
    await shot(lin.session, '10-pdf.png');
    await openBookAs(su, 'su', PDF);
    await waitFor(su.session, `(() => { const c = document.querySelector('.pdf-canvas'); return c && c.width > 0 && document.querySelector('.pdf-page-chip'); })()`, { label: '苏木 PDF 渲染' });
    await sleep(900);
    await ev(su.session, `document.querySelector('.pdf-zone.right').click()`);
    await sleep(1400);
    const linChip = await ev(lin.session, `document.querySelector('.pdf-page-chip').innerText`);
    const suChip = await ev(su.session, `document.querySelector('.pdf-page-chip').innerText`);
    await shot(lin.session, '11-pdf-synced.png');
    results.pdfSync = { linChip, suChip, ok: linChip.trim() === suChip.trim() && linChip.trim().startsWith('2') };
    await sleep(500);
    const suSeesLinTxt = await ev(su.session, `(() => { const el = document.querySelector('.legend-partner'); return el ? el.innerText.replace(/\\s+/g, ' ').trim() : ''; })()`);
    results.pdfEcho = { suSeesLin: suSeesLinTxt, ok: /林溪\s*(在线|离线)\s*67%/.test(suSeesLinTxt) };
    console.log('  PDF 同步:', results.pdfSync, 'PDF 跟随回写:', results.pdfEcho.ok ? '通过 ✓' : '未通过 ✗', results.pdfEcho.suSeesLin);

    /* ---------- 12. TXT → EPUB：目录校验 ---------- */
    console.log('12) TXT 自动转章节');
    await ev(lin.session, `location.hash = '#/book/${TXT}'`);
    await waitFor(lin.session, `window.__rt && window.__rt.isReady && window.__rt.isReady()`, { label: 'TXT 转换书就绪' });
    await sleep(600);
    await ev(lin.session, `document.querySelectorAll('.reader-bar .bar-btn')[0].click()`);
    await waitFor(lin.session, `document.querySelector('.sheet .toc-item')`);
    await sleep(500);
    const tocTexts = await ev(lin.session, `[...document.querySelectorAll('.sheet .toc-item')].map(n => n.innerText.replace(/\\n/g,' '))`);
    results.txtToc = tocTexts;
    await shot(lin.session, '12-txt-toc.png');
    await ev(lin.session, `document.querySelector('.sheet .sheet-head .icon-btn').click()`);
    await sleep(300);

    /* ---------- 14. 书架排序（最近打开置顶）与手动“已读完” ---------- */
    console.log('14) 书架排序与手动已读完');
    await ev(lin.session, `location.hash = '#/'`);
    await waitFor(lin.session, `document.querySelector('.shelf-page') && document.querySelectorAll('.book-tile').length >= 3`);
    await sleep(900);
    const orderBefore = await ev(lin.session, `[...document.querySelectorAll('.book-tile .tile-title')].map(e => e.innerText.trim())`);
    // 选最后一本（最早导入的那本 = EPUB）打开，再回到书架，它应该跑到第一位
    await ev(lin.session, `document.querySelectorAll('.book-tile')[document.querySelectorAll('.book-tile').length - 1].click()`);
    await waitFor(lin.session, `window.__rt && window.__rt.isReady && window.__rt.isReady()`, { label: '再次打开 EPUB' });
    await sleep(500);
    await ev(lin.session, `document.querySelectorAll('.reader-bar .bar-btn')[3].click()`);
    await waitFor(lin.session, `document.querySelector('.finish-toggle')`);
    const finishBefore = await ev(lin.session, `document.querySelector('.finish-toggle').innerText.trim()`);
    await ev(lin.session, `document.querySelector('.finish-toggle').click()`);
    await waitFor(lin.session, `document.querySelector('.finish-toggle.on')`, { label: '标记已读完' });
    await sleep(450);
    const finishAfter = await ev(lin.session, `document.querySelector('.finish-toggle').innerText.trim()`);
    await shot(lin.session, '15-finish-toggle.png');
    await ev(lin.session, `document.querySelector('.sheet .sheet-head .icon-btn').click()`);
    await sleep(250);
    await ev(lin.session, `location.hash = '#/'`);
    await waitFor(lin.session, `document.querySelector('.shelf-page') && document.querySelectorAll('.book-tile').length >= 3`);
    await sleep(900);
    const orderAfter = await ev(lin.session, `[...document.querySelectorAll('.book-tile .tile-title')].map(e => e.innerText.trim())`);
    const stampObj = JSON.parse(await ev(lin.session, `(() => { const t = document.querySelectorAll('.book-tile')[0]; const s = t && t.querySelector('.finished-stamp'); const sub = t && t.querySelector('.tile-sub'); return JSON.stringify({ title: t ? t.querySelector('.tile-title').innerText.trim() : '', stamp: s ? s.innerText.trim() : '', sub: sub ? sub.innerText.trim() : '' }); })()`));
    results.sortAndFinish = {
      orderBefore,
      orderAfter,
      finishBefore,
      finishAfter,
      stamp: stampObj,
      ok: orderBefore.length === 3 && orderAfter[0] === orderBefore[orderBefore.length - 1] && orderAfter[0] !== orderBefore[0] && finishBefore === '标记为已读完' && finishAfter === '已读完' && stampObj.stamp === '已读完' && stampObj.sub === '已读完',
    };
    console.log('  排序/手动已读完:', results.sortAndFinish.ok ? '通过 ✓' : '未通过 ✗', results.sortAndFinish);
    await shot(lin.session, '16-finished-shelf.png');

    /* ---------- 15. PDF 翻到末页自动“已读完” ---------- */
    console.log('15) PDF 末页自动已读完');
    await ev(su.session, `document.querySelector('.pdf-zone.right').click()`);
    await waitFor(su.session, `(() => { const c = document.querySelector('.pdf-page-chip'); return c && c.innerText.trim().startsWith('3'); })()`, { label: 'PDF 到最后一页' });
    await sleep(1000);
    const suPdfChip = await ev(su.session, `document.querySelector('.pdf-page-chip').innerText.trim()`);
    const suLegend = await ev(su.session, `(() => { const el = document.querySelector('.legend-me'); return el ? el.innerText.trim() : ''; })()`);
    const suPdfBook = JSON.parse(await ev(su.session, `(async () => { const r = await fetch('/api/books/${PDF}').then(x => x.json()); return JSON.stringify({ pct: r.book.myPercent, finishedAt: !!r.book.myFinishedAt }); })()`));
    await ev(su.session, `location.hash = '#/'`);
    await waitFor(su.session, `document.querySelector('.shelf-page') && document.querySelectorAll('.book-tile').length >= 3`);
    await sleep(900);
    const suPdfStampObj = JSON.parse(await ev(su.session, `(() => { const tiles = [...document.querySelectorAll('.book-tile')]; const t = tiles.find(x => x.querySelector('.tile-title').innerText.includes('Reading Together')); return t ? JSON.stringify({ first: document.querySelectorAll('.book-tile')[0].querySelector('.tile-title').innerText.trim(), stamp: (t.querySelector('.finished-stamp') || {}).innerText || '', sub: t.querySelector('.tile-sub').innerText.trim() }) : '{}'; })()`));
    results.autoFinishPdf = {
      chip: suPdfChip,
      legend: suLegend,
      book: suPdfBook,
      tile: suPdfStampObj,
      ok: suPdfChip.startsWith('3') && Number(suPdfBook.pct) >= 0.99 && suPdfBook.finishedAt && suPdfStampObj.stamp.trim() === '已读完' && suPdfStampObj.sub === '已读完',
    };
    console.log('  PDF 自动读完:', results.autoFinishPdf.ok ? '通过 ✓' : '未通过 ✗', results.autoFinishPdf);
    await shot(su.session, '17-pdf-finished.png');

    /* ---------- 16. 底部三栏 / 娱乐天地 / 我的 ---------- */
    console.log('16) 底部三栏、娱乐天地、我的资料');
    await ev(lin.session, `document.querySelector('.tab-btn[data-tab="fun"]').click()`);
    await waitFor(lin.session, `document.querySelector('.fun-page')`);
    await sleep(500);
    const funInfo = JSON.parse(await ev(lin.session, `JSON.stringify({ cards: document.querySelectorAll('.fun-card').length, soon: document.querySelectorAll('.soon-pill').length, tabs: [...document.querySelectorAll('.tab-btn')].map(b => b.innerText.trim()) })`));
    await shot(lin.session, '18-fun.png');
    await ev(lin.session, `document.querySelector('.tab-btn[data-tab="me"]').click()`);
    await waitFor(lin.session, `document.querySelector('.me-page') && document.querySelector('.invite-box .invite-code')`);
    await sleep(600);
    const eveningCode = (await ev(lin.session, `document.querySelector('.invite-box .invite-code').innerText.trim()`)).toUpperCase();
    const meInfo = JSON.parse(await ev(lin.session, `JSON.stringify({ name: document.querySelector('.profile-name').innerText.trim(), handle: document.querySelector('.profile-handle').innerText.trim(), room: document.querySelector('.room-current-name').innerText.trim(), hasPwd: !!document.querySelector('.pwd-old') })`));
    await shot(lin.session, '19-me.png');

    // 书房管理：两人在线状态（实时）；苏木离开页面后变离线，回来后又变在线
    const roomStatus = () => ev(lin.session, `Array.from(document.querySelectorAll('.room-member')).map((el) => ({ text: el.innerText.replace(/\\s+/g, ' ').trim(), status: el.querySelector('.room-member-status')?.textContent.trim() || '' }))`);
    const waitStatuses = async (want, count) => {
      for (let i = 0; i < 40; i++) {
        const st = await roomStatus();
        if (st.length === 2 && st.filter((m) => m.status === want).length === count) return st;
        await sleep(200);
      }
      return await roomStatus();
    };
    const presenceOnline = await waitStatuses('在线', 2);
    await shot(lin.session, '19b-room-presence.png');
    // 关闭苏木的标签页：连接断开，林溪页面上的“在线”应立即变成“离线”
    await cdp.send('Target.closeTarget', { targetId: su.targetId });
    const presenceOffline = await waitStatuses('离线', 1);
    await shot(lin.session, '19c-room-offline.png');
    // 重新打开苏木的页面，应恢复“在线”
    const suBack = await newPage();
    su.session = suBack.session;
    su.targetId = suBack.targetId;
    su.browserContextId = suBack.browserContextId;
    await cdp.send('Page.navigate', { url: demoLoginUrl('su', '/') }, su.session);
    await waitFor(su.session, `document.querySelector('.shelf-page')`, { timeout: 30000, label: '苏木回到书架' });
    const presenceAgain = await waitStatuses('在线', 2);
    const roomPresence = {
      online: presenceOnline,
      offline: presenceOffline,
      again: presenceAgain,
      ok: presenceOnline.filter((m) => m.status === '在线').length === 2
        && presenceOffline.filter((m) => m.status === '在线').length === 1
        && presenceOffline.filter((m) => m.status === '离线').length === 1
        && presenceAgain.filter((m) => m.status === '在线').length === 2,
    };
    results.roomPresence = roomPresence;
    console.log('  书房在线状态:', roomPresence.ok ? '通过 ✓' : '未通过 ✗', JSON.stringify(roomPresence.online.map((m) => m.text)));
    await ev(lin.session, `document.querySelector('.profile-edit-btn').click()`);
    await waitFor(lin.session, `document.querySelector('.me-name-input')`);
    await setInput(lin.session, '.me-name-input', '林小溪');
    await ev(lin.session, `document.querySelector('.tone-swatch[data-tone="rose"]').click()`);
    await sleep(200);
    await ev(lin.session, `document.querySelector('.profile-save-btn').click()`);
    await waitFor(lin.session, `(() => { const el = document.querySelector('.profile-name'); return el && el.innerText.trim() === '林小溪'; })()`, { label: '资料保存' });
    await sleep(350);
    const meAfter = JSON.parse(await ev(lin.session, `(async () => { const r = await fetch('/api/me').then(x => x.json()); return JSON.stringify({ displayName: r.user.displayName, avatarColor: r.user.avatarColor }); })()`));
    results.tabsAndProfile = {
      funInfo,
      meInfo,
      eveningCode,
      meAfter,
      ok: funInfo.cards === 2 && funInfo.soon === 2 && funInfo.tabs.join('/') === '书架/娱乐/我的' && meInfo.room === '晚间书房' && meInfo.hasPwd && eveningCode.length === 6 && meAfter.displayName === '林小溪' && meAfter.avatarColor === 'rose' && roomPresence.ok,
    };
    console.log('  三栏/娱乐/我的:', results.tabsAndProfile.ok ? '通过 ✓' : '未通过 ✗', results.tabsAndProfile);

    /* ---------- 17. 换书房 / 退出书房 / 第三位用户 / 改密码 ---------- */
    console.log('17) 换书房、退出、第三位用户');
    // 苏木：我的 → 新建书房（自动退出与林溪的旧书房）
    await ev(su.session, `document.querySelector('.tab-btn[data-tab="me"]').click()`);
    await waitFor(su.session, `document.querySelector('.me-page') && document.querySelector('.room-action-create')`);
    await ev(su.session, `document.querySelector('.room-action-create').click()`);
    await waitFor(su.session, `document.querySelector('.new-room-input')`);
    await setInput(su.session, '.new-room-input', '周末书房');
    await ev(su.session, `document.querySelector('.create-submit-btn').click()`);
    await waitFor(su.session, `document.querySelector('.confirm-card')`);
    const createConfirmTitle = await ev(su.session, `document.querySelector('.confirm-title').innerText.trim()`);
    await ev(su.session, `document.querySelector('.confirm-btn.danger').click()`);
    await waitFor(su.session, `(() => { const el = document.querySelector('.shelf-page .room-name'); return el && el.innerText.trim() === '周末书房'; })()`, { label: '苏木新书房' });
    await sleep(1000);
    const suNewRoom = JSON.parse(await ev(su.session, `JSON.stringify({ room: document.querySelector('.room-name').innerText.trim(), partner: document.querySelector('.partner-title').innerText.trim(), books: document.querySelectorAll('.book-tile').length, code: document.querySelector('.invite-chip .invite-code').innerText.trim(), chipLabel: document.querySelector('.invite-chip .invite-label').innerText.trim() })`));
    const weekendCode = suNewRoom.code.toUpperCase();
    await shot(su.session, '20-new-room-solo.png');

    // 林溪：刷新后应独自留在晚间书房，三本书都在
    await cdp.send('Page.reload', {}, lin.session);
    await waitFor(lin.session, `document.querySelector('.shelf-page') && document.querySelector('.partner-title')`, { timeout: 30000, label: '林溪书架刷新' });
    await sleep(1000);
    const linAfterSuLeft = JSON.parse(await ev(lin.session, `JSON.stringify({ room: document.querySelector('.room-name').innerText.trim(), partner: document.querySelector('.partner-title').innerText.trim(), books: document.querySelectorAll('.book-tile').length })`));
    await shot(lin.session, '21-evening-solo.png');

    // 陈默（新用户、尚无书房）：首次登录后在 Gate 页输入邀请码加入周末书房
    const chen = await newPage();
    await cdp.send('Page.navigate', { url: demoLoginUrl('chen', '/') }, chen.session);
    await waitFor(chen.session, `document.querySelector('.gate-page')`, { label: '陈默 Gate 页' });
    await sleep(500);
    await shot(chen.session, '22-gate-chen.png');
    await ev(chen.session, `document.querySelectorAll('.gate-tabs button')[1].click()`);
    await waitFor(chen.session, `document.querySelector('.gate-card .code-input')`);
    await setInput(chen.session, '.gate-card .code-input', weekendCode);
    await ev(chen.session, `document.querySelector('.gate-card .btn-primary').click()`);
    await waitFor(chen.session, `(() => { const el = document.querySelector('.shelf-page .room-name'); return el && el.innerText.trim() === '周末书房'; })()`, { label: '陈默加入周末书房' });
    await sleep(1000);
    const chenJoined = JSON.parse(await ev(chen.session, `JSON.stringify({ room: document.querySelector('.room-name').innerText.trim(), partner: document.querySelector('.partner-title').innerText.trim() })`));
    await waitFor(su.session, `(() => { const el = document.querySelector('.partner-title'); return el && el.innerText.includes('陈默'); })()`, { timeout: 8000, label: '苏木看到陈默加入' }).catch(() => {});
    const suSeesChen = await ev(su.session, `document.querySelector('.partner-title').innerText.trim()`);
    await shot(chen.session, '23-chen-joined.png');

    // 陈默（已在书房）：我的 → 输入邀请码加入其他书房 → 先退出周末书房再加入晚间书房
    await ev(chen.session, `document.querySelector('.tab-btn[data-tab="me"]').click()`);
    await waitFor(chen.session, `document.querySelector('.me-page') && document.querySelector('.room-action-join')`);
    await ev(chen.session, `document.querySelector('.room-action-join').click()`);
    await waitFor(chen.session, `document.querySelector('.join-code-input')`);
    await setInput(chen.session, '.join-code-input', eveningCode);
    await ev(chen.session, `document.querySelector('.join-submit-btn').click()`);
    await waitFor(chen.session, `document.querySelector('.confirm-card')`, { label: '加入确认弹窗' });
    const joinConfirm = JSON.parse(await ev(chen.session, `JSON.stringify({ title: document.querySelector('.confirm-title').innerText.trim(), desc: document.querySelector('.confirm-desc').innerText.replace(/\\s+/g, ' ').trim() })`));
    await ev(chen.session, `document.querySelector('.confirm-btn.danger').click()`);
    await waitFor(chen.session, `(() => { const el = document.querySelector('.shelf-page .room-name'); return el && el.innerText.trim() === '晚间书房'; })()`, { label: '陈默换到晚间书房' });
    await sleep(1000);
    const chenSwitched = JSON.parse(await ev(chen.session, `JSON.stringify({ room: document.querySelector('.room-name').innerText.trim(), partner: document.querySelector('.partner-title').innerText.trim(), books: document.querySelectorAll('.book-tile').length })`));
    await shot(chen.session, '24-chen-switched.png');
    await waitFor(su.session, `(() => { const el = document.querySelector('.partner-title'); return el && el.innerText.includes('等待对方加入'); })()`, { timeout: 8000, label: '苏木书房恢复单人' }).catch(() => {});
    const suAfterChenLeft = await ev(su.session, `document.querySelector('.partner-title').innerText.trim()`);

    // 陈默：修改密码（验证旧密码失效、新密码可登录，再改回演示密码）
    await ev(chen.session, `document.querySelector('.tab-btn[data-tab="me"]').click()`);
    await waitFor(chen.session, `document.querySelector('.pwd-old') && document.querySelector('.room-current-name')`);
    await sleep(400);
    await setInput(chen.session, '.pwd-old', 'readtogether123');
    await setInput(chen.session, '.pwd-new', 'chennew12345');
    await setInput(chen.session, '.pwd-confirm', 'chennew12345');
    await ev(chen.session, `document.querySelector('.pwd-save-btn').click()`);
    await sleep(1000);
    const pwdCheck = JSON.parse(await ev(chen.session, `(async () => {
      const login = (password) => fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'chen', password }) }).then(r => r.status);
      const oldStatus = await login('readtogether123');
      const newStatus = await login('chennew12345');
      const back = await fetch('/api/me/password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ oldPassword: 'chennew12345', newPassword: 'readtogether123' }) }).then(r => r.status);
      return JSON.stringify({ oldStatus, newStatus, back });
    })()`));

    // 陈默：退出当前书房 → 回到 Gate 页；林溪仍留在晚间书房且书都在
    await ev(chen.session, `document.querySelector('.room-leave-btn').click()`);
    await waitFor(chen.session, `document.querySelector('.confirm-card')`);
    const leaveConfirm = JSON.parse(await ev(chen.session, `JSON.stringify({ title: document.querySelector('.confirm-title').innerText.trim(), desc: document.querySelector('.confirm-desc').innerText.replace(/\\s+/g, ' ').trim() })`));
    await ev(chen.session, `document.querySelector('.confirm-btn.danger').click()`);
    await waitFor(chen.session, `document.querySelector('.gate-page')`, { label: '陈默退出后回到加入页' });
    await sleep(700);
    await shot(chen.session, '25-gate-after-leave.png');
    await waitFor(lin.session, `(() => { const el = document.querySelector('.partner-title'); return el && el.innerText.includes('等待对方加入'); })()`, { timeout: 8000, label: '林溪书房恢复单人' }).catch(() => {});
    const linAfterChenLeft = JSON.parse(await ev(lin.session, `JSON.stringify({ room: document.querySelector('.room-name').innerText.trim(), partner: document.querySelector('.partner-title').innerText.trim(), books: document.querySelectorAll('.book-tile').length })`));

    results.roomFlow = {
      createConfirmTitle, suNewRoom, linAfterSuLeft, chenJoined, suSeesChen, joinConfirm, chenSwitched, suAfterChenLeft, pwdCheck, leaveConfirm, linAfterChenLeft,
      ok: createConfirmTitle === '创建《周末书房》？'
        && suNewRoom.room === '周末书房' && suNewRoom.partner === '等待对方加入' && suNewRoom.books === 0 && suNewRoom.chipLabel === '邀请对方'
        && linAfterSuLeft.room === '晚间书房' && linAfterSuLeft.partner === '等待对方加入' && linAfterSuLeft.books === 3
        && chenJoined.room === '周末书房' && chenJoined.partner.includes('苏木') && suSeesChen.includes('陈默')
        && joinConfirm.title === '加入《晚间书房》？' && joinConfirm.desc.includes('周末书房') && joinConfirm.desc.includes('苏木')
        && chenSwitched.room === '晚间书房' && chenSwitched.partner.includes('林小溪') && chenSwitched.books === 3 && suAfterChenLeft.includes('等待对方加入')
        && pwdCheck.oldStatus === 401 && pwdCheck.newStatus === 200 && pwdCheck.back === 200
        && leaveConfirm.title === '退出《晚间书房》？' && leaveConfirm.desc.includes('林小溪') && linAfterChenLeft.room === '晚间书房' && linAfterChenLeft.partner === '等待对方加入' && linAfterChenLeft.books === 3,
    };
    console.log('  换书房/退出/第三位用户/改密码:', results.roomFlow.ok ? '通过 ✓' : '未通过 ✗', results.roomFlow);

    /* ---------- 18. 桌面端书架 ---------- */
    console.log('18) 桌面端适配');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false }, lin.session);
    await ev(lin.session, `location.hash = '#/'`);
    await waitFor(lin.session, `document.querySelector('.shelf-page') && !document.querySelector('.reader')`);
    await sleep(900);
    await shot(lin.session, '13-desktop-shelf.png');

    /* ---------- 19. 阅读手势：轻点两侧 / 中间菜单 / 滑动 / 键盘 ---------- */
    console.log('19) 阅读手势（轻点两侧翻页、中间呼出菜单、滑动、键盘）');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, lin.session);
    await ev(lin.session, `location.hash = '#/book/${EPUB}'`);
    await waitFor(lin.session, `window.__rt && window.__rt.isReady && window.__rt.isReady()`, { label: '手势测试就绪' });
    await sleep(700);
    await ev(lin.session, `window.__rt.rendition.display('text/ch001.xhtml').then(() => true)`);
    await sleep(1000);

    const cfi = () => ev(lin.session, `window.__rt.preciseCfi()`);
    // 用 CDP 原生触摸事件（不是合成事件），坐标是外层视口坐标，和真人手指一致
    const tap = async (x, y) => {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] }, lin.session);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, lin.session);
      await sleep(800);
    };
    const swipe = async (x1, x2, y = 620) => {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y, id: 1 }] }, lin.session);
      const steps = 6;
      for (let i = 1; i <= steps; i++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x1 + ((x2 - x1) * i) / steps, y, id: 1 }] }, lin.session);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, lin.session);
      await sleep(800);
    };
    const readerUi = () => ev(lin.session, `(() => {
      const root = document.querySelector('.reader');
      const cs = (sel) => getComputedStyle(document.querySelector(sel));
      const footEl = document.querySelector('.reader-foot');
      const foot = footEl.getBoundingClientRect();
      const partnerEl = document.querySelector('.legend-partner');
      const toggle = document.querySelector('.follow-toggle');
      const tRect = toggle ? toggle.getBoundingClientRect() : null;
      const tStyle = toggle ? getComputedStyle(toggle) : null;
      return {
        cls: root.className,
        topOpacity: cs('.reader-top').opacity,
        barOpacity: cs('.reader-bar').opacity,
        footVisible: foot.height > 30 && foot.top < innerHeight,
        footText: footEl.innerText,
        myText: (document.querySelector('.legend-me') || {}).innerText || '',
        partnerText: partnerEl ? partnerEl.innerText : '',
        partnerState: (document.querySelector('.legend-partner-state') || {}).innerText || '',
        partnerOnline: !!partnerEl && partnerEl.classList.contains('online'),
        toggleText: toggle ? toggle.innerText.trim() : '',
        toggleVisible: !!toggle && tRect.width > 20 && tRect.height > 10 && tRect.top >= 0 && tRect.bottom <= innerHeight
          && tStyle.visibility !== 'hidden' && tStyle.display !== 'none' && Number(tStyle.opacity) > 0.5,
        progressInteractive: cs('.progress-input').pointerEvents !== 'none',
      };
    })()`);

    const initialUi = await readerUi();
    const g0 = await cfi();
    await tap(340, 620);                        // 轻点右侧 → 下一页
    const gRight = await cfi();
    await tap(50, 620);                         // 轻点左侧 → 上一页
    const gLeftBack = await cfi();
    await tap(340, 620);                        // 再往后一页，确保跨页后坐标换算仍然正确
    await sleep(300);
    const gRight2 = await cfi();
    await tap(50, 620);
    await sleep(300);
    const gLeftBack2 = await cfi();
    await swipe(330, 70);                       // 左滑 → 下一页
    const gSwipe = await cfi();
    await swipe(70, 330);                       // 右滑 → 上一页
    const gSwipeBack = await cfi();

    // 初始：菜单收起，底部仍常驻章节与进度；轻点中间 → 浮出菜单栏；再点收起
    await tap(195, 620);
    const openedUi = await readerUi();
    await shot(lin.session, '27-reader-menus.png');
    await tap(195, 620);
    const closedUi = await readerUi();
    await shot(lin.session, '26-reader-immersive.png');

    // 键盘：主文档 → 下一页；iframe 内 → 上一页
    await ev(lin.session, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })); true`);
    await sleep(900);
    const gKeyRight = await cfi();
    await ev(lin.session, `(() => { const cs = window.__rt.rendition.getContents(); const c = cs[cs.length - 1]; (c.document.body || c.document.documentElement).dispatchEvent(new c.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })); return true; })()`);
    await sleep(900);
    const gKeyBack = await cfi();

    // PDF：初始只有底部进度；中间点按浮出/收起菜单；两侧热区翻页
    await ev(lin.session, `location.hash = '#/book/${PDF}'`);
    await waitFor(lin.session, `(() => { const c = document.querySelector('.pdf-canvas'); return c && c.width > 0 && document.querySelector('.pdf-page-chip'); })()`, { label: '手势测试 PDF 渲染' });
    await sleep(600);
    const pdfBefore = await ev(lin.session, `document.querySelector('.pdf-page-chip').innerText.trim()`);
    const pdfInitialUi = await readerUi();
    await ev(lin.session, `document.querySelector('.pdf-canvas').click()`);
    await sleep(450);
    const pdfChromeHidden = await ev(lin.session, `document.querySelector('.reader').classList.contains('menus-open')`);
    await ev(lin.session, `document.querySelector('.pdf-canvas').click()`);
    await sleep(450);
    const pdfChromeShown = await ev(lin.session, `!document.querySelector('.reader').classList.contains('menus-open')`);
    await ev(lin.session, `document.querySelector('.pdf-zone.right').click()`);
    await sleep(900);
    const pdfAfterRight = await ev(lin.session, `document.querySelector('.pdf-page-chip').innerText.trim()`);
    await ev(lin.session, `document.querySelector('.pdf-zone.left').click()`);
    await sleep(900);
    const pdfAfterLeft = await ev(lin.session, `document.querySelector('.pdf-page-chip').innerText.trim()`);
    const pnum = (st) => Number(String(st || '').split('/')[0].trim());

    results.gestures = {
      initialMenusClosed: /menus-closed/.test(initialUi.cls) && initialUi.topOpacity === '0' && initialUi.barOpacity === '0',
      footerAlwaysVisible: initialUi.footVisible && initialUi.myText.includes('我 ') && initialUi.myText.includes('%'),
      followAlwaysVisible: initialUi.toggleVisible && initialUi.toggleText.includes('跟随中'),
      progressDragAlwaysEnabled: initialUi.progressInteractive,
      partnerAreaAlwaysVisible: initialUi.partnerText.length > 0,
      tapRight: gRight !== g0,
      tapLeftBack: gLeftBack === g0,
      tapRightAgain: gRight2 === gRight,
      tapLeftBackAgain: gLeftBack2 === g0,
      swipeNext: gSwipe === gRight,
      swipeBack: gSwipeBack === g0,
      menusOpenOnMiddleTap: /menus-open/.test(openedUi.cls) && openedUi.topOpacity === '1' && openedUi.barOpacity === '1' && openedUi.footVisible,
      menusClosedAgain: /menus-closed/.test(closedUi.cls) && closedUi.topOpacity === '0' && closedUi.barOpacity === '0' && closedUi.footVisible,
      keyNext: gKeyRight === gRight,
      keyBack: gKeyBack === g0,
      pdfBefore,
      pdfAfterRight,
      pdfAfterLeft,
      pdfMenusOpen: pdfChromeHidden,
      pdfMenusClosed: pdfChromeShown,
      pdfFooterVisible: pdfInitialUi.footVisible,
    };
    results.gestures.ok = results.gestures.initialMenusClosed
      && results.gestures.footerAlwaysVisible
      && results.gestures.followAlwaysVisible
      && results.gestures.progressDragAlwaysEnabled
      && results.gestures.partnerAreaAlwaysVisible
      && results.gestures.tapRight && results.gestures.tapLeftBack
      && results.gestures.tapRightAgain && results.gestures.tapLeftBackAgain
      && results.gestures.swipeNext && results.gestures.swipeBack
      && results.gestures.menusOpenOnMiddleTap && results.gestures.menusClosedAgain
      && results.gestures.keyNext && results.gestures.keyBack
      && results.gestures.pdfMenusOpen && results.gestures.pdfMenusClosed && results.gestures.pdfFooterVisible
      && pnum(pdfAfterRight) === pnum(pdfBefore) + 1
      && pnum(pdfAfterLeft) === pnum(pdfBefore);
    console.log('  阅读手势:', results.gestures.ok ? '通过 ✓' : '未通过 ✗', results.gestures);

    fs.writeFileSync(path.join(SHOTS, 'e2e-results.json'), JSON.stringify(results, null, 2));
    console.log('\n===== 结果汇总 =====');
    console.log(JSON.stringify(results, null, 2));
  } catch (err) {
    console.error('E2E ERROR:', err.message);
    try {
      const dbg = await ev(
        lastPage.session,
        `JSON.stringify({ href: location.href, hasRt: typeof window.__rt, ready: window.__rt ? window.__rt.isReady() : null, iframes: document.querySelectorAll('iframe').length, opened: window.__rt ? window.__rt.book.opened : null, spine: window.__rt && window.__rt.book.spine ? window.__rt.book.spine.spineItems.length : -1, loc: (() => { try { return window.__rt.rendition.currentLocation().start.cfi; } catch (e) { return 'err:' + e.message; } })(), body: document.body.innerText.slice(0, 200) })`,
      );
      console.error('PAGE DEBUG:', dbg);
    } catch (e) {
      console.error('PAGE DEBUG failed:', e.message);
    }
    try {
      fs.writeFileSync(path.join(SHOTS, 'e2e-results.json'), JSON.stringify({ ...results, error: err.message }, null, 2));
    } catch {}
    process.exitCode = 1;
  } finally {
    try { cdp.ws.close(); } catch {}
    try { edge.kill(); } catch {}
    await sleep(400);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

main();
