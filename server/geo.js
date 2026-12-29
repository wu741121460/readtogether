/**
 * IP 归属地查询（登录地点展示）。
 * - 内网 / 回环：直接标记「本地 / 局域网」，不发外网请求；
 * - 文档保留地址（QA 用）：只使用 Cloudflare 国家提示或「未知」，不发外网请求；
 * - 其余公网 IP：内存 + 数据库两级缓存，调用 ip-api.com（中文简体）失败后回退 ipwho.is；
 *   任一环节失败都不影响登录主流程，仅地点显示为空或国家提示。
 * 可用 GEO_LOOKUP=0 完全关闭外网查询（离线测试/演示环境）。
 */
import { q } from './db.js';
import { isPrivateIp, isReservedIp, normalizeIp } from './ip.js';

const NETWORK_ENABLED = process.env.GEO_LOOKUP !== '0';
const OK_TTL_MS = 7 * 24 * 3600 * 1000;
const FAIL_TTL_MS = 10 * 60 * 1000;
const DB_OK_TTL_MS = 30 * 24 * 3600 * 1000;

const mem = new Map(); // ip -> { geo, exp }
const inflight = new Map(); // ip -> Promise<string>

let tableReady = false;
async function ensureTable() {
  if (tableReady) return;
  try {
    await q.exec(`CREATE TABLE IF NOT EXISTS ip_geo_cache (
  ip TEXT PRIMARY KEY,
  geo TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL
)`);
    tableReady = true;
  } catch {
    tableReady = true;
  }
}

const COUNTRY_NAMES = {
  CN: '中国',
  HK: '中国香港',
  MO: '中国澳门',
  TW: '中国台湾',
  US: '美国',
  JP: '日本',
  KR: '韩国',
  GB: '英国',
  FR: '法国',
  DE: '德国',
  CA: '加拿大',
  AU: '澳大利亚',
  SG: '新加坡',
  MY: '马来西亚',
  TH: '泰国',
  VN: '越南',
  IN: '印度',
  ID: '印度尼西亚',
  PH: '菲律宾',
  RU: '俄罗斯',
  BR: '巴西',
  NL: '荷兰',
  IT: '意大利',
  ES: '西班牙',
  CH: '瑞士',
  SE: '瑞典',
  NZ: '新西兰',
};

export function countryName(code) {
  const c = String(code || '').trim().toUpperCase();
  if (!c) return '';
  if (c === 'T1') return 'Tor 网络';
  return COUNTRY_NAMES[c] || c;
}

function cleanParts(parts) {
  const out = [];
  for (const raw of parts) {
    const s = String(raw || '').trim();
    if (!s) continue;
    if (out.some((x) => x === s || x.includes(s))) continue;
    out.push(s);
  }
  return out.join(' ');
}

async function fetchWithTimeout(url, ms) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(ms),
    headers: { accept: 'application/json', 'user-agent': 'readtogether-geo/1.0' },
  });
  if (!res.ok) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

async function queryExternal(ip) {
  if (!NETWORK_ENABLED) return '';
  // 1) ip-api.com：中文简体、字段精简、速度快（免费版仅 http）
  try {
    const j = await fetchWithTimeout(
      `http://ip-api.com/json/${encodeURIComponent(ip)}?lang=zh-CN&fields=status,country,regionName,city`,
      1500,
    );
    if (j && j.status === 'success') {
      const geo = cleanParts([j.country, j.regionName, j.city]);
      if (geo) return geo;
    }
  } catch {}
  // 2) ipwho.is：https 回退
  try {
    const j = await fetchWithTimeout(`https://ipwho.is/${encodeURIComponent(ip)}?lang=zh-CN`, 1800);
    if (j && j.success) {
      const geo = cleanParts([j.country, j.region, j.city]);
      if (geo) return geo;
    }
  } catch {}
  return '';
}

async function readDbCache(ip) {
  await ensureTable();
  try {
    const row = await q.get('SELECT geo, updated_at FROM ip_geo_cache WHERE ip = ?', ip);
    if (!row) return null;
    const age = Date.now() - Number(row.updated_at || 0);
    if (row.geo && age <= DB_OK_TTL_MS) return String(row.geo);
    if (!row.geo && age <= FAIL_TTL_MS) return '';
    return null;
  } catch {
    return null;
  }
}

async function writeDbCache(ip, geo) {
  await ensureTable();
  try {
    await q.run(
      `INSERT INTO ip_geo_cache (ip, geo, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(ip) DO UPDATE SET geo = excluded.geo, updated_at = excluded.updated_at`,
      ip,
      geo,
      Date.now(),
    );
  } catch {}
}

/**
 * 查询 IP 归属地（带缓存，永不抛错）。
 * @param {string} rawIp
 * @param {string} countryHint Cloudflare cf-ipcountry 之类的两字母国家代码
 * @returns {Promise<string>} 例如「中国 广东省 深圳市」/「本地 / 局域网」/「未知」/ ''
 */
export async function lookupGeo(rawIp, countryHint = '') {
  const ip = normalizeIp(rawIp);
  const hint = countryName(countryHint);
  if (!ip) return hint || '';
  if (isPrivateIp(ip)) return '本地 / 局域网';
  if (isReservedIp(ip)) return hint || '未知';

  const now = Date.now();
  const hit = mem.get(ip);
  if (hit && (hit.geo || now < hit.exp)) {
    if (hit.geo) return hit.geo;
    return hint || '';
  }

  const dbHit = await readDbCache(ip);
  if (dbHit !== null) {
    if (dbHit) {
      mem.set(ip, { geo: dbHit, exp: now + OK_TTL_MS });
      return dbHit;
    }
    mem.set(ip, { geo: '', exp: now + FAIL_TTL_MS });
    return hint || '';
  }

  if (inflight.has(ip)) {
    const shared = await inflight.get(ip);
    return shared || hint || '';
  }

  const task = (async () => {
    let geo = '';
    try {
      geo = await queryExternal(ip);
    } catch {
      geo = '';
    }
    const finalGeo = geo || hint || '';
    if (geo) {
      mem.set(ip, { geo, exp: Date.now() + OK_TTL_MS });
      await writeDbCache(ip, geo);
    } else {
      // 失败只短缓存（保存 hint 不写库，避免国家提示锁死后续精确查询）
      mem.set(ip, { geo: '', exp: Date.now() + FAIL_TTL_MS });
      await writeDbCache(ip, '');
    }
    return finalGeo;
  })();
  inflight.set(ip, task);
  try {
    const out = await task;
    return out || hint || '';
  } finally {
    inflight.delete(ip);
  }
}
