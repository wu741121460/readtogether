/**
 * 初始化演示账号、书房与样书（通过真实 HTTP API 写入，同时验证后端接口）。
 * 用法：先启动服务（npm start），再执行 node scripts/seed.mjs [baseUrl]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSampleEpub, SAMPLE_TXT_TEXT, buildSamplePdf } from './sampleBooks.mjs';

const BASE = process.argv[2] || process.env.BASE_URL || 'http://localhost:8787';
const here = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = path.join(here, '..', 'data', 'samples');
fs.mkdirSync(tmpDir, { recursive: true });

class Client {
  constructor() {
    this.cookie = '';
  }
  async req(p, { method, body, form } = {}) {
    const headers = {};
    if (this.cookie) headers.Cookie = this.cookie;
    let payload;
    if (form) payload = form;
    else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(BASE + p, { method: method || (payload ? 'POST' : 'GET'), headers, body: payload, redirect: 'manual' });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const first = sc.split(';')[0];
      if (first.startsWith('rt_sid=')) this.cookie = first;
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  }
}

async function ensureUser(username, displayName, password = 'readtogether123') {
  const c = new Client();
  let r = await c.req('/api/auth/register', { body: { username, displayName, password } });
  if (r.status === 409) r = await c.req('/api/auth/login', { body: { username, password } });
  if (r.status >= 400) throw new Error(`注册/登录 ${username} 失败: ${JSON.stringify(r.data)}`);
  // 可重复执行：把昵称重置回演示值（界面里改过昵称也能再次 seed）
  await c.req('/api/me', { method: 'PATCH', body: { displayName } });
  return c;
}

async function main() {
  const lin = await ensureUser('lin', '林溪');
  const su = await ensureUser('su', '苏木');
  const chen = await ensureUser('chen', '陈默');

  // 书房（晚间书房固定由林溪持有；苏木必须在其中，陈默保持无书房以便演示“输入邀请码加入”）
  let linRoom = (await lin.req('/api/rooms/current')).data;
  if (!linRoom.room) {
    const created = await lin.req('/api/rooms', { body: { name: '晚间书房' } });
    if (created.status >= 400) throw new Error('创建书房失败: ' + JSON.stringify(created.data));
    linRoom = (await lin.req('/api/rooms/current')).data;
  }
  const code = linRoom.room.inviteCode;
  const chenRoom = (await chen.req('/api/rooms/current')).data;
  if (chenRoom.room) {
    const left = await chen.req('/api/rooms/leave', { body: {} });
    if (left.status >= 400) throw new Error('重置陈默书房失败: ' + JSON.stringify(left.data));
  }
  let suRoom = (await su.req('/api/rooms/current')).data;
  if (suRoom.room && suRoom.room.id !== linRoom.room.id) {
    const left = await su.req('/api/rooms/leave', { body: {} });
    if (left.status >= 400) throw new Error('苏木退出旧书房失败: ' + JSON.stringify(left.data));
    suRoom = (await su.req('/api/rooms/current')).data;
  }
  if (!suRoom.room) {
    const joined = await su.req('/api/rooms/join', { body: { code } });
    if (joined.status >= 400) throw new Error('苏木加入书房失败: ' + JSON.stringify(joined.data));
  }

  // 书籍
  const existing = (await lin.req('/api/rooms/current')).data.books || [];
  const byTitle = new Map(existing.map((b) => [b.title, b]));
  const books = { epub: null, txt: null, pdf: null };

  if (!byTitle.has('古文观止·选读')) {
    const epub = await buildSampleEpub();
    const file = path.join(tmpDir, '古文观止·选读.epub');
    fs.writeFileSync(file, epub.buffer);
    const fd = new FormData();
    fd.append('file', new Blob([epub.buffer], { type: 'application/epub+zip' }), '古文观止·选读.epub');
    const r = await lin.req('/api/books', { form: fd });
    if (r.status >= 400) throw new Error('上传 EPUB 失败: ' + JSON.stringify(r.data));
    books.epub = r.data.book;
    console.log('已上传 EPUB:', r.data.book.title);
  } else books.epub = byTitle.get('古文观止·选读');

  if (!byTitle.has('古文短章三则')) {
    const file = path.join(tmpDir, '古文短章三则.txt');
    fs.writeFileSync(file, SAMPLE_TXT_TEXT, 'utf8');
    const fd = new FormData();
    fd.append('file', new Blob([Buffer.from(SAMPLE_TXT_TEXT, 'utf8')], { type: 'text/plain' }), '古文短章三则.txt');
    const r = await lin.req('/api/books', { form: fd });
    if (r.status >= 400) throw new Error('上传 TXT 失败: ' + JSON.stringify(r.data));
    books.txt = r.data.book;
    console.log('已上传 TXT（服务端转 EPUB）:', r.data.book.title, '→', r.data.book.format);
  } else books.txt = byTitle.get('古文短章三则');

  if (!byTitle.has('Reading Together - Sample PDF')) {
    const pdf = buildSamplePdf();
    const file = path.join(tmpDir, 'Reading Together - Sample PDF.pdf');
    fs.writeFileSync(file, pdf);
    const fd = new FormData();
    fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'Reading Together - Sample PDF.pdf');
    const r = await lin.req('/api/books', { form: fd });
    if (r.status >= 400) throw new Error('上传 PDF 失败: ' + JSON.stringify(r.data));
    books.pdf = r.data.book;
    console.log('已上传 PDF:', r.data.book.title);
  } else books.pdf = byTitle.get('Reading Together - Sample PDF');

  const summary = {
    base: BASE,
    inviteCode: code,
    room: { id: linRoom.room.id, name: linRoom.room.name },
    users: {
      lin: { username: 'lin', displayName: '林溪', password: 'readtogether123' },
      su: { username: 'su', displayName: '苏木', password: 'readtogether123' },
      chen: { username: 'chen', displayName: '陈默', password: 'readtogether123', note: '无书房，用于演示输入邀请码加入' },
    },
    books: {
      epub: books.epub?.id,
      txt: books.txt?.id,
      pdf: books.pdf?.id,
    },
  };
  fs.writeFileSync(path.join(tmpDir, 'seed.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error('SEED FAILED:', err.message);
  process.exit(1);
});
