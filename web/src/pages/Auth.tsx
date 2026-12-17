import { useState } from 'react';
import { api } from '../api';
import type { User } from '../types';

export function AuthPage({ onDone }: { onDone: (user: User) => void }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const res = await api<{ user: User }>(`/api/auth/${mode}`, {
        body: { username, password, displayName },
      });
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

      <form className="auth-card" onSubmit={submit}>
        <div className="auth-tabs" role="tablist">
          <button type="button" className={mode === 'login' ? 'on' : ''} onClick={() => { setMode('login'); setError(''); }}>
            登录
          </button>
          <button type="button" className={mode === 'register' ? 'on' : ''} onClick={() => { setMode('register'); setError(''); }}>
            注册
          </button>
        </div>

        <label className="field">
          <span>用户名</span>
          <input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="字母、数字或中文，2–20 位"
            autoComplete="username"
            autoCapitalize="none"
            required
          />
        </label>

        {mode === 'register' && (
          <label className="field">
            <span>昵称（对方看到的名字）</span>
            <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="例如：阿澈" maxLength={16} />
          </label>
        )}

        <label className="field">
          <span>密码</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="至少 6 位"
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            required
          />
        </label>

        {error && <div className="form-error">{error}</div>}

        <button className="btn-primary" disabled={busy}>
          {busy ? '请稍候…' : mode === 'login' ? '进入书房' : '创建账号'}
        </button>
        <p className="auth-note">登录后创建书房，把邀请码发给对方，两个人就能共读同一本书。</p>
      </form>
    </div>
  );
}
