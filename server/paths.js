import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');
export const WEB_DIST = path.join(ROOT, 'dist');
export const ADMIN_DIST = path.join(ROOT, 'dist-admin');
export const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
export const BOOK_DIR = path.join(UPLOAD_DIR, 'books');
export const COVER_DIR = path.join(UPLOAD_DIR, 'covers');

for (const dir of [DATA_DIR, UPLOAD_DIR, BOOK_DIR, COVER_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export const PORT = Number(process.env.PORT || 8787);
export const DEMO_MODE = process.env.DEMO_MODE === '1';
/** 勾选「保持登录」的会话有效期（天）：滑动续期，期间只要来过就自动续满 */
export const SESSION_DAYS = 30;
/** 未勾选「保持登录」的会话有效期（小时）：cookie 不写入 Max-Age，关掉浏览器即失效，服务端最多保留这么久 */
export const BRIEF_SESSION_HOURS = 12;
