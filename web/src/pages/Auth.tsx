import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { User } from '../types';

const LAST_USER_KEY = 'rt_last_user';
const REMEMBER_KEY = 'rt_remember';

function readStore(key: string): string {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeStore(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

export function AuthPage({ onDone, notice = '' }: { onDone: (user: User) => void; notice?: string }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  // 记住上次登录的用户名（不存密码；密码交给浏览器 / 系统密码管理器自动填充）
  const [username, setUsername] = useState(() => readStore(LAST_USER_KEY));
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [remember, setRemember] = useState(() => readStore(REMEMBER_KEY) !== '0');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pwdRef = useRef<HTMLInputElement | null>(null);
  const userRef = useRef<HTMLInputElement | null>(null);

  // 已记住用户名时，打开页面直接聚焦密码框，少点一下
  useEffect(() => {
    if (readStore(LAST_USER_KEY)) pwdRef.current?.focus();
    else userRef.current?.focus();
  }, []);

  const switchMode = (m: 'login' | 'register') => {
    setMode(m);
    setError('');
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const uname = username.trim();
    if (!uname || !password) {
      setError('请输入用户名和密码');
      return;
    }
    setError('');
    setBusy(true);
    try {
      const res = await api<{ user: User }>(`/api/auth/${mode}`, {
        body: {
          username: uname,
          password,
          displayName: mode === 'register' ? displayName : undefined,
          remember,
        },
      });
      writeStore(LAST_USER_KEY, uname);
      writeStore(REMEMBER_KEY, remember ? '1' : '0');
      onDone(res.user);
    } catch (err: any) {
      setError(err.message || '操作失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-page">
      <div className="auth-hero">
        <div className="brand">
          <span className="brand-mark">读</span>
          <span className="brand-name">共读</span>
        </div>
        <div className="hero-poem" aria-label="蓬山万里同开卷，一点灵犀共此灯。">
          <div className="hero-verse">
            <span>蓬山万里同开卷</span>
            <span>一点灵犀共此灯</span>
          </div>
          <span className="hero-seal" aria-hidden="true">共读</span>
        </div>
      </div>

      <form className="auth-card" onSubmit={submit} method="post" action={`/api/auth/${mode}`}>
        <div className="auth-tabs" role="tablist">
          <button type="button" className={mode === 'login' ? 'on' : ''} onClick={() => switchMode('login')}>
            登录
          </button>
          <button type="button" className={mode === 'register' ? 'on' : ''} onClick={() => switchMode('register')}>
            注册
          </button>
        </div>

        {notice && !error && (
          <div className="auth-notice" role="status">
            {notice}
          </div>
        )}

        <label className="field">
          <span>用户名</span>
          <input
            ref={userRef}
            name="username"
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="字母、数字或中文，2–20 位"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="next"
            required
          />
        </label>

        {mode === 'register' && (
          <label className="field">
            <span>昵称（对方看到的名字）</span>
            <input
              name="displayName"
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="例如：阿澈"
              autoComplete="nickname"
              maxLength={16}
            />
          </label>
        )}

        <label className="field">
          <span>密码</span>
          <input
            ref={pwdRef}
            name="password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="至少 6 位"
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            enterKeyHint="go"
            required
          />
        </label>

        <label className="auth-remember">
          <input type="checkbox" name="remember" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          <span>保持登录</span>
          <em>{remember ? '30 天内免登录，期间自动续期' : '仅本次有效，关闭浏览器后需重新登录'}</em>
        </label>

        {error && <div className="form-error">{error}</div>}

        <button className="btn-primary" type="submit" disabled={busy}>
          {busy ? '请稍候…' : mode === 'login' ? '进入书房' : '创建账号'}
        </button>
        <p className="auth-note">
          登录后创建书房，把邀请码发给对方，两个人就能共读同一本书。
          <br />
          密码由浏览器或系统密码管理器保存，下次自动填充；公用设备请取消「保持登录」。
        </p>
      </form>
    </div>
  );
}
