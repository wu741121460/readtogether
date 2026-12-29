/**
 * 客户端真实 IP 解析（共享给前台会话与后台审计/登录日志）。
 *
 * 线上部署链路：浏览器 → Cloudflare → Altare 反向代理 → 容器。
 * 之前的实现直接取 X-Forwarded-For 第一段，Cloudflare/客户端可填入任意值导致 IP 失真。
 * 现在的优先级：
 *   1. cf-connecting-ip（Cloudflare 边缘写入并覆盖客户端伪造值，最可信）
 *   2. true-client-ip / x-client-ip（部分 CDN/负载均衡写入）
 *   3. x-forwarded-for：从右向左跳过内网/回环代理，取第一个公网地址（兼容代理追加模式，防左侧伪造）
 *   4. x-real-ip
 *   5. TCP 对端地址
 */
import net from 'node:net';

export function normalizeIp(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1);
  // [IPv6]:port 或 [IPv6]
  const bracketed = /^\[([0-9a-fA-F:.]+)\](?::\d+)?$/.exec(s);
  if (bracketed) s = bracketed[1];
  // IPv4:port
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(s)) s = s.slice(0, s.lastIndexOf(':'));
  s = s.replace(/^::ffff:/i, '');
  // IPv6 zone id
  s = s.replace(/%.*$/, '');
  if (s === '::1') return '::1';
  if (!net.isIP(s)) return '';
  return s;
}

/** 内网 / 回环 / 链路本地 / CGNAT（这类地址通常是代理自身而非真实客户端） */
export function isPrivateIp(ip) {
  const s = normalizeIp(ip);
  if (!s) return true;
  if (s === '::1') return true;
  if (net.isIPv4(s)) {
    const p = s.split('.').map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return true;
    const [a, b] = p;
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  const low = s.toLowerCase();
  return low === '::1' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80:') || low === '::';
}

/** 文档/保留地址（QA 常用 203.0.113.0/24、198.51.100.0/24、192.0.2.0/24） */
export function isReservedIp(ip) {
  const s = normalizeIp(ip);
  if (!s || !net.isIPv4(s)) return false;
  if (!net.isIPv4(s)) return false;
  const p = s.split('.').map(Number);
  if (p.some((n) => !Number.isFinite(n))) return true;
  const [a, b, c] = p;
  return (
    a === 0 ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function headerValue(headers, name) {
  const v = headers?.[name];
  if (Array.isArray(v)) return v[0] || '';
  return v || '';
}

/**
 * 从请求头 + TCP 对端地址解析客户端 IP。
 * @param {Record<string, any>} headers
 * @param {string} remoteAddr
 */
export function extractClientIp(headers, remoteAddr = '') {
  const h = headers || {};

  for (const name of ['cf-connecting-ip', 'true-client-ip', 'x-client-ip']) {
    const ip = normalizeIp(headerValue(h, name));
    if (ip) return ip;
  }

  const xff = String(headerValue(h, 'x-forwarded-for'));
  if (xff) {
    const parts = xff
      .split(',')
      .map((s) => normalizeIp(s))
      .filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i--) {
      if (!isPrivateIp(parts[i])) return parts[i];
    }
    if (parts.length) return parts[parts.length - 1];
  }

  const real = normalizeIp(headerValue(h, 'x-real-ip'));
  if (real) return real;

  const remote = normalizeIp(remoteAddr);
  if (remote) return remote;
  return '';
}

/** 从 Fastify 请求对象取客户端 IP */
export function requestClientIp(req) {
  const remote = req?.socket?.remoteAddress || req?.raw?.socket?.remoteAddress || req?.ip || '';
  return extractClientIp(req?.headers, remote).slice(0, 80);
}

/** Cloudflare 提供的国家代码（如 CN / US），无则空串 */
export function countryHintOf(req) {
  const raw = String(req?.headers?.['cf-ipcountry'] || req?.headers?.['x-country-code'] || '')
    .trim()
    .toUpperCase();
  if (!raw || raw === 'XX' || raw === 'T1' || !/^[A-Z0-9]{2}$/.test(raw)) return raw === 'T1' ? 'T1' : '';
  return raw;
}
