import { useCallback, useEffect, useState } from 'react';
import { adminApi, fmtAgo, fmtBytes, fmtClock, fmtUptime } from '../api';
import { Empty, Loading, Pill } from '../components';
import { Icon } from '../icons';

const LEVEL_STYLE: Record<string, { cls: string; icon: string }> = {
  danger: { cls: 'red', icon: 'alert' },
  warn: { cls: 'amber', icon: 'alert' },
  info: { cls: 'teal', icon: 'info' },
  muted: { cls: 'gray', icon: 'info' },
  ok: { cls: 'ok', icon: 'check' },
};

function TrendChart({ trend }: { trend: any[] }) {
  const W = 660;
  const H = 236;
  const L = 36;
  const R = 14;
  const T = 18;
  const B = 30;
  const rawMax = Math.max(1, ...trend.map((d) => Math.max(d.activeUsers || 0, d.activeRooms || 0, d.newUsers || 0)));
  const max = Math.ceil(rawMax / 4) * 4;
  const plotH = H - T - B;
  const step = (W - L - R) / Math.max(1, trend.length);
  const y = (v: number) => T + plotH * (1 - v / max);
  const cx = (i: number) => L + step * (i + 0.5);
  const gridVals = [0, max / 2, max];

  const linePts = trend.map((d, i) => `${cx(i)},${y(d.activeRooms || 0)}`).join(' ');

  return (
    <div className="chart-box">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="近 7 日活跃与新增趋势">
        <defs>
          <linearGradient id="barAccent" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#c8673c" />
            <stop offset="100%" stopColor="#a04822" stopOpacity="0.78" />
          </linearGradient>
        </defs>
        {gridVals.map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="rgba(90,70,45,.12)" strokeDasharray={v === 0 ? undefined : '3 4'} />
            <text x={L - 8} y={y(v) + 4} textAnchor="end" className="ct">
              {Math.round(v)}
            </text>
          </g>
        ))}
        {trend.map((d, i) => {
          const bh = Math.max(0, y(0) - y(d.activeUsers || 0));
          const bw = Math.min(26, step * 0.34);
          return (
            <g key={d.date}>
              <rect
                x={cx(i) - bw / 2}
                y={y(d.activeUsers || 0)}
                width={bw}
                height={bh}
                rx={4}
                fill="url(#barAccent)"
                opacity={i === trend.length - 1 ? 1 : 0.82}
              >
                <title>{`${d.date} 活跃用户 ${d.activeUsers} 人 · 活跃书房 ${d.activeRooms} 个 · 新增 ${d.newUsers} 人 · 进度 ${d.progressEvents} 次`}</title>
              </rect>
              <circle cx={cx(i)} cy={y(d.newUsers || 0)} r={3.2} fill="#b8802a" stroke="#fffdf8" strokeWidth={1.2}>
                <title>{`${d.date} 新增用户 ${d.newUsers} 人`}</title>
              </circle>
              <text x={cx(i)} y={H - 10} textAnchor="middle" className="ct">
                {d.date}
              </text>
            </g>
          );
        })}
        <polyline points={linePts} fill="none" stroke="#2f8b82" strokeWidth={2.2} strokeLinejoin="round" strokeLinecap="round" />
        {trend.map((d, i) => (
          <circle key={d.date} cx={cx(i)} cy={y(d.activeRooms || 0)} r={3.4} fill="#2f8b82" stroke="#fffdf8" strokeWidth={1.4}>
            <title>{`${d.date} 活跃书房 ${d.activeRooms} 个`}</title>
          </circle>
        ))}
      </svg>
    </div>
  );
}

export function DashboardPage({ go }: { go: (route: string) => void }) {
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await adminApi('/api/admin/dashboard');
      setData(res);
      setErr('');
    } catch (e: any) {
      setErr(e?.message || '加载失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [load]);

  if (!data) {
    return (
      <div className="card">
        {err ? (
          <div className="empty">
            <Icon name="alert" size={26} />
            {err}
            <div style={{ marginTop: 12 }}>
              <button type="button" className="btn sm" onClick={load}>
                重新加载
              </button>
            </div>
          </div>
        ) : (
          <Loading text="正在汇总工作台数据…" />
        )}
      </div>
    );
  }

  const k = data.kpis;
  const w = data.watch;
  const diff = k.activeUsersToday - k.activeUsersYesterday;
  const playing = (data.activeStreams || []).filter((s: any) => s.playing).length;
  const anonLabel = w.anonSession.valid ? '会话正常' : w.anonSession.hasSession ? '会话已过期' : '尚未建立';
  const anonTone = w.anonSession.valid ? 'ok' : 'bad';
  const abnormal = w.health.dead + w.health.unknown;

  const kpis = [
    {
      label: '今日活跃用户',
      icon: 'users',
      color: '#b4532a',
      value: k.activeUsersToday,
      unit: '人',
      delta:
        diff === 0 ? null : (
          <span className={`delta ${diff > 0 ? 'up' : 'down'}`}>
            {diff > 0 ? '+' : ''}
            {diff} 较昨日
          </span>
        ),
      note: `昨日 ${k.activeUsersYesterday} 人`,
    },
    {
      label: '今日活跃书房',
      icon: 'room',
      color: '#2f8b82',
      value: k.activeRoomsToday,
      unit: '个',
      note: `今日阅读进度事件 ${k.progressEventsToday} 次`,
    },
    {
      label: '近 7 日新增用户',
      icon: 'plus',
      color: '#b8802a',
      value: k.newUsers7d,
      unit: '人',
      note: `用户总数 ${k.totalUsers}`,
    },
    {
      label: '今日阅读进度事件',
      icon: 'book',
      color: '#55628c',
      value: k.progressEventsToday,
      unit: '次',
      note: '按北京时间自然日聚合',
    },
    {
      label: '用户总量',
      icon: 'users',
      color: '#8a7f70',
      value: k.totalUsers,
      unit: '人',
      note: `禁用 ${k.disabledUsers} 人 · 已解散书房 ${k.dissolvedRooms} 个`,
    },
    {
      label: '在架书籍',
      icon: 'book',
      color: '#96401f',
      value: k.totalBooks,
      unit: '本',
      note: `${fmtBytes(k.storageBytes)} 存储 · 非正常书籍 ${k.nonActiveBooks} 本`,
    },
  ];

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">OVERVIEW · 实时概览</div>
          <h1>工作台</h1>
          <p className="sub">
            数据截至 <b>{fmtClock(data.generatedAt)}</b>（北京时间），每 30 秒自动刷新；指标全部来自现有业务表与片源进程内状态。
          </p>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={load} disabled={loading}>
            <Icon name="refresh" size={15} />
            {loading ? '刷新中…' : '刷新'}
          </button>
        </div>
      </div>

      <div className="kpis">
        {kpis.map((it) => (
          <div className="kpi" key={it.label} style={{ ['--kc' as any]: it.color }}>
            <div className="kpi-top">
              <span>{it.label}</span>
              <Icon name={it.icon} size={16} />
            </div>
            <div className="kpi-mid">
              <span className="kpi-val">
                {it.value}
                <span className="unit">{it.unit}</span>
              </span>
              {it.delta}
            </div>
            <div className="kpi-bot">
              <span className="kpi-note">{it.note}</span>
            </div>
          </div>
        ))}
      </div>

      <div className="dash-grid">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18, minWidth: 0 }}>
          <div className="card chart-card">
            <div className="card-head">
              <div className="card-title">
                近 7 日活跃趋势
                <span className="card-sub">自然日 · 北京时间</span>
              </div>
              <div className="legend">
                <span>
                  <i className="lg-dot" style={{ background: '#b4532a' }} />
                  活跃用户
                </span>
                <span>
                  <i className="lg-dot" style={{ background: '#2f8b82' }} />
                  活跃书房
                </span>
                <span>
                  <i className="lg-dot" style={{ background: '#b8802a' }} />
                  新增用户
                </span>
              </div>
            </div>
            <TrendChart trend={data.trend} />
          </div>

          <div className="card table-card">
            <div className="card-head">
              <div className="card-title">
                正在进行的一起看
                <span className="card-sub">最近更新的 12 个书房播放状态</span>
              </div>
              <button type="button" className="link" onClick={() => go('watch')}>
                前往一起看运维 ›
              </button>
            </div>
            {data.activeStreams.length === 0 ? (
              <Empty text="当前没有书房在观看一起看" icon="watch" />
            ) : (
              <div className="table-wrap">
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>书房</th>
                      <th>在播内容</th>
                      <th>线路</th>
                      <th>状态</th>
                      <th>最近更新</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.activeStreams.map((s: any) => (
                      <tr key={s.roomId}>
                        <td>
                          <b style={{ fontSize: 13 }}>{s.roomName || '未知书房'}</b>
                        </td>
                        <td>
                          <div className="t-work">
                            <b style={{ maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.title || '未选择剧集'}</b>
                            <span>{s.episodeToken ? s.episodeToken.slice(0, 22) : '—'}</span>
                          </div>
                        </td>
                        <td className="data-cell">{s.lineLabel || '—'}</td>
                        <td>{s.playing ? <Pill tone="ok">播放中</Pill> : <Pill tone="neutral">已暂停</Pill>}</td>
                        <td className="t-time">{fmtAgo(s.updatedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 18, minWidth: 0 }}>
          <div className="card todo-card">
            <div className="card-head">
              <div className="card-title">
                待处理与告警
                <span className="card-sub">{data.alerts.length} 项</span>
              </div>
            </div>
            <div className="todo-list">
              {data.alerts.map((a: any, i: number) => {
                const st = LEVEL_STYLE[a.level] || LEVEL_STYLE.info;
                return (
                  <div className="todo" key={`${a.title}-${i}`}>
                    <div className={`sev ${st.cls}`}>
                      <Icon name={st.icon} size={16} />
                    </div>
                    <div className="todo-main">
                      <b>{a.title}</b>
                      <span>{a.meta}</span>
                    </div>
                    {a.target && a.target !== 'dashboard' && a.target !== 'rooms' && (
                      <button type="button" className="btn xs" onClick={() => go(a.target)}>
                        查看
                      </button>
                    )}
                    {a.target === 'rooms' && (
                      <button type="button" className="btn xs" onClick={() => go('rooms')}>
                        查看
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="card health-card">
            <div className="card-head">
              <div className="card-title">
                一起看运行状态
                <span className="card-sub">功能开关与片源健康</span>
              </div>
              <button type="button" className="link" onClick={() => go('watch')}>
                运维 ›
              </button>
            </div>
            <div className="hrows">
              <div className="hrow">
                <span className="hname">
                  <Icon name={w.enabled ? 'watch' : 'alert'} size={16} />
                  一起看视频入口
                </span>
                {w.enabled ? <Pill tone="ok">已开启</Pill> : <Pill tone="bad">已关闭</Pill>}
              </div>
              <div className="hrow">
                <span className="hname">
                  <Icon name="bolt" size={16} />
                  自动测速排序
                </span>
                {w.autoProbe ? <Pill tone="ok">开启</Pill> : <Pill tone="neutral">关闭</Pill>}
              </div>
              <div className="hrow">
                <span className="hname">
                  <Icon name="server" size={16} />
                  官方线路优先
                </span>
                {w.officialEnabled ? <Pill tone="ok">开启</Pill> : <Pill tone="neutral">关闭</Pill>}
              </div>
              <div className="hrow">
                <span className="hname">
                  <Icon name="clock" size={16} />
                  源站匿名会话
                </span>
                <Pill tone={anonTone}>{anonLabel}</Pill>
              </div>
              <div className="hrow">
                <span className="hname">
                  <Icon name="bolt" size={16} />
                  测速缓存
                </span>
                <span className="hval">
                  <em>{w.health.total}</em> 条线路
                  {abnormal > 0 ? (
                    <>
                      {' '}
                      · 异常 <em style={{ color: 'var(--red-deep)' }}>{abnormal}</em>
                    </>
                  ) : (
                    ' · 正常'
                  )}
                </span>
              </div>
              <div className="hrow">
                <span className="hname">
                  <Icon name="lock" size={16} />
                  官方线判定
                </span>
                <span className="hval">
                  需登录 <em>{w.officialAuth.loginRequired}</em> / {w.officialAuth.total} 集
                </span>
              </div>
              <div className="hrow">
                <span className="hname">
                  <Icon name="room" size={16} />
                  正在播放
                </span>
                <span className="hval">
                  <em>{playing}</em> 个书房播放中
                </span>
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-head">
              <div className="card-title">
                最近审计
                <span className="card-sub">最新 6 条</span>
              </div>
            </div>
            <div style={{ padding: '0 20px 14px' }}>
              {data.recentAudits.length === 0 ? (
                <Empty text="暂无审计记录" icon="audit" />
              ) : (
                <div className="audit-mini">
                  {data.recentAudits.map((a: any) => (
                    <div className="audit-mini-row" key={a.id}>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        <b>{a.adminName || '系统'}</b> · {a.summary}
                      </span>
                      <span style={{ flex: 'none' }}>{fmtAgo(a.createdAt)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      <div className="foot-meta">
        <span>
          数据库 <b>{data.system.dbKind}</b>
        </span>
        <span>
          存储 <b>{data.system.storageKind}</b>
        </span>
        <span>
          运行时长 <b>{fmtUptime(data.system.uptimeSec)}</b>
        </span>
        <span>
          内存占用 <b>{data.system.memoryMB} MB</b>
        </span>
        <span>
          Node <b>{data.system.node}</b>
        </span>
      </div>
    </>
  );
}
