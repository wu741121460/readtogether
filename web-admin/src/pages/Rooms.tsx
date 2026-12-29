import { useCallback, useEffect, useState } from 'react';
import { adminApi, avatarColorOf, downloadBookFile, fmtAgo, fmtBytes, fmtTime, initialOf } from '../api';
import { ActionModal, Drawer, Empty, Loading, Pager, Pill, useAdmin } from '../components';
import { Icon } from '../icons';

const PAGE_SIZE = 20;

export function RoomsPage() {
  const { can, toast } = useAdmin();
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<{ active: number; dissolved: number }>({ active: 0, dissolved: 0 });
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('all');
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [detailId, setDetailId] = useState('');
  const [restoreTarget, setRestoreTarget] = useState<any>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE), status });
      if (q) qs.set('q', q);
      const res = await adminApi(`/api/admin/rooms?${qs}`);
      setRows(res.rooms || []);
      setTotal(res.total || 0);
      setCounts(res.counts || { active: 0, dissolved: 0 });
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
    { key: 'all', label: '全部', count: counts.active + counts.dissolved },
    { key: 'active', label: '正常', count: counts.active },
    { key: 'dissolved', label: '已解散', count: counts.dissolved },
  ];

  const doSearch = () => {
    setPage(1);
    setQ(qInput.trim());
  };

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">ROOMS · 书房管理</div>
          <h1>书房管理</h1>
          <p className="sub">
            查看双人书房的成员、书籍与观看记录；支持改名、重置邀请码（旧码立即失效）与<b>软删除解散</b>（数据保留，可恢复）。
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
            placeholder="搜索书房名、邀请码或创建者"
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
          共 <b>{total}</b> 个书房 · 正常 <b>{counts.active}</b> · 已解散 <b>{counts.dissolved}</b>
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
          <Loading text="正在加载书房列表…" />
        ) : err ? (
          <Empty text={err} icon="alert" />
        ) : rows.length === 0 ? (
          <Empty text={q ? '没有匹配的书房，请调整关键词' : '还没有创建书房'} icon="room" />
        ) : (
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>书房</th>
                  <th>创建者</th>
                  <th>规模</th>
                  <th>最近活跃</th>
                  <th>状态</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="row-click" onClick={() => setDetailId(r.id)}>
                    <td>
                      <div className="room-card" style={{ background: 'none', border: 0, padding: 0 }}>
                        <div className="room-ic">
                          <Icon name="room" size={17} />
                        </div>
                        <div className="rc-main">
                          <b>
                            {r.name}
                            <code className="invite">{r.inviteCode}</code>
                          </b>
                          <span>
                            {r.id} · 创建于 {fmtTime(r.createdAt)}
                          </span>
                        </div>
                      </div>
                    </td>
                    <td>
                      {r.creator ? (
                        <div className="room-tag">
                          <b>{r.creator.displayName}</b>
                          <span>@{r.creator.username}</span>
                        </div>
                      ) : (
                        <span className="data-cell">—</span>
                      )}
                    </td>
                    <td className="data-cell">
                      成员 <b>{r.memberCount}</b>
                      <i>·</i>
                      在架书籍 <b>{r.bookCount}</b>
                    </td>
                    <td className="t-time">
                      <b>{fmtAgo(r.lastActiveAt)}</b>
                    </td>
                    <td>
                      {r.status === 'dissolved' ? (
                        <div>
                          <Pill tone="bad">已解散</Pill>
                          <span className="cell-sub">{fmtTime(r.dissolvedAt)}</span>
                        </div>
                      ) : (
                        <Pill tone="ok">正常</Pill>
                      )}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div className="t-acts" style={{ justifyContent: 'flex-end' }}>
                        {r.status === 'dissolved' && can('room:restore') && (
                          <button
                            type="button"
                            className="btn sm primary"
                            onClick={(e) => {
                              e.stopPropagation();
                              setRestoreTarget(r);
                            }}
                          >
                            恢复
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDetailId(r.id);
                          }}
                        >
                          详情
                        </button>
                      </div>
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
        <RoomDrawer
          key={detailId}
          id={detailId}
          onClose={() => setDetailId('')}
          onChanged={() => load()}
        />
      )}

      {restoreTarget && (
        <ActionModal
          title={`恢复已解散的书房「${restoreTarget.name}」`}
          desc="恢复后书房重新对成员可见，邀请码沿用解散前的值；书籍与观看记录保持不变。"
          submitLabel="确认恢复"
          fields={[
            { name: 'reason', label: '恢复原因', type: 'textarea', required: true, placeholder: '例如：用户申诉误操作解散，核实后恢复' },
          ]}
          onClose={() => setRestoreTarget(null)}
          onSubmit={async (v) => {
            await adminApi(`/api/admin/rooms/${encodeURIComponent(restoreTarget.id)}/restore`, {
              method: 'POST',
              body: { reason: v.reason },
            });
            toast(`书房「${restoreTarget.name}」已恢复正常`);
            load();
          }}
        />
      )}
    </>
  );
}

function RoomDrawer({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { can, toast } = useAdmin();
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState('');
  const [action, setAction] = useState<null | 'rename' | 'invite' | 'dissolve' | 'restore'>(null);
  const [downloadingId, setDownloadingId] = useState('');

  const downloadBook = async (b: any) => {
    if (downloadingId) return;
    setDownloadingId(b.id);
    try {
      const out = await downloadBookFile(b.id, `${b.title}.${b.format === 'pdf' ? 'pdf' : 'epub'}`);
      toast(`已下载《${b.title}》（${fmtBytes(out.bytes)}）`);
    } catch (e: any) {
      toast(e?.message || '下载失败', 'err');
    } finally {
      setDownloadingId('');
    }
  };

  const load = useCallback(async () => {
    try {
      const res = await adminApi(`/api/admin/rooms/${encodeURIComponent(id)}`);
      setData(res);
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
          {err ? <Empty text={err} icon="alert" /> : <Loading text="正在加载书房详情…" />}
        </div>
      </Drawer>
    );
  }

  const r = data.room;

  return (
    <Drawer onClose={onClose}>
      <div className="dw-head">
        <div className="av lg c3" style={{ borderRadius: 15 }}>
          <Icon name="room" size={22} />
        </div>
        <div className="dw-id">
          <h2>
            {r.name}
            {r.status === 'dissolved' ? <Pill tone="bad">已解散</Pill> : <Pill tone="ok">正常</Pill>}
            <small>{r.id}</small>
          </h2>
          <p>
            创建于 {fmtTime(r.createdAt)} · 成员 {r.memberCount} 人 · 在架书籍 {r.bookCount} 本 · 消息 {data.messageCount} 条
          </p>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
          <Icon name="close" size={17} />
        </button>
      </div>

      <div className="dw-body">
        {r.status === 'dissolved' && (
          <div className="warn-box danger" style={{ marginTop: 14 }}>
            该书房已于 {fmtTime(r.dissolvedAt)} 解散（软删除，数据保留）。{r.dissolvedReason ? `原因：${r.dissolvedReason}` : ''}
          </div>
        )}

        <div className="dw-actions">
          {r.status === 'active' && can('room:update') && (
            <button type="button" className="btn sm" onClick={() => setAction('rename')}>
              修改书房名
            </button>
          )}
          {r.status === 'active' && can('room:reset_invite') && (
            <button type="button" className="btn sm" onClick={() => setAction('invite')}>
              重置邀请码
            </button>
          )}
          {r.status === 'active' && can('room:dissolve') && (
            <button type="button" className="btn danger sm" onClick={() => setAction('dissolve')}>
              解散书房
            </button>
          )}
          {r.status === 'dissolved' && can('room:restore') && (
            <button type="button" className="btn primary sm" onClick={() => setAction('restore')}>
              恢复书房
            </button>
          )}
        </div>

        <div className="sec">
          <div className="sec-label">书房信息</div>
          <div className="kv-grid">
            <div className="kv">
              <span>邀请码</span>
              <b>
                <code className="invite">{r.inviteCode}</code>
              </b>
            </div>
            <div className="kv">
              <span>创建时间</span>
              <b>{fmtTime(r.createdAt)}</b>
            </div>
            <div className="kv">
              <span>最近观看状态</span>
              <b>
                {data.watchState
                  ? `${data.watchState.title || '未选择剧集'} · ${data.watchState.playing ? '播放中' : '已暂停'} · ${fmtAgo(data.watchState.updatedAt)}`
                  : '暂无观看记录'}
              </b>
            </div>
            <div className="kv">
              <span>一起看消息</span>
              <b>{data.messageCount} 条</b>
            </div>
          </div>
        </div>

        <div className="sec">
          <div className="sec-label">成员（{data.members.length}）</div>
          {data.members.length === 0 ? (
            <Empty text="书房暂无成员" icon="users" />
          ) : (
            <div className="sess-list">
              {data.members.map((m: any) => (
                <div className="sess" key={m.id}>
                  <div className={`av ${avatarColorOf(m.username)}`}>{initialOf(m.displayName)}</div>
                  <div className="sess-main">
                    <b>
                      {m.displayName} <small style={{ fontWeight: 400, color: 'var(--muted)' }}>@{m.username}</small>
                      {m.role === 'owner' && (
                        <span className="fmt" style={{ marginLeft: 6 }}>
                          创建者
                        </span>
                      )}
                    </b>
                    <span>
                      加入于 {fmtTime(m.joinedAt)} · 最近活跃 {fmtAgo(m.lastActiveAt)}
                    </span>
                  </div>
                  {m.userStatus === 'disabled' ? <Pill tone="bad">账号已禁用</Pill> : <Pill tone="ok">正常</Pill>}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="sec">
          <div className="sec-label">书房书籍（{data.books.length}）</div>
          {data.books.length === 0 ? (
            <Empty text="书房里还没有上传书籍" icon="book" />
          ) : (
            <div className="sess-list">
              {data.books.map((b: any) => (
                <div className="sess" key={b.id}>
                  <div className="sess-ic">
                    <Icon name="book" size={16} />
                  </div>
                  <div className="sess-main">
                    <b>{b.title}</b>
                    <span>
                      {b.author || '佚名'} · {fmtBytes(b.size)} · 上传于 {fmtTime(b.createdAt)}
                      {b.uploader ? ` · ${b.uploader.displayName}` : ''}
                    </span>
                  </div>
                  <span className={`fmt ${b.sourceFormat === 'txt' ? 'txt' : b.format}`}>
                    {b.sourceFormat === 'txt' ? 'TXT' : String(b.format || '').toUpperCase()}
                  </span>
                  {b.status === 'active' ? <Pill tone="ok">正常</Pill> : b.status === 'hidden' ? <Pill tone="warn">已下架</Pill> : <Pill tone="bad">回收站</Pill>}
                  {can('book:download') && (
                    <button
                      type="button"
                      className="btn xs"
                      disabled={downloadingId === b.id}
                      onClick={() => downloadBook(b)}
                    >
                      {downloadingId === b.id ? '下载中…' : '下载'}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {data.recentAudits.length > 0 && (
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

      {action === 'rename' && (
        <ActionModal
          title="修改书房名称"
          desc="新名称立即对书房内成员生效（1–24 个字符）。"
          submitLabel="保存名称"
          fields={[
            { name: 'name', label: '新的书房名称', required: true, minLength: 1, defaultValue: r.name, placeholder: '请输入新的书房名称' },
            { name: 'reason', label: '操作原因', type: 'textarea', placeholder: '选填，例如：用户申请更名' },
          ]}
          onClose={() => setAction(null)}
          onSubmit={async (v) => {
            if (Array.from(v.name.trim()).length > 24) throw new Error('书房名需为 1–24 个字符');
            await adminApi(`/api/admin/rooms/${encodeURIComponent(id)}`, {
              method: 'PATCH',
              body: { name: v.name.trim(), reason: v.reason || '' },
            });
            toast('书房名称已更新');
            onChanged();
            await load();
          }}
        />
      )}

      {action === 'invite' && (
        <ActionModal
          title="重置邀请码"
          desc="将生成新的 6 位邀请码，旧邀请码立即失效；已加入的成员不受影响。"
          warning="若当前有成员正使用旧邀请码加入，请先与用户确认。"
          submitLabel="生成新邀请码"
          fields={[
            { name: 'reason', label: '操作原因', type: 'textarea', required: true, placeholder: '例如：邀请码外泄，需要作废旧码' },
          ]}
          onClose={() => setAction(null)}
          onSubmit={async (v) => {
            const res = await adminApi<{ inviteCode: string }>(`/api/admin/rooms/${encodeURIComponent(id)}/reset-invite`, {
              method: 'POST',
              body: { reason: v.reason },
            });
            toast(`邀请码已重置为 ${res.inviteCode}，旧码已失效`);
            onChanged();
            await load();
          }}
        />
      )}

      {action === 'dissolve' && (
        <ActionModal
          title={`解散书房「${r.name}」`}
          desc="解散后书房对成员不可见，成员无法再进入；书籍文件与数据全部保留，可随时恢复。"
          warning={`请输入完整书房名「${r.name}」以确认。该操作需要二次验证并写入高危审计日志。`}
          danger
          needStepUp
          submitLabel="确认解散"
          fields={[
            { name: 'confirmName', label: '确认书房名', required: true, placeholder: `请输入书房名「${r.name}」` },
            { name: 'reason', label: '解散原因', type: 'textarea', required: true, minLength: 2, placeholder: '请说明解散原因，例如：用户申请注销书房' },
          ]}
          onClose={() => setAction(null)}
          onSubmit={async (v) => {
            await adminApi(`/api/admin/rooms/${encodeURIComponent(id)}/dissolve`, {
              method: 'POST',
              body: { confirmName: v.confirmName.trim(), reason: v.reason },
            });
            toast(`书房「${r.name}」已解散，可通过「恢复」还原`);
            onChanged();
            await load();
          }}
        />
      )}

      {action === 'restore' && (
        <ActionModal
          title={`恢复书房「${r.name}」`}
          desc="恢复后书房重新对成员可见，邀请码、成员、书籍与观看记录保持不变。"
          submitLabel="确认恢复"
          fields={[
            { name: 'reason', label: '恢复原因', type: 'textarea', required: true, placeholder: '例如：用户申诉误操作解散，核实后恢复' },
          ]}
          onClose={() => setAction(null)}
          onSubmit={async (v) => {
            await adminApi(`/api/admin/rooms/${encodeURIComponent(id)}/restore`, {
              method: 'POST',
              body: { reason: v.reason },
            });
            toast(`书房「${r.name}」已恢复正常`);
            onChanged();
            await load();
          }}
        />
      )}
    </Drawer>
  );
}
