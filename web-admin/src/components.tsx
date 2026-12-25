import { createContext, useContext, useEffect, useState, type ReactNode, type FormEvent } from 'react';
import { Icon } from './icons';
import { AdminError, copyText } from './api';

/* ------------------------------ 会话上下文 ------------------------------ */

export interface AdminInfo {
  id: string;
  username: string;
  displayName: string;
  role: string;
  roleLabel: string;
  permissions: string[];
  mfaEnabled: boolean;
  mustChangePassword: boolean;
  lastLoginAt: number | null;
  createdAt: number;
}

export interface AdminCtxValue {
  admin: AdminInfo;
  stepUpActive: boolean;
  stepUpExpiresAt: number | null;
  doStepUp: (password: string, code: string) => Promise<void>;
  refreshMe: () => Promise<void>;
  toast: (msg: string, tone?: 'ok' | 'err') => void;
  go: (route: string) => void;
  can: (perm: string) => boolean;
}

export const AdminCtx = createContext<AdminCtxValue | null>(null);

export function useAdmin(): AdminCtxValue {
  const v = useContext(AdminCtx);
  if (!v) throw new Error('AdminCtx 未初始化');
  return v;
}

/* ------------------------------ 基础小组件 ------------------------------ */

export function Pill({ tone = 'neutral', dot = false, children }: { tone?: string; dot?: boolean; children: ReactNode }) {
  return (
    <span className={`pill ${tone}`}>
      {dot && <i className="dot" style={{ background: 'currentColor' }} />}
      {children}
    </span>
  );
}

export function Switch({
  on,
  disabled = false,
  label,
  onChange,
}: {
  on: boolean;
  disabled?: boolean;
  label: string;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      title={disabled ? '当前角色无权修改' : on ? '点击关闭' : '点击开启'}
      disabled={disabled}
      className={`switch ${on ? 'on' : ''}`}
      onClick={onChange}
    />
  );
}

export function Empty({ text, icon = 'info' }: { text: string; icon?: string }) {
  return (
    <div className="empty">
      <Icon name={icon} size={26} />
      {text}
    </div>
  );
}

export function Loading({ text = '加载中…' }: { text?: string }) {
  return (
    <div className="loading">
      <span className="spinner" />
      {text}
    </div>
  );
}

export function Pager({
  page,
  pageSize,
  total,
  onChange,
}: {
  page: number;
  pageSize: number;
  total: number;
  onChange: (page: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const cur = Math.min(Math.max(1, page), pages);
  const nums: number[] = [];
  const start = Math.max(1, Math.min(cur - 2, pages - 4));
  for (let i = start; i <= Math.min(pages, start + 4); i++) nums.push(i);
  return (
    <div className="pager">
      <span>
        共 <b className="num">{total}</b> 条 · 每页 {pageSize} 条
      </span>
      <div className="pages">
        <button type="button" className="pg" disabled={cur <= 1} onClick={() => onChange(cur - 1)} aria-label="上一页">
          ‹
        </button>
        {nums.map((n) => (
          <button key={n} type="button" className={`pg ${n === cur ? 'on' : ''}`} onClick={() => onChange(n)}>
            {n}
          </button>
        ))}
        <button type="button" className="pg" disabled={cur >= pages} onClick={() => onChange(cur + 1)} aria-label="下一页">
          ›
        </button>
      </div>
    </div>
  );
}

function useEscape(onClose: () => void) {
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [onClose]);
}

export function Drawer({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  useEscape(onClose);
  return (
    <>
      <div className="overlay" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-modal="true">
        {children}
      </aside>
    </>
  );
}

export function Modal({
  title,
  desc,
  onClose,
  children,
  foot,
  wide = false,
}: {
  title: string;
  desc?: string;
  onClose: () => void;
  children?: ReactNode;
  foot?: ReactNode;
  wide?: boolean;
}) {
  useEscape(onClose);
  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true">
        <div className="modal-head">
          <div className="mh-main">
            <h3>{title}</h3>
            {desc && <p>{desc}</p>}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="close" size={17} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {foot && <div className="modal-foot">{foot}</div>}
      </div>
    </div>
  );
}

export function CopyBtn({ text, label = '复制' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="link"
      style={{ color: 'inherit' }}
      onClick={async () => {
        const ok = await copyText(text);
        setDone(ok);
        setTimeout(() => setDone(false), 1500);
      }}
      aria-label={label}
    >
      <Icon name={done ? 'check' : 'audit'} size={14} />
      {done ? '已复制' : label}
    </button>
  );
}

/* ------------------------------ 敏感结果弹窗（临时密码 / 恢复码） ------------------------------ */

export function SecretModal({
  title,
  desc,
  items,
  warning,
  notice,
  onClose,
}: {
  title: string;
  desc?: string;
  items: { label: string; value: string }[];
  warning?: string;
  notice?: string;
  onClose: () => void;
}) {
  return (
    <Modal
      title={title}
      desc={desc}
      onClose={onClose}
      foot={
        <button type="button" className="btn primary" onClick={onClose}>
          我已保存，关闭
        </button>
      }
    >
      {items.map((it) => (
        <div key={it.label}>
          <div className="field">
            <label>{it.label}</label>
          </div>
          <div className="secret-box">
            <span>{it.value}</span>
            <CopyBtn text={it.value} />
          </div>
        </div>
      ))}
      {warning && <div className="warn-box danger">{warning}</div>}
      {notice && <div className="hint" style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.6 }}>{notice}</div>}
    </Modal>
  );
}

/* ------------------------------ 通用操作弹窗（原因 / 确认 / 二次验证） ------------------------------ */

export interface ActionField {
  name: string;
  label: string;
  type?: 'text' | 'textarea' | 'password' | 'select';
  placeholder?: string;
  hint?: string;
  options?: { value: string; label: string }[];
  defaultValue?: string;
  required?: boolean;
  minLength?: number;
  mono?: boolean;
}

export function ActionModal({
  title,
  desc,
  submitLabel = '确认',
  danger = false,
  needStepUp = false,
  fields = [],
  notice,
  warning,
  children,
  onClose,
  onSubmit,
}: {
  title: string;
  desc?: string;
  submitLabel?: string;
  danger?: boolean;
  needStepUp?: boolean;
  fields?: ActionField[];
  notice?: string;
  warning?: string;
  children?: ReactNode;
  onClose: () => void;
  onSubmit: (values: Record<string, string>) => Promise<void>;
}) {
  const { admin, stepUpActive, doStepUp } = useAdmin();
  const [values, setValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const f of fields) init[f.name] = f.defaultValue ?? '';
    return init;
  });
  const [pw, setPw] = useState('');
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEscape(() => !busy && onClose());

  const setVal = (name: string, v: string) => setValues((prev) => ({ ...prev, [name]: v }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setErr('');
    for (const f of fields) {
      const v = String(values[f.name] ?? '').trim();
      const len = Array.from(v).length;
      if (f.required && !v) {
        setErr(`请填写「${f.label}」`);
        return;
      }
      if (v && f.minLength && len < f.minLength) {
        setErr(`「${f.label}」至少需要 ${f.minLength} 个字`);
        return;
      }
    }
    setBusy(true);
    try {
      if (needStepUp && !stepUpActive) {
        if (!pw || (admin.mfaEnabled && !code.trim())) {
          setErr(admin.mfaEnabled ? '该操作需要二次验证，请输入当前密码与动态口令' : '该操作需要二次验证，请输入当前登录密码');
          setBusy(false);
          return;
        }
        await doStepUp(pw, code.trim());
      }
      await onSubmit(values);
      onClose();
    } catch (e2: any) {
      setErr(e2 instanceof AdminError ? e2.message : e2?.message || '操作失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <form className="modal" onSubmit={submit} role="dialog" aria-modal="true">
        <div className="modal-head">
          <div className="mh-main">
            <h3>{title}</h3>
            {desc && <p>{desc}</p>}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} disabled={busy} aria-label="关闭">
            <Icon name="close" size={17} />
          </button>
        </div>
        <div className="modal-body">
          {err && (
            <div className="form-err">
              <Icon name="alert" size={15} />
              <span>{err}</span>
            </div>
          )}
          {notice && (
            <div className="hint" style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.6, marginBottom: 12 }}>
              {notice}
            </div>
          )}
          {warning && <div className="warn-box danger">{warning}</div>}
          {fields.map((f) => (
            <div className="field" key={f.name}>
              <label htmlFor={`af-${f.name}`}>
                {f.label}
                {f.required ? '' : <em>（选填）</em>}
              </label>
              {f.type === 'textarea' && (
                <textarea
                  id={`af-${f.name}`}
                  className="ta"
                  value={values[f.name] || ''}
                  placeholder={f.placeholder}
                  maxLength={300}
                  onChange={(e) => setVal(f.name, e.target.value)}
                />
              )}
              {f.type === 'select' && (
                <div className="sel" style={{ width: '100%' }}>
                  <select
                    id={`af-${f.name}`}
                    style={{ width: '100%', height: 38 }}
                    value={values[f.name] || ''}
                    onChange={(e) => setVal(f.name, e.target.value)}
                  >
                    {(f.options || []).map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <Icon name="down" size={15} />
                </div>
              )}
              {(f.type === 'text' || f.type === 'password' || !f.type) && (
                <input
                  id={`af-${f.name}`}
                  className={`inp ${f.mono ? 'mono' : ''}`}
                  type={f.type === 'password' ? 'password' : 'text'}
                  autoComplete="off"
                  value={values[f.name] || ''}
                  placeholder={f.placeholder}
                  onChange={(e) => setVal(f.name, e.target.value)}
                />
              )}
              {f.hint && <span className="hint">{f.hint}</span>}
            </div>
          ))}
          {children}
          {needStepUp && !stepUpActive && (
            <div className="stepup-box">
              <div className="su-title">
                <Icon name="shield" size={14} />
                二次验证
                <em>
                  {admin.mfaEnabled
                    ? '高危操作需重新验证当前密码与动态口令（15 分钟内有效）'
                    : '高危操作需重新验证当前密码（15 分钟内有效）'}
                </em>
              </div>
              <div className="stepup-grid" style={admin.mfaEnabled ? undefined : { gridTemplateColumns: '1fr' }}>
                <input
                  className="inp"
                  type="password"
                  placeholder="当前登录密码"
                  autoComplete="current-password"
                  value={pw}
                  onChange={(e) => setPw(e.target.value)}
                />
                {admin.mfaEnabled && (
                  <input
                    className="inp mono"
                    placeholder="6 位动态口令"
                    autoComplete="one-time-code"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                )}
              </div>
            </div>
          )}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" className={`btn ${danger ? 'danger solid' : 'primary'}`} disabled={busy}>
            {busy ? '处理中…' : submitLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
