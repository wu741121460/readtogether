/**
 * kanju42.com 适配层（片库 / 搜索 / 选集 / 线路 / 取流）。
 *
 * 源站是 React SPA，数据全部来自 /v1/* JSON 接口，请求需带 HMAC-SHA256 签名：
 *   message = METHOD \n path?query \n timestamp \n nonce，密钥写在其前端脚本里。
 * 这里在服务端复刻签名并做内存缓存，浏览器只和我们自己的 /api/watch/* 通信。
 *
 * 取流链路：
 *   episodes(token) → GET /v1/playback/resolve/{token}?view=compact  （得到 line_options）
 *     · 官方线路（url_kind=mp4，url=resolve://<ticket>）→ POST /v1/playback/resolve-line {ticket}
 *     · 第三方线路（url_kind=m3u8，url 已是直链）→ 直接使用
 * 官方线路返回的是带时效签名的 CDN 地址（x-expires），过期后由服务端重新解析。
 */
import crypto from 'node:crypto';

// 源站地址与签名密钥；KANJU_ORIGIN / KANJU_SIGN_KEY 仅供自动化测试指向本地替身，线上不设置
const ORIGIN = process.env.KANJU_ORIGIN || 'https://kanju42.com';
const SIGN_KEY = process.env.KANJU_SIGN_KEY || '557d0e4ae929f438da6bd84412374e6086b8af09b3fed54bf22601d5bf8c54a0';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const CLIENT_HEADERS = {
  'x-ai-movie-client-name': 'kanju-web',
  'x-ai-movie-client-version': '1.0.0',
  'x-ai-movie-build-version': '2026.12',
  'x-ai-movie-protocol-version': '1',
};
const KINDS = new Set(['series', 'movie', 'variety', 'anime']);

export class WatchError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

/* ------------------------------ 运行时策略（管理后台功能开关） ------------------------------ */
// officialEnabled=false 时线路列表剔除官方线路（后台「启用官方线路」开关）；修改后由后台清空缓存即时生效
let runtimePolicy = { officialEnabled: true };
export function setKanjuPolicy(patch = {}) {
  runtimePolicy = { ...runtimePolicy, ...patch };
  return { ...runtimePolicy };
}
export function getKanjuPolicy() {
  return { ...runtimePolicy };
}

/* ------------------------------ 签名请求 ------------------------------ */

function sign(pathWithQuery, method, ts, nonce) {
  const u = new URL(ORIGIN + pathWithQuery);
  const msg = `${method}\n${u.pathname}${u.search}\n${ts}\n${nonce}`;
  return crypto.createHmac('sha256', SIGN_KEY).update(msg).digest('hex');
}

/* --------------------------- 源站匿名会话（访客 Cookie） --------------------------- */
// 源站对多数剧集（非试看集）要求「有会话」才允许解析官方线路，否则 resolve-line 返回 401 playback_user_session_required。
// 实测其网页端对每个访客都会自动创建匿名会话：POST /v1/users/anonymous {anonymous_id} → Set-Cookie ai_movie_session，
// 带上这个 Cookie 后官方线路即可正常解析。这里在服务端按需维护一份匿名会话（不依赖任何个人账号）：
// 快过期时提前重建；解析官方线路收到 401 时强制重建一次再试；源站若关闭匿名会话，自动退回「直链优先」的原有兜底。
let anonSession = { cookie: '', exp: 0, at: 0 };
let anonSessionInflight = null;

function parseSessionSetCookie(list) {
  let cookie = '';
  let exp = 0;
  for (const sc of list || []) {
    const m = /(?:^|;\s*)ai_movie_session=([^;]+)/.exec(String(sc || ''));
    if (!m) continue;
    cookie = `ai_movie_session=${m[1]}`;
    const ma = /max-age=(\d+)/i.exec(sc);
    const ex = /expires=([^;]+)/i.exec(sc);
    const exMs = ex ? Date.parse(ex[1]) : NaN;
    exp = ma ? Date.now() + Number(ma[1]) * 1000 : Number.isFinite(exMs) ? exMs : Date.now() + 24 * 3600 * 1000;
  }
  return { cookie, exp };
}

function mintAnonSession() {
  if (anonSessionInflight) return anonSessionInflight;
  anonSessionInflight = (async () => {
    try {
      const p = '/v1/users/anonymous';
      const ts = String(Date.now());
      const nonce = crypto.randomBytes(16).toString('hex');
      const res = await fetch(ORIGIN + p, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          Accept: 'application/json',
          Origin: ORIGIN,
          Referer: `${ORIGIN}/`,
          'X-AI-Movie-Site-Host': 'kanju42.com',
          'x-ai-movie-timestamp': ts,
          'x-ai-movie-nonce': nonce,
          'x-ai-movie-signature': sign(p, 'POST', ts, nonce),
          ...CLIENT_HEADERS,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ anonymous_id: `web_${crypto.randomUUID()}` }),
        signal: AbortSignal.timeout(12000),
      });
      const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      await res.text().catch(() => '');
      const { cookie, exp } = parseSessionSetCookie(setCookies);
      if (res.ok && cookie) {
        anonSession = { cookie, exp, at: Date.now() };
        officialLoginBlockedUntil = 0; // 拿到可用会话后解除旧的「官方线受限」冷却
        return cookie;
      }
      return '';
    } catch {
      return '';
    } finally {
      anonSessionInflight = null;
    }
  })();
  return anonSessionInflight;
}

async function ensureAnonSession({ force = false } = {}) {
  if (!force && anonSession.cookie && Date.now() < anonSession.exp - 60_000) return anonSession.cookie;
  if (force) anonSession = { cookie: '', exp: 0, at: 0 };
  return mintAnonSession();
}

async function upstream(pathWithQuery, { method = 'GET', body, timeout = 15000 } = {}) {
  const ts = String(Date.now());
  const nonce = crypto.randomBytes(16).toString('hex');
  const headers = {
    'User-Agent': UA,
    Accept: 'application/json',
    Origin: ORIGIN,
    Referer: `${ORIGIN}/`,
    'X-AI-Movie-Site-Host': 'kanju42.com',
    'x-ai-movie-timestamp': ts,
    'x-ai-movie-nonce': nonce,
    'x-ai-movie-signature': sign(pathWithQuery, method, ts, nonce),
    ...CLIENT_HEADERS,
  };
  if (anonSession.cookie) headers.Cookie = anonSession.cookie;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(ORIGIN + pathWithQuery, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, data, text };
}

async function upstreamJson(pathWithQuery, opts = {}) {
  const attempts = opts.method && opts.method !== 'GET' ? 1 : 2;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await upstream(pathWithQuery, opts);
      if (r.status >= 200 && r.status < 300 && r.data) return r.data;
      // 把源站状态码翻译成「发生了什么 + 怎么办」的提示：4xx 不重试；5xx 重试一次
      const st = r.status;
      const upCode = String(r.data?.code || '');
      const upState = String(r.data?.state || '');
      let msg;
      let status;
      let code = '';
      if (st === 401 || upCode === 'playback_user_session_required' || upState === 'login_required') {
        // 源站官方线路（resolve-line）要求登录源站账号后才能播放：resolver 会据此跳过官方线改用直链
        status = 502;
        code = 'playback_user_session_required';
        msg = '片源站要求登录后才能播放这条线路（401），请换一条备用线路试试';
      } else if (st === 404) {
        status = 404;
        msg = '片源站没有这部片或这一集了（404），请换一部片或刷新片库再试';
      } else if (st === 429) {
        status = 502;
        msg = '片源站请求太频繁（429），请等几秒再试，或换一条线路';
      } else if (st >= 500) {
        status = 502;
        msg = `片源站暂时不稳定（${st}），请等几秒重试，或换一条线路`;
      } else {
        status = 502;
        msg = `片源站暂时拒绝了请求（${st}），请稍后重试，或换一条线路`;
      }
      lastErr = new WatchError(msg, status);
      lastErr.code = code || upCode || String(st);
      if (st < 500 || code === 'playback_user_session_required') break;
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        lastErr = new WatchError('片源站响应超时（504），请稍后重试，或换一条线路', 504);
      } else {
        lastErr = new WatchError('连接片源站失败（可能是网络波动），请稍后重试，或换一条线路', 502);
      }
    }
  }
  throw lastErr || new WatchError('片源站暂时不可用，请稍后重试，或换一条线路', 502);
}

/* ------------------------------ 内存缓存 ------------------------------ */

const store = new Map(); // key -> { exp, value }
const inflight = new Map(); // key -> Promise（相同请求合并，避免并发穿透）

function cacheGet(key) {
  const hit = store.get(key);
  if (!hit) return undefined;
  if (hit.exp < Date.now()) {
    store.delete(key);
    return undefined;
  }
  return hit.value;
}

function cacheSet(key, value, ttlMs) {
  if (store.size > 400) {
    // 简单淘汰：清掉最早过期的 60 条
    const entries = [...store.entries()].sort((a, b) => a[1].exp - b[1].exp).slice(0, 60);
    for (const [k] of entries) store.delete(k);
  }
  store.set(key, { value, exp: Date.now() + ttlMs });
}

async function cached(key, ttlMs, fn) {
  const hit = cacheGet(key);
  if (hit !== undefined) return hit;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    try {
      const value = await fn();
      cacheSet(key, value, ttlMs);
      return value;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

/* ------------------------------ 数据映射 ------------------------------ */

export function normalizePoster(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('http://')) return `https://${s.slice(7)}`;
  return s;
}

function normalizeEpisodeCount(card) {
  const g = Array.isArray(card.playback_groups) ? card.playback_groups[0] : null;
  const n = Number(g?.episode_count ?? card.episode_count ?? 0);
  if (Number.isFinite(n) && n > 0) return n;
  return card.content_kind === 'movie' ? 1 : 0;
}

export function mapCard(c) {
  const kind = String(c?.content_kind || '');
  return {
    id: String(c?.id || ''),
    title: String(c?.title || '未命名'),
    year: c?.year ?? null,
    kind,
    remarks: String(c?.remarks || ''),
    poster: normalizePoster(c?.poster_url),
    episodes: normalizeEpisodeCount(c),
    playable: c?.availability ? c.availability.playable !== false && c.availability.state === 'playable' : true,
  };
}

function keepCard(card) {
  if (!card?.id) return;
  cacheSet(`card:${card.id}`, card, 60 * 60 * 1000);
}

function findCachedCard(id) {
  return cacheGet(`card:${id}`) || null;
}

/* ------------------------------ 片库 / 搜索 ------------------------------ */

export async function getCatalog(kind, page = 1, limit = 24) {
  const k = KINDS.has(kind) ? kind : 'series';
  const p = Math.max(1, Math.min(20, Number(page) || 1));
  const l = Math.max(1, Math.min(30, Number(limit) || 24));
  return cached(`catalog:${k}:${p}:${l}`, 30 * 60 * 1000, async () => {
    const data = await upstreamJson(
      `/v1/browse/catalog?kind=${encodeURIComponent(k)}&sort=heat_desc&page=${p}&limit=${l}`,
      { timeout: 18000 },
    );
    const cards = (data.cards || []).map(mapCard).filter((c) => c.id);
    cards.forEach(keepCard);
    return { kind: k, page: p, items: cards, hasMore: cards.length >= l };
  });
}

export async function searchCatalog(q) {
  const query = String(q || '').trim().slice(0, 40);
  if (!query) return { q: '', items: [] };
  return cached(`search:${query}`, 3 * 60 * 1000, async () => {
    const data = await upstreamJson(
      `/v1/browse/catalog?q=${encodeURIComponent(query)}&limit=24`,
      { timeout: 18000 },
    );
    const cards = (data.cards || []).map(mapCard).filter((c) => c.id);
    cards.forEach(keepCard);
    return { q: query, items: cards };
  });
}

/* ------------------------------ 选集 ------------------------------ */

export async function getEpisodes(workId) {
  const id = String(workId || '').trim();
  if (!id || id.length > 200) throw new WatchError('片目 ID 无效', 400);
  return cached(`eps:${id}`, 25 * 60 * 1000, async () => {
    // 源站选集接口按页返回（默认 100/页，综艺/短剧常超过 100 集）：
    // 依据 episode_pagination.has_more 继续翻页，最多 10 页（1000 集），后续页失败保留已取到的部分
    const LIMIT = 100;
    let meta0 = null;
    let rawEps = [];
    let offset = 0;
    for (let page = 0; page < 10; page++) {
      let data;
      try {
        data = await upstreamJson(
          `/v1/catalog/${encodeURIComponent(id)}/episodes?limit=${LIMIT}&offset=${offset}&fallback=default`,
          { timeout: 30000 },
        );
      } catch (err) {
        if (page === 0) {
          // 兜底：个别片目只有 /v1/catalog/{id} 会带出集列表
          const full = await upstreamJson(`/v1/catalog/${encodeURIComponent(id)}`, { timeout: 60000 });
          meta0 = full;
          rawEps = Array.isArray(full.episodes) ? full.episodes : [];
        }
        break;
      }
      if (!meta0) meta0 = data;
      const list = Array.isArray(data.episodes) ? data.episodes : [];
      rawEps = rawEps.concat(list);
      const pg = data.episode_pagination || {};
      const total = Number(pg.total_count ?? data.episode_count ?? meta0.episode_count) || 0;
      const hasMore = typeof pg.has_more === 'boolean' ? pg.has_more : list.length >= LIMIT;
      if (!list.length || !hasMore) break;
      offset += list.length;
      if (total && rawEps.length >= total) break;
    }
    const seenTokens = new Set();
    const episodes = rawEps
      .filter((e) => e && e.token && !seenTokens.has(String(e.token)) && seenTokens.add(String(e.token)))
      .map((e) => ({
        number: Number(e.number) || 0,
        title: String(e.title || (Number(e.number) ? `第${e.number}集` : '正片')),
        token: String(e.token),
      }))
      .sort((a, b) => a.number - b.number);
    if (!episodes.length) throw new WatchError('这部片暂时没有可播放的集，请换一部片试试', 404);
    const data = meta0;
    let meta = findCachedCard(id);
    if (!meta) {
      // 没有缓存过卡片信息时，再取一次详情补全标题与封面（失败不阻塞选集）
      try {
        const d = await upstreamJson(`/v1/catalog/${encodeURIComponent(id)}`, { timeout: 60000 });
        meta = mapCard(d);
        keepCard(meta);
      } catch {
        meta = { id, title: String(data.title || ''), year: null, kind: String(data.content_kind || ''), remarks: '', poster: '', episodes: episodes.length, playable: true };
      }
    }
    return {
      id,
      title: meta.title || String(data.title || '未命名'),
      year: meta.year ?? null,
      kind: meta.kind || String(data.content_kind || ''),
      remarks: meta.remarks || '',
      poster: meta.poster || '',
      episodeCount: Math.max(episodes.length, Number(data.episode_count) || 0),
      episodes,
    };
  });
}

/* ------------------------------ 线路 ------------------------------ */

function lineKeyOf(o) {
  return `${o.provider_id || 'src'}:${o.play_from || o.id || 'line'}`;
}

function mapLine(o, i) {
  const rawUrl = typeof o.url === 'string' ? o.url : '';
  const isHls =
    o.url_kind === 'm3u8' ||
    /m3u8/i.test(String(o.play_from || '') + String(o.url_kind || '')) ||
    /\.m3u8(\?|$)/i.test(rawUrl);
  const needsTicket = rawUrl.startsWith('resolve://');
  return {
    key: lineKeyOf(o),
    label: String(o.label || o.provider_name || `线路 ${i + 1}`),
    kind: isHls ? 'm3u8' : 'mp4',
    mode: needsTicket ? 'ticket' : 'direct',
    ticket: needsTicket ? rawUrl.slice('resolve://'.length) : '',
    url: !needsTicket ? rawUrl : '',
    selected: !!o.selected,
    official: !isHls && (needsTicket || /官方|official/i.test(String(o.provider_id || '') + String(o.label || ''))),
    quality: /4k/i.test(String(o.label)) ? '4K' : /1080/i.test(String(o.label)) ? '1080P' : /720|高清/.test(String(o.label)) ? '高清' : '',
  };
}

/* ------------------------------ 线路测速（第三方直链健康度） ------------------------------ */

// 第三方 m3u8 线路质量参差不齐：实测不少只有 20~150KB/s（卡顿的根源），个别分片 404 或整条超时。
// 这里在服务端并行探测每条直链「播放列表 → 首条分片」的响应与吞吐，按实测结果排序并标注：
//   fast(流畅) / ok(可用) / slow(较慢) / dead(不可用，播放列表或分片 4xx) / unknown(超时/网络失败，测不准)
// 官方线路（ticket）不在此探测（避免额外 resolve-line 调用与延迟），排序时默认优先、视为可靠。
const HEALTH_TTL = 5 * 60 * 1000;
const PROBE_PLAYLIST_TIMEOUT = 2500;
const PROBE_SEG_TIMEOUT = 2200;
const PROBE_MAX_BYTES = 64 * 1024;
const PROBE_CONCURRENCY = 14;
const PROBE_BUDGET = 8500;
const healthStore = new Map(); // token -> { at, map: Map<`${key}|${url}` -> health> }
const healthInflight = new Map();

function healthKey(l) {
  return `${l.key}|${l.url || ''}`;
}

// 排序优先级：fast(0) → ok(1) → slow(2) → 尚未测出(2.5) → unknown(3，超时/测不准) → dead(4，4xx 不可用)
// 实测能跑的慢线（几十 KB/s 仍能出画面）优先于探测超时的 unknown 线（多数是播放列表都拉不到的死线）。
function healthRank(status) {
  if (status === 'fast') return 0;
  if (status === 'ok') return 1;
  if (status === 'slow') return 2;
  if (status === 'unknown') return 3;
  if (status === 'dead') return 4;
  return 2.5;
}

/** 读取 url 的前若干字节并测 TTFB / 吞吐（超时前读到部分数据也按已读字节估算，用于识别慢线） */
async function readFirstBytes(url, { maxBytes = PROBE_MAX_BYTES, timeoutMs = PROBE_SEG_TIMEOUT } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const t0 = Date.now();
  let bytes = 0;
  let firstByteAt = 0;
  let http = 0;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: '*/*' },
      signal: ctl.signal,
      redirect: 'follow',
    });
    http = res.status;
    if (!res.ok) {
      try {
        ctl.abort();
      } catch {}
      return { ok: false, http, status: 'http', ms: Date.now() - t0 };
    }
    const reader = res.body?.getReader();
    if (reader) {
      while (bytes < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!firstByteAt) firstByteAt = Date.now();
        bytes += value?.length || 0;
        if (bytes >= maxBytes) {
          try {
            reader.cancel().catch(() => {});
          } catch {}
          break;
        }
      }
    }
    const total = Date.now() - t0;
    if (!bytes) return { ok: false, http, status: 'empty', ms: total };
    return { ok: true, http, bytes, ttfbMs: Math.max(1, firstByteAt - t0), ms: total };
  } catch (e) {
    const total = Date.now() - t0;
    if (bytes > 0) return { ok: true, http, bytes, ttfbMs: Math.max(1, firstByteAt - t0), ms: total };
    return { ok: false, http, status: e?.name === 'AbortError' || e?.name === 'TimeoutError' ? 'timeout' : 'neterr', ms: total };
  } finally {
    clearTimeout(timer);
  }
}

/** 探测单条第三方直链：播放列表（含 master → 清晰度子列表）→ 首条分片前 160KB */
async function probeDirectLine(l) {
  const checkedAt = Date.now();
  const url = String(l.url || '');
  if (!url) return { status: 'dead', kbps: 0, pingMs: null, detail: '无地址', checkedAt };
  let mediaUrl = url;
  let mediaText = '';
  let plMs = 0;
  try {
    const tPl = Date.now();
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: '*/*' },
      signal: AbortSignal.timeout(PROBE_PLAYLIST_TIMEOUT),
      redirect: 'follow',
    });
    plMs = Date.now() - tPl;
    if (!res.ok) {
      const dead = res.status >= 400 && res.status < 500;
      return { status: dead ? 'dead' : 'unknown', kbps: 0, pingMs: null, detail: `播放列表 HTTP ${res.status}`, checkedAt };
    }
    mediaText = await res.text();
  } catch {
    return { status: 'unknown', kbps: 0, pingMs: null, detail: '播放列表超时或连接失败', checkedAt };
  }
  let rows = mediaText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!rows.length) return { status: 'dead', kbps: 0, pingMs: null, detail: '播放列表为空', checkedAt };
  if (rows.some((s) => s.startsWith('#EXT-X-STREAM-INF'))) {
    const idx = rows.findIndex((s) => s.startsWith('#EXT-X-STREAM-INF'));
    const variant = rows.slice(idx + 1).find((s) => !s.startsWith('#'));
    if (variant) {
      try {
        mediaUrl = new URL(variant, url).href;
        const res2 = await fetch(mediaUrl, {
          headers: { 'User-Agent': UA, Accept: '*/*' },
          signal: AbortSignal.timeout(PROBE_PLAYLIST_TIMEOUT),
          redirect: 'follow',
        });
        if (!res2.ok) {
          const dead = res2.status >= 400 && res2.status < 500;
          return { status: dead ? 'dead' : 'unknown', kbps: 0, pingMs: null, detail: `清晰度列表 HTTP ${res2.status}`, checkedAt };
        }
        mediaText = await res2.text();
        rows = mediaText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      } catch {
        return { status: 'unknown', kbps: 0, pingMs: null, detail: '清晰度列表超时或连接失败', checkedAt };
      }
    }
  }
  const segs = rows.filter((s) => !s.startsWith('#'));
  if (!segs.length) return { status: 'dead', kbps: 0, pingMs: null, detail: '没有分片', checkedAt };
  let segUrl;
  try {
    segUrl = new URL(segs[0], mediaUrl).href;
  } catch {
    return { status: 'dead', kbps: 0, pingMs: null, detail: '分片地址无效', checkedAt };
  }
  const r = await readFirstBytes(segUrl, { maxBytes: PROBE_MAX_BYTES, timeoutMs: PROBE_SEG_TIMEOUT });
  if (!r.ok) {
    const dead = r.http >= 400 && r.http < 500;
    return {
      status: dead ? 'dead' : 'unknown',
      kbps: 0,
      pingMs: null,
      detail: r.http ? `分片 HTTP ${r.http}` : r.status === 'timeout' ? '分片超时' : '分片读取失败',
      checkedAt,
    };
  }
  const kbps = Math.max(1, Math.round(r.bytes / Math.max(0.05, r.ms / 1000) / 1024));
  const ttfb = r.ttfbMs || 0;
  const status = kbps >= 1500 && ttfb <= 1200 ? 'fast' : kbps >= 320 ? 'ok' : 'slow';
  return { status, kbps, pingMs: ttfb, playlistMs: plMs, detail: '', checkedAt };
}

async function probeLinesFor(token, lines, { force = false, onlyKey = '' } = {}) {
  const targets = lines.filter((l) => l.mode === 'direct' && l.url);
  if (!targets.length) return { at: Date.now(), map: new Map() };
  const prev = healthStore.get(token);
  const baseMap = new Map(prev?.map || []);
  const now = Date.now();
  const queue = targets.filter((l) => {
    if (onlyKey && l.key !== onlyKey) return false;
    const old = baseMap.get(healthKey(l));
    return force || !old || now - (old.checkedAt || 0) > HEALTH_TTL;
  });
  if (!queue.length) return prev || { at: now, map: baseMap };
  const flightKey = onlyKey ? `${token}|f:${onlyKey}` : token;
  if (healthInflight.has(flightKey)) return healthInflight.get(flightKey);
  const job = (async () => {
    const map = baseMap;
    let idx = 0;
    const worker = async () => {
      while (idx < queue.length) {
        const l = queue[idx++];
        let h;
        try {
          h = await probeDirectLine(l);
        } catch {
          h = { status: 'unknown', kbps: 0, pingMs: null, detail: '测速异常', checkedAt: Date.now() };
        }
        map.set(healthKey(l), h);
      }
    };
    let budgetTimer;
    const all = Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, queue.length) }, worker))
      .then(() => {
        clearTimeout(budgetTimer);
        const entry = { at: Date.now(), map };
        healthStore.set(token, entry);
        if (healthStore.size > 200) {
          for (const [k, v] of [...healthStore.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 40)) healthStore.delete(k);
        }
        healthInflight.delete(flightKey);
        return entry;
      })
      .catch(() => {
        clearTimeout(budgetTimer);
        healthInflight.delete(flightKey);
        return { at: Date.now(), map };
      });
    // 整体预算：超过预算先返回已测到的结果（其余线路按未测速处理），后台继续完成并回填缓存
    const budget = new Promise((resolve) => {
      budgetTimer = setTimeout(() => resolve({ at: Date.now(), map }), PROBE_BUDGET);
      if (typeof budgetTimer.unref === 'function') budgetTimer.unref();
    });
    return Promise.race([all, budget]);
  })();
  healthInflight.set(flightKey, job);
  return job;
}

/** 给线路挂上测速结果并排序：官方线在前（推荐优先），第三方直链按 流畅→可用→较慢→未测→超时未知→不可用 排序 */
function attachHealth(rawLines, entry) {
  const map = entry?.map;
  const withHealth = rawLines.map((l) => {
    const h = l.mode === 'direct' && map ? map.get(healthKey(l)) : null;
    if (!h) return { ...l };
    return { ...l, health: { status: h.status, kbps: h.kbps || 0, pingMs: h.pingMs ?? null, detail: h.detail || '' } };
  });
  const officials = withHealth.filter((l) => l.official);
  const directs = withHealth.filter((l) => !l.official);
  if (!directs.some((l) => l.health)) return withHealth;
  const idxOf = new Map(withHealth.map((l, i) => [l, i]));
  const sortedDirects = directs.slice().sort((a, b) => {
    const ra = healthRank(a.health?.status);
    const rb = healthRank(b.health?.status);
    if (ra !== rb) return ra - rb;
    if (ra <= 1) {
      const d = (b.health?.kbps || 0) - (a.health?.kbps || 0);
      if (d) return d;
    }
    return idxOf.get(a) - idxOf.get(b);
  });
  return [...officials, ...sortedDirects];
}

export async function getLines(episodeToken, { force = false, probe = false, focus = '', auth = false } = {}) {
  const token = String(episodeToken || '').trim();
  if (!token || token.length > 400) throw new WatchError('集数标识无效', 400);
  const key = `lines:${token}`;
  async function fetchLines() {
    // 源站匿名会话：带上会话 Cookie 后，非试看集的官方线路同样可以解析（未拿到会话也不影响后续直链兜底）
    await ensureAnonSession().catch(() => '');
    const data = await upstreamJson(
      `/v1/playback/resolve/${encodeURIComponent(token)}?view=compact`,
      { timeout: 25000 },
    );
    const raw = Array.isArray(data.line_options) ? data.line_options : [];
    // 源站一集通常有 20~30+ 条线路（多条官方 + 多家第三方直连）：
    // 按播放地址去重（不同 provider 可能指向同一地址），同 key 的重复项追加序号保证 lineKey 唯一，
    // 官方线路全部保留（推荐在前），第三方备用线路全部保留（最多 28 条），不再只截 3+3。
    const seenUrl = new Set();
    const keyCount = new Map();
    const mapped = [];
    for (const o of raw) {
      const l = mapLine(o, mapped.length);
      const sig = l.mode === 'ticket' ? `ticket:${l.ticket}` : String(l.url || '');
      if (!sig || sig === 'ticket:' || seenUrl.has(sig)) continue;
      seenUrl.add(sig);
      let uniqueKey = l.key;
      const c = keyCount.get(uniqueKey) || 0;
      keyCount.set(uniqueKey, c + 1);
      if (c > 0) uniqueKey = `${uniqueKey}#${c + 1}`;
      mapped.push({ ...l, key: uniqueKey });
    }
    const official = mapped.filter((l) => l.official).sort((a, b) => Number(b.selected) - Number(a.selected));
    const alt = mapped.filter((l) => !l.official).map((l) => ({ ...l, official: false }));
    return { token, lines: [...official.slice(0, 12), ...alt.slice(0, 28)] };
  }
  let raw;
  if (force) {
    // 强制重取（自动重试 / 换线失败 / 手动重新测速）：绕过 10 分钟线路缓存，用最新结果回填
    raw = await fetchLines();
    cacheSet(key, raw, 10 * 60 * 1000);
  } else {
    raw = await cached(key, 10 * 60 * 1000, fetchLines);
  }
  // 官方线路是否需要登录片源站：已有记录直接返回；auth=true（线路面板测速 / 慢线建议）时确认一次（与直链测速并行）
  const hasOfficial = raw.lines.some((l) => l.official);
  const needAuthCheck = auth && hasOfficial;
  const probeJob = probe ? probeLinesFor(token, raw.lines, { force, onlyKey: focus }) : Promise.resolve(healthStore.get(token));
  const authJob = needAuthCheck
    ? checkOfficialAuth(token, raw.lines, { force }).catch(() => null)
    : Promise.resolve(null);
  const [entry, authState] = await Promise.all([probeJob, authJob]);
  const officialAuth = authState || getOfficialAuth(token) || 'unknown';
  const attached = attachHealth(raw.lines, entry);
  const visible = runtimePolicy.officialEnabled ? attached : attached.filter((l) => !l.official);
  return { token, lines: visible, probedAt: entry?.at || 0, officialAuth };
}

// 官方线路可能因源站策略（例如要求登录源站账号后播放，resolve-line 返回 401 playback_user_session_required）
// 整体不可用：记住最近一次确认时间，短时间内直接优先第三方直链，避免每次起播/切集都白等一次 401。
// 注意：源站通常只对前几集（试看集）开放官方线路，后续集数一律 401「该内容需要登录后播放」，
// 因此除了全局标记，还按集记录官方线路的登录要求，供 /api/watch/lines 与前端线路列表提示使用。
let officialLoginBlockedUntil = 0;
const OFFICIAL_AUTH_TTL = 5 * 60 * 1000;
const officialAuthStore = new Map(); // episodeToken -> { state: 'login_required' | 'ok', at }

function rememberOfficialAuth(token, state) {
  if (!token) return;
  officialAuthStore.set(token, { state, at: Date.now() });
  if (officialAuthStore.size > 400) {
    for (const [k] of [...officialAuthStore.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 80)) officialAuthStore.delete(k);
  }
}

function getOfficialAuth(token) {
  const hit = officialAuthStore.get(token);
  if (!hit) return null;
  if (Date.now() - hit.at > OFFICIAL_AUTH_TTL) {
    officialAuthStore.delete(token);
    return null;
  }
  return hit.state;
}

// 判定某一集官方线路是否要求登录（供线路列表角标 / 慢线换线建议用）：
// 只试一条（优先推荐线，命中已解析缓存时不发请求）；只有明确收到 401 playback_user_session_required 才判为 login_required，
// 其它错误（429 / 404 / 网络超时）保持未知，不误报「需登录」；force=true 时忽略本地判定重新确认。
async function checkOfficialAuth(token, lines, { force = false } = {}) {
  const known = force ? null : getOfficialAuth(token);
  if (known) return known;
  const first = lines.find((l) => l.official && l.mode !== 'direct' && l.ticket);
  if (!first) return null;
  try {
    // 只做探测，不写入解析地址缓存（真正起播时再换一次签名地址即可，避免探测结果被当成可用线路复用）
    await resolveTicket(first, force, { noCache: true });
    rememberOfficialAuth(token, 'ok');
    return 'ok';
  } catch (e) {
    if (e?.code === 'playback_user_session_required') {
      rememberOfficialAuth(token, 'login_required');
      officialLoginBlockedUntil = Date.now() + 5 * 60 * 1000;
      return 'login_required';
    }
    return null;
  }
}

async function resolveTicket(l, force, { noCache = false } = {}) {
  const cacheKey = `play:${l.ticket}`;
  const hit = force || noCache ? undefined : cacheGet(cacheKey);
  if (hit) return hit;
  await ensureAnonSession().catch(() => '');
  let r;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      r = await upstreamJson('/v1/playback/resolve-line?view=compact', {
        method: 'POST',
        body: { ticket: l.ticket },
        timeout: 30000,
      });
      break;
    } catch (e) {
      // 会话过期 / 被源站注销：强制重建匿名会话后重试一次（仅第一次遇到 401 时）
      if (e?.code === 'playback_user_session_required' && attempt === 0) {
        const fresh = await ensureAnonSession({ force: true }).catch(() => '');
        if (fresh) continue;
      }
      throw e;
    }
  }
  const line = r?.line || {};
  const url = typeof line.url === 'string' ? line.url : '';
  if (!url || url.startsWith('resolve://')) {
    const e = new WatchError('这条线路暂时解析不出播放地址，请换一条线路试试', 502);
    e.code = 'line_unresolved';
    throw e;
  }
  let expiresAt = null;
  try {
    const exp = Number(new URL(url).searchParams.get('x-expires'));
    if (Number.isFinite(exp) && exp > 0) expiresAt = exp * 1000;
  } catch {}
  const out = {
    url,
    kind: /\.m3u8(\?|$)/i.test(url) || line.url_kind === 'm3u8' ? 'm3u8' : 'mp4',
    lineKey: l.key,
    lineLabel: l.label,
    expiresAt,
  };
  const ttl = expiresAt ? Math.max(30_000, expiresAt - Date.now() - 120_000) : 8 * 60 * 1000;
  if (!noCache) cacheSet(cacheKey, out, ttl);
  return out;
}

/**
 * 取可播地址：官方线路走 resolve-line 换带签名 CDN 地址；m3u8 备用线路直接用源站给的直链。
 * force=true 时绕过线路列表与票据地址缓存，重新向源站解析（客户端点重试或换线时使用）。
 *
 * 容错：所选线路解析失败（官方线 401 需登录、票据过期、单条线路异常）时自动顺延到其它线路
 * （用户指定/推荐 → 第三方 m3u8 直链 → 其余官方线），全部失败才报错，避免一条坏线路导致整集播不了。
 */
export async function resolvePlay(episodeToken, preferredKey, { force = false } = {}) {
  const token = String(episodeToken || '').trim();
  const loaded = await getLines(token, { force });
  let lines = loaded.lines;
  if (!lines.length) throw new WatchError('这部片暂时没有可用的线路，请换一部片或稍后再试', 404);
  const failed = new Set(); // 本轮已尝试失败的官方线路（测速后重试时不再重复 resolve-line）
  let probedOnce = lines.some((l) => l.mode === 'direct' && l.health);
  let lastErr = null;

  for (let round = 0; round < 2; round++) {
    const preferred = (preferredKey && lines.find((l) => l.key === preferredKey)) || null;
    const selected = lines.find((l) => l.selected) || lines[0];
    const loginBlocked = officialLoginBlockedUntil > Date.now();
    const directs = lines.filter((l) => l.mode === 'direct' && l.url);
    const usableDirects = directs.filter((l) => l.health?.status !== 'dead');
    const officialCount = lines.filter((l) => l.mode !== 'direct').length;
    const ordered = [];
    const add = (l) => {
      if (l && !ordered.includes(l)) ordered.push(l);
    };
    if (preferred) add(preferred);
    if (!loginBlocked) add(selected);
    // 直链按健康度排序（getLines 已排好：流畅 → 可用 → 未测 → 较慢 → 不可用）
    for (const l of lines) if (l.mode === 'direct') add(l);
    // 官方线放最后：已知需要登录时只在没有直链可用（或用户明确指定）时才会再尝试
    for (const l of lines) if (l.mode !== 'direct') add(l);

    let officialTries = 0;
    const hasDirect = usableDirects.length > 0;
    let needProbe = false;
    for (const l of ordered) {
      if (failed.has(l.key)) continue;
      if (l.mode === 'direct') {
        if (!l.url) continue;
        // 已知坏线（播放列表/分片 404 等）：只要还有其它直链或官方线可试就跳过，避免默认落到死线
        if (l.health?.status === 'dead' && (usableDirects.length > 0 || officialCount > 0)) continue;
        // 非用户明确指定、尚未测速且有多条直链：先测速再挑（避开死线/慢线，优先实测流畅的线）
        if (l !== preferred && !probedOnce && directs.length > 1) {
          needProbe = true;
          break;
        }
        return { url: l.url, kind: l.kind, lineKey: l.key, lineLabel: l.label, expiresAt: null };
      }
      // 用户明确指定的线路总试一次；有直链兜底时，其余官方线在已确认「需要登录」（全局或本集）或已失败 3 次后不再逐个尝试
      // （没有直链可用时必须把官方线试完，才能给出准确的失败原因）
      const explicit = l === preferred || (!preferred && l === selected && getOfficialAuth(token) !== 'login_required');
      if (!explicit && hasDirect && (officialLoginBlockedUntil > Date.now() || getOfficialAuth(token) === 'login_required' || officialTries >= 3)) continue;
      officialTries += 1;
      try {
        const out = await resolveTicket(l, force);
        rememberOfficialAuth(token, 'ok');
        return out;
      } catch (e) {
        failed.add(l.key);
        lastErr = e;
        if (e?.code === 'playback_user_session_required') {
          officialLoginBlockedUntil = Date.now() + 5 * 60 * 1000;
          rememberOfficialAuth(token, 'login_required');
        }
      }
    }
    if (needProbe && !probedOnce) {
      const entry = await probeLinesFor(token, lines, { force: false });
      lines = attachHealth(lines, entry);
      probedOnce = true;
      continue;
    }
    break;
  }
  if (lastErr) throw lastErr;
  throw new WatchError('这部片暂时没有可用的线路，请换一部片或稍后再试', 404);
}

/* ------------------------------ 封面代理 ------------------------------ */

const IMG_HOSTS = [
  'baidu.com',
  'bdimg.com',
  'bdstatic.com',
  'doubanio.com',
  'byteimg.com',
  'bytecdn.cn',
  'hdslb.com',
  'alicdn.com',
  '126.net',
  'qpic.cn',
  'ykimg.com',
  'bcebos.com',
  'mmbiz.qpic.cn',
];
const imgCache = new Map(); // url -> { buf, type, exp }

export function isAllowedImageUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return IMG_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

export async function fetchImage(raw) {
  if (!isAllowedImageUrl(raw)) throw new WatchError('不支持的图片地址', 400);
  const hit = imgCache.get(raw);
  if (hit && hit.exp > Date.now()) return hit;
  const res = await fetch(raw, {
    headers: { 'User-Agent': UA, Accept: 'image/*,*/*;q=0.8', Referer: `${ORIGIN}/` },
    signal: AbortSignal.timeout(12000),
    redirect: 'follow',
  });
  if (!res.ok) throw new WatchError(`封面源返回 ${res.status}`, 502);
  const type = String(res.headers.get('content-type') || '').split(';')[0] || 'image/jpeg';
  if (!type.startsWith('image/')) throw new WatchError('封面源返回的不是图片', 502);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 4 * 1024 * 1024) throw new WatchError('封面过大', 502);
  const entry = { buf, type, exp: Date.now() + 12 * 60 * 60 * 1000 };
  if (imgCache.size > 300) {
    for (const [k, v] of [...imgCache.entries()].sort((a, b) => a[1].exp - b[1].exp).slice(0, 50)) imgCache.delete(k);
  }
  imgCache.set(raw, entry);
  return entry;
}


/* ------------------------------ 管理后台辅助（只读快照 / 运维操作） ------------------------------ */

export function getAnonSessionStatus() {
  const exp = Number(anonSession.exp || 0);
  const valid = Boolean(anonSession.cookie) && Date.now() < exp - 60_000;
  return {
    hasSession: Boolean(anonSession.cookie),
    valid,
    expiresAt: exp,
    renewedAt: Number(anonSession.at || 0),
    remainingMs: Math.max(0, exp - Date.now()),
  };
}

export async function renewAnonSession({ force = false } = {}) {
  const before = getAnonSessionStatus();
  const cookie = await ensureAnonSession({ force }).catch(() => '');
  return { ok: Boolean(cookie), before, after: getAnonSessionStatus() };
}

export function getOfficialAuthSnapshot() {
  const t = Date.now();
  const out = [];
  for (const [token, v] of officialAuthStore) {
    if (t - Number(v.at || 0) > OFFICIAL_AUTH_TTL) continue;
    out.push({ token, state: v.state, at: Number(v.at || 0) });
  }
  return out;
}

export function getHealthSnapshot() {
  const entries = [];
  for (const [token, e] of healthStore) {
    const lines = [];
    for (const [key, h] of e.map || []) {
      lines.push({
        key,
        status: h.status,
        kbps: Number(h.kbps || 0),
        pingMs: h.pingMs ?? null,
        detail: h.detail || '',
        checkedAt: Number(h.checkedAt || 0),
      });
    }
    entries.push({ token, at: Number(e.at || 0), lines });
  }
  entries.sort((a, b) => b.at - a.at);
  return entries;
}

export function getHealthSummary() {
  const counts = { fast: 0, ok: 0, slow: 0, unknown: 0, dead: 0, total: 0 };
  let latestAt = 0;
  for (const [, e] of healthStore) {
    if (Number(e.at || 0) > latestAt) latestAt = Number(e.at);
    for (const h of (e.map || new Map()).values()) {
      if (counts[h.status] === undefined) counts[h.status] = 0;
      counts[h.status] += 1;
      counts.total += 1;
    }
  }
  return { ...counts, latestAt };
}

export function clearKanjuCaches() {
  const before = {
    cache: store.size,
    inflight: inflight.size,
    health: healthStore.size,
    healthInflight: healthInflight.size,
    officialAuth: officialAuthStore.size,
  };
  store.clear();
  inflight.clear();
  healthStore.clear();
  healthInflight.clear();
  officialAuthStore.clear();
  officialLoginBlockedUntil = 0;
  return before;
}
