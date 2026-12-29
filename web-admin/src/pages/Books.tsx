import { useCallback, useEffect, useState } from 'react';
import { adminApi, downloadBookFile, fmtAgo, fmtBytes, fmtTime, initialOf } from '../api';
import { ActionModal, Empty, Loading, Modal, Pager, Pill, useAdmin } from '../components';
import { Icon } from '../icons';

const PAGE_SIZE = 20;

function coverClass(id: string) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 33 + id.charCodeAt(i)) >>> 0;
  return `g${(h % 7) + 1}`;
}

function Cover({ book, large = false }: { book: any; large?: boolean }) {
  const [broken, setBroken] = useState(false);
  return (
    <div className={`cover ${coverClass(book.id)} ${large ? 'lg' : ''}`}>
      {book.coverUrl && !broken ? (
        <img src={book.coverUrl} alt="" loading="lazy" onError={() => setBroken(true)} />
      ) : (
        initialOf(book.title)
      )}
    </div>
  );
}

function fmtBadge(b: any) {
  if (b.sourceFormat === 'txt') return { cls: 'txt', label: 'TXT' };
  return { cls: b.format || 'epub', label: String(b.format || 'epub').toUpperCase() };
}

function statusPill(status: string) {
  if (status === 'hidden') return <Pill tone="warn">已下架</Pill>;
  if (status === 'removed') return <Pill tone="bad">回收站</Pill>;
  return <Pill tone="ok">正常</Pill>;
}

export function BooksPage() {
  const { can, toast } = useAdmin();
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<any>({ active: 0, hidden: 0, removed: 0, totalBytes: 0, activeBytes: 0, total: 0 });
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('all');
  const [format, setFormat] = useState('all');
  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [detailId, setDetailId] = useState('');
  const [downloadingId, setDownloadingId] = useState('');
  const [action, setAction] = useState<{ kind: 'hide' | 'remove' | 'restore' | 'purge'; book: any } | null>(null);

  const download = async (b: any) => {
    if (downloadingId) return;
    setDownloadingId(b.id);
    try {
      const r = await downloadBookFile(b.id, `${b.title}.${b.format === 'pdf' ? 'pdf' : 'epub'}`);
      toast(`已下载《${b.title}》（${fmtBytes(r.bytes)}）`);
    } catch (e: any) {
      toast(e?.message || '下载失败', 'err');
    } finally {
      setDownloadingId('');
    }
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE), status, format });
      if (q) qs.set('q', q);
      const res = await adminApi(`/api/admin/books?${qs}`);
      setRows(res.books || []);
      setTotal(res.total || 0);
      setCounts(res.counts || {});
      setErr('');
    } catch (e: any) {
      setErr(e?.message || '加载失败');
    } finally {
      setLoading(false);
    }
  }, [page, status, format, q]);

  useEffect(() => {
    load();
  }, [load]);

  const tabs = [
    { key: 'all', label: '全部', count: counts.total },
    { key: 'active', label: '正常在架', count: counts.active },
    { key: 'hidden', label: '已下架', count: counts.hidden },
    { key: 'removed', label: '回收站', count: counts.removed },
  ];

  const doSearch = () => {
    setPage(1);
    setQ(qInput.trim());
  };

  const activeRatio = counts.total ? Math.round((Number(counts.active || 0) / Number(counts.total)) * 100) : 0;
  const activeByteRatio = counts.totalBytes ? Math.min(100, Math.round((Number(counts.activeBytes || 0) / Number(counts.totalBytes)) * 100)) : 0;

  let actionModal: any = null;
  if (action) {
    const b = action.book;
    if (action.kind === 'hide') {
      actionModal = {
        title: `下架书籍《${b.title}》`,
        desc: '下架后前台用户立即不可见（书架、书房书库与阅读器均不再展示），文件保留在存储中，可随时恢复上架。',
        danger: true,
        submitLabel: '确认下架',
        fields: [{ name: 'reason', label: '下架原因', type: 'textarea', required: true, minLength: 2, placeholder: '例如：版权方要求下架，或内容存在明显排版问题' }],
        onSubmit: async (v: any) => {
          await adminApi(`/api/admin/books/${encodeURIComponent(b.id)}/hide`, { method: 'POST', body: { reason: v.reason } });
          toast(`《${b.title}》已下架`);
          load();
        },
      };
    } else if (action.kind === 'remove') {
      actionModal = {
        title: `将《${b.title}》移入回收站`,
        desc: '软删除：书籍从前台隐藏并标记为回收站，书籍文件、阅读进度与划线仍然保留，可在回收站中恢复。',
        danger: true,
        submitLabel: '移入回收站',
        fields: [{ name: 'reason', label: '移入回收站原因', type: 'textarea', required: true, minLength: 2, placeholder: '例如：重复上传的书籍' }],
        onSubmit: async (v: any) => {
          await adminApi(`/api/admin/books/${encodeURIComponent(b.id)}/remove`, { method: 'POST', body: { reason: v.reason } });
          toast(`《${b.title}》已移入回收站`);
          load();
        },
      };
    } else if (action.kind === 'restore') {
      actionModal = {
        title: `恢复书籍《${b.title}》`,
        desc: b.status === 'removed' ? '从回收站恢复为正常在架状态，前台用户重新可见，文件与阅读进度保持不变。' : '重新上架，前台用户重新可见，文件与阅读进度保持不变。',
        submitLabel: '确认恢复',
        fields: [{ name: 'reason', label: '恢复原因', type: 'textarea', required: true, placeholder: '例如：已核实内容无问题，恢复上架' }],
        onSubmit: async (v: any) => {
          await adminApi(`/api/admin/books/${encodeURIComponent(b.id)}/restore`, { method: 'POST', body: { reason: v.reason } });
          toast(`《${b.title}》已恢复上架`);
          load();
        },
      };
    } else if (action.kind === 'purge') {
      actionModal = {
        title: `永久删除书籍《${b.title}》`,
        desc: '此操作不可恢复：将删除书籍记录、全部阅读进度与划线批注，并清理对象存储中的书籍文件与封面。',
        warning: `请输入完整书名「${b.title}」以确认永久删除；该操作仅超级管理员可执行，需要二次验证并写入高危审计日志。`,
        danger: true,
        needStepUp: true,
        submitLabel: '永久删除',
        fields: [
          { name: 'confirmTitle', label: '确认书名', required: true, placeholder: `请输入完整书名「${b.title}」` },
          { name: 'reason', label: '删除原因', type: 'textarea', required: true, minLength: 2, placeholder: '例如：版权投诉，要求彻底删除' },
        ],
        onSubmit: async (v: any) => {
          await adminApi(`/api/admin/books/${encodeURIComponent(b.id)}/purge`, {
            method: 'POST',
            body: { confirmTitle: v.confirmTitle.trim(), reason: v.reason },
          });
          toast(`《${b.title}》已永久删除，文件与阅读数据已清理`);
          if (detailId === b.id) setDetailId('');
          load();
        },
      };
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">CONTENT · 内容管理</div>
          <h1>内容管理</h1>
          <p className="sub">
            全局检索书房书籍，支持<b>下架</b>（保留文件）、<b>移入回收站</b>（软删除）与<b>永久删除</b>（仅超级管理员 + 二次验证，不可恢复）。
          </p>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={load} disabled={loading}>
            <Icon name="refresh" size={15} />
            刷新
          </button>
        </div>
      </div>

      <div className="card stat-strip">
        <div className="ss-item">
          <span>
            <Icon name="book" size={14} />
            正常在架
          </span>
          <b>
            {counts.active}
            <em>本</em>
          </b>
          <div className="bar">
            <i style={{ width: `${activeRatio}%` }} />
          </div>
          <p>占全部书籍 {activeRatio}%</p>
        </div>
        <div className="ss-item">
          <span>
            <Icon name="eye" size={14} />
            已下架
          </span>
          <b>
            {counts.hidden}
            <em>本</em>
          </b>
          <p>前台不可见，文件保留，可随时恢复</p>
        </div>
        <div className="ss-item">
          <span>
            <Icon name="trash" size={14} />
            回收站
          </span>
          <b>
            {counts.removed}
            <em>本</em>
          </b>
          <p>软删除，可恢复或永久删除</p>
        </div>
        <div className="ss-item">
          <span>
            <Icon name="server" size={14} />
            存储占用
          </span>
          <b>
            {fmtBytes(counts.totalBytes)}
          </b>
          <div className="bar teal">
            <i style={{ width: `${activeByteRatio}%` }} />
          </div>
          <p>在架文件 {fmtBytes(counts.activeBytes)}</p>
        </div>
      </div>

      <div className="card filter-bar">
        <div className="f-search">
          <Icon name="search" size={16} />
          <input
            placeholder="搜索书名、作者、书房或上传者"
            value={qInput}
            onChange={(e) => setQInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && doSearch()}
          />
        </div>
        <div className="sel">
          <select value={format} onChange={(e) => { setFormat(e.target.value); setPage(1); }} aria-label="格式筛选">
            <option value="all">全部格式</option>
            <option value="epub">EPUB</option>
            <option value="pdf">PDF</option>
            <option value="txt">TXT 转 EPUB</option>
          </select>
          <Icon name="down" size={15} />
        </div>
        <button type="button" className="btn sm" onClick={doSearch}>
          搜索
        </button>
        {(q || format !== 'all') && (
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => {
              setQInput('');
              setQ('');
              setFormat('all');
              setPage(1);
            }}
          >
            清除筛选
          </button>
        )}
        <span className="filter-count">
          当前筛选 <b>{total}</b> 本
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
          <Loading text="正在加载书籍列表…" />
        ) : err ? (
          <Empty text={err} icon="alert" />
        ) : rows.length === 0 ? (
          <Empty text="没有符合条件的书籍" icon="book" />
        ) : (
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>书籍</th>
                  <th>格式</th>
                  <th>所属书房 / 上传者</th>
                  <th>大小</th>
                  <th>状态</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((b) => {
                  const fb = fmtBadge(b);
                  return (
                    <tr key={b.id}>
                      <td>
                        <div className="book-cell" style={{ cursor: 'pointer' }} onClick={() => setDetailId(b.id)}>
                          <Cover book={b} />
                          <div style={{ minWidth: 0 }}>
                            <b style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis' }}>{b.title}</b>
                            <span>{b.author || '佚名'} · {fmtTime(b.createdAt)}</span>
                          </div>
                        </div>
                      </td>
                      <td>
                        <span className={`fmt ${fb.cls}`}>{fb.label}</span>
                      </td>
                      <td>
                        <div className="room-tag">
                          <b>{b.room?.name || '未知书房'}</b>
                          <span>{b.uploader ? `${b.uploader.displayName}（@${b.uploader.username}）` : '上传者未知'}</span>
                        </div>
                      </td>
                      <td className="data-cell">{fmtBytes(b.size)}</td>
                      <td>{statusPill(b.status)}</td>
                      <td style={{ textAlign: 'right' }}>
                        <div className="t-acts" style={{ justifyContent: 'flex-end' }}>
                          {b.status === 'active' && can('book:hide') && (
                            <button type="button" className="btn sm" onClick={() => setAction({ kind: 'hide', book: b })}>
                              下架
                            </button>
                          )}
                          {b.status !== 'active' && can('book:restore') && (
                            <button type="button" className="btn sm primary" onClick={() => setAction({ kind: 'restore', book: b })}>
                              恢复
                            </button>
                          )}
                          {b.status !== 'removed' && can('book:remove') && (
                            <button type="button" className="btn sm danger" onClick={() => setAction({ kind: 'remove', book: b })}>
                              移入回收站
                            </button>
                          )}
                          {b.status === 'removed' && can('book:purge') && (
                            <button type="button" className="btn sm danger" onClick={() => setAction({ kind: 'purge', book: b })}>
                              永久删除
                            </button>
                          )}
                          {can('book:download') && (
                            <button
                              type="button"
                              className="btn sm"
                              disabled={downloadingId === b.id}
                              onClick={() => download(b)}
                            >
                              {downloadingId === b.id ? '下载中…' : '下载'}
                            </button>
                          )}
                          <button type="button" className="btn sm" onClick={() => setDetailId(b.id)}>
                            详情
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {rows.length > 0 && <Pager page={page} pageSize={PAGE_SIZE} total={total} onChange={setPage} />}
      </div>

      {detailId && <BookDetail id={detailId} onClose={() => setDetailId('')} />}
      {actionModal && <ActionModal {...actionModal} onClose={() => setAction(null)} />}
    </>
  );
}

function BookDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const { can, toast } = useAdmin();
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState('');
  const [downloading, setDownloading] = useState(false);
  useEffect(() => {
    adminApi(`/api/admin/books/${encodeURIComponent(id)}`)
      .then((res) => setData(res))
      .catch((e) => setErr(e?.message || '加载失败'));
  }, [id]);

  const b = data?.book;
  const download = async () => {
    if (!b || downloading) return;
    setDownloading(true);
    try {
      const r = await downloadBookFile(b.id, `${b.title}.${b.format === 'pdf' ? 'pdf' : 'epub'}`);
      toast(`已下载《${b.title}》（${fmtBytes(r.bytes)}）`);
    } catch (e: any) {
      toast(e?.message || '下载失败', 'err');
    } finally {
      setDownloading(false);
    }
  };
  return (
    <Modal
      title="书籍详情"
      onClose={onClose}
      wide
      foot={
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          {can('book:download') && b && b.hasFile !== false && (
            <button type="button" className="btn" onClick={download} disabled={downloading}>
              {downloading ? '下载中…' : '下载书籍文件'}
            </button>
          )}
          <button type="button" className="btn primary" onClick={onClose}>
            关闭
          </button>
        </div>
      }
    >
      {!b ? (
        err ? <Empty text={err} icon="alert" /> : <Loading text="正在加载书籍详情…" />
      ) : (
        <>
          <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start', marginBottom: 14 }}>
            <Cover book={b} large />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontFamily: 'var(--serif)', fontSize: 20, fontWeight: 700, lineHeight: 1.35 }}>{b.title}</div>
              <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 3 }}>
                {b.author || '佚名'} · {fmtBytes(b.size)} · 上传于 {fmtTime(b.createdAt)}
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                {statusPill(b.status)}
                <span className={`fmt ${fmtBadge(b).cls}`}>{fmtBadge(b).label}</span>
                {b.sourceFormat && b.sourceFormat !== b.format && <span className="fmt">源格式 {String(b.sourceFormat).toUpperCase()}</span>}
                {b.hasFile === false && <Pill tone="bad">文件缺失</Pill>}
              </div>
            </div>
          </div>

          <div className="mini-stats three" style={{ marginBottom: 12 }}>
            <div className="mini-stat">
              <b>{b.stats.readers}</b>
              <span>有阅读进度的用户</span>
            </div>
            <div className="mini-stat">
              <b>{b.stats.finished}</b>
              <span>已读完的用户</span>
            </div>
            <div className="mini-stat">
              <b>{b.stats.annotations}</b>
              <span>划线 / 想法 / 书签</span>
            </div>
          </div>

          <div className="kv-grid">
            <div className="kv">
              <span>所属书房</span>
              <b>{b.room ? `${b.room.name}（${b.room.id}）` : '未知书房'}</b>
            </div>
            <div className="kv">
              <span>上传者</span>
              <b>{b.uploader ? `${b.uploader.displayName}（@${b.uploader.username}）` : '—'}</b>
            </div>
            <div className="kv">
              <span>存储文件名</span>
              <b className="mono" style={{ fontSize: 11.5 }}>{b.fileName || '—'}</b>
            </div>
            <div className="kv">
              <span>状态更新时间</span>
              <b>{fmtTime(b.statusUpdatedAt)}</b>
            </div>
            {b.statusReason && (
              <div className="kv" style={{ gridColumn: '1 / -1' }}>
                <span>状态原因</span>
                <b>{b.statusReason}</b>
              </div>
            )}
            {b.removedAt && (
              <div className="kv">
                <span>移入回收站时间</span>
                <b>{fmtTime(b.removedAt)}</b>
              </div>
            )}
          </div>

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
        </>
      )}
    </Modal>
  );
}
