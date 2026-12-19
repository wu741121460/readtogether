/**
 * 一起看视频 · 服务端：房间级观看状态 + 实时广播 + 聊天。
 *
 * 设计要点：
 * - 不新建房间：观看状态与聊天都挂在书房房间（room:{roomId}）下，复用书房连接与在线状态。
 * - 服务端是唯一真实来源：{作品, 集, 线路, 播放地址, position, playing, updatedAt}；
 *   每次操作更新 position 与 updatedAt(服务器时间) 后整份广播，客户端按
 *   expected = position + (serverNow - updatedAt) / 1000 计算当前应处的位置并自动对齐。
 * - 播放地址是源站带时效签名的 CDN 地址，过期前由 ensureFresh() 重新解析。
 */
import { q } from './db.js';
import {
  WatchError,
  getCatalog,
  searchCatalog,
  getEpisodes,
  getLines,
  resolvePlay,
  fetchImage,
  isAllowedImageUrl,
} from './kanju.js';

const MAX_POSITION = 12 * 60 * 60; // 12 小时上限，防止异常数值
const CHAT_KEEP = 200;

function clampPosition(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(MAX_POSITION, Math.round(n * 10) / 10));
}

export function registerWatch({ app, io, requireUser, getMembership, newId }) {
  /* ------------------------------ 状态读写 ------------------------------ */

  async function loadState(roomId) {
    const row = await q.get('SELECT data FROM watch_state WHERE room_id = ?', roomId);
    if (!row) return null;
    try {
      return JSON.parse(row.data);
    } catch {
      return null;
    }
  }

  async function saveState(roomId, state, ts = Date.now()) {
    await q.run(
      `INSERT INTO watch_state (room_id, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(room_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      roomId,
      JSON.stringify(state),
      ts,
    );
  }

  /** 播放地址过期前重新解析（不改变播放进度与时间基准） */
  async function ensureFresh(roomId, state) {
    if (!state || !state.episodeToken) return state;
    const exp = state.urlExpiresAt ? Number(state.urlExpiresAt) : null;
    const fresh = state.url && (!exp || exp - Date.now() > 90_000);
    if (fresh) return state;
    try {
      const play = await resolvePlay(state.episodeToken, state.lineKey);
      const next = {
        ...state,
        url: play.url,
        urlExpiresAt: play.expiresAt,
        lineKind: play.kind,
        lineKey: play.lineKey,
        lineLabel: play.lineLabel || state.lineLabel,
      };
      await saveState(roomId, next, state.updatedAt || Date.now());
      return next;
    } catch {
      return state;
    }
  }

  function broadcastState(roomId, state) {
    io.to(`room:${roomId}`).emit('watch:state', { state, serverNow: Date.now() });
  }

  function notice(roomId, payload) {
    io.to(`room:${roomId}`).emit('watch:notice', payload);
  }

  /* ------------------------------ 片库 / 搜索 / 选集 / 线路 ------------------------------ */

  app.get('/api/watch/catalog', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    try {
      const data = await getCatalog(String(req.query?.kind || 'series'), req.query?.page, req.query?.limit);
      return data;
    } catch (err) {
      const status = err instanceof WatchError ? err.status : 502;
      return reply.code(status).send({ error: err?.message || '片库读取失败' });
    }
  });

  app.get('/api/watch/search', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    try {
      return await searchCatalog(req.query?.q);
    } catch (err) {
      const status = err instanceof WatchError ? err.status : 502;
      return reply.code(status).send({ error: err?.message || '搜索失败' });
    }
  });

  app.get('/api/watch/detail', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    if (!(await getMembership(user.id))) return reply.code(400).send({ error: '请先创建或加入书房' });
    try {
      const work = await getEpisodes(String(req.query?.id || ''));
      return { work };
    } catch (err) {
      const status = err instanceof WatchError ? err.status : 502;
      return reply.code(status).send({ error: err?.message || '选集读取失败' });
    }
  });

  app.get('/api/watch/lines', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    if (!(await getMembership(user.id))) return reply.code(400).send({ error: '请先创建或加入书房' });
    try {
      return await getLines(String(req.query?.token || ''));
    } catch (err) {
      const status = err instanceof WatchError ? err.status : 502;
      return reply.code(status).send({ error: err?.message || '线路读取失败' });
    }
  });

  app.get('/api/watch/img', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const raw = String(req.query?.u || '');
    if (!isAllowedImageUrl(raw)) return reply.code(400).send({ error: '不支持的图片地址' });
    try {
      const img = await fetchImage(raw);
      reply.header('Content-Type', img.type).header('Cache-Control', 'private, max-age=86400');
      return reply.send(img.buf);
    } catch {
      return reply.code(404).send({ error: '封面加载失败' });
    }
  });

  /* ------------------------------ 观看状态 ------------------------------ */

  app.get('/api/watch/state', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const room = await getMembership(user.id);
    if (!room) return reply.code(400).send({ error: '请先创建或加入书房' });
    let state = await loadState(room.id);
    state = await ensureFresh(room.id, state);
    return { state, serverNow: Date.now() };
  });

  app.post('/api/watch/control', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const room = await getMembership(user.id);
    if (!room) return reply.code(400).send({ error: '请先创建或加入书房' });
    const roomId = room.id;
    const body = req.body || {};
    const action = String(body.action || '');
    if (process.env.WATCH_DEBUG) console.log(`[watch:debug] control by=${user.username} action=${action} body=${JSON.stringify(body)}`);
    const ts = Date.now();
    const by = { id: user.id, name: user.displayName };

    try {
      const cur = await loadState(roomId);
      const bump = (prev) => ({ ...prev, rev: (Number(prev?.rev) || 0) + 1, updatedAt: ts, updatedBy: by });

      if (action === 'start') {
        const work = await getEpisodes(String(body.workId || ''));
        const wanted = Number(body.episode) || 1;
        const ep = work.episodes.find((e) => e.number === wanted) || work.episodes[0];
        if (!ep) throw new WatchError('这部片暂时没有可播放的集', 404);
        const tPlay = Date.now();
        const play = await resolvePlay(ep.token, body.lineKey ? String(body.lineKey) : '');
        if (process.env.WATCH_DEBUG) console.log(`[watch:debug] start resolvePlay ${Date.now() - tPlay}ms -> ${play.lineLabel}/${play.kind}${body.lineKey && play.lineKey !== body.lineKey ? ' (回退)' : ''}`);
        const state = bump({
          workId: work.id,
          title: work.title,
          kind: work.kind || '',
          year: work.year ?? null,
          poster: work.poster || '',
          remarks: work.remarks || '',
          episodeCount: work.episodes.length,
          episode: ep.number,
          episodeTitle: ep.title,
          episodeToken: ep.token,
          lineKey: play.lineKey,
          lineLabel: play.lineLabel,
          lineKind: play.kind,
          url: play.url,
          urlExpiresAt: play.expiresAt,
          position: 0,
          playing: true,
        });
        await saveState(roomId, state, ts);
        broadcastState(roomId, state);
        notice(roomId, {
          kind: 'start',
          userId: user.id,
          displayName: user.displayName,
          text: `${user.displayName} 开始播放《${work.title}》${ep.title}`,
          at: ts,
        });
        return { state, serverNow: ts };
      }

      if (!cur || !cur.workId) return reply.code(409).send({ error: '还没有人放片' });

      if (action === 'episode') {
        const work = await getEpisodes(String(cur.workId));
        const wanted = Number(body.episode) || 1;
        const ep = work.episodes.find((e) => e.number === wanted) || work.episodes.find((e) => e.number === wanted + 1);
        if (!ep) throw new WatchError('没有这一集', 404);
        const tPlay = Date.now();
        let play;
        try {
          play = await resolvePlay(ep.token, cur.lineKey);
        } catch (e1) {
          if (process.env.WATCH_DEBUG) console.log(`[watch:debug] episode resolvePlay#1 失败 ${Date.now() - tPlay}ms: ${e1?.message || e1}`);
          play = await resolvePlay(ep.token, '');
        }
        if (process.env.WATCH_DEBUG) console.log(`[watch:debug] episode resolvePlay ${Date.now() - tPlay}ms -> ${play.lineLabel}/${play.kind}`);
        const state = bump({
          ...cur,
          episodeCount: work.episodes.length || cur.episodeCount,
          episode: ep.number,
          episodeTitle: ep.title,
          episodeToken: ep.token,
          lineKey: play.lineKey,
          lineLabel: play.lineLabel,
          lineKind: play.kind,
          url: play.url,
          urlExpiresAt: play.expiresAt,
          position: 0,
          playing: true,
        });
        await saveState(roomId, state, ts);
        broadcastState(roomId, state);
        notice(roomId, {
          kind: 'episode',
          userId: user.id,
          displayName: user.displayName,
          text: `${user.displayName} 切到《${cur.title}》${ep.title}`,
          at: ts,
        });
        return { state, serverNow: ts };
      }

      if (action === 'line') {
        const lineKey = String(body.lineKey || '');
        const tPlay = Date.now();
        const play = await resolvePlay(cur.episodeToken, lineKey);
        if (process.env.WATCH_DEBUG) console.log(`[watch:debug] line resolvePlay ${Date.now() - tPlay}ms ${lineKey} -> ${play.lineKey}/${play.lineLabel}/${play.kind}${play.lineKey !== lineKey ? ' (回退)' : ''}`);
        const state = bump({ ...cur, lineKey: play.lineKey, lineLabel: play.lineLabel, lineKind: play.kind, url: play.url, urlExpiresAt: play.expiresAt });
        await saveState(roomId, state, ts);
        broadcastState(roomId, state);
        if (play.lineKey !== cur.lineKey || play.lineLabel !== cur.lineLabel) {
          notice(roomId, {
            kind: 'line',
            userId: user.id,
            displayName: user.displayName,
            text: `${user.displayName} 换到线路「${play.lineLabel}」`,
            at: ts,
          });
        }
        return { state, serverNow: ts };
      }

      if (action === 'play' || action === 'pause' || action === 'seek') {
        if (cur.episodeToken && !cur.url) {
          // 理论不会发生；保守起见补一次解析
          const fresh = await ensureFresh(roomId, { ...cur, url: '', urlExpiresAt: 0 });
          cur.url = fresh.url;
          cur.urlExpiresAt = fresh.urlExpiresAt;
        }
        const position = body.position === undefined ? cur.position : clampPosition(body.position);
        const state = bump({
          ...cur,
          position,
          playing: action === 'pause' ? false : action === 'play' ? true : !!cur.playing,
        });
        await saveState(roomId, state, ts);
        broadcastState(roomId, state);
        return { state, serverNow: ts };
      }

      return reply.code(400).send({ error: '未知操作' });
    } catch (err) {
      const status = err instanceof WatchError ? err.status : 500;
      if (process.env.WATCH_DEBUG) console.log(`[watch:debug] control ${action} 失败 ${Date.now() - ts}ms: ${err?.message || err}`);
      if (status >= 500) console.error('[watch] control', action, err?.message || err);
      return reply.code(status).send({ error: err?.message || '操作失败' });
    }
  });

  /* ------------------------------ 聊天 ------------------------------ */

  app.get('/api/watch/messages', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    const room = await getMembership(user.id);
    if (!room) return reply.code(400).send({ error: '请先创建或加入书房' });
    const rows = await q.all(
      'SELECT * FROM watch_messages WHERE room_id = ? ORDER BY created_at DESC LIMIT ?',
      room.id,
      CHAT_KEEP,
    );
    const messages = rows.reverse().map((r) => ({
      id: r.id,
      userId: r.user_id,
      displayName: r.display_name,
      text: r.text,
      at: Number(r.created_at),
    }));
    return { messages };
  });

  /* ------------------------------ Socket.IO ------------------------------ */

  io.on('connection', (socket) => {
    const user = socket.data?.user;
    if (!user) return;

    socket.on('watch:hello', async (payload, ack) => {
      try {
        const room = await getMembership(user.id);
        if (!room) return ack?.({ ok: false, error: '未加入书房' });
        socket.join(`room:${room.id}`);
        socket.to(`room:${room.id}`).emit('watch:notice', {
          kind: 'enter',
          userId: user.id,
          displayName: user.displayName,
          text: `${user.displayName} 进入了一起看视频`,
          at: Date.now(),
        });
        ack?.({ ok: true });
      } catch (err) {
        console.error('[watch] hello', err?.message || err);
        ack?.({ ok: false, error: '进入失败' });
      }
    });

    socket.on('watch:chat', async (payload, ack) => {
      try {
        const room = await getMembership(user.id);
        if (!room) return ack?.({ ok: false, error: '未加入书房' });
        const text = String(payload?.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!text) return ack?.({ ok: false, error: '内容不能为空' });
        const nowTs = Date.now();
        const last = socket.data.watchLastChatAt || 0;
        if (nowTs - last < 250) return ack?.({ ok: false, error: '发得有点快，缓一下' });
        socket.data.watchLastChatAt = nowTs;
        const id = newId();
        await q.run(
          'INSERT INTO watch_messages (id, room_id, user_id, display_name, text, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          id,
          room.id,
          user.id,
          user.displayName,
          text,
          nowTs,
        );
        // 只保留最近 CHAT_KEEP 条
        await q.run(
          `DELETE FROM watch_messages WHERE room_id = ? AND id NOT IN (
             SELECT id FROM watch_messages WHERE room_id = ? ORDER BY created_at DESC LIMIT ?
           )`,
          room.id,
          room.id,
          CHAT_KEEP,
        );
        const message = { id, userId: user.id, displayName: user.displayName, text, at: nowTs };
        io.to(`room:${room.id}`).emit('watch:chat', { message });
        ack?.({ ok: true, message });
      } catch (err) {
        console.error('[watch] chat', err?.message || err);
        ack?.({ ok: false, error: '发送失败' });
      }
    });
  });
}
