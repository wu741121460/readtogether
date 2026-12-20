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
 * 可调开关（state）：
 *   slowAMs         resolve-line(tA) 的延迟毫秒数（模拟源站慢，验证起播不跳片头）
 *   retryBadLeft    tRetry 还需返回几次坏地址（默认 1）
 *   resolveDelayMs  所有 resolve 调用的基础延迟（模拟上游慢）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const WORKS = [
  { id: 'w-series', title: '测试剧场', kind: 'series', year: 2026, remarks: '全 4 集', episodeCount: 4 },
  { id: 'w-movie', title: '测试电影', kind: 'movie', year: 2025, remarks: '正片', episodeCount: 1 },
];

function workById(id) {
  return WORKS.find((w) => w.id === id) || null;
}

function episodesOf(w) {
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
  const state = { slowAMs: 0, retryBadLeft: 1, retryBad: {}, resolveDelayMs: 0, calls: [] };
  let seq = 0;
  let base = '';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const epSuffix = (token) => {
    const m = /-(\d+)$/.exec(String(token || ''));
    return m ? m[1] : '1';
  };

  function lineOptions(token) {
    const suf = epSuffix(token);
    return [
      { provider_id: 'official', play_from: 'main', label: '官方线路 A', url_kind: 'mp4', url: 'resolve://tA', selected: true },
      { provider_id: 'official', play_from: 'backup', label: '官方线路 B', url_kind: 'mp4', url: 'resolve://tB' },
      // 重试线票据按集区分：每集第一次 resolve-line 都先返回坏地址（验证客户端自动重试 + 服务端强制重解析）
      { provider_id: 'official', play_from: 'retry', label: '官方重试线', url_kind: 'mp4', url: `resolve://tRetry:${suf}` },
    ];
  }

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const p = u.pathname;

      if (req.method === 'GET' && p === '/v1/browse/catalog') {
        const q = String(u.searchParams.get('q') || '').trim();
        state.calls.push(`catalog:${q}`);
        const cards = WORKS.filter((w) => !q || w.title.includes(q)).map((w) => ({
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
        return sendJson(res, 200, { episodes: episodesOf(w) });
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
        return sendJson(res, 200, { line_options: lineOptions(decodeURIComponent(mResolve[1])) });
      }

      if (req.method === 'POST' && p === '/v1/playback/resolve-line') {
        const body = await readBody(req);
        const ticket = String(body.ticket || '');
        state.calls.push(`resolve-line:${ticket}`);
        if (ticket === 'tA' && state.slowAMs) await sleep(state.slowAMs);
        if (state.resolveDelayMs) await sleep(state.resolveDelayMs);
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

      if ((req.method === 'GET' || req.method === 'HEAD') && p.startsWith('/media/')) {
        const rel = decodeURIComponent(p.slice('/media/'.length));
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
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
