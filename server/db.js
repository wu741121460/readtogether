/**
 * 数据层：设置 DATABASE_URL 时用托管 PostgreSQL（Altare Postgres，pg 驱动），
 * 否则回退到本地 node:sqlite（开发/离线演示用）。两种模式对外暴露同一套异步接口：
 *   q.all / q.get / q.run / q.tx(t => ...)
 * SQL 统一按 SQLite 方言书写（? 占位符、ON CONFLICT ... excluded.*），
 * Postgres 模式由 toPg() 把 ? 依次换成 $1..$n（本仓库 SQL 中不含字面量 ?）。
 */
import path from 'node:path';
import { DATA_DIR } from './paths.js';

const DATABASE_URL = process.env.DATABASE_URL || '';
export const DB_KIND = DATABASE_URL ? 'postgres' : 'sqlite';

function toPg(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

/* ------------------------------ PostgreSQL ------------------------------ */

function createPg() {
  return import('pg').then(async ({ default: pg }) => {
    // BIGINT（COUNT(*)、时间戳等）以 JS number 返回（本项目数值均 < 2^53）
    pg.types.setTypeParser(20, (v) => Number(v));
    // pg 的 sslmode=require 走严格证书校验，托管库是自签证书会报 self-signed certificate；
    // 这里去掉 URL 里的 sslmode，改为显式 ssl 配置（仍全程 TLS，只是不校验证书链）。
    let conn = DATABASE_URL;
    let useSsl = true;
    try {
      const u = new URL(DATABASE_URL);
      if (/^disable$/i.test(u.searchParams.get('sslmode') || '')) useSsl = false;
      u.searchParams.delete('sslmode');
      conn = u.toString();
    } catch {}
    const pool = new pg.Pool({
      connectionString: conn,
      ssl: useSsl ? { rejectUnauthorized: false } : undefined,
      max: 6,
      idleTimeoutMillis: 30_000,
    });
    pool.on('error', (err) => console.error('[db] pool error:', err.message));

    await pool.query(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  avatar_color TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  remember INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  invite_code TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  joined_at BIGINT NOT NULL,
  PRIMARY KEY (room_id, user_id)
);
CREATE TABLE IF NOT EXISTS books (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL,
  source_format TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL,
  cover_file TEXT,
  size BIGINT NOT NULL DEFAULT 0,
  uploaded_by TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS progress (
  user_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  location TEXT NOT NULL,
  percent DOUBLE PRECISION NOT NULL DEFAULT 0,
  finished_at BIGINT,
  opened_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, book_id)
);
CREATE TABLE IF NOT EXISTS annotations (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  cfi TEXT NOT NULL DEFAULT '',
  page INTEGER,
  text TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT 'yellow',
  tags TEXT NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'shared',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_annotations_book ON annotations(book_id);
CREATE INDEX IF NOT EXISTS idx_books_room ON books(room_id);
CREATE TABLE IF NOT EXISTS watch_state (
  room_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS watch_messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watch_messages_room ON watch_messages(room_id, created_at);
`);
    // 轻量迁移：旧库的 sessions 表补 remember 列（1=保持登录 / 0=仅本次浏览器会话）
    await pool.query('ALTER TABLE sessions ADD COLUMN IF NOT EXISTS remember INTEGER NOT NULL DEFAULT 1');

    const makeRunner = (client) => ({
      async all(sql, ...params) {
        const r = await client.query(toPg(sql), params);
        return r.rows;
      },
      async get(sql, ...params) {
        const r = await client.query(toPg(sql), params);
        return r.rows[0];
      },
      async run(sql, ...params) {
        const r = await client.query(toPg(sql), params);
        return { changes: r.rowCount ?? 0, rows: r.rows };
      },
    });
    const base = makeRunner(pool);
    return {
      ...base,
      async exec(sql) {
        await pool.query(sql);
      },
      async ensureColumn(table, column, ddl) {
        await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${ddl}`);
      },
      async tx(fn) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const out = await fn(makeRunner(client));
          await client.query('COMMIT');
          return out;
        } catch (err) {
          try { await client.query('ROLLBACK'); } catch {}
          throw err;
        } finally {
          client.release();
        }
      },
      async close() {
        await pool.end();
      },
    };
  });
}

/* -------------------------------- SQLite -------------------------------- */

async function createSqlite() {
  const { DatabaseSync } = await import('node:sqlite');
  const file = process.env.DATABASE_FILE || path.join(DATA_DIR, 'readtogether.db');
  const db = new DatabaseSync(file);

  db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  avatar_color TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  remember INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  invite_code TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, user_id)
);

CREATE TABLE IF NOT EXISTS books (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL,
  source_format TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL,
  cover_file TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  uploaded_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS progress (
  user_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  location TEXT NOT NULL,
  percent REAL NOT NULL DEFAULT 0,
  finished_at INTEGER,
  opened_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, book_id)
);

CREATE TABLE IF NOT EXISTS annotations (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  cfi TEXT NOT NULL DEFAULT '',
  page INTEGER,
  text TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT 'yellow',
  tags TEXT NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'shared',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_annotations_book ON annotations(book_id);
CREATE INDEX IF NOT EXISTS idx_books_room ON books(room_id);

CREATE TABLE IF NOT EXISTS watch_state (
  room_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS watch_messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watch_messages_room ON watch_messages(room_id, created_at);
`);

  /** 轻量迁移：已有旧库时补齐后加的列（SQLite 的 ADD COLUMN 幂等由这里保证） */
  const ensureColumn = (table, column, ddl) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };
  ensureColumn('users', 'avatar_color', "avatar_color TEXT NOT NULL DEFAULT ''");
  ensureColumn('progress', 'finished_at', 'finished_at INTEGER');
  ensureColumn('progress', 'opened_at', 'opened_at INTEGER');
  ensureColumn('sessions', 'remember', 'remember INTEGER NOT NULL DEFAULT 1');

  const q = {
    async all(sql, ...params) {
      return db.prepare(sql).all(...params);
    },
    async get(sql, ...params) {
      return db.prepare(sql).get(...params);
    },
    async run(sql, ...params) {
      const r = db.prepare(sql).run(...params);
      return { changes: Number(r.changes ?? 0) };
    },
    async exec(sql) {
      db.exec(sql);
    },
    async ensureColumn(table, column, ddl) {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all();
      if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    },
    async tx(fn) {
      db.exec('BEGIN');
      try {
        const out = await fn(q);
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    async close() {
      db.close();
    },
  };
  return q;
}

export const q = await (DB_KIND === 'postgres' ? createPg() : createSqlite());
if (typeof process !== 'undefined') {
  console.log(`[readtogether] db=${DB_KIND}`);
}
