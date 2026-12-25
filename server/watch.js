/**
 * 一起看视频 · 服务端：房间级观看状态 + 实时广播 + 聊天。
 *
 * 设计要点：
 * - 不新建房间：观看状态与聊天都挂在书房房间（room:{roomId}）下，复用书房连接与在线状态。
 * - 服务端是唯一真实来源：{作品, 集, 线路, 播放地址, position, playing, speed, updatedAt}；
 *   每次操作更新 position 与 updatedAt(服务器时间) 后整份广播，客户端按
 *   expected = position + (serverNow - updatedAt) / 1000 * speed 计算当前应处的位置并自动对齐。
 *   倍速是房间级共享状态（两端同速播放），改倍速时用旧倍速把进度推进到当前时刻再提交，保证画面连续。
 * - updatedAt 必须是「状态真正生效」的时刻：起播/切集/换线要先完成源站解析再取时间戳，
 *   否则解析耗时会被算进播放进度，导致一开播就跳过片头、换线后两端进度回退。
 * - 同一房间的状态变更通过 withRoomLock 串行提交：耗时较长的源站解析放在锁外，
 *   提交时在锁内重读最新状态，避免并发操作（两端同时暂停/拖动/切集）互相覆盖。
 * - 播放地址是源站带时效签名的 CDN 地址，过期前由 ensureFresh() 重新解析。
 */
import { q } from './db.js';
import { runtime } from './runtime.js';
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
const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2]; // 与前端倍速档位一致

function normalizeSpeed(v) {
  const n = Number(v);
  return SPEED_OPTIONS.includes(n) ? n : 1;
}

function fmtSpeed(v) {
  return `${Number.isInteger(v) ? v.toFixed(1) : String(v)}x`;
}

function clampPosition(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(MAX_POSITION, Math.round(n * 10) / 10));
}

/**
 * 解析请求指定的集：优先按集标识 episodeToken 精确匹配
 * （综艺等同一「期号 number」会对应很多条视频，只按 number 会选错/撞车）；
 * 兼容旧客户端只传 number：精确命中同号第一条，allowNext=true 时退而取下一号。
 */
function resolveWantedEpisode(episodes, body, { allowNext = false } = {}) {
  const tk = typeof body?.episodeToken === 'string' ? body.episodeToken.trim() : '';
  if (tk) return episodes.find((e) => e.token === tk) || null;
  const raw = body?.episode;
  const wanted = raw === undefined || raw === null || raw === '' ? NaN : Number(raw);
  if (!Number.isFinite(wanted)) return null;
  const exact = episodes.find((e) => e.number === wanted);
  if (exact) return exact;
  return allowNext ? episodes.find((e) => e.number > wanted) || null : null;
}

function tokenGiven(body) {
  return typeof body?.episodeToken === 'string' && body.episodeToken.trim() !== '';
}

export function registerWatch({ app, io, requireUser, getMembership, newId }) {
  /* ------------------------------ 状态读写 ------------------------------ */

  const roomLocks = new Map(); // roomId -> 队尾 Promise（仅进程内单实例，托管为单进程）

  /** 同一房间的状态变更排队执行，保证「读最新状态 → 提交 → 广播」按顺序发生 */
  function withRoomLock(roomId, fn) {
    const prev = roomLocks.get(roomId) || Promise.resolve();
    const result = prev.then(fn, fn);
    const tail = result.then(
      () => {},
      () => {},
    );
    roomLocks.set(roomId, tail);
    tail.then(() => {
      if (roomLocks.get(roomId) === tail) roomLocks.delete(roomId);
    });
    return result;
  }

  /** 播放中状态在 at 时刻的实时进度（暂停时就是 position） */
  function livePositionAt(state, at = Date.now()) {
    const base = clampPosition(state?.position);
    if (!state?.playing) return base;
    const speed = normalizeSpeed(state?.speed);
    return clampPosition(base + (Math.max(0, at - Number(state.updatedAt || at)) / 1000) * speed);
  }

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

  /** 在房间锁内提交一次状态变更（rev 单调递增、updatedAt 取提交时刻）并广播 */
  async function commitState(roomId, prev, patch, by, at = Date.now()) {
    const state = {
      ...(prev || {}),
      ...patch,
      rev: (Number(prev?.rev) || 0) + 1,
      updatedAt: at,
      updatedBy: by,
    };
    await saveState(roomId, state, at);
    broadcastState(roomId, state);
    return state;
  }

  /** 播放地址过期前重新解析（不改变播放进度与时间基准） */
  async function ensureFresh(roomId, state) {
    if (!state || !state.episodeToken) return state;
    const exp = state.urlExpiresAt ? Number(state.urlExpiresAt) : null;
    const fresh = state.url && (!exp || exp - Date.now() > 90_000);
    if (fresh) return state;
    try {
      const play = await resolvePlay(state.episodeToken, state.lineKey, { force: true });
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
      return reply.code(status).send({ error: err instanceof WatchError ? err.message : '片库暂时读不出来，请稍后重试' });
    }
  });

  app.get('/api/watch/search', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    try {
      return await searchCatalog(req.query?.q);
    } catch (err) {
      const status = err instanceof WatchError ? err.status : 502;
      return reply.code(status).send({ error: err instanceof WatchError ? err.message : '搜索暂时不可用，请稍后重试' });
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
      return reply.code(status).send({ error: err instanceof WatchError ? err.message : '选集暂时读不出来，请稍后重试' });
    }
  });

  app.get('/api/watch/lines', async (req, reply) => {
    const user = await requireUser(req, reply);
    if (!user) return;
    if (!(await getMembership(user.id))) return reply.code(400).send({ error: '请先创建或加入书房' });
    try {
      // 后台开关关闭自动测速时忽略 probe=1（手动强制 refresh 仍可重取线路）；关闭官方线路时不探测/不返回官方线
      const probeWant = req.query?.probe === '1' || req.query?.probe === 'true';
      const probe = probeWant && runtime.autoProbe;
      const force = req.query?.refresh === '1' || req.query?.refresh === 'true';
      const focus = String(req.query?.focus || '');
      // probe（线路面板测速 / 慢线换线建议）顺带确认本集官方线路是否要求登录片源站；auth=1 可单独触发
      const auth = runtime.officialEnabled && (probe || req.query?.auth === '1' || req.query?.auth === 'true');
      const out = await getLines(String(req.query?.token || ''), { force, probe, focus, auth });
      if (process.env.WATCH_DEBUG && probe) {
        const cnt = {};
        for (const l of out.lines) if (l.health) cnt[l.health.status] = (cnt[l.health.status] || 0) + 1;
        console.log(`[watch:debug] lines probe token=${String(req.query?.token || '').slice(0, 16)} force=${force} -> ${JSON.stringify(cnt)}`);
      }
      return out;
    } catch (err) {
      const status = err instanceof WatchError ? err.status : 502;
      return reply.code(status).send({ error: err instanceof WatchError ? err.message : '线路列表暂时读不出来，请稍后重试' });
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
    const by = { id: user.id, name: user.displayName };

    try {
      /* ---------- 起播：源站解析在锁外完成，时间戳取真正生效的时刻 ---------- */
      if (action === 'start') {
        const work = await getEpisodes(String(body.workId || ''));
        let ep = resolveWantedEpisode(work.episodes, body);
        // 老客户端只传 episode=1 / 不传：找不到时回退到第一集；带 episodeToken 却找不到则不猜，明确报错
        if (!ep && !tokenGiven(body)) ep = work.episodes[0];
        if (!ep) throw new WatchError(tokenGiven(body) ? '这一集已不存在，请刷新选集后重选' : '这部片暂时没有可播放的集，请换一部片试试', 404);
        const tPlay = Date.now();
        const play = await resolvePlay(ep.token, body.lineKey ? String(body.lineKey) : '');
        if (process.env.WATCH_DEBUG) console.log(`[watch:debug] start resolvePlay ${Date.now() - tPlay}ms -> ${play.lineLabel}/${play.kind}${body.lineKey && play.lineKey !== body.lineKey ? ' (回退)' : ''}`);
        return await withRoomLock(roomId, async () => {
          const prev = await loadState(roomId);
          const at = Date.now();
          const state = await commitState(roomId, prev, {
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
            speed: 1,
          }, by, at);
          notice(roomId, {
            kind: 'start',
            userId: user.id,
            displayName: user.displayName,
            text: `${user.displayName} 开始播放《${work.title}》${ep.title}`,
            at,
          });
          return { state, serverNow: Date.now() };
        });
      }

      if (!['episode', 'line', 'play', 'pause', 'seek', 'speed'].includes(action)) {
        return reply.code(400).send({ error: '未知操作' });
      }

      // 解析用的状态快照（真正提交时会在锁内重读并校验，防止并发覆盖）
      const snap = await loadState(roomId);
      if (!snap || !snap.workId) return reply.code(409).send({ error: '还没有人放片' });

      /* ---------- 切集 ---------- */
      if (action === 'episode') {
        const work = await getEpisodes(String(snap.workId));
        // 优先按 episodeToken 精确定位（同号多集时不会选错）；只传 number 时精确匹配第一条，编号有跳号则取下一号
        const ep = resolveWantedEpisode(work.episodes, body, { allowNext: !tokenGiven(body) });
        if (!ep) throw new WatchError(tokenGiven(body) ? '这一集已不存在，请刷新选集后重选' : '没有这一集，请换一集试试', 404);
        const tPlay = Date.now();
        // 切集时若客户端指定了线路（展开栏里选好的「选集 + 选源」），优先按所选线路解析，而不是沿用旧线路
        const wantedLine = body.lineKey ? String(body.lineKey) : snap.lineKey;
        let play;
        try {
          play = await resolvePlay(ep.token, wantedLine);
        } catch (e1) {
          if (process.env.WATCH_DEBUG) console.log(`[watch:debug] episode resolvePlay#1 失败 ${Date.now() - tPlay}ms: ${e1?.message || e1}`);
          play = await resolvePlay(ep.token, '');
        }
        if (process.env.WATCH_DEBUG) console.log(`[watch:debug] episode resolvePlay ${Date.now() - tPlay}ms -> ${play.lineLabel}/${play.kind}`);
        return await withRoomLock(roomId, async () => {
          const cur = await loadState(roomId);
          if (!cur || !cur.workId) return reply.code(409).send({ error: '还没有人放片' });
          if (cur.workId !== work.id) throw new WatchError('播放内容已被对方切换，请重试', 409);
          // 目标集已经在播放：幂等返回，避免重复切集把进度清零
          if (cur.episode === ep.number && cur.episodeToken === ep.token && cur.playing) {
            return { state: cur, serverNow: Date.now() };
          }
          const at = Date.now();
          const state = await commitState(roomId, cur, {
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
          }, by, at);
          notice(roomId, {
            kind: 'episode',
            userId: user.id,
            displayName: user.displayName,
            text: `${user.displayName} 切到《${cur.title}》${ep.title}`,
            at,
          });
          return { state, serverNow: Date.now() };
        });
      }

      /* ---------- 换线路（保留当前进度；retry=true 强制回源重解析） ---------- */
      if (action === 'line') {
        const lineKey = String(body.lineKey || '');
        const force = !!body.retry;
        const tPlay = Date.now();
        const play = await resolvePlay(snap.episodeToken, lineKey, { force });
        if (process.env.WATCH_DEBUG) console.log(`[watch:debug] line resolvePlay ${Date.now() - tPlay}ms ${lineKey} force=${force} -> ${play.lineKey}/${play.lineLabel}/${play.kind}${play.lineKey !== lineKey ? ' (回退)' : ''}`);
        return await withRoomLock(roomId, async () => {
          const cur = await loadState(roomId);
          if (!cur || !cur.workId) return reply.code(409).send({ error: '还没有人放片' });
          if (cur.episodeToken !== snap.episodeToken) throw new WatchError('剧集已被对方切换，请重试', 409);
          const at = Date.now();
          // 换线不重置进度：取当前实时进度作为基准，再允许客户端上报的当前播放点（仅当与实时进度相差 5s 以内，避免媒体未就绪时的 0 把进度拉回开头）
          const live = livePositionAt(cur, at);
          let position = live;
          const wantedPos = Number(body.position);
          if (Number.isFinite(wantedPos) && Math.abs(clampPosition(wantedPos) - live) <= 5) position = clampPosition(wantedPos);
          const state = await commitState(roomId, cur, {
            lineKey: play.lineKey,
            lineLabel: play.lineLabel,
            lineKind: play.kind,
            url: play.url,
            urlExpiresAt: play.expiresAt,
            position,
          }, by, at);
          if (play.lineKey !== cur.lineKey || play.lineLabel !== cur.lineLabel) {
            notice(roomId, {
              kind: 'line',
              userId: user.id,
              displayName: user.displayName,
              text: `${user.displayName} 换到线路「${play.lineLabel}」`,
              at,
            });
          }
          return { state, serverNow: Date.now() };
        });
      }

      /* ---------- 倍速（保持进度连续；两端同速播放） ---------- */
      if (action === 'speed') {
        const speed = normalizeSpeed(body.speed);
        return await withRoomLock(roomId, async () => {
          const cur = await loadState(roomId);
          if (!cur || !cur.workId) return reply.code(409).send({ error: '还没有人放片' });
          if (normalizeSpeed(cur.speed) === speed) return { state: cur, serverNow: Date.now() };
          const at = Date.now();
          // 用旧倍速把进度推进到切换时刻，再以新倍速继续，避免进度跳变
          const position = livePositionAt(cur, at);
          const state = await commitState(roomId, cur, { position, speed }, by, at);
          notice(roomId, {
            kind: 'speed',
            userId: user.id,
            displayName: user.displayName,
            text: `${user.displayName} 把播放倍速调为 ${fmtSpeed(speed)}`,
            at,
          });
          return { state, serverNow: Date.now() };
        });
      }

      /* ---------- 播放 / 暂停 / 拖动：锁内读最新状态后提交 ---------- */
      return await withRoomLock(roomId, async () => {
        let cur = await loadState(roomId);
        if (!cur || !cur.workId) return reply.code(409).send({ error: '还没有人放片' });
        if (cur.episodeToken && !cur.url) {
          // 理论不会发生；保守起见补一次解析
          const fresh = await ensureFresh(roomId, { ...cur, url: '', urlExpiresAt: 0 });
          cur = { ...cur, url: fresh.url, urlExpiresAt: fresh.urlExpiresAt };
        }
        const at = Date.now();
        const rawPos = Number(body.position);
        const hasPos = body.position !== undefined && body.position !== null && body.position !== '' && Number.isFinite(rawPos);
        let position;
        if (hasPos) position = clampPosition(rawPos);
        else if (action === 'pause' || action === 'seek') position = livePositionAt(cur, at);
        else position = clampPosition(cur.position);
        const playing = action === 'pause' ? false : action === 'play' ? true : !!cur.playing;
        const state = await commitState(roomId, cur, { position, playing }, by, at);
        return { state, serverNow: Date.now() };
      });
    } catch (err) {
      const status = err instanceof WatchError ? err.status : 500;
      if (process.env.WATCH_DEBUG) console.log(`[watch:debug] control ${action} 失败: ${err?.message || err}`);
      if (status >= 500) console.error('[watch] control', action, err?.message || err);
      return reply.code(status).send({ error: err instanceof WatchError ? err.message : '这次操作没有成功，请稍后重试' });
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
        if (!runtime.watchEnabled) return ack?.({ ok: false, error: '一起看视频暂时关闭，请稍后再试' });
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
        if (!runtime.watchEnabled) return ack?.({ ok: false, error: '一起看视频暂时关闭，请稍后再试' });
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
