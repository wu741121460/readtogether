import type { ReaderSettings, ThemeKey } from '../types';
import { IconCheck, Sheet } from '../ui';

const THEMES: { key: ThemeKey; name: string; bg: string; ink: string }[] = [
  { key: 'paper', name: '纸白', bg: '#fbf8f0', ink: '#2b2622' },
  { key: 'sepia', name: '米黄', bg: '#f1e3c9', ink: '#3b2f22' },
  { key: 'green', name: '护眼', bg: '#dfead9', ink: '#22352a' },
  { key: 'dark', name: '夜间', bg: '#15171b', ink: '#c8c2b6' },
];

export function SettingsSheet({
  settings,
  onChange,
  onClose,
  finished = false,
  finishBusy = false,
  onToggleFinished,
}: {
  settings: ReaderSettings;
  onChange: (patch: Partial<ReaderSettings>) => void;
  onClose: () => void;
  finished?: boolean;
  finishBusy?: boolean;
  onToggleFinished?: () => void;
}) {
  return (
    <Sheet title="阅读设置" onClose={onClose}>
      <div className="sheet-body">
        <div className="setting-block">
          <div className="setting-label">背景主题</div>
          <div className="theme-swatches">
            {THEMES.map((t) => (
              <button
                key={t.key}
                className={`swatch ${settings.theme === t.key ? 'active' : ''}`}
                style={{ background: t.bg, color: t.ink }}
                onClick={() => onChange({ theme: t.key })}
              >
                <span className="swatch-aa">Aa</span>
                <span className="swatch-name">{t.name}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="setting-row">
          <span className="setting-name">字号</span>
          <div className="setting-control">
            <button className="step-btn" onClick={() => onChange({ fontSize: Math.max(15, settings.fontSize - 1) })} aria-label="减小字号">A−</button>
            <span className="setting-value">{settings.fontSize}</span>
            <button className="step-btn big" onClick={() => onChange({ fontSize: Math.min(28, settings.fontSize + 1) })} aria-label="增大字号">A+</button>
          </div>
        </div>

        <div className="setting-row">
          <span className="setting-name">行距</span>
          <input
            className="slider"
            type="range"
            min={1.5}
            max={2.2}
            step={0.1}
            value={settings.lineHeight}
            onChange={(e) => onChange({ lineHeight: Number(e.target.value) })}
          />
          <span className="setting-value">{settings.lineHeight.toFixed(1)}</span>
        </div>

        <div className="setting-row">
          <span className="setting-name">字体</span>
          <div className="seg">
            <button className={settings.font === 'serif' ? 'active' : ''} onClick={() => onChange({ font: 'serif' })}>
              宋体
            </button>
            <button className={settings.font === 'sans' ? 'active' : ''} onClick={() => onChange({ font: 'sans' })}>
              黑体
            </button>
          </div>
        </div>

        {onToggleFinished && (
          <div className="setting-row finish-row">
            <span className="setting-name">读完</span>
            <span className="setting-finish-hint">{finished ? '书架上已盖“已读完”章' : '读到末页会自动标记'}</span>
            <button
              type="button"
              className={`finish-toggle ${finished ? 'on' : ''}`}
              onClick={onToggleFinished}
              disabled={finishBusy}
            >
              {finished ? <IconCheck size={14} /> : null}
              {finishBusy ? '处理中…' : finished ? '已读完' : '标记为已读完'}
            </button>
          </div>
        )}

        <p className="setting-foot">设置会立即生效并保存在本机。翻页后，对方会跟随到同一段文字（按内容位置，不依赖页码与字号）。</p>
      </div>
    </Sheet>
  );
}
