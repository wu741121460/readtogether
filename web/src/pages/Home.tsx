import { useState, type ComponentType } from 'react';
import type { User } from '../types';
import { IconShelf, IconSpark, IconUser } from '../ui';
import { ShelfPage } from './Shelf';
import { FunPage } from './Fun';
import { MePage } from './Me';

type TabKey = 'shelf' | 'fun' | 'me';

const TABS: { key: TabKey; label: string; Icon: ComponentType<{ size?: number }> }[] = [
  { key: 'shelf', label: '书架', Icon: IconShelf },
  { key: 'fun', label: '娱乐', Icon: IconSpark },
  { key: 'me', label: '我的', Icon: IconUser },
];

export function HomePage({
  user,
  onUserChange,
  onOpenBook,
  onOpenWatch,
  watchEnabled = true,
  onLogout,
  onNoRoom,
  onRefreshRoom,
}: {
  user: User;
  onUserChange: (u: User) => void;
  onOpenBook: (bookId: string) => void;
  onOpenWatch: () => void;
  watchEnabled?: boolean;
  onLogout: () => void;
  onNoRoom: () => void;
  onRefreshRoom: () => Promise<void> | void;
}) {
  const [tab, setTab] = useState<TabKey>('shelf');

  return (
    <div className="home-page">
      <div className="home-body">
        {tab === 'shelf' && <ShelfPage user={user} onOpenBook={onOpenBook} onNoRoom={onNoRoom} />}
        {tab === 'fun' && <FunPage onOpenWatch={onOpenWatch} watchEnabled={watchEnabled} />}
        {tab === 'me' && (
          <MePage
            user={user}
            onUserChange={onUserChange}
            onLogout={onLogout}
            onNoRoom={onNoRoom}
            onRefreshRoom={onRefreshRoom}
            onSwitchTab={setTab}
          />
        )}
      </div>

      <nav className="tabbar" role="tablist" aria-label="主导航">
        {TABS.map(({ key, label, Icon }) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={`tab-btn ${tab === key ? 'on' : ''}`}
            data-tab={key}
            onClick={() => setTab(key)}
          >
            <Icon size={21} />
            <span>{label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
