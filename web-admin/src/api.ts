/**
 * 管理后台 API 封装：统一带 Cookie、写请求自动加 x-admin-request: 1（CSRF 防护），
 * 解开 { ok, data } / { ok:false, error, code } 信封，401 会话失效时通知 App 回到登录页。
 */

export class AdminError extends Error {
  status: number;
  code: string;
  payload: any;
  constructor(message: string, status = 0, code = '', payload: any = null) {
    super(message);
    this.name = 'AdminError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

export async function adminApi<T = any>(
  path: string,
  opts: { method?: string; body?: any } = {},
): Promise<T> {
  const method = (opts.method || 'GET').toUpperCase();
  const headers: Record<string, string> = {};
  if (method !== 'GET') headers['x-admin-request'] = '1';
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body, credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw new AdminError('网络异常，请检查连接后重试', 0, 'NETWORK');
  }
  let json: any = null;
  try {
    json = await res.json();
  } catch {}
  if (!res.ok || !json?.ok) {
    if (res.status === 401 && ['NO_SESSION', 'SESSION_EXPIRED', 'ACCOUNT_DISABLED'].includes(json?.code)) {
      window.dispatchEvent(new Event('admin:unauthorized'));
    }
    throw new AdminError(json?.error || `请求失败（HTTP ${res.status}）`, res.status, json?.code || '', json);
  }
  return json.data as T;
}

function parseDispositionName(disp: string): string {
  // 优先 RFC 5987 的 filename*=UTF-8''...（支持中文书名）
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')?([^;]+)/i.exec(disp);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    } catch {}
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disp);
  return plain ? plain[1].trim() : '';
}

/** 下载后台二进制文件（GET，带 Cookie；失败时解析 JSON 错误信封并触发统一错误） */
export async function downloadAdminFile(
  path: string,
  fallbackName = 'download',
): Promise<{ bytes: number; name: string }> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw new AdminError('网络异常，下载失败', 0, 'NETWORK');
  }
  if (!res.ok) {
    let json: any = null;
    try {
      json = await res.json();
    } catch {}
    if (res.status === 401 && ['NO_SESSION', 'SESSION_EXPIRED', 'ACCOUNT_DISABLED'].includes(json?.code)) {
      window.dispatchEvent(new Event('admin:unauthorized'));
    }
    throw new AdminError(json?.error || `下载失败（HTTP ${res.status}）`, res.status, json?.code || '', json);
  }
  const blob = await res.blob();
  const name = parseDispositionName(res.headers.get('Content-Disposition') || '') || fallbackName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return { bytes: blob.size, name };
}

/** 下载审计 CSV（GET，直接取二进制流；失败时解析 JSON 错误信封） */
export async function downloadAuditCsv(query: string): Promise<number> {
  const res = await downloadAdminFile(
    `/api/admin/audit-logs/export${query ? `?${query}` : ''}`,
    `audit-logs-${Date.now()}.csv`,
  );
  return res.bytes;
}

/** 下载书房书籍文件（后台） */
export async function downloadBookFile(id: string, fallbackName = `book-${id}.epub`) {
  return downloadAdminFile(`/api/admin/books/${encodeURIComponent(id)}/download`, fallbackName);
}

/* ------------------------------ 通用格式化 ------------------------------ */

const pad = (n: number) => String(n).padStart(2, '0');

/** 北京时间 YYYY-MM-DD HH:mm */
export function fmtTime(ts?: number | null, withSec = false): string {
  if (!ts) return '—';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '—';
  const s = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return withSec ? `${s}:${pad(d.getSeconds())}` : s;
}

export function fmtClock(ts?: number | null): string {
  if (!ts) return '—';
  const d = new Date(Number(ts));
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 相对时间（用于最近活跃等） */
export function fmtAgo(ts?: number | null): string {
  if (!ts) return '—';
  const diff = Date.now() - Number(ts);
  if (diff < 0) return fmtTime(ts);
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d} 天前`;
  return fmtTime(ts);
}

export function fmtBytes(n?: number | null): string {
  const v = Number(n || 0);
  if (v < 1024) return `${v} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i += 1;
  }
  return `${x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2)} ${units[i]}`;
}

export function fmtDuration(ms?: number | null): string {
  const v = Math.max(0, Number(ms || 0));
  if (v < 60000) return `${Math.ceil(v / 1000)} 秒`;
  const min = Math.floor(v / 60000);
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h < 24) return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
  return `${Math.floor(h / 24)} 天 ${h % 24} 小时`;
}

export function fmtUptime(sec?: number | null): string {
  const s = Math.max(0, Math.floor(Number(sec || 0)));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分钟`;
  return `${m} 分钟`;
}

export function avatarColorOf(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return `c${(h % 6) + 1}`;
}

export function initialOf(name: string): string {
  const s = String(name || '').trim();
  return s ? Array.from(s)[0].toUpperCase() : '·';
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
