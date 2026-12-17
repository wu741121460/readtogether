import { Sheet } from '../ui';

export interface TocItem {
  href: string;
  label: string;
  depth: number;
  anchor?: string;
}

export function TocSheet({
  items,
  currentHref,
  onSelect,
  onClose,
}: {
  items: TocItem[];
  currentHref: string;
  onSelect: (item: TocItem) => void;
  onClose: () => void;
}) {
  const normalized = (h: string) => (h || '').split('#')[0].replace(/^\.?\//, '');
  const cur = normalized(currentHref);
  const list = items.length
    ? items
    : [{ href: '', label: '本书没有可识别的目录', depth: 0 }];

  return (
    <Sheet title={<>目录 <span className="sheet-count">{items.length} 章</span></>} onClose={onClose}>
      <div className="sheet-body toc-body">
        {list.map((item, i) => {
          const active = Boolean(item.href) && normalized(item.href) === cur;
          return (
            <button
              key={`${item.href}-${i}`}
              className={`toc-item ${active ? 'active' : ''}`}
              style={{ paddingLeft: 20 + Math.min(item.depth, 2) * 16 }}
              disabled={!item.href}
              onClick={() => item.href && onSelect(item)}
            >
              <span className="toc-label">{item.label || '未命名章节'}</span>
              {active && <span className="toc-now">正在读</span>}
            </button>
          );
        })}
      </div>
    </Sheet>
  );
}
