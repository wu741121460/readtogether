/**
 * 可逆密文（用于管理后台查看前台用户登录密码）。
 * 算法：AES-256-GCM；密文格式 v1:<iv_b64>:<tag_b64>:<cipher_b64>。
 * 密钥来源：优先环境变量 PASSWORD_ENC_KEY；未设置时首次使用随机生成 32 字节并存入 app_settings
 * （key = security.password_enc_key），保证多实例/重启后仍可解密。
 * 注意：这是为了满足「管理员可在后台查看用户密码」的产品需求而做的可逆存储，
 * 密钥与数据库同库，安全边界等同于数据库访问权限；请限制数据库与备份的访问范围。
 */
import crypto from 'node:crypto';
import { q } from './db.js';

const SETTING_KEY = 'security.password_enc_key';
const PREFIX = 'v1';
let cachedKey = null;

async function ensureSettingsTable() {
  try {
    await q.exec(`CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL
)`);
  } catch {}
}

function keyFromMaterial(material) {
  return crypto.createHash('sha256').update(String(material)).digest();
}

export async function getSecretBoxKey() {
  if (cachedKey) return cachedKey;
  const env = String(process.env.PASSWORD_ENC_KEY || '').trim();
  if (env) {
    cachedKey = keyFromMaterial(env);
    return cachedKey;
  }
  await ensureSettingsTable();
  let row = await q.get('SELECT value FROM app_settings WHERE key = ?', SETTING_KEY);
  if (!row) {
    const raw = crypto.randomBytes(32).toString('hex');
    try {
      await q.run(
        'INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)',
        SETTING_KEY,
        raw,
        'system',
        Date.now(),
      );
    } catch {
      // 并发启动：另一个请求已经写入，重新读取即可
    }
    row = await q.get('SELECT value FROM app_settings WHERE key = ?', SETTING_KEY);
  }
  cachedKey = keyFromMaterial(row?.value || crypto.randomBytes(32).toString('hex'));
  return cachedKey;
}

export async function encryptSecret(plain) {
  if (plain === undefined || plain === null || plain === '') return '';
  const key = await getSecretBoxKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

export async function decryptSecret(payload) {
  try {
    const parts = String(payload || '').split(':');
    if (parts.length !== 4 || parts[0] !== PREFIX) return null;
    const key = await getSecretBoxKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[1], 'base64'), {
      authTagLength: 16,
    });
    decipher.setAuthTag(Buffer.from(parts[2], 'base64'));
    const out = Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64')), decipher.final()]);
    return out.toString('utf8');
  } catch {
    return null;
  }
}
