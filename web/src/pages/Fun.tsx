import { IconGamepad, IconSpark, IconWatch } from '../ui';

/** 娱乐天地：本版只做入口与占位，后续在同一 Socket.IO 房间上加 game:* / watch:* 事件 */
export function FunPage() {
  return (
    <div className="fun-page">
      <header className="fun-head">
        <div className="eyebrow">娱乐天地</div>
        <h1 className="page-title">读书累了，<br />换个方式待在一起</h1>
        <p className="fun-sub">这里会放两个人可以一起玩的轻娱乐。现在先把书读好，它们很快见面。</p>
      </header>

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

      <section className="fun-card">
        <div className="fun-ico watch"><IconWatch size={26} /></div>
        <div className="fun-info">
          <div className="fun-card-top">
            <h2>一起看视频</h2>
            <span className="soon-pill">即将开放</span>
          </div>
          <p>同步播放、一起吐槽，隔着屏幕也能看同一部片。</p>
          <div className="fun-chips"><span>同步播放</span><span>一起看片</span><span>实时讨论</span></div>
        </div>
      </section>

      <div className="fun-foot">
        <IconSpark size={14} />
        <span>先把书读好，这里很快见面。</span>
      </div>
    </div>
  );
}
