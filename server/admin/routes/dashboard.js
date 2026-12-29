/**
 * /api/admin/dashboard：工作台实时概览（全部来自现有业务表 + 进程内片源状态，不引入额外埋点）。
 */
import { q, DB_KIND } from '../../db.js';
import { STORAGE_KIND } from '../../storage.js';
import { runtime } from '../../runtime.js';
import { getAnonSessionStatus, getHealthSummary, getOfficialAuthSnapshot } from '../../kanju.js';
import { guard, ok, now } from '../core.js';

const DAY = 24 * 3600 * 1000;
const TZ = 8 * 3600 * 1000; // 指标按北京时间自然日聚合
const dayStartOf = (ts) => Math.floor((ts + TZ) / DAY) * DAY - TZ;
const dayIndex = (ts) => Math.floor((ts + TZ) / DAY);

function fmtDate(ts) {
  const d = new Date(ts + TZ);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${mm}/${dd}`;
}

export function registerDashboardRoutes(app) {
  app.get('/api/admin/dashboard', { preHandler: guard('dashboard:view') }, async (req, reply) => {
    const t = now();
    const todayStart = dayStartOf(t);
    const weekStart = todayStart - 6 * DAY;

    // 7 日原始时间戳（单人/双人小站数据量很小，直接拉时间戳在内存里分桶，SQLite/PG 通用）
    const [userRows, progRows, sessRows, watchRows, roomRows] = await Promise.all([
      q.all('SELECT created_at FROM users WHERE created_at >= ?', weekStart),
      q.all('SELECT user_id, updated_at FROM progress WHERE updated_at >= ?', weekStart),
      q.all(
        'SELECT user_id, created_at, last_seen_at FROM sessions WHERE COALESCE(last_seen_at, created_at, 0) >= ? OR created_at >= ?',
        weekStart,
        weekStart,
      ),
      q.all(
        'SELECT ws.room_id, ws.updated_at FROM watch_state ws JOIN rooms r ON r.id = ws.room_id WHERE ws.updated_at >= ? AND r.status = ?',
        weekStart,
        'active',
      ),
      q.all("SELECT id, created_at FROM rooms WHERE created_at >= ? AND status = 'active'", weekStart),
    ]);
    const memberRows = await q.all(
      `SELECT m.user_id, m.room_id FROM room_members m JOIN rooms r ON r.id = m.room_id
       WHERE r.status = 'active' ORDER BY m.joined_at ASC`,
    );
    const userRoom = new Map();
    for (const m of memberRows) if (!userRoom.has(m.user_id)) userRoom.set(m.user_id, m.room_id);
    // 每日活跃用户的权威来源（每个用户每个北京自然日一条），修复「只有会话首尾两天被算作活跃」的问题
    const actRows = await q.all(
      'SELECT user_id, day FROM user_activity_days WHERE day >= ? AND day <= ?',
      dayIndex(weekStart),
      dayIndex(t),
    );

    const slots = [];
    for (let i = 0; i < 7; i++) {
      const start = weekStart + i * DAY;
      slots.push({ start, date: fmtDate(start), users: new Set(), rooms: new Set(), newUsers: 0, progress: 0 });
    }
    const slotAt = (ts) => {
      const idx = dayIndex(ts) - dayIndex(weekStart);
      return idx >= 0 && idx < 7 ? slots[idx] : null;
    };
    for (const u of userRows) {
      const s = slotAt(Number(u.created_at));
      if (s) s.newUsers += 1;
    }
    for (const p of progRows) {
      const s = slotAt(Number(p.updated_at));
      if (!s) continue;
      s.users.add(p.user_id);
      s.progress += 1;
      if (userRoom.has(p.user_id)) s.rooms.add(userRoom.get(p.user_id));
    }
    for (const s of sessRows) {
      const c = Number(s.created_at || 0);
      const l = Number(s.last_seen_at || 0);
      for (const ts of [c, l]) {
        if (!ts) continue;
        const slot = slotAt(ts);
        if (slot) slot.users.add(s.user_id);
      }
    }
    for (const a of actRows) {
      const slot = slotAt(Number(a.day) * DAY - TZ);
      if (!slot) continue;
      slot.users.add(a.user_id);
      if (userRoom.has(a.user_id)) slot.rooms.add(userRoom.get(a.user_id));
    }
    for (const w of watchRows) {
      const slot = slotAt(Number(w.updated_at));
      if (slot) slot.rooms.add(w.room_id);
    }
    for (const r of roomRows) {
      const slot = slotAt(Number(r.created_at));
      if (slot) slot.rooms.add(r.id);
    }

    const trend = slots.map((s) => ({
      date: s.date,
      activeUsers: s.users.size,
      activeRooms: s.rooms.size,
      newUsers: s.newUsers,
      progressEvents: s.progress,
    }));
    const today = trend[6] || { activeUsers: 0, activeRooms: 0, newUsers: 0, progressEvents: 0 };
    const yesterday = trend[5] || { activeUsers: 0 };
    const newUsers7d = trend.reduce((sum, d) => sum + d.newUsers, 0);

    const totals = await Promise.all([
      q.get('SELECT COUNT(*) AS c FROM users'),
      q.get("SELECT COUNT(*) AS c FROM rooms WHERE status = 'active'"),
      q.get("SELECT COUNT(*) AS c FROM books WHERE status = 'active'"),
      q.get("SELECT COALESCE(SUM(size), 0) AS s FROM books WHERE status = 'active'"),
      q.get("SELECT COUNT(*) AS c FROM users WHERE status = 'disabled'"),
      q.get("SELECT COUNT(*) AS c FROM rooms WHERE status = 'dissolved'"),
      q.get("SELECT COUNT(*) AS c FROM books WHERE status <> 'active'"),
    ]);
    const [totalUsers, totalRooms, totalBooks, storageRow, disabledUsers, dissolvedRooms, nonActiveBooks] = totals;
    const storageBytes = Number(storageRow?.s || 0);

    const health = getHealthSummary();
    const anon = getAnonSessionStatus();
    const officialList = getOfficialAuthSnapshot();
    const officialLoginRequired = officialList.filter((x) => x.state === 'login_required').length;
    const officialOk = officialList.filter((x) => x.state === 'ok').length;

    // 近 7 日完全无阅读/观看记录的老书房数
    const idleRow = await q.get(
      `SELECT COUNT(*) AS c FROM rooms r
       WHERE r.status = 'active' AND r.created_at < ?
         AND NOT EXISTS (SELECT 1 FROM watch_state ws WHERE ws.room_id = r.id AND ws.updated_at >= ?)
         AND NOT EXISTS (
           SELECT 1 FROM progress p JOIN room_members m ON m.user_id = p.user_id
           WHERE m.room_id = r.id AND p.updated_at >= ?
         )`,
      weekStart,
      weekStart,
      weekStart,
    );
    const idleRooms = Number(idleRow?.c || 0);

    const alerts = [];
    if (!runtime.watchEnabled) {
      alerts.push({ level: 'warn', title: '「一起看视频」入口当前已关闭', meta: '功能开关 · 前台用户无法进入一起看', target: 'watch' });
    }
    if (!anon.valid) {
      alerts.push({
        level: 'danger',
        title: anon.hasSession ? '源站匿名会话已过期，官方线路暂时无法解析' : '源站匿名会话尚未建立',
        meta: '一起看片源 · 可前往片源运维手动续期',
        target: 'watch',
      });
    }
    const abnormal = health.dead + health.unknown;
    if (abnormal > 0) {
      alerts.push({
        level: abnormal >= 3 ? 'danger' : 'warn',
        title: `${abnormal} 条直链测速异常（失效 ${health.dead} · 超时 ${health.unknown}）`,
        meta: '一起看片源 · 来自最近 5 分钟测速缓存',
        target: 'watch',
      });
    }
    if (officialLoginRequired > 0) {
      alerts.push({
        level: 'info',
        title: `${officialLoginRequired} 集官方线路要求登录源站，已自动优先直链`,
        meta: '一起看片源 · officialAuth = login_required',
        target: 'watch',
      });
    }
    if (idleRooms > 0) {
      alerts.push({ level: 'info', title: `${idleRooms} 个书房近 7 日无阅读或观看记录`, meta: '书房管理 · 运营巡检', target: 'rooms' });
    }
    if (disabledUsers.c > 0) {
      alerts.push({ level: 'muted', title: `${disabledUsers.c} 个用户账号处于禁用状态`, meta: '用户管理 · 可在用户详情中恢复', target: 'users' });
    }
    if (!alerts.length) {
      alerts.push({ level: 'ok', title: '当前没有需要处理的告警', meta: '系统巡检 · 各项指标正常', target: 'dashboard' });
    }

    const recentAuditRows = await q.all(
      'SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT 6',
    );
    const recentAudits = recentAuditRows.map((a) => ({
      id: a.id,
      createdAt: Number(a.created_at),
      adminName: a.admin_name,
      adminRole: a.admin_role,
      module: a.module,
      action: a.action,
      summary: a.summary,
      result: a.result,
      riskLevel: a.risk_level,
    }));

    const streamRows = await q.all(
      `SELECT ws.room_id, ws.data, ws.updated_at, r.name AS room_name
       FROM watch_state ws JOIN rooms r ON r.id = ws.room_id
       WHERE r.status = 'active' ORDER BY ws.updated_at DESC LIMIT 12`,
    );
    const activeStreams = streamRows.map((s) => {
      let st = {};
      try {
        st = JSON.parse(s.data) || {};
      } catch {}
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
      generatedAt: t,
      kpis: {
        activeUsersToday: today.activeUsers,
        activeUsersYesterday: yesterday.activeUsers,
        activeRoomsToday: today.activeRooms,
        newUsers7d,
        progressEventsToday: today.progressEvents,
        totalUsers: Number(totalUsers.c || 0),
        totalRooms: Number(totalRooms.c || 0),
        totalBooks: Number(totalBooks.c || 0),
        storageBytes,
        disabledUsers: Number(disabledUsers.c || 0),
        dissolvedRooms: Number(dissolvedRooms.c || 0),
        nonActiveBooks: Number(nonActiveBooks.c || 0),
      },
      trend,
      watch: {
        enabled: runtime.watchEnabled,
        autoProbe: runtime.autoProbe,
        officialEnabled: runtime.officialEnabled,
        anonSession: anon,
        health,
        officialAuth: { ok: officialOk, loginRequired: officialLoginRequired, total: officialList.length },
        abnormalLines: abnormal,
      },
      alerts,
      recentAudits,
      activeStreams,
      system: {
        dbOk: true,
        dbKind: DB_KIND,
        storageKind: STORAGE_KIND,
        uptimeSec: Math.round(process.uptime()),
        memoryMB: Math.round(process.memoryUsage().rss / 1048576),
        node: process.version,
        checkedAt: t,
      },
    });
  });
}
