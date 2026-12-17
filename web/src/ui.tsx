import React, { useEffect } from 'react';

type IconProps = { size?: number; className?: string };
const S = ({ size = 22, className, children }: IconProps & { children: React.ReactNode }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.7"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    {children}
  </svg>
);

export const IconBack = (p: IconProps) => (
  <S {...p}>
    <path d="M15 5l-7 7 7 7" />
  </S>
);
export const IconToc = (p: IconProps) => (
  <S {...p}>
    <path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" />
  </S>
);
export const IconNote = (p: IconProps) => (
  <S {...p}>
    <path d="M5 4h14a1 1 0 011 1v11a1 1 0 01-1 1h-7l-4 4v-4H5a1 1 0 01-1-1V5a1 1 0 011-1z" />
    <path d="M8 9h8M8 13h5" />
  </S>
);
export const IconBookmark = (p: IconProps) => (
  <S {...p}>
    <path d="M6 4h12v17l-6-4-6 4V4z" />
  </S>
);
export const IconAa = (p: IconProps) => (
  <S {...p}>
    <path d="M3 19l4.5-13L12 19M4.6 14.5h5.8M15 19l2.6-7.5L20.2 19M15.9 16.5h3.4" />
  </S>
);
export const IconCopy = (p: IconProps) => (
  <S {...p}>
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15V6a2 2 0 012-2h9" />
  </S>
);
export const IconPlus = (p: IconProps) => (
  <S {...p}>
    <path d="M12 5v14M5 12h14" />
  </S>
);
export const IconLock = (p: IconProps) => (
  <S {...p}>
    <rect x="5" y="11" width="14" height="9" rx="2" />
    <path d="M8 11V8a4 4 0 018 0v3" />
  </S>
);
export const IconShare = (p: IconProps) => (
  <S {...p}>
    <circle cx="6" cy="12" r="2.5" />
    <circle cx="17" cy="6" r="2.5" />
    <circle cx="17" cy="18" r="2.5" />
    <path d="M8.3 10.8l6.4-3.6M8.3 13.2l6.4 3.6" />
  </S>
);
export const IconTrash = (p: IconProps) => (
  <S {...p}>
    <path d="M4 7h16M9 7V5h6v2M6.5 7l1 12h9l1-12M10 11v5M14 11v5" />
  </S>
);
export const IconLocate = (p: IconProps) => (
  <S {...p}>
    <circle cx="12" cy="12" r="3" />
    <path d="M12 3v3M12 18v3M3 12h3M18 12h3" />
  </S>
);
export const IconClose = (p: IconProps) => (
  <S {...p}>
    <path d="M6 6l12 12M18 6L6 18" />
  </S>
);
export const IconCheck = (p: IconProps) => (
  <S {...p}>
    <path d="M5 12.5l4.5 4.5L19 7" />
  </S>
);
export const IconDownload = (p: IconProps) => (
  <S {...p}>
    <path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19h14" />
  </S>
);
export const IconTag = (p: IconProps) => (
  <S {...p}>
    <path d="M3 12V4h8l9.5 9.5-8 8L3 12z" />
    <circle cx="7.5" cy="8.5" r="1.3" />
  </S>
);
export const IconEdit = (p: IconProps) => (
  <S {...p}>
    <path d="M4 20h4l11-11-4-4L4 16v4zM12.5 6.5l4 4" />
  </S>
);
export const IconUpload = (p: IconProps) => (
  <S {...p}>
    <path d="M12 16V5M7.5 9.5L12 5l4.5 4.5M5 19h14" />
  </S>
);
export const IconUsers = (p: IconProps) => (
  <S {...p}>
    <circle cx="9" cy="8" r="3.2" />
    <path d="M3 19c0-3.2 2.7-5.2 6-5.2s6 2 6 5.2" />
    <path d="M16 5.5a3 3 0 010 5.6M17.5 14.2c2 .7 3.5 2.3 3.5 4.8" />
  </S>
);
export const IconShelf = (p: IconProps) => (
  <S {...p}>
    <path d="M4 5v15M9.5 5v15M15 5l4.5 14.5M7 5h5M3 20h18" />
  </S>
);
export const IconSpark = (p: IconProps) => (
  <S {...p}>
    <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z" />
    <path d="M18.5 15.5l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7.7-2z" />
  </S>
);
export const IconGamepad = (p: IconProps) => (
  <S {...p}>
    <rect x="2.5" y="7" width="19" height="10" rx="4.5" />
    <path d="M7.5 10.2v3.6M5.7 12h3.6" />
    <circle cx="15.6" cy="11" r=".7" fill="currentColor" stroke="none" />
    <circle cx="17.8" cy="13" r=".7" fill="currentColor" stroke="none" />
  </S>
);
export const IconWatch = (p: IconProps) => (
  <S {...p}>
    <rect x="3" y="5" width="18" height="12.5" rx="2.5" />
    <path d="M10 8.8l4 2.45-4 2.45V8.8zM8 20.5h8" />
  </S>
);
export const IconUser = (p: IconProps) => (
  <S {...p}>
    <circle cx="12" cy="8" r="3.6" />
    <path d="M4.5 20c.6-3.8 3.6-6 7.5-6s6.9 2.2 7.5 6" />
  </S>
);
export const IconKey = (p: IconProps) => (
  <S {...p}>
    <circle cx="8" cy="15" r="3.5" />
    <path d="M10.5 12.5L19 4M15.5 7.5l2.5 2.5M18 5l2 2" />
  </S>
);
export const IconLogout = (p: IconProps) => (
  <S {...p}>
    <path d="M10 4H6a2 2 0 00-2 2v12a2 2 0 002 2h4M14.5 8l4 4-4 4M18.5 12H9" />
  </S>
);
export const IconMore = (p: IconProps) => (
  <S {...p}>
    <circle cx="5.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
    <circle cx="18.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
  </S>
);

/* ------------------------------ 确认弹窗 ------------------------------ */

export function ConfirmDialog({
  title,
  desc,
  confirmText = '确认',
  cancelText = '取消',
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  desc?: React.ReactNode;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onCancel]);
  return (
    <div className="confirm-mask" onMouseDown={(e) => e.target === e.currentTarget && !busy && onCancel()}>
      <div className="confirm-card" role="alertdialog" aria-modal="true" aria-label={title}>
        <div className="confirm-title">{title}</div>
        {desc ? <div className="confirm-desc">{desc}</div> : null}
        <div className="confirm-actions">
          <button type="button" className="confirm-btn ghost" onClick={onCancel} disabled={busy}>
            {cancelText}
          </button>
          <button type="button" className={`confirm-btn ${danger ? 'danger' : 'primary'}`} onClick={onConfirm} disabled={busy}>
            {busy ? '处理中…' : confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------ 底部弹层 ------------------------------ */

export function Sheet({
  title,
  onClose,
  children,
  right,
}: {
  title: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  right?: React.ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="sheet-mask" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="sheet" role="dialog" aria-modal="true">
        <div className="sheet-grab" />
        <div className="sheet-head">
          <div className="sheet-title">{title}</div>
          {right}
          <button className="icon-btn ink" onClick={onClose} aria-label="关闭">
            <IconClose size={18} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** 可选头像配色（key 与服务端 auth.js 的 AVATAR_TONES 保持一致） */
export const AVATAR_TONES: { key: string; label: string; a: string; b: string }[] = [
  { key: 'terra', label: '陶土', a: '#c2603a', b: '#9a4322' },
  { key: 'amber', label: '琥珀', a: '#d0923f', b: '#a56a22' },
  { key: 'olive', label: '橄榄', a: '#7f9150', b: '#5b6d34' },
  { key: 'teal', label: '青瓷', a: '#3a9a90', b: '#26726b' },
  { key: 'sky', label: '天青', a: '#5a8fb8', b: '#3a6c94' },
  { key: 'indigo', label: '靛蓝', a: '#5c6bb0', b: '#3f4d8c' },
  { key: 'rose', label: '胭脂', a: '#c0687c', b: '#96485c' },
  { key: 'slate', label: '墨灰', a: '#6f7785', b: '#4f5764' },
];

export function Avatar({
  name,
  variant,
  tone,
  size = 32,
}: {
  name: string;
  variant: 'me' | 'partner';
  tone?: string;
  size?: number;
}) {
  const t = AVATAR_TONES.find((x) => x.key === tone);
  return (
    <span
      className={`avatar ${t ? 'avatar-toned' : `avatar-${variant}`}`}
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.42),
        ...(t ? { background: `linear-gradient(140deg, ${t.a}, ${t.b})` } : null),
      }}
    >
      {Array.from(name.trim())[0] || '读'}
    </span>
  );
}

/** 复制文本到剪贴板（不支持 Clipboard API 时退回 execCommand） */
export function copyText(text: string) {
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch {}
    document.body.removeChild(ta);
  };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).catch(fallback);
  else fallback();
}

export function formatTime(ts: number) {
  const d = new Date(ts);
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  const sameDay = new Date().toDateString() === d.toDateString();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (sameDay) return `今天 ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

/** 由书名生成稳定的封面配色 */
const COVER_PALETTES = [
  ['#2f3e37', '#4d6457', '#e9dcc3'],
  ['#7a2e22', '#a8492f', '#f6e3c8'],
  ['#22344f', '#3a5478', '#f1e6cf'],
  ['#4a3a5c', '#6c5687', '#f3e7d3'],
  ['#5b4a2a', '#86703e', '#f7ecd4'],
  ['#1f4a4a', '#2f7070', '#f0e8d4'],
  ['#8a4b2e', '#b86a3e', '#fbf0dc'],
  ['#3d4a2a', '#5d7141', '#f2edd6'],
];

export function coverPalette(seed: string) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return COVER_PALETTES[h % COVER_PALETTES.length];
}
