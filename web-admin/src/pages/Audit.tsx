import { Fragment, useCallback, useEffect, useState } from 'react';
import { adminApi, avatarColorOf, downloadAuditCsv, fmtTime, initialOf } from '../api';
import { ActionModal, Empty, Loading, Pager, Pill, useAdmin } from '../components';
import { Icon } from '../icons';

const MODULE_LABELS: Record<string, string> = {
  auth: '登录认证',
  user: '用户管理',
  room: '书房管理',
  book: '内容管理',
  watch: '一起看',
  admin: '管理员',
  audit: '审计',
  system: '系统',
};

const RISK: Record<string, { label: string; tone: string }> = {
  high: { label: '高', tone: 'bad' },
  medium: { label: '中', tone: 'warn' },
  low: { label: '低', tone: 'neutral' },
};

function ResultTag({ result }: { result: string }) {
  if (result === 'ok') return <span className="res ok"><i className="dot ok" />成功</span>;
  if (result === 'denied') return <span className="res bad"><i className="dot bad" />已拒绝</span>;
  return <span className="res bad"><i className="dot bad" />失败</span>;
}

function pretty(v: any) {
  if (v === null || v === undefined) return '（无）';
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

export function AuditPage() {
  const { can, stepUpActive, toast } = useAdmin();
  const [tab, setTab] = useState<'audit' | 'login'>('audit');

  const [logs, setLogs] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [expanded, setExpanded] = useState('');

  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [moduleKey, setModuleKey] = useState('');
  const [result, setResult] = useState('');
  const [risk, setRisk] = useState('');
  const [success, setSuccess] = useState('');

  const [exportOpen, setExportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);

  const pageSize = tab === 'audit' ? 20 : 20;

  const buildQuery = useCallback(
    (withPaging: boolean) => {
      const qs = new URLSearchParams();
      if (withPaging) {
        qs.set('page', String(page));
        qs.set('pageSize', String(pageSize));
      }
      if (tab === 'audit') {
        if (q) qs.set('q', q);
        if (moduleKey) qs.set('module', moduleKey);
        if (result) qs.set('result', result);
        if (risk) qs.set('risk', risk);
      } else {
        if (q) qs.set('q', q);
        if (success) qs.set('success', success);
      }
      return qs.toString();
    },
    [tab, page, q, moduleKey, result, risk, success],
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      if (tab === 'audit') {
        const res = await adminApi(`/api/admin/audit-logs?${buildQuery(true)}`);
        setLogs(res.logs || []);
        setTotal(res.total || 0);
      } else {
        const res = await adminApi(`/api/admin/login-logs?${buildQuery(true)}`);
        setLogs(res.logs || []);
        setTotal(res.total || 0);
      }
      setErr('');
    } catch (e: any) {
      setErr(e?.message || '加载失败');
    } finally {
      setLoading(false);
    }
  }, [tab, buildQuery]);

  useEffect(() => {
    load();
  }, [load]);

  const doSearch = () => {
    setPage(1);
    setQ(qInput.trim());
    setExpanded('');
  };

  const resetFilters = () => {
    setQInput('');
    setQ('');
    setModuleKey('');
    setResult('');
    setRisk('');
    setSuccess('');
    setPage(1);
    setExpanded('');
  };

  const exportCsv = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const bytes = await downloadAuditCsv(buildQuery(false));
      toast(`审计日志已导出（${Math.max(1, Math.round(bytes / 1024))} KB）`);
      await load();
    } catch (e: any) {
      toast(e?.message || '导出失败', 'err');
    } finally {
      setExporting(false);
    }
  };

  const hasFilter = Boolean(q || moduleKey || result || risk || (tab === 'login' && success));

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">AUDIT · 审计中心</div>
          <h1>审计日志</h1>
          <p className="sub">
            后台全部写操作与越权尝试都会写入<b>只追加、不可修改、不可删除</b>的审计日志（敏感字段自动脱敏）；导出 CSV 需要二次验证并留痕。
          </p>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={load} disabled={loading}>
            <Icon name="refresh" size={15} />
            刷新
          </button>
          {tab === 'audit' && can('audit:export') && (
            <button
              type="button"
              className="btn primary"
              disabled={exporting}
              onClick={() => {
                if (stepUpActive) exportCsv();
                else setExportOpen(true);
              }}
            >
              <Icon name="audit" size={15} />
              {exporting ? '导出中…' : '导出 CSV'}
            </button>
          )}
        </div>
      </div>

      <div className="card users-card" style={{ marginBottom: 16 }}>
        <div className="card-head">
          <div className="tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'audit'}
              className={`tab ${tab === 'audit' ? 'on' : ''}`}
              onClick={() => {
                setTab('audit');
                setPage(1);
                setExpanded('');
              }}
            >
              审计日志
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'login'}
              className={`tab ${tab === 'login' ? 'on' : ''}`}
              onClick={() => {
                setTab('login');
                setPage(1);
                setExpanded('');
              }}
            >
              管理员登录日志
            </button>
          </div>
        </div>
        <div className="filter-bar" style={{ margin: 14, border: 0, boxShadow: 'none', background: 'rgba(246,240,230,.5)' }}>
          <div className="f-search">
            <Icon name="search" size={16} />
            <input
              placeholder={tab === 'audit' ? '搜索摘要、对象 ID、操作人、原因或请求 ID' : '搜索账号、原因或管理员 ID'}
              value={qInput}
              onChange={(e) => setQInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && doSearch()}
            />
          </div>
          {tab === 'audit' && (
            <>
              <div className="sel">
                <select value={moduleKey} onChange={(e) => { setModuleKey(e.target.value); setPage(1); }} aria-label="模块">
                  <option value="">全部模块</option>
                  {Object.entries(MODULE_LABELS).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
                <Icon name="down" size={15} />
              </div>
              <div className="sel">
                <select value={result} onChange={(e) => { setResult(e.target.value); setPage(1); }} aria-label="结果">
                  <option value="">全部结果</option>
                  <option value="ok">成功</option>
                  <option value="fail">失败</option>
                  <option value="denied">已拒绝</option>
                </select>
                <Icon name="down" size={15} />
              </div>
              <div className="sel">
                <select value={risk} onChange={(e) => { setRisk(e.target.value); setPage(1); }} aria-label="风险级别">
                  <option value="">全部风险</option>
                  <option value="high">高风险</option>
                  <option value="medium">中风险</option>
                  <option value="low">低风险</option>
                </select>
                <Icon name="down" size={15} />
              </div>
            </>
          )}
          {tab === 'login' && (
            <div className="sel">
              <select value={success} onChange={(e) => { setSuccess(e.target.value); setPage(1); }} aria-label="登录结果">
                <option value="">全部结果</option>
                <option value="1">成功</option>
                <option value="0">失败</option>
              </select>
              <Icon name="down" size={15} />
            </div>
          )}
          <button type="button" className="btn sm" onClick={doSearch}>
            查询
          </button>
          {hasFilter && (
            <button type="button" className="btn ghost sm" onClick={resetFilters}>
              重置筛选
            </button>
          )}
          <span className="filter-count">
            共 <b>{total}</b> 条{hasFilter ? '（已筛选）' : ''}
          </span>
        </div>
      </div>

      <div className="card audit-card">
        {loading && logs.length === 0 ? (
          <Loading text="正在加载日志…" />
        ) : err ? (
          <Empty text={err} icon="alert" />
        ) : logs.length === 0 ? (
          <Empty text={hasFilter ? '没有符合筛选条件的日志' : '暂无日志记录'} icon="audit" />
        ) : tab === 'audit' ? (
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>操作人</th>
                  <th>模块 / 动作</th>
                  <th>对象与摘要</th>
                  <th>结果</th>
                  <th>风险</th>
                  <th style={{ width: 44 }} />
                </tr>
              </thead>
              <tbody>
                {logs.map((log) => {
                  const open = expanded === log.id;
                  const rk = RISK[log.riskLevel] || RISK.low;
                  return (
                    <Fragment key={log.id}>
                      <tr className={open ? 'expand-row' : ''}>
                        <td className="t-time">
                          <b>{fmtTime(log.createdAt, true)}</b>
                        </td>
                        <td>
                          <div className="who">
                            <div className={`av ${avatarColorOf(log.adminName || 'sys')}`}>{initialOf(log.adminName || '系')}</div>
                            <div>
                              <b>{log.adminName || '系统'}</b>
                              <span>{log.adminRole || '系统任务'}</span>
                            </div>
                          </div>
                        </td>
                        <td>
                          <span className="act-tag info">{MODULE_LABELS[log.module] || log.module}</span>
                          <span className="cell-sub mono" style={{ marginTop: 3 }}>{log.action}</span>
                        </td>
                        <td>
                          <div className="obj-cell" style={{ maxWidth: 420 }}>
                            <b>{log.summary || '—'}</b>
                            <span>
                              {log.resourceType || '—'}
                              {log.resourceId ? ` · ${log.resourceId.slice(0, 40)}` : ''}
                              {log.reasonText ? ` · 原因：${log.reasonText}` : ''}
                            </span>
                          </div>
                        </td>
                        <td>
                          <ResultTag result={log.result} />
                        </td>
                        <td>
                          <Pill tone={rk.tone}>{rk.label}</Pill>
                        </td>
                        <td>
                          <button
                            type="button"
                            className={`expand-btn ${open ? 'on' : ''}`}
                            aria-label={open ? '收起详情' : '展开详情'}
                            onClick={() => setExpanded(open ? '' : log.id)}
                          >
                            <Icon name="chevron" size={13} />
                          </button>
                        </td>
                      </tr>
                      {open && (
                        <tr className="audit-detail">
                          <td colSpan={7}>
                            <div className="ad-grid">
                              <dl className="ad-dl">
                                <div>
                                  <dt>日志 ID</dt>
                                  <dd className="mono">{log.id}</dd>
                                </div>
                                <div>
                                  <dt>请求 ID</dt>
                                  <dd className="mono">{log.requestId || '—'}</dd>
                                </div>
                                <div>
                                  <dt>操作人</dt>
                                  <dd>
                                    {log.adminName || '系统'}
                                    {log.adminRole ? `（${log.adminRole}）` : ''}
                                    {log.adminId ? ` · ${log.adminId}` : ''}
                                  </dd>
                                </div>
                                <div>
                                  <dt>动作</dt>
                                  <dd className="mono">
                                    {log.module}.{log.action}
                                  </dd>
                                </div>
                                <div>
                                  <dt>操作对象</dt>
                                  <dd>
                                    {log.resourceType || '—'}
                                    {log.resourceId ? ` · ${log.resourceId}` : ''}
                                  </dd>
                                </div>
                                <div>
                                  <dt>操作原因</dt>
                                  <dd>
                                    {log.reasonCode ? `[${log.reasonCode}] ` : ''}
                                    {log.reasonText || '—'}
                                  </dd>
                                </div>
                                <div>
                                  <dt>来源</dt>
                                  <dd>
                                    {log.ipMasked} · {log.device}
                                  </dd>
                                </div>
                                <div>
                                  <dt>结果</dt>
                                  <dd>
                                    {log.result === 'ok' ? '成功' : log.result === 'denied' ? '已拒绝' : '失败'} · 风险{rk.label}
                                  </dd>
                                </div>
                              </dl>
                              <div className="diff">
                                <div className="diff-col before">
                                  <span>变更前</span>
                                  <pre>{pretty(log.before)}</pre>
                                </div>
                                <div className="diff-col after">
                                  <span>变更后</span>
                                  <pre>{pretty(log.after)}</pre>
                                </div>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>账号</th>
                  <th>结果</th>
                  <th>动态口令</th>
                  <th>说明</th>
                  <th>IP（脱敏）</th>
                  <th>登录地点</th>
                  <th>设备</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((l) => (
                  <tr key={l.id}>
                    <td className="t-time">
                      <b>{fmtTime(l.createdAt, true)}</b>
                    </td>
                    <td>
                      <b style={{ fontSize: 13 }}>{l.username || '—'}</b>
                    </td>
                    <td>
                      {l.success ? (
                        <span className="res ok">
                          <i className="dot ok" />
                          成功
                        </span>
                      ) : (
                        <span className="res bad">
                          <i className="dot bad" />
                          失败
                        </span>
                      )}
                    </td>
                    <td>{l.mfaUsed ? <Pill tone="ok">已校验</Pill> : <span className="data-cell">未使用</span>}</td>
                    <td className="data-cell" style={{ whiteSpace: 'normal', maxWidth: 340 }}>
                      {l.reason || '—'}
                    </td>
                    <td className="ip">{l.ipMasked}</td>
                    <td className="data-cell">{l.geo || '—'}</td>
                    <td className="data-cell">{l.device}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {logs.length > 0 && <Pager page={page} pageSize={pageSize} total={total} onChange={setPage} />}
      </div>

      {exportOpen && (
        <ActionModal
          title="导出审计日志（CSV）"
          desc="将按当前筛选条件导出最多 5000 条审计日志为 CSV 文件（UTF-8 BOM，可直接用 Excel 打开）。导出操作需要二次验证，并会写入一条 audit.export 审计。"
          needStepUp
          submitLabel={exporting ? '导出中…' : '验证并导出'}
          onClose={() => setExportOpen(false)}
          onSubmit={async () => {
            await exportCsv();
          }}
        />
      )}
    </>
  );
}
