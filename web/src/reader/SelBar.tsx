import { useMemo, useState } from 'react';
import { HL_COLORS } from '../types';
import { IconCheck, IconClose, IconEdit, IconLock, IconShare, IconTag } from '../ui';

export interface SelSavePayload {
  type: 'highlight' | 'note';
  color: 'yellow' | 'green' | 'blue' | 'pink';
  note: string;
  tags: string[];
  visibility: 'shared' | 'private';
}

export function SelBar({
  text,
  existingTags,
  onCancel,
  onSave,
  busy,
}: {
  text: string;
  existingTags: string[];
  onCancel: () => void;
  onSave: (payload: SelSavePayload) => void;
  busy?: boolean;
}) {
  const [step, setStep] = useState<'actions' | 'compose'>('actions');
  const [color, setColor] = useState<'yellow' | 'green' | 'blue' | 'pink'>('yellow');
  const [note, setNote] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [visibility, setVisibility] = useState<'shared' | 'private'>('shared');

  const suggestions = useMemo(
    () => existingTags.filter((t) => !tags.includes(t)).slice(0, 8),
    [existingTags, tags],
  );

  const addTag = (raw: string) => {
    const t = raw.trim().replace(/^#/, '').slice(0, 12);
    if (!t) return;
    setTags((prev) => (prev.includes(t) || prev.length >= 6 ? prev : [...prev, t]));
    setTagInput('');
  };

  const removeTag = (t: string) => setTags((prev) => prev.filter((x) => x !== t));

  return (
    <div className="sel-bar" onMouseDown={(e) => e.stopPropagation()} onTouchStart={(e) => e.stopPropagation()}>
      <div className="sel-quote">“{text}”</div>

      {step === 'actions' ? (
        <>
          <div className="sel-row">
            <div className="sel-dots" role="group" aria-label="划线颜色">
              {HL_COLORS.map((c) => (
                <button
                  key={c.key}
                  className="sel-dot"
                  style={{ background: c.hex }}
                  title={`${c.label} · 直接划线`}
                  disabled={busy}
                  onClick={() => onSave({ type: 'highlight', color: c.key, note: '', tags, visibility })}
                />
              ))}
            </div>
            <span className="sel-sep" />
            <button className="sel-btn primary" onClick={() => setStep('compose')} disabled={busy}>
              <IconEdit size={15} /> 写想法
            </button>
            <button
              className={`sel-btn ${visibility === 'private' ? 'on' : ''}`}
              onClick={() => setVisibility(visibility === 'private' ? 'shared' : 'private')}
              title="切换为仅自己可见"
            >
              {visibility === 'private' ? <IconLock size={14} /> : <IconShare size={14} />}
              {visibility === 'private' ? '仅自己' : '两人可见'}
            </button>
            <button className="sel-btn ghost" onClick={onCancel} aria-label="取消">
              <IconClose size={16} />
            </button>
          </div>
        </>
      ) : (
        <div className="sel-compose">
          <textarea
            className="sel-textarea"
            placeholder="写下此刻的想法…"
            value={note}
            rows={3}
            autoFocus
            onChange={(e) => setNote(e.target.value)}
          />
          <div className="sel-tags">
            <IconTag size={14} />
            {tags.map((t) => (
              <button key={t} className="sel-tag" onClick={() => removeTag(t)}>
                #{t} <IconClose size={11} />
              </button>
            ))}
            <input
              className="sel-tag-input"
              value={tagInput}
              placeholder={tags.length ? '再加标签…' : '标签，回车确认'}
              maxLength={12}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
                  e.preventDefault();
                  addTag(tagInput);
                } else if (e.key === 'Backspace' && !tagInput && tags.length) {
                  removeTag(tags[tags.length - 1]);
                }
              }}
            />
          </div>
          {suggestions.length > 0 && (
            <div className="sel-suggest">
              {suggestions.map((t) => (
                <button key={t} className="sel-suggest-chip" onClick={() => addTag(t)}>
                  #{t}
                </button>
              ))}
            </div>
          )}
          <div className="sel-row sel-row-bottom">
            <div className="sel-dots">
              {HL_COLORS.map((c) => (
                <button
                  key={c.key}
                  className={`sel-dot ${color === c.key ? 'picked' : ''}`}
                  style={{ background: c.hex }}
                  onClick={() => setColor(c.key)}
                  title={c.label}
                />
              ))}
            </div>
            <button
              className={`sel-btn ${visibility === 'private' ? 'on' : ''}`}
              onClick={() => setVisibility(visibility === 'private' ? 'shared' : 'private')}
            >
              {visibility === 'private' ? <IconLock size={14} /> : <IconShare size={14} />}
              {visibility === 'private' ? '仅自己可见' : '两人可见'}
            </button>
            <button
              className="sel-btn save"
              disabled={busy || (!note.trim() && tags.length === 0)}
              onClick={() =>
                onSave({ type: note.trim() ? 'note' : 'highlight', color, note: note.trim(), tags, visibility })
              }
            >
              <IconCheck size={15} /> 保存
            </button>
            <button className="sel-btn ghost" onClick={onCancel} aria-label="取消">
              <IconClose size={16} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
