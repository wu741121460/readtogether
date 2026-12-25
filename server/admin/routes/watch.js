/**
 * /api/admin/watch/*：一起看片源与播放运维（P0：会话状态/续期、线路健康快照、手动测速、清缓存、功能开关）。
 */
import { q } from '../../db.js';
import { saveSetting } from '../db.js';
import { applyRuntimeSettings, runtime } from '../../runtime.js';
import {
  getAnonSessionStatus,
  renewAnonSession,
  getOfficialAuthSnapshot,
  getHealthSnapshot,
  getHealthSummary,
  clearKanjuCaches,
  getLines,
  WatchError,
} from '../../kanju.js';
import { guard, ok, fail, now, audit, requireReason, parseJsonColumn } from '../core.js';

const SETTING_KEYS = {
  'watch.enabled': 'watchEnabled',
  'watch.auto_probe': 'autoProbe',
  'watch.official': 'officialEnabled',
};
const SETTING_LABELS = {
  'watch.enabled': '一起看视频入口',
  'watch.auto_probe': '自动测速排序',
  'watch.official': '官方线路优先',
};

const probeHits = new Map(); // adminId -> [timestamps]

function publicSettings(s) {
  return {
    watchEnabled: s['watch.enabled'] !== false,
    autoProbe: s['watch.auto_probe'] !== false,
    officialEnabled: s['watch.official'] !== false,
  };
}

export function registerWatchAdminRoutes(app, { getSettings, setSettings }) {
  app.get('/api/admin/watch/overview', { preHandler: guard('watch:view') }, async (req, reply) => {
    const settings = getSettings();
    const anon = getAnonSessionStatus();
    const health = getHealthSummary();
    const entries = getHealthSnapshot().slice(0, 30);
    const officialList = getOfficialAuthSnapshot();
    const officialCounts = { ok: 0, login_required: 0, total: officialList.length };
    for (const x of officialList) officialCounts[x.state] = (officialCounts[x.state] || 0) + 1;

    const streamRows = await q.all(
      `SELECT ws.room_id, ws.data, ws.updated_at, r.name AS room_name
       FROM watch_state ws JOIN rooms r ON r.id = ws.room_id
       WHERE r.status = 'active' ORDER BY ws.updated_at DESC LIMIT 12`,
    );
    const activeStreams = streamRows.map((s) => {
      const st = parseJsonColumn(s.data, {}) || {};
      return {
        roomId: s.room_id,
        roomName: s.room_name,
        title: String(st.title || st.workTitle || st.work?.title || ''),
        episodeToken: String(st.episodeToken || ''),
        lineLabel: String(st.lineLabel || ''),
        playing: Boolean(st.playing),
        updatedAt: Number(s.updated_at),
      };
    });

    return ok(reply, {
      generatedAt: now(),
      anonSession: anon,
      settings: publicSettings(settings),
      runtime: { ...runtime },
      health: {
        summary: health,
        entries,
        officialAuth: {
          counts: officialCounts,
          entries: officialList.slice(0, 20),
        },
      },
      probeConfig: { healthTtlMin: 5, budgetMs: 8500, maxPerMinute: 12 },
      activeStreams,
    });
  });

  /* ------------------------------ 源站匿名会话 ------------------------------ */

  app.post('/api/admin/watch/session/renew', { preHandler: guard('watch:session') }, async (req, reply) => {
    const force = req.body?.force === true;
    const reason = String(req.body?.reason || '').trim().slice(0, 200) || (force ? '手动重建源站匿名会话' : '手动续期源站匿名会话');
    let res;
    try {
      res = await renewAnonSession({ force });
    } catch (err) {
      res = { ok: false, before: getAnonSessionStatus(), after: getAnonSessionStatus() };
    }
    await audit(req, {
      module: 'watch',
      action: force ? 'watch.session_rebuild' : 'watch.session_renew',
      resourceType: 'anon_session',
      resourceId: 'upstream',
      summary: `${force ? '重建' : '续期'}源站匿名会话${res.ok ? '成功' : '失败'}`,
      before: res.before,
      after: res.after,
      reasonText: reason,
      result: res.ok ? 'ok' : 'fail',
      risk: 'medium',
    });
    if (!res.ok) return fail(reply, 502, '源站会话续期失败，请稍后重试或检查源站状态', 'SESSION_RENEW_FAILED', { session: res.after });
    return ok(reply, { session: res.after });
  });

  /* ------------------------------ 缓存清理 ------------------------------ */

  app.post('/api/admin/watch/cache/clear', { preHandler: guard('watch:cache_clear') }, async (req, reply) => {
    const cleared = clearKanjuCaches();
    await audit(req, {
      module: 'watch',
      action: 'watch.cache_clear',
      resourceType: 'cache',
      resourceId: 'kanju',
      summary: `清理片源内存缓存（线路/片库 ${cleared.cache} 项、测速 ${cleared.health} 集、官方线判定 ${cleared.officialAuth} 条）`,
      before: cleared,
      after: { cache: 0, health: 0, officialAuth: 0 },
      reasonText: String(req.body?.reason || '清理片源缓存').slice(0, 200),
      risk: 'medium',
    });
    return ok(reply, { cleared });
  });

  /* ------------------------------ 单集手动测速 ------------------------------ */

  app.post('/api/admin/watch/probe', { preHandler: guard('watch:probe') }, async (req, reply) => {
    const token = String(req.body?.token || '').trim();
    if (!/^[A-Za-z0-9_-]{6,160}$/.test(token)) {
      return fail(reply, 400, '剧集 token 格式不正确', 'INVALID_TOKEN');
    }
    const t = now();
    const hits = (probeHits.get(req.admin.id) || []).filter((x) => t - x < 60_000);
    if (hits.length >= 12) return fail(reply, 429, '手动测速过于频繁，请稍后再试', 'RATE_LIMITED');
    hits.push(t);
    probeHits.set(req.admin.id, hits);

    try {
      const res = await getLines(token, { force: true, probe: true, auth: true });
      const counts = { fast: 0, ok: 0, slow: 0, unknown: 0, dead: 0 };
      let officialCount = 0;
      let directCount = 0;
      for (const l of res.lines) {
        if (l.official) officialCount += 1;
        if (l.mode === 'direct') {
          directCount += 1;
          const st = l.health?.status;
          if (st && counts[st] !== undefined) counts[st] += 1;
        }
      }
      const data = {
        token,
        officialAuth: res.officialAuth,
        probedAt: Number(res.probedAt || t),
        counts,
        officialCount,
        directCount,
        lineCount: res.lines.length,
        lines: res.lines.map((l) => ({
          key: l.key,
          label: l.label || '',
          official: Boolean(l.official),
          mode: l.mode,
          kind: l.kind,
          health: l.health || null,
        })),
      };
      await audit(req, {
        module: 'watch',
        action: 'watch.probe',
        resourceType: 'episode',
        resourceId: token,
        summary: `手动测速剧集 ${token.slice(0, 18)}…：线路 ${data.lineCount} 条（官方 ${officialCount} · 直链 ${directCount}；快 ${counts.fast} 可用 ${counts.ok} 慢 ${counts.slow} 超时 ${counts.unknown} 失效 ${counts.dead}）`,
        after: {
          token,
          officialAuth: data.officialAuth,
          counts,
          officialCount,
          directCount,
          lineCount: data.lineCount,
        },
        reasonText: String(req.body?.reason || '手动重新测速').slice(0, 200),
        risk: 'medium',
      });
      return ok(reply, data);
    } catch (err) {
      const msg = err instanceof WatchError ? err.message : '测速失败，请稍后重试';
      await audit(req, {
        module: 'watch',
        action: 'watch.probe',
        resourceType: 'episode',
        resourceId: token,
        summary: `手动测速剧集 ${token.slice(0, 18)}…失败：${msg}`,
        result: 'fail',
        risk: 'medium',
      });
      return fail(reply, err instanceof WatchError ? err.status : 502, msg, 'PROBE_FAILED');
    }
  });

  /* ------------------------------ 功能开关 ------------------------------ */

  app.patch('/api/admin/watch/settings', { preHandler: guard('watch:config', { stepUp: true }) }, async (req, reply) => {
    const key = String(req.body?.key || '');
    if (!SETTING_KEYS[key]) return fail(reply, 400, '不支持的开关项', 'INVALID_KEY');
    if (typeof req.body?.value !== 'boolean') return fail(reply, 400, '开关值必须为布尔值', 'INVALID_VALUE');
    const rr = requireReason(req.body);
    if (rr.error) return fail(reply, 400, rr.error, 'REASON_REQUIRED');
    const settings = getSettings();
    const before = settings[key] !== false;
    if (before === req.body.value) return ok(reply, { settings: publicSettings(settings), unchanged: true });
    await saveSetting(key, req.body.value, `${req.admin.username}（${req.admin.display_name}）`);
    const next = { ...settings, [key]: req.body.value };
    setSettings(next);
    applyRuntimeSettings(next);
    let cacheCleared = null;
    if (key === 'watch.official') {
      cacheCleared = clearKanjuCaches();
    }
    await audit(req, {
      module: 'watch',
      action: 'watch.toggle',
      resourceType: 'setting',
      resourceId: key,
      summary: `修改一起看开关「${SETTING_LABELS[key]}」：${before ? '开启' : '关闭'} → ${req.body.value ? '开启' : '关闭'}`,
      before: { [key]: before },
      after: { [key]: req.body.value, ...(cacheCleared ? { cacheCleared: true } : {}) },
      reasonCode: rr.reasonCode,
      reasonText: rr.reason,
      risk: 'high',
    });
    return ok(reply, { settings: publicSettings(next), ...(cacheCleared ? { cacheCleared } : {}) });
  });
}
