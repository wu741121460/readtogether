import { useCallback, useEffect, useState } from 'react';
import { adminApi, AdminError, fmtAgo, fmtDuration, fmtTime } from '../api';
import { ActionModal, Empty, Loading, Pill, Switch, useAdmin } from '../components';
import { Icon } from '../icons';

const SETTING_META: Record<string, { label: string; desc: string }> = {
  'watch.enabled': {
    label: '一起看视频入口',
    desc: '关闭后前台隐藏「一起看视频」入口，/api/watch/* 接口返回 403，进行中的播放会被中断。',
  },
  'watch.auto_probe': {
    label: '自动测速排序',
    desc: '开启后前台请求线路时按直链测速结果排序（快 → 可用 → 慢 → 超时 → 失效）。',
  },
  'watch.official': {
    label: '官方线路优先',
    desc: '关闭后隐藏官方线路，仅保留直链播放；切换后会自动清理片源缓存。',
  },
};

const SETTING_KEYS = ['watch.enabled', 'watch.auto_probe', 'watch.official'] as const;
type SettingKey = (typeof SETTING_KEYS)[number];

const SETTING_FIELD: Record<SettingKey, keyof WatchSettings> = {
  'watch.enabled': 'watchEnabled',
  'watch.auto_probe': 'autoProbe',
  'watch.official': 'officialEnabled',
};

interface WatchSettings {
  watchEnabled: boolean;
  autoProbe: boolean;
  officialEnabled: boolean;
}

function HealthChips({ counts }: { counts: Record<string, number> }) {
  const order = ['fast', 'ok', 'slow', 'unknown', 'dead'];
  const labels: Record<string, string> = { fast: '快', ok: '可用', slow: '慢', unknown: '超时', dead: '失效' };
  return (
    <span>
      {order.map((k) => (
        <span key={k} className={`lc ${k}`}>
          {labels[k]} {counts[k] || 0}
        </span>
      ))}
    </span>
  );
}

export function WatchPage() {
  const { can, toast } = useAdmin();
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [action, setAction] = useState<{ key: SettingKey; next: boolean } | null>(null);

  const [token, setToken] = useState('');
  const [probe, setProbe] = useState<any>(null);
  const [probeErr, setProbeErr] = useState('');
  const [probing, setProbing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await adminApi('/api/admin/watch/overview');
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
    const t = setInterval(load, 20000);
    return () => clearInterval(t);
  }, [load]);

  const renew = async (force: boolean) => {
    if (busy) return;
    setBusy(force ? 'rebuild' : 'renew');
    try {
      const res = await adminApi<{ session: any }>('/api/admin/watch/session/renew', {
        method: 'POST',
        body: { force, reason: force ? '后台手动重建源站匿名会话' : '后台手动续期源站匿名会话' },
      });
      toast(`源站匿名会话已${force ? '重建' : '续期'}，剩余 ${fmtDuration(res.session?.remainingMs || 0)}`);
      await load();
    } catch (e: any) {
      toast(e?.message || '会话续期失败', 'err');
      await load();
    } finally {
      setBusy('');
    }
  };

  const clearCache = async () => {
    if (busy) return;
    setBusy('cache');
    try {
      const res = await adminApi<{ cleared: any }>('/api/admin/watch/cache/clear', { method: 'POST', body: {} });
      const c = res.cleared || {};
      toast(`已清理缓存：线路 ${c.cache || 0} 项 · 测速 ${c.health || 0} 集 · 官方线判定 ${c.officialAuth || 0} 条`);
      await load();
    } catch (e: any) {
      toast(e?.message || '清理缓存失败', 'err');
    } finally {
      setBusy('');
    }
  };

  const runProbe = async () => {
    const tk = token.trim();
    if (!tk) {
      setProbeErr('请输入剧集 token');
      return;
    }
    if (probing) return;
    setProbing(true);
    setProbeErr('');
    try {
      const res = await adminApi('/api/admin/watch/probe', { method: 'POST', body: { token: tk } });
      setProbe(res);
      await load();
    } catch (e: any) {
      setProbe(null);
      setProbeErr(e instanceof AdminError ? e.message : e?.message || '测速失败');
    } finally {
      setProbing(false);
    }
  };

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
          <Loading text="正在读取片源与线路状态…" />
        )}
      </div>
    );
  }

  const s: WatchSettings = data.settings;
  const anon = data.anonSession;
  const health = data.health;
  const summary = health.summary;
  const official = health.officialAuth;
  const canSession = can('watch:session');
  const canProbe = can('watch:probe');
  const canCache = can('watch:cache_clear');
  const canConfig = can('watch:config');

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">WATCH · 一起看运维</div>
          <h1>一起看视频运维</h1>
          <p className="sub">
            源站匿名会话、线路测速缓存、官方线路判定与功能开关。<b>开关变更立即对前台生效</b>，并写入高危审计日志。
          </p>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={load} disabled={loading}>
            <Icon name="refresh" size={15} />
            {loading ? '刷新中…' : '刷新'}
          </button>
        </div>
      </div>

      {!s.watchEnabled && (
        <div className="notice-bar">
          <Icon name="alert" size={16} />
          <span>
            <b>「一起看视频」入口当前已关闭：</b>前台用户看不到入口，/api/watch/* 接口返回 403 WATCH_DISABLED，进行中的播放已中断。
          </span>
        </div>
      )}

      <div className="ops-grid">
        {/* 源站匿名会话 */}
        <div className="card op-card">
          <div className="card-head">
            <div className="card-title">
              源站匿名会话
              <span className="card-sub">用于解析官方线路播放地址</span>
            </div>
            {anon.valid ? <Pill tone="ok">正常</Pill> : <Pill tone="bad">{anon.hasSession ? '已过期' : '未建立'}</Pill>}
          </div>
          <div className="sess-main-k">
            <span className="k">剩余有效期</span>
            <b>{anon.valid ? fmtDuration(anon.remainingMs) : '已失效'}</b>
            <em>{anon.valid ? `到期 ${fmtTime(anon.expiresAt)}` : '官方线路将暂时无法解析'}</em>
          </div>
          <div className="sess-grid">
            <div>
              <span>会话 Cookie</span>
              <b>{anon.hasSession ? '已缓存' : '未获取'}</b>
            </div>
            <div>
              <span>过期时间</span>
              <b>{anon.expiresAt ? fmtTime(anon.expiresAt) : '—'}</b>
            </div>
            <div>
              <span>最近续期</span>
              <b>{anon.renewedAt ? `${fmtTime(anon.renewedAt)}（${fmtAgo(anon.renewedAt)}）` : '—'}</b>
            </div>
            <div>
              <span>当前判定</span>
              <b>{anon.valid ? '可用' : '需要续期或重建'}</b>
            </div>
          </div>
          <div className="op-foot">
            {canSession && (
              <>
                <button type="button" className="btn sm primary" onClick={() => renew(false)} disabled={busy !== ''}>
                  {busy === 'renew' ? '续期中…' : '续期会话'}
                </button>
                <button type="button" className="btn sm" onClick={() => renew(true)} disabled={busy !== ''}>
                  {busy === 'rebuild' ? '重建中…' : '重建会话'}
                </button>
              </>
            )}
            <span className="foot-note">过期前自动续期{canSession ? '' : ' · 当前角色仅可查看'}</span>
          </div>
        </div>

        {/* 功能开关 */}
        <div className="card op-card">
          <div className="card-head">
            <div className="card-title">
              功能开关
              <span className="card-sub">立即对前台生效{canConfig ? ' · 需二次验证' : ''}</span>
            </div>
          </div>
          <div className="sw-list">
            {SETTING_KEYS.map((k) => {
              const on = Boolean(s[SETTING_FIELD[k]]);
              const meta = SETTING_META[k];
              return (
                <div className="sw-row" key={k}>
                  <div className="sw-main">
                    <b>{meta.label}</b>
                    <span>{meta.desc}</span>
                  </div>
                  <Switch
                    on={on}
                    disabled={!canConfig}
                    label={meta.label}
                    onChange={() => setAction({ key: k, next: !on })}
                  />
                </div>
              );
            })}
          </div>
          <div className="op-foot">
            <span className="foot-note">
              {canConfig ? '切换开关将写入 watch.toggle 审计（高危）' : '当前角色无权修改功能开关'}
            </span>
          </div>
        </div>

        {/* 运行状态 */}
        <div className="card op-card">
          <div className="card-head">
            <div className="card-title">
              运行状态
              <span className="card-sub">进程内实时值</span>
            </div>
          </div>
          <div className="kv-list">
            <div className="kv-row">
              <span>一起看入口</span>
              <b>{data.runtime.watchEnabled ? '开启' : '关闭'}</b>
            </div>
            <div className="kv-row">
              <span>自动测速排序</span>
              <b>{data.runtime.autoProbe ? '开启' : '关闭'}</b>
            </div>
            <div className="kv-row">
              <span>官方线路优先</span>
              <b>{data.runtime.officialEnabled ? '开启' : '关闭'}</b>
            </div>
            <div className="kv-row">
              <span>官方线判定（有效期内）</span>
              <b>
                {official.counts.ok || 0} 可播 / {official.counts.login_required || 0} 需登录 / {official.counts.total || 0} 集
              </b>
            </div>
            <div className="kv-row">
              <span>测速缓存</span>
              <b>{summary.total} 条线路 · {summary.latestAt ? fmtAgo(summary.latestAt) : '暂无'}</b>
            </div>
            <div className="kv-row">
              <span>测速预算 / 限流</span>
              <b>
                {data.probeConfig.budgetMs} ms · 每管理员每分钟 {data.probeConfig.maxPerMinute} 次
              </b>
            </div>
          </div>
          {(canCache || canSession) && (
            <div className="op-foot">
              {canCache && (
                <button type="button" className="btn sm" onClick={clearCache} disabled={busy !== ''}>
                  {busy === 'cache' ? '清理中…' : '清理片源缓存'}
                </button>
              )}
              <span className="foot-note">测速缓存有效期约 {data.probeConfig.healthTtlMin} 分钟</span>
            </div>
          )}
        </div>
      </div>

      <div className="dash-grid">
        {/* 线路测速缓存 */}
        <div className="card table-card">
          <div className="card-head" style={{ alignItems: 'flex-start' }}>
            <div className="card-title" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
              <span>
                线路测速缓存
                <span className="card-sub"> 最近 5 分钟内的直链测速结果</span>
              </span>
              <HealthChips counts={summary} />
            </div>
            <span className="card-sub">{health.entries.length} 集有缓存</span>
          </div>
          {health.entries.length === 0 ? (
            <Empty text="暂无测速缓存，前台播放或手动测速后会生成" icon="bolt" />
          ) : (
            <div className="hrows" style={{ paddingBottom: 8 }}>
              {health.entries.slice(0, 12).map((e: any) => (
                <div className="hrow" key={e.token}>
                  <div style={{ minWidth: 0 }}>
                    <div className="mono" style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 260 }}>
                      {e.token}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--faint)', marginTop: 2 }}>
                      {fmtAgo(e.at)} · {e.lines.length} 条直链
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                    {e.lines.map((l: any) => (
                      <span className={`lc ${l.status}`} key={l.key} title={`${l.key}${l.kbps ? ` · ${l.kbps} kbps` : ''}${l.pingMs ? ` · ${l.pingMs} ms` : ''}${l.detail ? ` · ${l.detail}` : ''}`}>
                        {l.key}
                        {l.pingMs ? ` ${l.pingMs}ms` : ''}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 单集手动测速 */}
        <div className="card op-card">
          <div className="card-head">
            <div className="card-title">
              单集手动测速
              <span className="card-sub">强制重测全部线路并写入审计</span>
            </div>
          </div>
          <div className="probe-row">
            <input
              className="inp mono"
              placeholder="剧集 token（6–160 位字母数字_-）"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && runProbe()}
            />
            <button type="button" className="btn sm primary" onClick={runProbe} disabled={probing || !canProbe}>
              {probing ? '测速中…' : '测速'}
            </button>
          </div>
          <div style={{ padding: '8px 20px 0', fontSize: 11.5, color: 'var(--faint)' }}>
            {canProbe ? `每管理员每分钟最多 ${data.probeConfig.maxPerMinute} 次，单次预算 ${data.probeConfig.budgetMs} ms` : '当前角色无权手动测速'}
          </div>
          <div style={{ padding: '10px 20px 0' }}>
            {probeErr && (
              <div className="form-err">
                <Icon name="alert" size={15} />
                <span>{probeErr}</span>
              </div>
            )}
            {probe && (
              <>
                <div style={{ marginBottom: 8 }}>
                  <HealthChips counts={probe.counts} />
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--muted)', marginBottom: 8, lineHeight: 1.6 }}>
                  token <span className="mono">{probe.token}</span>
                  <br />
                  共 {probe.lineCount} 条线路 · 官方 {probe.officialCount} 条 · 直链 {probe.directCount} 条
                  {probe.officialAuth ? ` · 官方线判定 ${probe.officialAuth}` : ''}
                  {probe.probedAt ? ` · ${fmtTime(probe.probedAt, true)}` : ''}
                </div>
                <div className="table-wrap" style={{ border: '1px solid var(--line-soft)', borderRadius: 10 }}>
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th style={{ paddingLeft: 12 }}>线路</th>
                        <th>方式</th>
                        <th>健康</th>
                      </tr>
                    </thead>
                    <tbody>
                      {probe.lines.map((l: any) => (
                        <tr key={l.key}>
                          <td style={{ paddingLeft: 12 }}>
                            <b style={{ fontSize: 12.5 }}>{l.label || l.key}</b>
                            {l.official && (
                              <span className="fmt" style={{ marginLeft: 6 }}>
                                官方
                              </span>
                            )}
                          </td>
                          <td className="data-cell">{l.mode === 'direct' ? '直链' : l.mode || '—'}</td>
                          <td>
                            {l.health ? (
                              <span className={`lc ${l.health.status}`}>
                                {l.health.status}
                                {l.health.pingMs ? ` ${l.health.pingMs}ms` : ''}
                              </span>
                            ) : (
                              <span className="data-cell">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            {!probe && !probeErr && (
              <div className="hint" style={{ fontSize: 12, color: 'var(--faint)', lineHeight: 1.6 }}>
                输入剧集 token 后可立即重测全部线路，结果会刷新上方测速缓存并记录一条 <span className="mono">watch.probe</span> 审计。
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="card table-card" style={{ marginTop: 18 }}>
        <div className="card-head">
          <div className="card-title">
            正在播放的书房
            <span className="card-sub">最近更新的 12 个播放状态</span>
          </div>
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
                  <th>剧集 token</th>
                  <th>线路</th>
                  <th>状态</th>
                  <th>最近更新</th>
                </tr>
              </thead>
              <tbody>
                {data.activeStreams.map((st: any) => (
                  <tr key={st.roomId}>
                    <td>
                      <b style={{ fontSize: 13 }}>{st.roomName || '未知书房'}</b>
                    </td>
                    <td className="data-cell">{st.title || '未选择剧集'}</td>
                    <td className="data-cell mono">{st.episodeToken ? st.episodeToken.slice(0, 26) : '—'}</td>
                    <td className="data-cell">{st.lineLabel || '—'}</td>
                    <td>{st.playing ? <Pill tone="ok">播放中</Pill> : <Pill tone="neutral">已暂停</Pill>}</td>
                    <td className="t-time">{fmtAgo(st.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {action && (
        <ActionModal
          title={`${action.next ? '开启' : '关闭'}「${SETTING_META[action.key].label}」`}
          desc={`${SETTING_META[action.key].desc} 修改立即落库并对前台生效。`}
          warning={
            action.key === 'watch.enabled' && !action.next
              ? '关闭后所有书房的成员都将无法进入一起看视频，进行中的播放会立即中断。'
              : undefined
          }
          danger={!action.next}
          needStepUp
          submitLabel={action.next ? '确认开启' : '确认关闭'}
          fields={[
            {
              name: 'reason',
              label: '操作原因',
              type: 'textarea',
              required: true,
              minLength: 2,
              placeholder: action.key === 'watch.enabled' && !action.next ? '例如：源站故障临时下线一起看功能' : '请说明本次调整原因',
            },
          ]}
          onClose={() => setAction(null)}
          onSubmit={async (v) => {
            const res = await adminApi<{ settings: WatchSettings; cacheCleared?: any }>('/api/admin/watch/settings', {
              method: 'PATCH',
              body: { key: action.key, value: action.next, reason: v.reason },
            });
            toast(`「${SETTING_META[action.key].label}」已${action.next ? '开启' : '关闭'}${res.cacheCleared ? '，并已清理片源缓存' : ''}`);
            await load();
          }}
        />
      )}
    </>
  );
}
