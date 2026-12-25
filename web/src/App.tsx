import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { dropSocket } from './socket';
import type { User } from './types';
import { AuthPage } from './pages/Auth';
import { GatePage } from './pages/Gate';
import { HomePage } from './pages/Home';
import { WatchPage } from './pages/Watch';
import { Reader } from './reader/Reader';

function parseHash(): string | null {
  const m = window.location.hash.match(/^#\/book\/([\w-]+)/);
  return m ? m[1] : null;
}

function parseWatchHash(): boolean {
  return /^#\/watch(\/|$|\?)/.test(window.location.hash);
}

export default function App() {
  const [me, setMe] = useState<User | null | undefined>(undefined);
  const [authNotice, setAuthNotice] = useState('');
  const [hasRoom, setHasRoom] = useState<boolean | null>(null);
  const [bookId, setBookId] = useState<string | null>(parseHash());
  const [watchOpen, setWatchOpen] = useState<boolean>(parseWatchHash());
  // 后台功能开关（/api/me 返回 features）；关闭时隐藏一起看入口并忽略 #/watch
  const [watchEnabled, setWatchEnabled] = useState(true);

  useEffect(() => {
    const onHash = () => {
      setBookId(parseHash());
      setWatchOpen(parseWatchHash());
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const checkRoom = useCallback(async () => {
    try {
      const data = await api<{ room: unknown | null }>('/api/rooms/current');
      setHasRoom(Boolean(data.room));
    } catch {
      setHasRoom(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    api<{ user: User; features?: { watch?: boolean } }>('/api/me')
      .then((res) => {
        if (!alive) return;
        setMe(res.user);
        setWatchEnabled(res.features?.watch !== false);
        return checkRoom();
      })
      .catch((err: any) => {
        if (!alive) return;
        setMe(null);
        // 区分「没登录过」与「上次登录已过期」，过期的顺手在登录页给出提示
        if (err?.code === 'SESSION_EXPIRED') setAuthNotice(err.message || '登录状态已过期，请重新登录');
      });
    return () => {
      alive = false;
    };
  }, [checkRoom]);

  const onAuthed = (user: User) => {
    setAuthNotice('');
    setMe(user);
    setHasRoom(null);
    checkRoom();
    // 登录响应只带 user，补拉一次 features（失败保持默认开放，不影响登录）
    api<{ user: User; features?: { watch?: boolean } }>('/api/me')
      .then((res) => setWatchEnabled(res.features?.watch !== false))
      .catch(() => {});
  };

  useEffect(() => {
    if (watchOpen && !watchEnabled && window.location.hash) {
      window.location.hash = '#/';
    }
  }, [watchOpen, watchEnabled]);

  const onLogout = async () => {
    try { await api('/api/auth/logout', { body: {} }); } catch {}
    dropSocket();
    setAuthNotice('');
    setMe(null);
    setHasRoom(null);
    if (window.location.hash) window.location.hash = '';
  };

  const openBook = (id: string) => {
    window.location.hash = `#/book/${id}`;
  };
  const closeBook = () => {
    window.location.hash = '#/';
    // 回到书架时刷新进度
    setBookId(null);
  };
  const openWatch = () => {
    window.location.hash = '#/watch';
  };
  const closeWatch = () => {
    window.location.hash = '#/';
  };

  if (me === undefined) {
    return (
      <div className="app-shell boot">
        <div className="boot-mark">读</div>
        <div className="boot-text">共读</div>
      </div>
    );
  }

  if (!me) return <div className="app-shell"><AuthPage onDone={onAuthed} notice={authNotice} /></div>;

  if (hasRoom === null) {
    return (
      <div className="app-shell boot">
        <div className="boot-mark">读</div>
        <div className="boot-text">正在进入书房…</div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      {!hasRoom && <GatePage user={me} onChanged={checkRoom} onLogout={onLogout} />}
      {hasRoom && bookId && (
        <Reader key={bookId} bookId={bookId} me={me} onClose={closeBook} />
      )}
      {hasRoom && !bookId && (
        <HomePage
          user={me}
          onUserChange={setMe}
          onOpenBook={openBook}
          onOpenWatch={openWatch}
          watchEnabled={watchEnabled}
          onLogout={onLogout}
          onNoRoom={() => setHasRoom(false)}
          onRefreshRoom={checkRoom}
        />
      )}
      {hasRoom && !bookId && watchOpen && watchEnabled && <WatchPage user={me} onBack={closeWatch} />}
    </div>
  );
}
