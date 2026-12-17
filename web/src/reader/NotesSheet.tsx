import { useMemo, useState } from 'react';
import type { Annotation } from '../types';
import { HL_FILL } from '../types';
import { Avatar, IconClose, IconDownload, IconEdit, IconLocate, IconLock, IconShare, IconTag, IconTrash, Sheet, formatTime } from '../ui';

const KIND_LABEL: Record<string, string> = { highlight: '划线', underline: '划线', note: '想法', bookmark: '书签' };

export function NotesSheet({
  myId,
  annotations,
  onClose,
  onLocate,
  onDelete,
  onPatch,
  exportHref,
}: {
  myId: string;
  annotations: Annotation[];
  onClose: () => void;
  onLocate: (a: Annotation) => void;
  onDelete: (a: Annotation) => void;
  onPatch: (a: Annotation, patch: { note?: string; tags?: string[]; visibility?: 'shared' | 'private' }) => void;
  exportHref: string;
}) {
  const [tab, setTab] = useState<'all' | 'highlight' | 'note' | 'bookmark'>('all');
  const [tagFilter, setTagFilter] = useState<string>('');
  const [editId, setEditId] = useState<string | null>(null);
  const [editNote, setEditNote] = useState('');
  const [editTags, setEditTags] = useState<string[]>([]);
  const [editTagInput, setEditTagInput] = useState('');

  const counts = useMemo(() => {
    const c = { all: annotations.length, highlight: 0, note: 0, bookmark: 0 };
    for (const a of annotations) {
      if (a.type === 'bookmark') c.bookmark++;
      else if (a.type === 'note' || (a.type === 'highlight' && a.note)) c.note++;
      else c.highlight++;
    }
    return c;
  }, [annotations]);

  const allTags = useMemo(() => {
    const set = new Map<string, number>();
    for (const a of annotations) for (const t of a.tags) set.set(t, (set.get(t) || 0) + 1);
    return [...set.entries()].sort((a, b) => b[1] - a[1]);
  }, [annotations]);

  const list = useMemo(() => {
    return annotations
      .filter((a) => {
        if (tab === 'highlight' && !(a.type === 'highlight' || a.type === 'underline') ) return false;
        if (tab === 'highlight' && a.note) return false;
        if (tab === 'note' && !(a.type === 'note' || (a.type === 'highlight' && a.note))) return false;
        if (tab === 'bookmark' && a.type !== 'bookmark') return false;
        if (tagFilter && !a.tags.includes(tagFilter)) return false;
        return true;
      })
      .sort((a, b) => a.createdAt - b.createdAt); // 按书中顺序（创建顺序）阅读更顺
  }, [annotations, tab, tagFilter]);

  const startEdit = (a: Annotation) => {
    setEditId(a.id);
    setEditNote(a.note);
    setEditTags(a.tags);
    setEditTagInput('');
  };
  const saveEdit = (a: Annotation) => {
    onPatch(a, { note: editNote.trim(), tags: editTags });
    setEditId(null);
  };

  const tabs: { key: typeof tab; label: string; n: number }[] = [
    { key: 'all', label: '全部', n: counts.all },
    { key: 'highlight', label: '划线', n: counts.highlight },
    { key: 'note', label: '想法', n: counts.note },
    { key: 'bookmark', label: '书签', n: counts.bookmark },
  ];

  return (
    <Sheet
      title={
        <>
          笔记与划线 <span className="sheet-count">{annotations.length}</span>
        </>
      }
      onClose={onClose}
      right={
        <a className="sheet-link" href={exportHref} title="导出全部笔记为 Markdown">
          <IconDownload size={15} /> 导出
        </a>
      }
    >
      <div className="sheet-tabs">
        {tabs.map((t) => (
          <button key={t.key} className={`chip ${tab === t.key ? 'active' : ''}`} onClick={() => setTab(t.key)}>
            {t.label}
            <i>{t.n}</i>
          </button>
        ))}
      </div>

      {allTags.length > 0 && (
        <div className="tag-filter">
          <button className={`tag-chip ${tagFilter === '' ? 'active' : ''}`} onClick={() => setTagFilter('')}>
            全部标签
          </button>
          {allTags.map(([t, n]) => (
            <button
              key={t}
              className={`tag-chip ${tagFilter === t ? 'active' : ''}`}
              onClick={() => setTagFilter(tagFilter === t ? '' : t)}
            >
              #{t} <i>{n}</i>
            </button>
          ))}
        </div>
      )}

      <div className="sheet-body">
        {list.length === 0 && (
          <div className="notes-empty">
            <div className="notes-empty-mark">“</div>
            <p>
              {tab === 'bookmark'
                ? '还没有书签。阅读时点底部的书签按钮，就能把当前位置收进这里。'
                : tab === 'note'
                  ? '还没有想法。选中文字后点「写想法」，两人都能看到，也可以只给自己看。'
                  : '还没有划线。在正文中选中句子，点一个颜色即可划线。'}
            </p>
          </div>
        )}

        {list.map((a) => {
          const mine = a.userId === myId;
          const editing = editId === a.id;
          return (
            <article key={a.id} className={`note-card ${mine ? 'mine' : 'theirs'}`}>
              <div className="note-meta">
                <Avatar name={a.ownerName || '读'} variant={mine ? 'me' : 'partner'} size={20} />
                <span className="note-name">{mine ? '我' : a.ownerName}</span>
                <span className="note-kind">{KIND_LABEL[a.type] || '标注'}</span>
                <span className="note-time">{formatTime(a.createdAt)}</span>
                {a.visibility === 'private' && (
                  <span className="private-pill">
                    <IconLock size={10} /> 仅自己
                  </span>
                )}
              </div>

              {a.type === 'bookmark' && !a.text && (
                <div className="note-bookmark-line">
                  <span className="bookmark-ribbon" style={{ background: HL_FILL[a.color] || HL_FILL.yellow }} />
                  书签{a.page ? ` · 第 ${a.page} 页` : ''}
                </div>
              )}

              {a.text && (
                <blockquote className="note-quote" style={{ borderLeftColor: HL_FILL[a.color] || HL_FILL.yellow }}>
                  {a.text}
                </blockquote>
              )}

              {editing ? (
                <div className="note-edit">
                  <textarea
                    className="note-edit-area"
                    rows={3}
                    value={editNote}
                    placeholder="写点想法…"
                    onChange={(e) => setEditNote(e.target.value)}
                  />
                  <div className="note-edit-tags">
                    {editTags.map((t) => (
                      <button key={t} className="edit-tag" onClick={() => setEditTags(editTags.filter((x) => x !== t))}>
                        #{t} <IconClose size={10} />
                      </button>
                    ))}
                    <input
                      value={editTagInput}
                      placeholder="+ 标签"
                      maxLength={12}
                      onChange={(e) => setEditTagInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
                          e.preventDefault();
                          const t = editTagInput.trim().replace(/^#/, '').slice(0, 12);
                          if (t && !editTags.includes(t)) setEditTags([...editTags, t]);
                          setEditTagInput('');
                        }
                      }}
                    />
                  </div>
                  <div className="note-edit-btns">
                    <button className="mini-btn" onClick={() => setEditId(null)}>取消</button>
                    <button className="mini-btn primary" onClick={() => saveEdit(a)}>保存</button>
                  </div>
                </div>
              ) : (
                <>
                  {a.note && <p className="note-text">{a.note}</p>}
                  {a.tags.length > 0 && (
                    <div className="note-tags">
                      {a.tags.map((t) => (
                        <button key={t} className="tag" onClick={() => setTagFilter(t)}>
                          #{t}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="note-actions">
                    <button className="note-action" onClick={() => onLocate(a)} disabled={a.type === 'bookmark' && !a.cfi && a.page == null}>
                      <IconLocate size={13} /> 定位
                    </button>
                    <button className="note-action" onClick={() => startEdit(a)}>
                      <IconEdit size={13} /> 编辑
                    </button>
                    {mine && (
                      <>
                        <button
                          className="note-action"
                          onClick={() => onPatch(a, { visibility: a.visibility === 'private' ? 'shared' : 'private' })}
                        >
                          {a.visibility === 'private' ? <IconShare size={13} /> : <IconLock size={13} />}
                          {a.visibility === 'private' ? '设为两人可见' : '设为仅自己'}
                        </button>
                        <button className="note-action danger" onClick={() => onDelete(a)}>
                          <IconTrash size={13} /> 删除
                        </button>
                      </>
                    )}
                    {!mine && <span className="note-from">来自对方 · 共享可见</span>}
                  </div>
                </>
              )}
            </article>
          );
        })}

        {list.length > 0 && (
          <p className="notes-foot">
            <IconTag size={12} /> 点击标签可筛选；共享的笔记对方实时可见，私密笔记仅自己可见。
          </p>
        )}
      </div>
    </Sheet>
  );
}
