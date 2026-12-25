import { useCallback, useEffect, useMemo, useState } from 'react';
import { adminApi, AdminError, avatarColorOf, initialOf } from './api';
import { AdminCtx, ActionModal, useAdmin, type AdminCtxValue, type AdminInfo } from './components';
import { Icon } from './icons';
import { LoginPage } from './pages/Login';
import { DashboardPage } from './pages/Dashboard';
import { UsersPage } from './pages/Users';
import { RoomsPage } from './pages/Rooms';
import { BooksPage } from './pages/Books';
import { WatchPage } from './pages/Watch';
import { AdminsPage } from './pages/Admins';
import { AuditPage } from './pages/Audit';

const NAV = [
  { key: 'dashboard', label: '工作台', icon: 'dashboard', perm: 'dashboard:view' },
  { key: 'users', label: '用户管理', icon: 'users', perm: 'user:list' },
  { key: 'rooms', label: '书房管理', icon: 'room', perm: 'room:list' },
  { key: 'books', label: '内容管理', icon: 'book', perm: 'book:list' },
  { key: 'watch', label: '一起看运维', icon: 'watch', perm: 'watch:view' },
  { key: 'admins', label: '管理员与角色', icon: 'shield', perm: 'admin:view' },
  { key: 'audit', label: '审计日志', icon: 'audit', perm: 'audit:view' },
] as const;

function readRoute(): string {
  const m = window.location.hash.match(/^#\/?([\w-]+)/);
  return m ? m[1] : 'dashboard';
}

export function App() {
  const [admin, setAdmin] = useState<AdminInfo | null | undefined>(undefined);
  const [stepUpExpiresAt, setStepUpExpiresAt] = useState<number | null>(null);
  const [toast, setToast] = useState<{ msg: string; tone: 'ok' | 'err'; key: number } | null>(null);
  const [, setTick] = useState(0);

  const refreshMe = useCallback(async () => {
    const res = await adminApi<{ admin: AdminInfo; stepUpActive: boolean; stepUpExpiresAt: number | null }>(
      '/api/admin/auth/me',
    );
    setAdmin(res.admin);
    setStepUpExpiresAt(res.stepUpActive && res.stepUpExpiresAt ? res.stepUpExpiresAt : null);
  }, []);

  useEffect(() => {
    refreshMe().catch(() => setAdmin(null));
  }, [refreshMe]);

  useEffect(() => {
    const onUnauth = () => {
      setAdmin(null);
      setStepUpExpiresAt(null);
    };
    window.addEventListener('admin:unauthorized', onUnauth);
    return () => window.removeEventListener('admin:unauthorized', onUnauth);
  }, []);

  // 二次验证剩余时间与提示的分钟级刷新
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 15000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3600);
    return () => clearTimeout(t);
  }, [toast]);

  const showToast = useCallback((msg: string, tone: 'ok' | 'err' = 'ok') => {
    setToast({ msg, tone, key: Date.now() });
  }, []);

  const doStepUp = useCallback(async (password: string, code: string) => {
    const res = await adminApi<{ stepUpAt: number; stepUpExpiresAt: number }>('/api/admin/auth/step-up', {
      method: 'POST',
      body: { password, code },
    });
    setStepUpExpiresAt(res.stepUpExpiresAt);
  }, []);

  const go = useCallback((route: string) => {
    window.location.hash = `#/${route}`;
  }, []);

  const stepUpActive = stepUpExpiresAt != null && stepUpExpiresAt > Date.now();

  const ctx = useMemo<AdminCtxValue | null>(() => {
    if (!admin) return null;
    return {
      admin,
      stepUpActive,
      stepUpExpiresAt,
      doStepUp,
      refreshMe,
      toast: showToast,
      go,
      can: (perm: string) => admin.permissions.includes(perm),
    };
  }, [admin, stepUpActive, stepUpExpiresAt, doStepUp, refreshMe, showToast, go]);

  if (admin === undefined) {
    return (
      <div className="login-wrap">
        <div className="login-card" style={{ textAlign: 'center', color: 'var(--muted)' }}>
          <span className="spinner" />
          正在校验登录状态…
        </div>
      </div>
    );
  }

  if (!admin || !ctx) {
    return (
      <LoginPage
        onAuthed={(a) => {
          setAdmin(a);
          refreshMe().catch(() => {});
        }}
      />
    );
  }

  return (
    <AdminCtx.Provider value={ctx}>
      <Shell stepUpActive={stepUpActive} stepUpExpiresAt={stepUpExpiresAt} toast={toast} />
    </AdminCtx.Provider>
  );
}

function Shell({
  stepUpActive,
  stepUpExpiresAt,
  toast,
}: {
  stepUpActive: boolean;
  stepUpExpiresAt: number | null;
  toast: { msg: string; tone: 'ok' | 'err'; key: number } | null;
}) {
  const { admin, can, go, refreshMe, toast: showToast } = useAdmin();
  const [route, setRoute] = useState(readRoute());
  const [pwOpen, setPwOpen] = useState(false);

  useEffect(() => {
    const onHash = () => setRoute(readRoute());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const allowed = NAV.filter((n) => can(n.perm));
  const current = allowed.find((n) => n.key === route) || allowed[0] || NAV[0];

  useEffect(() => {
    if (allowed.length && !allowed.some((n) => n.key === route)) {
      window.location.hash = `#/${allowed[0].key}`;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route, admin.permissions]);

  const logout = async () => {
    try {
      await adminApi('/api/admin/auth/logout', { method: 'POST', body: {} });
    } catch {}
    window.location.hash = '';
    window.dispatchEvent(new Event('admin:unauthorized'));
    showToast('已安全退出');
  };

  const remainMin = stepUpActive && stepUpExpiresAt ? Math.max(1, Math.ceil((stepUpExpiresAt - Date.now()) / 60000)) : 0;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">读</div>
          <div className="brand-text">
            <b>共读</b>
            <span>管理后台 · ADMIN</span>
          </div>
        </div>
        <nav className="nav" aria-label="后台导航">
          <div className="nav-label">运营中心</div>
          {allowed.map((n) => (
            <button
              key={n.key}
              type="button"
              className={`nav-item ${current.key === n.key ? 'on' : ''}`}
              onClick={() => go(n.key)}
            >
              <Icon name={n.icon} />
              <span>{n.label}</span>
            </button>
          ))}
        </nav>
        <div className="side-foot">
          <span className="pulse" />
          <div>
            <b>系统运行中</b>
            <span>{stepUpActive ? '二次验证有效' : '未进行二次验证'}</span>
          </div>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="crumbs">
            <span>管理后台</span>
            <i>/</i>
            <b>{current.label}</b>
          </div>
          <div className="top-right">
            <span className="env-pill" title="二次验证在高危操作前 15 分钟内有效">
              <i className={`dot ${stepUpActive ? 'ok' : 'gray'}`} />
              {stepUpActive ? `二次验证有效 · 剩余 ${remainMin} 分钟` : '尚未二次验证'}
            </span>
            <button type="button" className="icon-btn" title="修改密码" aria-label="修改密码" onClick={() => setPwOpen(true)}>
              <Icon name="key" size={17} />
            </button>
            <span className="divider-v" />
            <div className="admin-chip" title={admin.username}>
              <div className={`av ${avatarColorOf(admin.username)}`}>{initialOf(admin.displayName)}</div>
              <div className="admin-meta">
                <b>{admin.displayName}</b>
                <em>{admin.roleLabel}</em>
              </div>
            </div>
            <button type="button" className="icon-btn" title="退出登录" aria-label="退出登录" onClick={logout}>
              <Icon name="logout" size={17} />
            </button>
          </div>
        </header>

        <main className="content">
          {admin.mustChangePassword && (
            <div className="notice-bar">
              <Icon name="alert" size={16} />
              <span>
                <b>安全提示：</b>当前账号仍在使用初始或临时密码，请尽快修改为仅自己知晓的强密码。
              </span>
              <button type="button" className="link" onClick={() => setPwOpen(true)}>
                立即修改 ›
              </button>
            </div>
          )}
          <div className="page" key={current.key}>
            {current.key === 'dashboard' && <DashboardPage go={go} />}
            {current.key === 'users' && <UsersPage />}
            {current.key === 'rooms' && <RoomsPage />}
            {current.key === 'books' && <BooksPage />}
            {current.key === 'watch' && <WatchPage />}
            {current.key === 'admins' && <AdminsPage />}
            {current.key === 'audit' && <AuditPage />}
          </div>
        </main>
      </div>

      {pwOpen && (
        <ActionModal
          title="修改登录密码"
          desc="修改后其他设备上的后台会话将全部失效，仅保留当前会话。"
          submitLabel="保存新密码"
          fields={[
            { name: 'oldPassword', label: '当前密码', type: 'password', required: true, placeholder: '请输入当前登录密码' },
            {
              name: 'newPassword',
              label: '新密码',
              type: 'password',
              required: true,
              placeholder: '至少 12 位，包含字母与数字',
              hint: '至少 12 位，需同时包含字母与数字，不能包含账号名，且不能与原密码相同。',
            },
            { name: 'confirmPassword', label: '确认新密码', type: 'password', required: true, placeholder: '请再次输入新密码' },
          ]}
          onClose={() => setPwOpen(false)}
          onSubmit={async (v) => {
            if (v.newPassword !== v.confirmPassword) throw new AdminError('两次输入的新密码不一致', 400, 'MISMATCH');
            await adminApi('/api/admin/auth/change-password', {
              method: 'POST',
              body: { oldPassword: v.oldPassword, newPassword: v.newPassword },
            });
            showToast('登录密码已修改，其他设备会话已失效');
            await refreshMe().catch(() => {});
          }}
        />
      )}

      <div className={`toast ${toast ? 'show' : ''} ${toast?.tone === 'err' ? 'err' : ''}`} role="status">
        {toast?.msg}
      </div>
    </div>
  );
}
