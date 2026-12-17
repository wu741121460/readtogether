import { useState } from 'react';
import { api } from '../api';
import type { User } from '../types';
import { IconPlus, IconUsers, IconBack } from '../ui';

export function GatePage({ user, onChanged, onLogout }: { user: User; onChanged: () => void; onLogout: () => void }) {
  const [tab, setTab] = useState<'create' | 'join'>('create');
  const [name, setName] = useState(`${user.displayName}的书房`);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      if (tab === 'create') await api('/api/rooms', { body: { name } });
      else await api('/api/rooms/join', { body: { code } });
      onChanged();
    } catch (err: any) {
      setError(err.message || '操作失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="gate-page">
      <div className="gate-top">
        <div className="eyebrow">你好，{user.displayName}</div>
        <h1 className="gate-title">先建一间两个人的书房</h1>
        <p className="gate-desc">书房是你们共读的空间：一起导入书、同步翻页、互相看见划线与想法。最多两人。</p>
      </div>

      <div className="auth-tabs gate-tabs">
        <button type="button" className={tab === 'create' ? 'on' : ''} onClick={() => { setTab('create'); setError(''); }}>
          创建书房
        </button>
        <button type="button" className={tab === 'join' ? 'on' : ''} onClick={() => { setTab('join'); setError(''); }}>
          输入邀请码加入
        </button>
      </div>

      <form className="gate-card" onSubmit={submit}>
        {tab === 'create' ? (
          <>
            <div className="gate-illus">
              <IconPlus size={26} />
            </div>
            <label className="field">
              <span>书房名称</span>
              <input value={name} onChange={(e) => setName(e.target.value)} maxLength={30} placeholder="例如：晚间书房" required />
            </label>
            <button className="btn-primary" disabled={busy}>{busy ? '创建中…' : '创建书房'}</button>
            <p className="gate-hint">创建后会得到一个 6 位邀请码，对方注册后输入即可加入。</p>
          </>
        ) : (
          <>
            <div className="gate-illus">
              <IconUsers size={26} />
            </div>
            <label className="field">
              <span>6 位邀请码</span>
              <input
                className="code-input"
                value={code}
                onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6))}
                placeholder="K7M2QX"
                autoCapitalize="characters"
                autoComplete="off"
                required
              />
            </label>
            <button className="btn-primary" disabled={busy}>{busy ? '加入中…' : '加入书房'}</button>
            <p className="gate-hint">邀请码在对方的「我的 → 书房管理」或书架顶部可以看到。</p>
          </>
        )}
        {error && <div className="form-error">{error}</div>}
      </form>

      <div className="gate-foot">
        <button className="link-btn" onClick={onLogout}>
          <IconBack size={14} /> 切换账号
        </button>
      </div>
    </div>
  );
}
