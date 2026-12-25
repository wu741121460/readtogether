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
    api<{ user: User }>('/api/me')
      .then((res) => {
        if (!alive) return;
        setMe(res.user);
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
  };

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
          onLogout={onLogout}
          onNoRoom={() => setHasRoom(false)}
          onRefreshRoom={checkRoom}
        />
      )}
      {hasRoom && !bookId && watchOpen && <WatchPage user={me} onBack={closeWatch} />}
    </div>
  );
}
