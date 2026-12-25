/**
 * 一起看视频 · QA 用本地源站替身（模拟 kanju42.com 的 /v1/* 接口与媒体文件）。
 *
 * 仅用于自动化测试：通过 KANJU_ORIGIN 环境变量把服务端指向这里，
 * 使同步、换线、超时、重试等场景可以在本地确定性复现，不依赖第三方源站。
 *
 * 线路（每集）：
 *   official:main   官方线路 A（selected）
 *   official:backup 官方线路 B
 *   official:retry  官方重试线：首次 resolve-line 故意返回 404 坏地址，之后返回可用地址（验证强制重解析）
 *   official:stall  慢速线路：解析到始终不返回数据的媒体地址（模拟劣质线路加载卡死，验证卡顿看护与自动换线）
 *   另有 5 条第三方直连线路（含 1 条重复地址、1 条同 provider 不同地址），验证线路完整性与去重
 * 可调开关（state）：
 *   slowAMs          resolve-line(tA) 的延迟毫秒数（模拟源站慢，验证起播不跳片头）
 *   retryBadLeft     tRetry 还需返回几次坏地址（默认 1）
 *   resolveDelayMs   所有 resolve 调用的基础延迟（模拟上游慢）
 *   episodePageSize  选集接口每页最多返回多少条（>0 时强制分页，验证服务端翻页取全集）
 *   failSearchStatus 搜索接口直接返回该 HTTP 状态码（验证 4xx/5xx 的友好错误文案）
 *   officialLoginRequired 官方线路 resolve-line 一律返回 401 playback_user_session_required（复刻真实源站
 *                    要求登录后播放、官方线整体不可用的情况，验证服务端自动顺延到第三方直链）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const WORKS = [
  { id: 'w-series', title: '测试剧场', kind: 'series', year: 2026, remarks: '全 4 集', episodeCount: 4 },
  { id: 'w-movie', title: '测试电影', kind: 'movie', year: 2025, remarks: '正片', episodeCount: 1 },
  { id: 'w-variety', title: '测试综艺', kind: 'variety', year: 2026, remarks: '全 6 期', episodeCount: 6 },
  // 官方线需登录场景专用：未在其它用例出现过的全新票据 + 一条第三方直链（验证 401 自动顺延）
  { id: 'w-login', title: '测试登录限制', kind: 'series', year: 2026, remarks: '全 3 集', episodeCount: 3 },
  // 纯官方线作品：只有 ticket 线路、没有任何第三方直链，用来验证全部线路都不可用时的错误文案
  { id: 'w-offonly', title: '测试纯官方线', kind: 'movie', year: 2025, remarks: '正片', episodeCount: 1 },
  // 线路测速专用（默认不出现在片库/搜索里，仅通过接口直接测试）：含 404 坏线、慢线、快线，验证测速排序与默认选线
  { id: 'w-probe', title: '测试线路测速', kind: 'series', year: 2026, remarks: '全 2 集', episodeCount: 2 },
];

// 综艺：同一期号（number）对应多条视频，标题较长 —— 复刻线上综艺选集「同号多集」的数据形态
const VARIETY_EPS = [
  { number: 0, title: '2026-10-01 先导 上', token: 'tok-w-variety-1' },
  { number: 0, title: '2026-10-01 先导 下', token: 'tok-w-variety-2' },
  { number: 1, title: '2026-10-10 第1期 上 正片 超长标题测试', token: 'tok-w-variety-3' },
  { number: 1, title: '2026-10-10 第1期 下 正片', token: 'tok-w-variety-4' },
  { number: 2, title: '2026-10-17 第2期 上', token: 'tok-w-variety-5' },
  { number: 2, title: '2026-10-17 第2期 加更', token: 'tok-w-variety-6' },
];

function workById(id) {
  return WORKS.find((w) => w.id === id) || null;
}

function episodesOf(w) {
  if (w.id === 'w-variety') return VARIETY_EPS.map((e) => ({ ...e }));
  const n = w.episodeCount;
  return Array.from({ length: n }, (_, i) => ({
    number: i + 1,
    title: w.kind === 'movie' ? '正片' : `第${i + 1}集`,
    token: `tok-${w.id}-${i + 1}`,
  }));
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}

export async function startMockKanju({ mediaDir, mediaFile = 'trailer.mp4' } = {}) {
  const state = {
    slowAMs: 0,
    retryBadLeft: 1,
    retryBad: {},
    resolveDelayMs: 0,
    episodePageSize: 0,
    failSearchStatus: 0,
    officialLoginRequired: false,
    failResolve: false,
    // 匿名会话（复刻真实源站 POST /v1/users/anonymous → Set-Cookie ai_movie_session）：
    // officialLoginRequired=true 时，只有带着本替身签发过的会话 Cookie 的 resolve-line 才会成功；
    // anonymousDown=true 模拟源站匿名会话接口不可用（此时服务端应退回「直链优先」兜底）。
    anonymousDown: false,
    anonSessions: new Set(),
    anonSeq: 0,
    calls: [],
  };
  let seq = 0;
  let base = '';
  const hanging = new Set(); // 模拟卡顿线路：保持连接不返回数据，关闭时强制销毁避免 close 挂住
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const epSuffix = (token) => {
    const m = /-(\d+)$/.exec(String(token || ''));
    return m ? m[1] : '1';
  };

  function lineOptions(token) {
    const suf = epSuffix(token);
    if (String(token || '').startsWith('tok-w-login')) {
      return [
        { provider_id: 'official-login', play_from: 'main', label: '官方线路 A', url_kind: 'mp4', url: 'resolve://tLoginMain', selected: true },
        { provider_id: 'official-login', play_from: 'backup', label: '官方线路 B', url_kind: 'mp4', url: 'resolve://tLoginBackup' },
        { provider_id: 'altlogin', play_from: 'm3u8', label: '备用线路 甲', url_kind: 'unknown', url: `https://login-alt.example-hls.test/hls/${suf}/index.m3u8` },
      ];
    }
    if (String(token || '').startsWith('tok-w-offonly')) {
      return [
        { provider_id: 'official-only', play_from: 'main', label: '官方线路 A', url_kind: 'mp4', url: 'resolve://tOffMain', selected: true },
        { provider_id: 'official-only', play_from: 'backup', label: '官方线路 B', url_kind: 'mp4', url: 'resolve://tOffBackup' },
      ];
    }
    if (String(token || '').startsWith('tok-w-probe')) {
      // 坏线故意排在直链第一位：测速排序后应沉底，默认选线应跳过它
      return [
        { provider_id: 'official-probe', play_from: 'main', label: '官方线路 A', url_kind: 'mp4', url: 'resolve://tProbeMain', selected: true },
        { provider_id: 'altdead', play_from: 'm3u8', label: '坏线路（404）', url_kind: 'm3u8', url: `${base}/probe/dead/index.m3u8` },
        { provider_id: 'altslow', play_from: 'm3u8', label: '慢线路', url_kind: 'm3u8', url: `${base}/probe/slow/index.m3u8` },
        { provider_id: 'althang', play_from: 'm3u8', label: '超时线路', url_kind: 'm3u8', url: `${base}/probe/hang/index.m3u8` },
        { provider_id: 'altfast', play_from: 'm3u8', label: '快线路', url_kind: 'm3u8', url: `${base}/probe/fast/index.m3u8` },
      ];
    }
    return [
      { provider_id: 'official', play_from: 'main', label: '官方线路 A', url_kind: 'mp4', url: 'resolve://tA', selected: true },
      { provider_id: 'official', play_from: 'backup', label: '官方线路 B', url_kind: 'mp4', url: 'resolve://tB' },
      // 重试线票据按集区分：每集第一次 resolve-line 都先返回坏地址（验证客户端自动重试 + 服务端强制重解析）
      { provider_id: 'official', play_from: 'retry', label: '官方重试线', url_kind: 'mp4', url: `resolve://tRetry:${suf}` },
      { provider_id: 'official', play_from: 'stall', label: '慢速线路（模拟卡顿）', url_kind: 'mp4', url: 'resolve://tStall' },
      // 第三方直连线路（online 源站 url_kind 常为 unknown，地址以 .m3u8 结尾）
      { provider_id: 'altone', play_from: 'm3u8', label: '备用线路 一', url_kind: 'unknown', url: `https://alt1.example-hls.test/hls/${suf}/index.m3u8` },
      { provider_id: 'alttwo', play_from: 'm3u8', label: '备用线路 二', url_kind: 'unknown', url: `https://alt2.example-hls.test/hls/${suf}/index.m3u8` },
      { provider_id: 'altthree', play_from: 'm3u8', label: '备用线路 三', url_kind: 'unknown', url: `https://alt3.example-hls.test/hls/${suf}/index.m3u8` },
      { provider_id: 'altfour', play_from: 'm3u8', label: '备用线路 四', url_kind: 'unknown', url: `https://alt4.example-hls.test/hls/${suf}/index.m3u8` },
      // 与备用线路 一 相同地址（不同 provider）：服务端按播放地址去重，不应重复出现
      { provider_id: 'altdup', play_from: 'm3u8', label: '备用线路 重复地址', url_kind: 'unknown', url: `https://alt1.example-hls.test/hls/${suf}/index.m3u8` },
      // 同 provider/play_from 不同地址：服务端起唯一 key（追加 #2）保留两条
      { provider_id: 'altone', play_from: 'm3u8', label: '备用线路 一 · 备用域名', url_kind: 'unknown', url: `https://alt1b.example-hls.test/hls/${suf}/index.m3u8` },
    ];
  }

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const p = u.pathname;

      if (req.method === 'GET' && p === '/v1/browse/catalog') {
        const q = String(u.searchParams.get('q') || '').trim();
        state.calls.push(`catalog:${q}`);
        if (q && state.failSearchStatus) {
          return sendJson(res, state.failSearchStatus, { error: 'mock upstream failure' });
        }
        const cards = WORKS.filter((w) => w.id !== 'w-probe' && (!q || w.title.includes(q))).map((w) => ({
          id: w.id,
          title: w.title,
          year: w.year,
          content_kind: w.kind,
          remarks: w.remarks,
          poster_url: '',
          episode_count: w.episodeCount,
        }));
        return sendJson(res, 200, { cards });
      }

      const mEps = /^\/v1\/catalog\/([^/]+)\/episodes$/.exec(p);
      if (req.method === 'GET' && mEps) {
        const w = workById(decodeURIComponent(mEps[1]));
        if (!w) return sendJson(res, 404, { error: 'not found' });
        state.calls.push(`episodes:${w.id}`);
        const all = episodesOf(w);
        const qLimit = Math.max(1, Math.min(100, Number(u.searchParams.get('limit')) || 100));
        const pageSize = state.episodePageSize > 0 ? Math.min(qLimit, state.episodePageSize) : qLimit;
        const offset = Math.max(0, Number(u.searchParams.get('offset')) || 0);
        const slice = all.slice(offset, offset + pageSize);
        return sendJson(res, 200, {
          title: w.title,
          content_kind: w.kind,
          episode_count: all.length,
          episode_pagination: {
            offset,
            limit: pageSize,
            returned_count: slice.length,
            total_count: all.length,
            has_more: offset + slice.length < all.length,
          },
          episodes: slice,
        });
      }

      const mCat = /^\/v1\/catalog\/([^/]+)$/.exec(p);
      if (req.method === 'GET' && mCat) {
        const w = workById(decodeURIComponent(mCat[1]));
        if (!w) return sendJson(res, 404, { error: 'not found' });
        return sendJson(res, 200, {
          id: w.id,
          title: w.title,
          year: w.year,
          content_kind: w.kind,
          remarks: w.remarks,
          poster_url: '',
          episode_count: w.episodeCount,
          episodes: episodesOf(w),
        });
      }

      const mResolve = /^\/v1\/playback\/resolve\/([^/]+)$/.exec(p);
      if (req.method === 'GET' && mResolve) {
        if (state.resolveDelayMs) await sleep(state.resolveDelayMs);
        if (state.failResolve) return sendJson(res, 502, { error: 'upstream_unavailable', message: '片源解析暂不可用' });
        return sendJson(res, 200, { line_options: lineOptions(decodeURIComponent(mResolve[1])) });
      }

      if (req.method === 'POST' && p === '/v1/users/anonymous') {
        const body = await readBody(req);
        state.lastAnonId = String(body.anonymous_id || '');
        state.calls.push(`anonymous:${state.lastAnonId.slice(0, 24)}`);
        if (state.anonymousDown) return sendJson(res, 503, { error: 'anonymous_unavailable', message: '匿名会话暂时不可用' });
        state.anonSeq += 1;
        const sid = `mock-anon-${state.anonSeq}`;
        state.anonSessions.add(sid);
        res.setHeader('Set-Cookie', `ai_movie_session=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600; Secure`);
        return sendJson(res, 201, { object: 'user.session', user: { object: 'site.user', id: `user_${sid}`, display_name: '匿名访客' } });
      }

      if (req.method === 'POST' && p === '/v1/playback/resolve-line') {
        const body = await readBody(req);
        const ticket = String(body.ticket || '');
        state.calls.push(`resolve-line:${ticket}`);
        const sessVal = (/(?:^|;\s*)ai_movie_session=([^;]+)/.exec(String(req.headers.cookie || '')) || [])[1] || '';
        if (state.officialLoginRequired && !state.anonSessions.has(sessVal)) {
          // 复刻真实源站：官方 ticket 需要有效会话（匿名访客会话即可），没有会话一律 401 playback_user_session_required
          return sendJson(res, 401, {
            statusCode: 401,
            code: 'playback_user_session_required',
            state: 'login_required',
            message: '该内容需要登录后播放',
          });
        }
        if (ticket === 'tA' && state.slowAMs) await sleep(state.slowAMs);
        if (state.resolveDelayMs) await sleep(state.resolveDelayMs);
        if (ticket === 'tStall') {
          seq += 1;
          return sendJson(res, 200, { line: { url: `${base}/media/stall-hang-${seq}.mp4`, url_kind: 'mp4' } });
        }
        if (ticket.startsWith('tRetry')) {
          const left = state.retryBad[ticket] ?? state.retryBadLeft;
          if (left > 0) {
            state.retryBad[ticket] = left - 1;
            return sendJson(res, 200, { line: { url: `${base}/media/missing-retry.mp4`, url_kind: 'mp4' } });
          }
        }
        const tag = ticket.startsWith('tRetry') ? 'R' : ticket === 'tA' ? 'A' : ticket === 'tB' ? 'B' : 'X';
        seq += 1;
        return sendJson(res, 200, { line: { url: `${base}/media/${mediaFile}?line=${tag}&n=${seq}`, url_kind: 'mp4' } });
      }

      // 线路测速用本地 HLS 样例：快线（立即返回 200KB 分片）、慢线（每 250ms 滴 4KB）、坏线（404）、超时线（永不响应）
      if (req.method === 'GET' && p.startsWith('/probe/')) {
        const rest = p.slice('/probe/'.length);
        const playlist = (seg) => `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.0,\n${seg}\n#EXT-X-ENDLIST\n`;
        if (rest === 'dead/index.m3u8') {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          return res.end('not found');
        }
        if (rest === 'hang/index.m3u8') {
          // 一直不返回响应头：服务端测速 2.5s 超时后应判为 unknown（超时/测不准），排序需排在实测较慢的线之后
          res.on('close', () => {});
          return;
        }
        if (rest === 'fast/index.m3u8' || rest === 'slow/index.m3u8') {
          res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
          return res.end(playlist(rest.startsWith('fast') ? 'fast.ts' : 'slow.ts'));
        }
        if (rest === 'fast/fast.ts') {
          res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': String(200 * 1024), 'Cache-Control': 'no-store' });
          return res.end(Buffer.alloc(200 * 1024, 7));
        }
        if (rest === 'slow/slow.ts') {
          res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store' });
          const chunk = Buffer.alloc(4096, 3);
          const iv = setInterval(() => {
            try {
              res.write(chunk);
            } catch {}
          }, 250);
          const stop = () => clearInterval(iv);
          res.on('close', stop);
          res.on('error', stop);
          return;
        }
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('not found');
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && p.startsWith('/media/')) {
        const rel = decodeURIComponent(p.slice('/media/'.length));
        // 模拟劣质线路：连接建立后一直不返回数据（客户端会停在加载中）
        if (rel.startsWith('stall-')) {
          hanging.add(res);
          res.on('close', () => hanging.delete(res));
          return;
        }
        const file = path.join(mediaDir, rel);
        const safe = path.resolve(file).startsWith(path.resolve(mediaDir)) && fs.existsSync(file) && fs.statSync(file).isFile();
        if (!safe) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          return res.end('not found');
        }
        const stat = fs.statSync(file);
        const range = req.headers.range;
        const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
        if (range) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(range);
          let start = m && m[1] !== '' ? Number(m[1]) : 0;
          let end = m && m[2] !== '' ? Number(m[2]) : stat.size - 1;
          if (!m || start > end || start >= stat.size) {
            res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
            return res.end();
          }
          end = Math.min(end, stat.size - 1);
          res.writeHead(206, {
            ...headers,
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Content-Length': end - start + 1,
          });
          if (req.method === 'HEAD') return res.end();
          return fs.createReadStream(file, { start, end }).pipe(res);
        }
        res.writeHead(200, { ...headers, 'Content-Length': stat.size });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(file).pipe(res);
      }

      return sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      try {
        sendJson(res, 500, { error: String(err?.message || err) });
      } catch {}
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    url: base,
    state,
    close: () =>
      new Promise((resolve) => {
        for (const r of hanging) {
          try {
            r.destroy();
          } catch {}
        }
        hanging.clear();
        try {
          server.closeAllConnections?.();
        } catch {}
        server.close(() => resolve());
      }),
  };
}
