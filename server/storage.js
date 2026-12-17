/**
 * 文件存储：配置了 U3（S3_ENDPOINT + S3_BUCKET + AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY）时
 * 把书籍文件与封面放进对象存储桶；否则回退到本地磁盘 data/uploads（开发/离线演示用）。
 * 书内 key：books/<id>.<ext>；封面 key：covers/<id>.<ext>。
 * 下载统一由后端代理（同源 Cookie 鉴权，U3 桶无需配置 CORS）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { BOOK_DIR, COVER_DIR } from './paths.js';

const endpoint = process.env.S3_ENDPOINT || '';
const region = process.env.S3_REGION || 'us';
const bucket = process.env.S3_BUCKET || '';
const accessKeyId = process.env.AWS_ACCESS_KEY_ID || '';
const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY || '';

export const STORAGE_KIND =
  endpoint && bucket && accessKeyId && secretAccessKey ? 'u3' : 'local';

const localDir = (kind) => (kind === 'books' ? BOOK_DIR : COVER_DIR);

let s3 = null;
let s3cmd = null;
if (STORAGE_KIND === 'u3') {
  const mod = await import('@aws-sdk/client-s3');
  s3cmd = mod;
  s3 = new mod.S3Client({
    endpoint,
    region,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
}

export async function putFile(kind, name, buffer) {
  if (STORAGE_KIND === 'local') {
    fs.writeFileSync(path.join(localDir(kind), name), buffer);
    return;
  }
  await s3.send(
    new s3cmd.PutObjectCommand({
      Bucket: bucket,
      Key: `${kind}/${name}`,
      Body: buffer,
    }),
  );
}

export async function deleteFile(kind, name) {
  if (!name) return;
  if (STORAGE_KIND === 'local') {
    try { fs.unlinkSync(path.join(localDir(kind), name)); } catch {}
    return;
  }
  try {
    await s3.send(new s3cmd.DeleteObjectCommand({ Bucket: bucket, Key: `${kind}/${name}` }));
  } catch (err) {
    console.warn(`[storage] delete ${kind}/${name} failed:`, err?.message || err);
  }
}

function parseRange(rangeHeader, size) {
  if (!rangeHeader) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!m) return null;
  let start;
  let end;
  if (m[1] === '' && m[2] === '') return null;
  if (m[1] === '') {
    // 后缀范围：bytes=-N
    const suffix = Number(m[2]);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(size - 1, Number(m[2]));
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return 'invalid';
  return { start, end };
}

/**
 * 打开文件流（支持单段 Range）。找不到返回 null。
 * 返回 { status, stream, size, contentLength, contentRange?, acceptRanges: true }
 */
export async function openFile(kind, name, rangeHeader) {
  if (!name) return null;
  if (STORAGE_KIND === 'local') {
    const file = path.join(localDir(kind), name);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return null;
    }
    const size = stat.size;
    const range = parseRange(rangeHeader, size);
    if (range === 'invalid') return { status: 416, size };
    if (range) {
      return {
        status: 206,
        size,
        contentLength: range.end - range.start + 1,
        contentRange: `bytes ${range.start}-${range.end}/${size}`,
        acceptRanges: true,
        stream: fs.createReadStream(file, { start: range.start, end: range.end }),
      };
    }
    return {
      status: 200,
      size,
      contentLength: size,
      acceptRanges: true,
      stream: fs.createReadStream(file),
    };
  }

  // U3：先 HEAD 拿大小以正确处理 Range（文件不大，HEAD 开销可忽略）
  let size = 0;
  try {
    const head = await s3.send(
      new s3cmd.HeadObjectCommand({ Bucket: bucket, Key: `${kind}/${name}` }),
    );
    size = Number(head.ContentLength || 0);
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NotFound' || err?.name === 'NoSuchKey') return null;
    throw err;
  }
  const range = parseRange(rangeHeader, size);
  if (range === 'invalid') return { status: 416, size };
  const params = { Bucket: bucket, Key: `${kind}/${name}` };
  if (range) params.Range = `bytes=${range.start}-${range.end}`;
  try {
    const obj = await s3.send(new s3cmd.GetObjectCommand(params));
    const stream = obj.Body;
    if (range) {
      return {
        status: 206,
        size,
        contentLength: range.end - range.start + 1,
        contentRange: `bytes ${range.start}-${range.end}/${size}`,
        acceptRanges: true,
        stream,
      };
    }
    return {
      status: 200,
      size,
      contentLength: Number(obj.ContentLength || size),
      acceptRanges: true,
      stream,
    };
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NoSuchKey' || err?.name === 'NotFound') return null;
    throw err;
  }
}
