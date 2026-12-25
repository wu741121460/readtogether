import { IconGamepad, IconSpark, IconWatch } from '../ui';

/** 娱乐天地：一起玩游戏（占位）+ 一起看视频（受后台功能开关控制） */
export function FunPage({ onOpenWatch, watchEnabled = true }: { onOpenWatch: () => void; watchEnabled?: boolean }) {
  return (
    <div className="fun-page">
      <section className="fun-card">
        <div className="fun-ico game"><IconGamepad size={26} /></div>
        <div className="fun-info">
          <div className="fun-card-top">
            <h2>一起玩游戏</h2>
            <span className="soon-pill">即将开放</span>
          </div>
          <p>五子棋、你画我猜、双人答题…… 读累了就来一局，输的人负责倒水。</p>
          <div className="fun-chips"><span>五子棋</span><span>你画我猜</span><span>双人答题</span></div>
        </div>
      </section>

      {watchEnabled ? (
        <button type="button" className="fun-card fun-card-link" onClick={onOpenWatch} aria-label="进入一起看视频">
          <div className="fun-ico watch"><IconWatch size={26} /></div>
          <div className="fun-info">
            <div className="fun-card-top">
              <h2>一起看视频</h2>
              <span className="open-pill">已开放 · 进入 ›</span>
            </div>
            <p>同步播放、一起吐槽，隔着屏幕也能看同一部片。</p>
            <div className="fun-chips"><span>同步播放</span><span>一起看片</span><span>实时讨论</span></div>
          </div>
        </button>
      ) : (
        <section className="fun-card fun-card-off" aria-label="一起看视频维护中">
          <div className="fun-ico watch"><IconWatch size={26} /></div>
          <div className="fun-info">
            <div className="fun-card-top">
              <h2>一起看视频</h2>
              <span className="soon-pill">维护中</span>
            </div>
            <p>一起看视频正在升级维护，暂时无法进入，稍后再来看看。</p>
          </div>
        </section>
      )}

      <div className="fun-foot" title="何当共剪西窗烛，却话巴山夜雨时">
        <IconSpark size={14} />
        <span className="fun-sign">西窗烛</span>
      </div>
    </div>
  );
}
