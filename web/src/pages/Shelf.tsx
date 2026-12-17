import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { getSocket } from '../socket';
import type { Book, Room, User } from '../types';
import { Cover } from '../Cover';
import {
  Avatar,
  ConfirmDialog,
  IconCheck,
  IconCopy,
  IconPlus,
  IconTrash,
  IconUpload,
  copyText,
  formatTime,
} from '../ui';

const pct = (n: number | null | undefined) => Math.round((n || 0) * 100);

export function ShelfPage({
  user,
  onOpenBook,
  onNoRoom,
}: {
  user: User;
  onOpenBook: (bookId: string) => void;
  onNoRoom: () => void;
}) {
  const [room, setRoom] = useState<Room | null>(null);
  const [books, setBooks] = useState<Book[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState('');
  const [toast, setToast] = useState('');
  const [copied, setCopied] = useState(false);
  const [managing, setManaging] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Book | null>(null);
  const [deleting, setDeleting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const toastTimer = useRef<number | undefined>(undefined);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 2600);
  }, []);

  const load = useCallback(async () => {
    try {
      const data = await api<{ room: Room | null; books: Book[] }>('/api/rooms/current');
      if (!data.room) {
        onNoRoom();
        return;
      }
      setRoom(data.room);
      setBooks(data.books);
    } catch (err: any) {
      if (err.status === 401) onNoRoom();
    } finally {
      setLoading(false);
    }
  }, [onNoRoom]);

  useEffect(() => {
    void load();
    const s = getSocket();
    const join = () => s.emit('room:join');
    if (s.connected) join();
    s.on('connect', join);
    const onChange = () => void load();
    s.on('library:changed', onChange);
    s.on('annotations:refresh', onChange);
    s.on('room:changed', onChange);
    return () => {
      s.off('connect', join);
      s.off('library:changed', onChange);
      s.off('annotations:refresh', onChange);
      s.off('room:changed', onChange);
    };
  }, [load]);

  const partner = useMemo(() => room?.members.find((m) => m.id !== user.id) || null, [room, user.id]);

  // 对方最近在读的书
  const partnerNow = useMemo(() => {
    if (!partner) return null;
    let best: { book: Book; pct: number; at: number } | null = null;
    for (const b of books) {
      const p = b.progress.find((x) => x.userId === partner.id);
      if (p && p.updatedAt && (p.percent || 0) > 0) {
        if (!best || p.updatedAt > best.at) best = { book: b, pct: pct(p.percent), at: p.updatedAt };
      }
    }
    return best;
  }, [books, partner]);

  // 最近有人翻动或打开过的那本书（进度更新 / 最近打开 / 标记读完 取最新）
  const continueBook = useMemo(() => {
    const touched = books
      .map((b) => ({
        b,
        at: Math.max(
          b.progress.reduce((latest, p) => Math.max(latest, p.updatedAt || 0, p.openedAt || 0), b.createdAt),
          b.myOpenedAt || 0,
          b.myFinishedAt || 0,
        ),
      }))
      .sort((x, y) => y.at - x.at);
    return touched[0]?.b || null;
  }, [books]);

  /**
   * 书架排序：我最近打开/阅读过的书排在前面（最近一次翻页或打开的时间倒序），
   * 没碰过的书排在后面按导入时间倒序（导入得越新越靠前）。
   */
  const sortedBooks = useMemo(() => {
    const mineAt = (b: Book) => Math.max(b.myOpenedAt || 0, b.myUpdatedAt || 0, b.myFinishedAt || 0);
    return [...books].sort((a, b) => {
      const ta = mineAt(a);
      const tb = mineAt(b);
      if (ta !== tb) return tb - ta;
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
  }, [books]);

  const onPickFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 80 * 1024 * 1024) {
      showToast('文件超过 80 MB，暂不支持');
      return;
    }
    setUploading(file.name);
    try {
      const fd = new FormData();
      fd.append('file', file, file.name);
      const res = await api<{ book: Book }>('/api/books', { formData: fd });
      await load();
      showToast(`《${res.book.title}》已加入书架`);
    } catch (err: any) {
      showToast(err.message || '导入失败');
    } finally {
      setUploading('');
    }
  };

  const copyInvite = () => {
    if (!room) return;
    copyText(room.inviteCode);
    setCopied(true);
    showToast(`邀请码 ${room.inviteCode} 已复制，发给对方即可`);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const confirmDelete = async () => {
    if (!pendingDelete || deleting) return;
    const target = pendingDelete;
    setDeleting(true);
    try {
      await api(`/api/books/${target.id}`, { method: 'DELETE' });
      setPendingDelete(null);
      await load();
      showToast(`《${target.title}》已从书房移出`);
    } catch (err: any) {
      setPendingDelete(null);
      showToast(err.message || '移出失败');
    } finally {
      setDeleting(false);
    }
  };

  if (loading) {
    return (
      <div className="shelf-page">
        <div className="skeleton-header" />
        <div className="skeleton-card" />
        <div className="skeleton-grid">
          <i /><i /><i />
        </div>
      </div>
    );
  }
  if (!room) return null;

  const continuePct = continueBook ? pct(continueBook.myPercent) : 0;
  const continuePartner = continueBook?.progress.find((p) => p.userId !== user.id && (p.percent || 0) > 0);
  const solo = !partner;

  return (
    <div className="shelf-page">
      <header className="shelf-header">
        <div className="shelf-head-left">
          <div className="eyebrow">两个人的书房</div>
          <h1 className="room-name">{room.name}</h1>
        </div>
        <button className={`invite-chip ${solo ? 'solo' : ''}`} onClick={copyInvite} aria-label="复制邀请码">
          <span className="invite-label">{copied ? '已复制' : solo ? '邀请对方' : '邀请码'}</span>
          <span className="invite-code">{room.inviteCode}</span>
          <IconCopy size={14} />
        </button>
      </header>

      <section className="partner-card">
        <div className="partner-pair">
          <Avatar name={user.displayName} variant="me" tone={user.avatarColor} size={40} />
          <span className="pair-dots">
            <i /><i /><i />
          </span>
          {partner ? (
            <Avatar name={partner.displayName} variant="partner" tone={partner.avatarColor} size={40} />
          ) : (
            <span className="avatar avatar-empty" style={{ width: 40, height: 40 }}>
              +
            </span>
          )}
        </div>
        <div className="partner-text">
          <div className="partner-title">{partner ? `和 ${partner.displayName} 一起在读` : '等待对方加入'}</div>
          <div className="partner-sub">
            {partner ? (
              partnerNow ? (
                <>
                  对方正在读《{partnerNow.book.title}》· {partnerNow.pct}%
                </>
              ) : (
                '对方已加入，还没开始翻书'
              )
            ) : (
              <>
                把邀请码 <b>{room.inviteCode}</b> 发给对方，对方在「我的 → 书房管理」输入即可
              </>
            )}
          </div>
        </div>
        <span className={`live-dot ${partner ? 'on' : ''}`} title={partner ? '书房已连接' : '等待加入'} />
      </section>

      {continueBook && (
        <section className="continue-card" onClick={() => onOpenBook(continueBook.id)} role="button">
          <div className="continue-cover">
            <Cover title={continueBook.title} author={continueBook.author} coverUrl={continueBook.coverUrl} format={continueBook.format} />
            {continueBook.myFinishedAt ? <span className="finished-stamp on-dark">已读完</span> : null}
          </div>
          <div className="continue-main">
            <div className="continue-eyebrow">
              {continueBook.myFinishedAt ? '已读完 · 可再翻翻' : continuePct > 0 ? '继续阅读' : '从这本开始'}
            </div>
            <div className="continue-title">{continueBook.title}</div>
            <div className="continue-author">{continueBook.author || '未署名'}</div>
            <div className="continue-progress">
              <div className="continue-bar">
                <i style={{ width: `${continueBook.myFinishedAt ? 100 : continuePct}%` }} />
                {continuePartner && continuePartner.percent != null && (
                  <b
                    className="continue-partner-dot"
                    style={{ left: `${pct(continuePartner.percent)}%` }}
                    title={`${continuePartner.displayName} 读到 ${pct(continuePartner.percent)}%`}
                  />
                )}
              </div>
              <span className="continue-pct">{continueBook.myFinishedAt ? '100%' : `${continuePct}%`}</span>
            </div>
            <div className="continue-foot">
              <span className="continue-btn">接着读 <IconUpload size={14} className="rot90" /></span>
              {continuePartner && continuePartner.percent != null && (
                <span className="continue-partner-text">{continuePartner.displayName} 读到 {pct(continuePartner.percent)}%</span>
              )}
            </div>
          </div>
        </section>
      )}

      <section className="shelf-section">
        <div className="section-head">
          <h2>书架</h2>
          <span className="count">{books.length} 本</span>
          <div className="section-head-right">
            {books.length > 0 && (
              <button type="button" className={`manage-btn ${managing ? 'on' : ''}`} onClick={() => setManaging((v) => !v)}>
                {managing ? '完成' : '管理'}
              </button>
            )}
            <label className={`upload-btn ${uploading ? 'disabled' : ''}`}>
              <IconPlus size={15} /> 导入书籍
              <input ref={fileRef} type="file" accept=".epub,.txt,.pdf" hidden onChange={onPickFile} disabled={!!uploading} />
            </label>
          </div>
        </div>

        {managing && <p className="manage-tip">点封面右上角的删除按钮，可以把书从两个人的书架上一起移出。</p>}

        <div className="book-grid">
          {sortedBooks.map((b) => {
            const p = pct(b.myPercent);
            const finished = Boolean(b.myFinishedAt);
            const shownP = finished ? 100 : p;
            return (
              <div
                key={b.id}
                className={`book-tile ${finished ? 'is-finished' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (!managing) onOpenBook(b.id);
                }}
                onKeyDown={(e) => {
                  if ((e.key === 'Enter' || e.key === ' ') && !managing) {
                    e.preventDefault();
                    onOpenBook(b.id);
                  }
                }}
              >
                <div className="tile-cover">
                  <Cover title={b.title} author={b.author} coverUrl={b.coverUrl} format={b.sourceFormat === 'txt' ? 'txt' : b.format} />
                  {finished && <span className="finished-stamp">已读完</span>}
                  {managing && (
                    <button
                      type="button"
                      className="tile-remove"
                      aria-label={`移出《${b.title}》`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setPendingDelete(b);
                      }}
                    >
                      <IconTrash size={14} />
                    </button>
                  )}
                </div>
                <div className="tile-title">{b.title}</div>
                <div className={`tile-sub ${finished ? 'is-finished' : ''}`}>
                  {finished ? '已读完' : p > 0 ? `已读 ${p}%` : b.author || '未开始'}
                </div>
                <div className="tile-bar">
                  <i style={{ width: `${shownP}%` }} />
                </div>
              </div>
            );
          })}

          <button className="upload-tile" onClick={() => fileRef.current?.click()} disabled={!!uploading}>
            <span className="upload-plus">
              <IconPlus size={22} />
            </span>
            <span className="upload-text">{uploading ? '导入中…' : '导入书籍'}</span>
            <span className="upload-sub">{uploading ? uploading.slice(0, 14) : 'EPUB / TXT / PDF'}</span>
          </button>
        </div>

        {books.length === 0 && !uploading && (
          <p className="empty-note">书架还是空的。点「导入书籍」放进来一本 EPUB、TXT 或 PDF，对方会立刻在书架看到。</p>
        )}
      </section>

      {pendingDelete && (
        <ConfirmDialog
          title={`移出《${pendingDelete.title}》？`}
          desc="这本书会从你们两个人的书架上一起消失，相关的进度、划线与想法也会被删除，无法恢复。"
          confirmText="移出书架"
          danger
          busy={deleting}
          onConfirm={confirmDelete}
          onCancel={() => !deleting && setPendingDelete(null)}
        />
      )}

      {toast && <div className="toast toast-home">{toast}</div>}
      {partnerNow && partnerNow.at && (
        <span className="sr-only">{formatTime(partnerNow.at)}</span>
      )}
    </div>
  );
}
