/**
 * TOTP（RFC 6238，SHA1 / 30 秒 / 6 位）与恢复码工具。
 * 不引入第三方依赖：Node 内置 crypto 足够。
 */
import crypto from 'node:crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

export function totpCode(secret, ts = Date.now(), stepSec = 30) {
  const key = base32Decode(secret);
  const counter = BigInt(Math.floor(ts / 1000 / stepSec));
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(counter, 0);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const off = hmac[hmac.length - 1] & 0x0f;
  const num = (hmac.readUInt32BE(off) & 0x7fffffff) % 1_000_000;
  return String(num).padStart(6, '0');
}

export function verifyTotp(secret, code, window = 1, nowMs = Date.now()) {
  const clean = String(code || '').replace(/\s+/g, '');
  if (!secret || !/^\d{6}$/.test(clean)) return false;
  const target = Buffer.from(clean);
  for (let w = -window; w <= window; w++) {
    const cand = Buffer.from(totpCode(secret, nowMs + w * 30_000));
    if (cand.length === target.length && crypto.timingSafeEqual(cand, target)) return true;
  }
  return false;
}

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRecoveryCodes(n = 8) {
  const out = [];
  for (let i = 0; i < n; i++) {
    let s = '';
    const bytes = crypto.randomBytes(8);
    for (let j = 0; j < 8; j++) {
      if (j === 4) s += '-';
      s += RECOVERY_ALPHABET[bytes[j] % RECOVERY_ALPHABET.length];
    }
    out.push(s);
  }
  return out;
}

export function normalizeRecovery(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashRecovery(code) {
  return crypto.createHash('sha256').update(normalizeRecovery(code)).digest('hex');
}

export function otpauthUrl({ secret, account, issuer = '共读后台' }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account || 'admin')}`;
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
