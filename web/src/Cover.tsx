import { coverPalette } from './ui';

const CJK = /[\u3400-\u9fff]/;

export function Cover({
  title,
  author,
  coverUrl,
  format,
  className = '',
}: {
  title: string;
  author?: string;
  coverUrl?: string | null;
  format?: string;
  className?: string;
}) {
  const [c1, c2, ink] = coverPalette(title || 'book');
  const formatLabel = format === 'pdf' ? 'PDF' : format === 'txt' ? 'TXT' : 'EPUB';
  const cleanTitle = (title || '').trim();
  const isCJK = CJK.test(cleanTitle);
  const chars = Array.from(cleanTitle);
  // 封面只放得下约两列竖排文字，过长的书名做省略
  const displayTitle = isCJK ? (chars.length > 16 ? chars.slice(0, 15).join('') + '…' : cleanTitle) : cleanTitle;
  const titleLen = isCJK ? chars.length : 0;
  // 用容器查询单位按书名长度自适应字号：保证整行竖排标题完整落在 max-height(64%) 内，不截字
  const fitSize = `min(16px, calc(64cqh / ${(Math.max(titleLen, 1) * 1.25).toFixed(2)}))`;

  return (
    <div className={`cover ${className}`} style={{ background: `linear-gradient(155deg, ${c1} 0%, ${c2} 100%)`, color: ink }}>
      {coverUrl ? (
        <img className="cover-img" src={coverUrl} alt="" draggable={false} />
      ) : (
        <>
          <span className="cover-rule" />
          {isCJK ? (
            <span className="cover-title" style={{ fontSize: fitSize }}>
              {displayTitle}
            </span>
          ) : (
            <span className="cover-title cover-title-latin">{displayTitle}</span>
          )}
          {author ? <span className={`cover-author ${isCJK ? '' : 'cover-author-latin'}`}>{author}</span> : null}
          <span className="cover-seal">共读</span>
        </>
      )}
      <span className="cover-shine" />
      {format ? <span className="cover-format">{formatLabel}</span> : null}
    </div>
  );
}
