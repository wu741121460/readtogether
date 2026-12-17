import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');
export const WEB_DIST = path.join(ROOT, 'dist');
export const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
export const BOOK_DIR = path.join(UPLOAD_DIR, 'books');
export const COVER_DIR = path.join(UPLOAD_DIR, 'covers');

for (const dir of [DATA_DIR, UPLOAD_DIR, BOOK_DIR, COVER_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export const PORT = Number(process.env.PORT || 8787);
export const DEMO_MODE = process.env.DEMO_MODE === '1';
export const SESSION_DAYS = 30;
