import { useCallback, useEffect, useState } from 'react';
import { adminApi, avatarColorOf, fmtAgo, fmtTime, initialOf } from '../api';
import { ActionModal, Drawer, Empty, Loading, Pager, Pill, SecretModal, useAdmin } from '../components';
import { Icon } from '../icons';

const PAGE_SIZE = 20;

export function UsersPage() {
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<{ active: number; disabled: number }>({ active: 0, disabled: 0 });
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('all');
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [detailId, setDetailId] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE), status });
      if (q) qs.set('q', q);
      const res = await adminApi(`/api/admin/users?${qs}`);
      setRows(res.users || []);
      setTotal(res.total || 0);
      setCounts(res.counts || { active: 0, disabled: 0 });
      setErr('');
    } catch (e: any) {
      setErr(e?.message || '加载失败');
    } finally {
      setLoading(false);
    }
  }, [page, status, q]);

  useEffect(() => {
    load();
  }, [load]);

  const tabs = [
    { key: 'all', label: '全部', count: counts.active + counts.disabled },
    { key: 'active', label: '正常', count: counts.active },
    { key: 'disabled', label: '已禁用', count: counts.disabled },
  ];

  const doSearch = () => {
    setPage(1);
    setQ(qInput.trim());
  };

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">USERS · 用户管理</div>
          <h1>用户管理</h1>
          <p className="sub">
            检索前台共读用户，查看阅读痕迹与登录会话；禁用后立即失效其全部会话且无法再登录，<b>数据全部保留，可随时恢复</b>。
          </p>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={load} disabled={loading}>
            <Icon name="refresh" size={15} />
            刷新
          </button>
        </div>
      </div>

      <div className="card filter-bar">
        <div className="f-search">
          <Icon name="search" size={16} />
          <input
            placeholder="搜索用户名、昵称或用户 ID"
            value={qInput}
            onChange={(e) => setQInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && doSearch()}
          />
        </div>
        <button type="button" className="btn sm" onClick={doSearch}>
          搜索
        </button>
        {q && (
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => {
              setQInput('');
              setQ('');
              setPage(1);
            }}
          >
            清除筛选
          </button>
        )}
        <span className="filter-count">
          共 <b>{total}</b> 位用户 · 正常 <b>{counts.active}</b> · 禁用 <b>{counts.disabled}</b>
        </span>
      </div>

      <div className="card users-card">
        <div className="card-head">
          <div className="tabs" role="tablist">
            {tabs.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={status === t.key}
                className={`tab ${status === t.key ? 'on' : ''}`}
                onClick={() => {
                  setStatus(t.key);
                  setPage(1);
                }}
              >
                {t.label}
                <em>{t.count}</em>
              </button>
            ))}
          </div>
        </div>

        {loading && rows.length === 0 ? (
          <Loading text="正在加载用户列表…" />
        ) : err ? (
          <Empty text={err} icon="alert" />
        ) : rows.length === 0 ? (
          <Empty text={q ? '没有匹配的用户，请调整关键词' : '还没有用户注册'} icon="users" />
        ) : (
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>用户</th>
                  <th>所属书房</th>
                  <th>内容痕迹</th>
                  <th>最近活跃</th>
                  <th>状态</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((u) => (
                  <tr key={u.id} className="row-click" onClick={() => setDetailId(u.id)}>
                    <td>
                      <div className="ucell">
                        <div className={`av ${avatarColorOf(u.username)}`}>{initialOf(u.displayName)}</div>
                        <div style={{ minWidth: 0 }}>
                          <b>{u.displayName}</b>
                          <span>@{u.username}</span>
                        </div>
                      </div>
                    </td>
                    <td>
                      {u.room ? (
                        <div className="room-tag">
                          <b>
                            {u.room.name}
                            {u.room.role === 'owner' && <span className="fmt" style={{ marginLeft: 6 }}>创建者</span>}
                          </b>
                          <span>{u.room.status === 'active' ? '书房正常运行中' : '书房已解散'}</span>
                        </div>
                      ) : (
                        <span className="data-cell">未加入书房</span>
                      )}
                    </td>
                    <td className="data-cell">
                      划线 <b>{u.stats.annotations}</b>
                      <i>·</i>
                      进度 <b>{u.stats.progress}</b>
                      <i>·</i>
                      消息 <b>{u.stats.messages}</b>
                    </td>
                    <td className="t-time">
                      <b>{fmtAgo(u.lastActiveAt)}</b>
                      {u.lastLoginGeo && (
                        <span style={{ display: 'block', fontSize: 11, color: 'var(--faint)', marginTop: 2 }}>{u.lastLoginGeo}</span>
                      )}
                    </td>
                    <td>{u.status === 'disabled' ? <Pill tone="bad">已禁用</Pill> : <Pill tone="ok">正常</Pill>}</td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          setDetailId(u.id);
                        }}
                      >
                        详情
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {rows.length > 0 && <Pager page={page} pageSize={PAGE_SIZE} total={total} onChange={setPage} />}
      </div>

      {detailId && (
        <UserDrawer
          key={detailId}
          id={detailId}
          onClose={() => setDetailId('')}
          onChanged={() => load()}
        />
      )}
    </>
  );
}

function UserDrawer({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { can, toast } = useAdmin();
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState('');
  const [action, setAction] = useState<any>(null);
  const [secret, setSecret] = useState<{ title: string; value: string; notice?: string } | null>(null);
  const [revealOpen, setRevealOpen] = useState(false);
  const [revealed, setRevealed] = useState<{ title: string; value: string; notice?: string } | null>(null);

  const [note, setNote] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await adminApi(`/api/admin/users/${encodeURIComponent(id)}`);
      setData(res);
      setNote(res.notes?.note || '');
      setTags(res.notes?.tags || []);
      setErr('');
    } catch (e: any) {
      setErr(e?.message || '加载失败');
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  if (!data) {
    return (
      <Drawer onClose={onClose}>
        <div className="dw-body" style={{ paddingTop: 28 }}>
          {err ? (
            <Empty text={err} icon="alert" />
          ) : (
            <Loading text="正在加载用户详情…" />
          )}
        </div>
      </Drawer>
    );
  }

  const u = data.user;
  const sessions: any[] | null = data.sessions;
  const notes: any | null = data.notes;

  const addTag = () => {
    const t = tagInput.trim().slice(0, 12);
    setTagInput('');
    if (!t) return;
    if (tags.includes(t)) return;
    if (tags.length >= 8) {
      toast('标签最多 8 个', 'err');
      return;
    }
    setTags([...tags, t]);
  };

  const saveNote = async () => {
    if (savingNote) return;
    setSavingNote(true);
    try {
      const res = await adminApi(`/api/admin/users/${encodeURIComponent(id)}/notes`, {
        method: 'PATCH',
        body: { note, tags },
      });
      toast(res.unchanged ? '备注没有变化' : '管理员备注已保存');
      onChanged();
      await load();
    } catch (e: any) {
      toast(e?.message || '保存失败', 'err');
    } finally {
      setSavingNote(false);
    }
  };

  const reasonField = (label = '操作原因', minLength = 1, placeholder = '请填写本次操作原因，将写入审计日志') => [
    { name: 'reason', label, type: 'textarea', required: true, minLength, placeholder },
  ];

  let modal: any = null;
  if (revealOpen) {
    modal = {
      title: `查看用户 ${u.username} 的登录密码`,
      desc: '出于安全考虑，查看明文密码需要二次验证，且每次查看都会写入一条高危审计日志（user.password_view）。',
      warning: '请仅用于协助用户排查登录问题，切勿截图或外传；查看后建议提醒用户设置强密码。',
      needStepUp: true,
      submitLabel: '验证并查看',
      onSubmit: async () => {
        const r = await adminApi(`/api/admin/users/${encodeURIComponent(id)}/reveal-password`, {
          method: 'POST',
          body: {},
        });
        setRevealed({
          title: '用户当前登录密码',
          value: r.password,
          notice: '本次查看已写入审计日志；若这是初始/临时密码，建议提醒用户登录后尽快修改。',
        });
        load();
      },
    };
  } else if (action?.kind === 'disable') {
    modal = {
      title: `禁用用户 ${u.username}`,
      desc: '禁用后该用户立即被强制下线，无法登录、继续阅读或观看；全部数据保留，可随时恢复。',
      danger: true,
      submitLabel: '确认禁用',
      fields: reasonField('禁用原因', 2, '例如：发布骚扰信息，多次提醒无效'),
      onSubmit: async (v: any) => {
        const r = await adminApi(`/api/admin/users/${encodeURIComponent(id)}/disable`, {
          method: 'POST',
          body: { reason: v.reason },
        });
        toast(`已禁用 ${u.username}，并失效 ${r.sessionsRevoked ?? 0} 个登录会话`);
        onChanged();
        await load();
      },
    };
  } else if (action?.kind === 'enable') {
    modal = {
      title: `恢复用户 ${u.username}`,
      desc: '恢复后该用户可以重新登录并继续使用共读；历史数据与书房关系不变。',
      submitLabel: '确认恢复',
      fields: reasonField('恢复原因', 1),
      onSubmit: async (v: any) => {
        await adminApi(`/api/admin/users/${encodeURIComponent(id)}/enable`, { method: 'POST', body: { reason: v.reason } });
        toast(`已恢复用户 ${u.username}`);
        onChanged();
        await load();
      },
    };
  } else if (action?.kind === 'logout') {
    modal = {
      title: '强制下线该用户',
      desc: '将使其所有设备上的前台登录会话立即失效，用户需重新输入密码登录。',
      submitLabel: '确认强制下线',
      fields: reasonField('下线原因', 1, '例如：账号疑似被盗用，协助用户重新登录'),
      onSubmit: async (v: any) => {
        const r = await adminApi(`/api/admin/users/${encodeURIComponent(id)}/logout-all`, {
          method: 'POST',
          body: { reason: v.reason },
        });
        toast(`已强制下线，失效 ${r.sessionsRevoked ?? 0} 个登录会话`);
        onChanged();
        await load();
      },
    };
  } else if (action?.kind === 'reset') {
    modal = {
      title: `重置用户 ${u.username} 的密码`,
      desc: '将生成一个仅显示一次的一次性临时密码，同时该用户全部登录会话失效；临时密码不会写入日志。',
      warning: '请通过安全渠道把临时密码告知用户，并提醒其登录后尽快在「我的」中修改密码。',
      submitLabel: '生成临时密码',
      fields: reasonField('重置原因', 2, '例如：用户忘记密码，通过预留信息核验身份'),
      onSubmit: async (v: any) => {
        const r = await adminApi(`/api/admin/users/${encodeURIComponent(id)}/reset-password`, {
          method: 'POST',
          body: { reason: v.reason },
        });
        setSecret({ title: '新的临时密码', value: r.tempPassword, notice: `${r.notice || ''} 同时失效 ${r.sessionsRevoked ?? 0} 个登录会话。` });
        onChanged();
        await load();
      },
    };
  } else if (action?.kind === 'revoke') {
    modal = {
      title: '踢出该登录会话',
      desc: '仅使所选设备上的会话失效，不影响该用户的其他设备。',
      submitLabel: '确认踢出',
      fields: reasonField('踢出原因', 1),
      onSubmit: async (v: any) => {
        await adminApi(`/api/admin/users/${encodeURIComponent(id)}/sessions/${encodeURIComponent(action.sid)}/revoke`, {
          method: 'POST',
          body: { reason: v.reason },
        });
        toast('已踢出该会话');
        await load();
      },
    };
  }

  return (
    <Drawer onClose={onClose}>
      <div className="dw-head">
        <div className={`av lg ${avatarColorOf(u.username)}`}>{initialOf(u.displayName)}</div>
        <div className="dw-id">
          <h2>
            {u.displayName}
            {u.status === 'disabled' ? <Pill tone="bad">已禁用</Pill> : <Pill tone="ok">正常</Pill>}
            <small>@{u.username}</small>
          </h2>
          <p>
            用户 ID：<span className="mono">{u.id}</span> · 注册于 {fmtTime(u.createdAt)}
          </p>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
          <Icon name="close" size={17} />
        </button>
      </div>

      <div className="dw-body">
        {u.status === 'disabled' && (
          <div className="warn-box danger" style={{ marginTop: 14 }}>
            该账号已于 {fmtTime(u.disabledAt)} 被禁用。
            {u.disabledReason ? `原因：${u.disabledReason}` : ''}
          </div>
        )}

        <div className="dw-actions">
          {u.status === 'active' && can('user:disable') && (
            <button type="button" className="btn danger sm" onClick={() => setAction({ kind: 'disable' })}>
              禁用账号
            </button>
          )}
          {u.status === 'disabled' && can('user:disable') && (
            <button type="button" className="btn primary sm" onClick={() => setAction({ kind: 'enable' })}>
              恢复账号
            </button>
          )}
          {can('user:logout') && (
            <button type="button" className="btn sm" onClick={() => setAction({ kind: 'logout' })}>
              强制下线
            </button>
          )}
          {can('user:reset_password') && (
            <button type="button" className="btn sm" onClick={() => setAction({ kind: 'reset' })}>
              重置密码
            </button>
          )}
        </div>

        <div className="sec">
          <div className="sec-label">账号概况</div>
          <div className="mini-stats">
            <div className="mini-stat">
              <b>{u.stats.annotations}</b>
              <span>划线 / 想法</span>
            </div>
            <div className="mini-stat">
              <b>{u.stats.progress}</b>
              <span>阅读进度记录</span>
            </div>
            <div className="mini-stat">
              <b>{u.stats.messages}</b>
              <span>一起看消息</span>
            </div>
            <div className="mini-stat">
              <b>{u.stats.finished ?? 0}</b>
              <span>读完的书</span>
            </div>
          </div>
        </div>

        <div className="sec">
          <div className="sec-label">基础信息</div>
          <div className="kv-grid">
            <div className="kv">
              <span>所属书房</span>
              <b>
                {u.room ? `${u.room.name}（${u.room.role === 'owner' ? '创建者' : '成员'}${u.room.status === 'active' ? '' : ' · 已解散'}）` : '未加入书房'}
              </b>
            </div>
            <div className="kv">
              <span>加入书房时间</span>
              <b>{fmtTime(u.joinedRoomAt)}</b>
            </div>
            <div className="kv">
              <span>最近登录</span>
              <b>
                {fmtTime(u.lastLoginAt)}
                {u.lastLoginGeo ? ` · ${u.lastLoginGeo}` : ''}
              </b>
            </div>
            <div className="kv">
              <span>最近活跃</span>
              <b>{fmtTime(u.lastActiveAt)}（{fmtAgo(u.lastActiveAt)}）</b>
            </div>
            {u.lastLoginIpMasked && (
              <div className="kv">
                <span>最近登录 IP</span>
                <b className="mono">{u.lastLoginIpMasked}</b>
              </div>
            )}
          </div>
        </div>

        {can('user:view_password') && (
          <div className="sec">
            <div className="sec-label">登录密码</div>
            <div className="pwd-box">
              <div className="pwd-main">
                <b className="mono">{u.passwordAvailable ? '••••••••••••' : '暂不可查看'}</b>
                <span>
                  {u.passwordAvailable
                    ? '密码以可逆密文保存，查看需要二次验证并写入审计日志。'
                    : '该账号创建于可查看功能上线前且尚未重新登录/重置密码；用户下次登录或重置密码后即可查看。'}
                </span>
              </div>
              <button
                type="button"
                className="btn sm"
                disabled={!u.passwordAvailable}
                onClick={() => setRevealOpen(true)}
              >
                查看密码
              </button>
            </div>
          </div>
        )}

        {sessions !== null && (
          <div className="sec">
            <div className="sec-label">有效登录会话（{sessions.length}）</div>
            {sessions.length === 0 ? (
              <div className="hint" style={{ fontSize: 12, color: 'var(--muted)' }}>
                该用户当前没有有效的前台登录会话。
              </div>
            ) : (
              <div className="sess-list">
                {sessions.map((s) => (
                  <div className="sess" key={s.id}>
                    <div className="sess-ic">
                      <Icon name="server" size={16} />
                    </div>
                    <div className="sess-main">
                      <b>
                        {s.device}
                        {s.remember ? '' : ' · 临时会话'}
                      </b>
                      <span>
                        IP {s.ipMasked}
                        {s.geo ? `（${s.geo}）` : ''} · 最近活动 {fmtAgo(s.lastSeenAt || s.createdAt)} · 到期 {fmtTime(s.expiresAt)}
                      </span>
                    </div>
                    {can('user:logout') && (
                      <button type="button" className="btn xs danger" onClick={() => setAction({ kind: 'revoke', sid: s.id })}>
                        踢出
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {notes !== null && (
          <div className="sec">
            <div className="sec-label">管理员备注与标签</div>
            <textarea
              className="note-box"
              maxLength={500}
              placeholder="仅后台可见的备注，例如沟通记录、风控提示等（最多 500 字）"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            <div className="note-meta">
              <div className="tag-row">
                {tags.map((t) => (
                  <span className="tag" key={t}>
                    {t}
                    <button type="button" onClick={() => setTags(tags.filter((x) => x !== t))} aria-label={`移除标签 ${t}`}>
                      <Icon name="close" size={11} />
                    </button>
                  </span>
                ))}
                <input
                  className="tag-input"
                  placeholder="+ 标签"
                  maxLength={12}
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addTag();
                    }
                  }}
                  onBlur={addTag}
                />
              </div>
              <span style={{ fontSize: 11.5, color: 'var(--faint)', flex: 'none' }}>{note.length}/500 字</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 9 }}>
              <button type="button" className="btn primary sm" onClick={saveNote} disabled={savingNote}>
                {savingNote ? '保存中…' : '保存备注'}
              </button>
            </div>
          </div>
        )}

        {data.recentAudits && data.recentAudits.length > 0 && (
          <div className="sec">
            <div className="sec-label">最近相关审计</div>
            <div className="audit-mini">
              {data.recentAudits.map((a: any) => (
                <div className="audit-mini-row" key={a.id}>
                  <span>
                    <b>{a.adminName || '系统'}</b> · {a.summary}
                  </span>
                  <span style={{ flex: 'none' }}>{fmtAgo(a.createdAt)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {modal && <ActionModal {...modal} onClose={() => (revealOpen ? setRevealOpen(false) : setAction(null))} />}
      {secret && (
        <SecretModal
          title={secret.title}
          desc={`用户 ${u.username}（${u.displayName}）`}
          items={[{ label: '一次性临时密码', value: secret.value }]}
          warning="该密码仅本次显示，关闭后无法再次查看；不会写入审计日志。"
          notice={secret.notice}
          onClose={() => setSecret(null)}
        />
      )}
      {revealed && (
        <SecretModal
          title={revealed.title}
          desc={`用户 ${u.username}（${u.displayName}）`}
          items={[{ label: '当前登录密码', value: revealed.value }]}
          warning="本次查看已写入高危审计日志（user.password_view）；请勿截图或外传。"
          notice={revealed.notice}
          onClose={() => setRevealed(null)}
        />
      )}
    </Drawer>
  );
}
