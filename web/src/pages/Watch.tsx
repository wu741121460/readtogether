import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import Hls from 'hls.js';
import { api } from '../api';
import { getSocket } from '../socket';
import type { Room, User } from '../types';

/* ------------------------------ 类型 ------------------------------ */

interface WatchWork {
  id: string;
  title: string;
  year: number | null;
  kind: string;
  remarks: string;
  poster: string;
  episodes: number;
  playable?: boolean;
}

interface WatchEpisode {
  number: number;
  title: string;
  token: string;
}

type LineHealth = {
  status: 'fast' | 'ok' | 'slow' | 'dead' | 'unknown';
  kbps?: number;
  pingMs?: number | null;
  detail?: string;
};

// 本集官方线路在片源站的状态：login_required = 片源站要求登录其账号（通常只有前几集可免费试看）
type OfficialAuth = 'login_required' | 'ok' | 'unknown';

interface WatchLine {
  key: string;
  label: string;
  kind: 'mp4' | 'm3u8';
  mode: 'ticket' | 'direct';
  selected?: boolean;
  official?: boolean;
  quality?: string;
  health?: LineHealth;
}

const LINE_HEALTH_BADGE: Record<string, { cls: string; text: string }> = {
  fast: { cls: 'ok', text: '流畅' },
  ok: { cls: 'ok', text: '可用' },
  slow: { cls: 'warn', text: '较慢' },
  unknown: { cls: 'warn', text: '超时' },
  dead: { cls: 'bad', text: '不可用' },
};

function fmtKbps(kbps?: number): string {
  const n = Number(kbps) || 0;
  if (n <= 0) return '';
  return n >= 1024 ? `${(n / 1024).toFixed(1)} MB/s` : `${n} KB/s`;
}

function lineHealthBadge(l: WatchLine): { cls: string; text: string } | null {
  if (l.official) return null;
  const st = l.health?.status;
  return st ? LINE_HEALTH_BADGE[st] || null : null;
}

function lineHealthDesc(l: WatchLine): string {
  if (l.official || !l.health) return '';
  const h = l.health;
  const sp = fmtKbps(h.kbps);
  if (h.status === 'dead') return ' · 当前不可用';
  if (h.status === 'slow') return ` · 较慢${sp ? `（${sp}）` : ''}`;
  if (h.status === 'unknown') return ' · 测速超时（可能不可用）';
  if (h.status === 'fast' || h.status === 'ok') return sp ? ` · 实测 ${sp}` : '';
  return '';
}

function lineHealthTitle(l: WatchLine): string {
  if (l.official || !l.health) return '';
  const h = l.health;
  const sp = fmtKbps(h.kbps);
  if (h.status === 'dead') return `测速不可用${h.detail ? `：${h.detail}` : ''}`;
  if (h.status === 'unknown') return `测速超时或连接失败${h.detail ? `：${h.detail}` : ''}，可能很慢或不可用`;
  if (h.status === 'slow') return `实测较慢${sp ? `（约 ${sp}）` : ''}，建议换用上方流畅线路`;
  if (h.status === 'fast' || h.status === 'ok') {
    return `实测${h.status === 'fast' ? '流畅' : '可用'}${sp ? `（约 ${sp}` : '（'}${h.pingMs ? `，首字节 ${h.pingMs}ms` : ''}）`;
  }
  return '暂未测速';
}

interface WatchDetail {
  id: string;
  title: string;
  year: number | null;
  kind: string;
  remarks: string;
  poster: string;
  episodeCount: number;
  episodes: WatchEpisode[];
}

interface WatchState {
  workId: string;
  title: string;
  kind: string;
  year: number | null;
  poster: string;
  remarks: string;
  episodeCount: number;
  episode: number;
  episodeTitle: string;
  episodeToken: string;
  lineKey: string;
  lineLabel: string;
  lineKind: 'mp4' | 'm3u8';
  url: string;
  urlExpiresAt: number | null;
  position: number;
  playing: boolean;
  speed?: number; // 房间级共享倍速（1 / 1.25 / 1.5 …），旧状态缺省按 1 处理
  updatedAt: number;
  rev: number;
}

interface WatchMessage {
  id: string;
  userId: string;
  displayName: string;
  text: string;
  at: number;
}

interface ChatLine {
  id: string;
  kind: 'chat' | 'sys' | 'enter';
  userId?: string;
  displayName?: string;
  text: string;
  at: number;
}

type TabKey = 'series' | 'movie' | 'variety' | 'anime';
type LayoutKey = 'below' | 'side';

const CATS: { key: TabKey; label: string }[] = [
  { key: 'series', label: '电视剧' },
  { key: 'movie', label: '电影' },
  { key: 'variety', label: '综艺' },
  { key: 'anime', label: '动漫' },
];

const KIND_LABEL: Record<string, string> = {
  series: '电视剧',
  movie: '电影',
  variety: '综艺',
  anime: '动漫',
  short_drama: '短剧',
  documentary: '纪录片',
};

const unitOf = (kind: string) => (kind === 'movie' ? '部' : '集');
const orSans = '···';

// 同步参数（带回差，避免在阈值边缘来回抖动；以「两人各自看剧、边看边聊无感」为准，不追求毫秒级对齐）：
// - 偏差 ≤ DRIFT_SOFT_ON（0.5s）视为正常，完全不干预（不调速、不跳转、不报黄）；
// - 偏差进入 0.5~2.0s 在当前倍速基础上最多 ±8% 的轻微变速追赶（浏览器默认保持音高），追到 ≤ 0.25s 才恢复所选倍速；
// - 偏差 > DRIFT_HARD（2.0s）连续命中两次才直接跳转对齐，避免常规抖动触发画面跳变。
const DRIFT_SOFT_ON = 0.5;
const DRIFT_SOFT_OFF = 0.25;
const DRIFT_HARD = 2.0;
const DRIFT_STRIKES = 2;
const RATE_MAX = 0.08; // 追赶时最多在基准倍速上偏移 ±8%
const CHIP_WARN = 1.5; // 偏差超过 1.5s 才把同步胶囊标黄并给「一键对齐」
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2]; // 可选倍速档位（与 server/watch.js 一致）
const VOL_KEY = 'rt_watch_vol';
// 全屏播放中无操作多久后自动收起进度条/控制栏/弹幕输入框（毫秒）
const FS_CTL_HIDE_MS = 3500;
// 「旋转屏幕」按钮的首次操作提示只弹一次
const ROT_TIP_KEY = 'rt_watch_rot_tip';
function readViewport(): { w: number; h: number } {
  return { w: Math.max(1, Math.round(window.innerWidth || 1)), h: Math.max(1, Math.round(window.innerHeight || 1)) };
}

function normSpeed(raw: unknown): number {
  const n = Number(raw);
  return SPEEDS.includes(n) ? n : 1;
}
function fmtSpeed(v: number): string {
  return `${Number.isInteger(v) ? v.toFixed(1) : String(v)}x`;
}
function loadVolume(): number {
  try {
    const raw = localStorage.getItem(VOL_KEY);
    if (raw === null) return 1;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 && n <= 1 ? Math.round(n * 100) / 100 : 1;
  } catch {
    return 1;
  }
}

/* ------------------------------ 小工具 ------------------------------ */

function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const p2 = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return h > 0 ? `${h}:${p2(m)}:${p2(r)}` : `${p2(m)}:${p2(r)}`;
}

function hm(ts: number): string {
  const d = new Date(ts);
  const p2 = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

function imgUrl(raw: string): string {
  return raw ? `/api/watch/img?u=${encodeURIComponent(raw)}` : '';
}

function mediaKeyOf(s: WatchState | null): string {
  return s && s.url ? `${s.workId}|${s.episodeToken}|${s.lineKey}|${s.url}` : '';
}

function errText(err: unknown, fallback: string): string {
  const e = err as { message?: string; status?: number } | null;
  const msg = String(e?.message || '').trim();
  if (msg) return msg;
  // 没有具体信息时按状态码给出「发生了什么 + 怎么办」
  if (e?.status === 502) return '片源站暂时不稳定（502），请等几秒后重试，或换一条线路';
  if (e?.status === 504) return '片源站响应超时（504），请稍后重试，或换一条线路';
  return fallback;
}

function metaLine(w: { year?: number | null; kind?: string; remarks?: string; episodes?: number }): string {
  const parts: string[] = [];
  if (w.year) parts.push(String(w.year));
  if (w.kind && KIND_LABEL[w.kind]) parts.push(KIND_LABEL[w.kind]);
  if (w.remarks) parts.push(w.remarks);
  else if (w.episodes && w.kind !== 'movie') parts.push(`共 ${w.episodes} 集`);
  return parts.join(' · ');
}

/* ------------------------------ 图标 ------------------------------ */

const Svg = ({ children, size = 16 }: { children: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);
const IcoBack = () => <Svg size={15}><path d="M15 5l-7 7 7 7" /></Svg>;
const IcoPlay = () => <Svg size={16}><path d="M8 5.5l10 6.5-10 6.5V5.5z" fill="currentColor" stroke="none" /></Svg>;
const IcoPause = () => <Svg size={16}><rect x="6.5" y="5.5" width="3.6" height="13" rx="1" fill="currentColor" stroke="none" /><rect x="13.9" y="5.5" width="3.6" height="13" rx="1" fill="currentColor" stroke="none" /></Svg>;
const IcoNext = () => <Svg size={16}><path d="M6 5.5l9 6.5-9 6.5V5.5z" fill="currentColor" stroke="none" /><path d="M18 5.5v13" /></Svg>;
const IcoSearch = () => <Svg size={14}><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.2-3.2" /></Svg>;
const IcoClose = () => <Svg size={12}><path d="M6 6l12 12M18 6L6 18" /></Svg>;
const IcoFull = () => <Svg size={15}><path d="M4.5 9V4.5H9M15 4.5h4.5V9M19.5 15v4.5H15M9 19.5H4.5V15" /></Svg>;
const IcoRotate = () => <Svg size={15}><rect x="8" y="3.5" width="8.5" height="17" rx="2" /><path d="M2.5 8.8A8.6 8.6 0 015.4 5M2.5 8.8V5.2M2.5 8.8h3.5" /></Svg>;
const IcoVol = () => <Svg size={15}><path d="M4 9.5v5h3.5L12 18V6L7.5 9.5H4z" /><path d="M15.5 9.2a4 4 0 010 5.6M18 6.8a7.5 7.5 0 010 10.4" /></Svg>;
const IcoVolLow = () => <Svg size={15}><path d="M4 9.5v5h3.5L12 18V6L7.5 9.5H4z" /><path d="M15.5 9.2a4 4 0 010 5.6" /></Svg>;
const IcoMute = () => <Svg size={15}><path d="M4 9.5v5h3.5L12 18V6L7.5 9.5H4z" /><path d="M16 9.5l4.5 5M20.5 9.5l-4.5 5" /></Svg>;
// 屏幕中央的大号播放/暂停/重播图标（参考主流视频网站：暂停时常驻，点击/双击/空格切换时弹出缩放动画）
const IcoCenterPlay = () => (
  <svg width="36" height="36" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M8.4 5.3v13.4c0 .8.9 1.3 1.6.9l10.2-6.7c.6-.4.6-1.3 0-1.7L10 4.4c-.7-.4-1.6.1-1.6.9z" fill="currentColor" />
  </svg>
);
const IcoCenterPause = () => (
  <svg width="36" height="36" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <rect x="6.4" y="5" width="4.2" height="14" rx="1.3" fill="currentColor" />
    <rect x="13.4" y="5" width="4.2" height="14" rx="1.3" fill="currentColor" />
  </svg>
);
const IcoCenterReplay = () => (
  <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4.6 12a7.4 7.4 0 1 0 2.2-5.2" />
    <path d="M4.6 5.4v4.1h4.1" />
    <path d="M10.6 9.4l4.6 2.6-4.6 2.6V9.4z" fill="currentColor" stroke="none" />
  </svg>
);

/* ============================== 页面 ============================== */

export function WatchPage({ user, onBack }: { user: User; onBack: () => void }) {
  const userRef = useRef(user);
  userRef.current = user;

  /* ------------------------------ 通用 UI ------------------------------ */
  const [snack, setSnack] = useState('');
  const snackTimer = useRef<number | undefined>(undefined);
  const toast = useCallback((txt: string) => {
    setSnack(txt);
    window.clearTimeout(snackTimer.current);
    snackTimer.current = window.setTimeout(() => setSnack(''), 2200);
  }, []);
  useEffect(() => () => window.clearTimeout(snackTimer.current), []);

  /* ------------------------------ 布局 ------------------------------ */
  const [layout, setLayout] = useState<LayoutKey>(() => {
    try {
      return localStorage.getItem('rt_watch_layout') === 'side' ? 'side' : 'below';
    } catch {
      return 'below';
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('rt_watch_layout', layout);
    } catch {}
  }, [layout]);

  /* ------------------------------ 书房与在线 ------------------------------ */
  const [room, setRoom] = useState<Room | null>(null);
  useEffect(() => {
    let alive = true;
    api<{ room: Room | null }>('/api/rooms/current')
      .then((r) => {
        if (alive && r.room) setRoom(r.room);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  const onlineCount = room?.onlineUserIds?.length ?? 0;
  const members = room?.members?.length ? room.members : [user];

  /* ------------------------------ 观看状态 ------------------------------ */
  const [watch, setWatch] = useState<WatchState | null>(null);
  const watchRef = useRef<WatchState | null>(null);
  // 当前第三方线路实测偏慢/不可用时的换线建议（仅当存在更快的可用线路时出现）
  const [lineHint, setLineHint] = useState<{ token: string; lineKey: string; targetKey: string; targetLabel: string } | null>(null);
  const lineHintDismissRef = useRef('');
  const offsetRef = useRef(0); // 服务器时间 - 本地时间
  const mediaKeyRef = useRef('');
  const readyKeyRef = useRef('');
  const alignedKeyRef = useRef('');
  // 每一条「作品|集|线路」只允许让服务端重解析一次，避免源站线路失效时陷入 报错→重解析→再报错 的循环
  const retriedRef = useRef<Set<string>>(new Set());
  const stableKeyOf = (s: WatchState | null): string => (s ? `${s.workId}|${s.episodeToken}|${s.lineKey}` : '');
  const refreshFnRef = useRef<(s: WatchState, failMsg: string) => void>(() => {});
  const applyingUntilRef = useRef(0);
  const driftStrikesRef = useRef(0);
  const softSyncRef = useRef(false); // 是否正处于「变速追赶」状态（用于回差：追到 SOFT_OFF 以内才恢复 1.0 倍速）
  const revRef = useRef(-1); // 已应用的最大服务端状态版本号；用于丢弃乱序到达的旧响应/旧广播
  const lastAutoToastRef = useRef(0);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  // 劣质线路卡顿看护：记录进度最后一次推进 / 媒体开始加载的时刻，持续无进展时提示换线或自动回退
  const lastProgressAtRef = useRef(Date.now());
  const lastCtRef = useRef(0);
  const loadStartRef = useRef(Date.now());
  const stallSinceRef = useRef(0); // 开始无进展/未就绪的时刻；0 表示正常
  const stallSnoozeUntilRef = useRef(0); // 用户点「再等等」后的静默期（期间不提示、不自动换线）
  const autoFallbackEpRef = useRef(''); // 已为哪一集自动换过线路（每集最多自动换一次，避免来回跳）
  const switchBusyRef = useRef(false);
  const switchFallbackRef = useRef<(manual: boolean) => void>(() => {});

  const [tCur, setTcur] = useState(0);
  const [dur, setDur] = useState(0);
  const durRef = useRef(0); // 与 dur 同步，供 expectedOf 把预期进度钳在片长内（避免长时间挂起的“播放中”状态算出离谱偏差）
  const [buf, setBuf] = useState(0);
  const [drift, setDrift] = useState<number | null>(null);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [stallMs, setStallMs] = useState(0); // 持续卡住的毫秒数（≥6000 显示换线路面板）
  const [mediaError, setMediaError] = useState('');
  const mediaErrorRef = useRef('');
  mediaErrorRef.current = mediaError;
  const [ended, setEnded] = useState(false);
  // 屏幕中央播放/暂停反馈：pulse 仅在切换瞬间显示（带缩放动画）；常驻态由暂停/结束状态推导
  const [centerPulse, setCenterPulse] = useState<{ kind: 'play' | 'pause' | 'replay'; n: number } | null>(null);
  const centerPulseTimerRef = useRef<number | undefined>(undefined);
  // 画面交互按指针类型区分（参考 B 站网页端 / 手机端）：
  // - 电脑（鼠标）：单击播放/暂停（延迟 300ms 以合并双击）、双击切换全屏/退出全屏
  // - 手机/触屏：单击仅唤醒控制栏与收起菜单，双击播放/暂停（不切换全屏）
  const tapDownRef = useRef<{ id: number; x: number; y: number; t: number; touch: boolean } | null>(null);
  const tapPendingRef = useRef<{ timer: number; x: number; y: number } | null>(null);
  const lastTapRef = useRef<{ t: number; x: number; y: number; touch: boolean } | null>(null);
  const tapSuppressUntilRef = useRef(0); // 点击中央播放按钮后短暂忽略画面点按（双击按钮的第二下落回画面时不再触发暂停/全屏）
  const fullscreenRef = useRef<() => void>(() => {});
  const [muted, setMuted] = useState(false);
  const [mutedByPolicy, setMutedByPolicy] = useState(false);
  // 音量 0~1（本地偏好，不影响对方；静音单独记录，取消静音时恢复上一次非零音量）
  const [volume, setVolume] = useState(loadVolume);
  const volumeRef = useRef(volume);
  const lastVolRef = useRef(volume > 0.001 ? volume : 1);
  // 播放倍速菜单（房间级共享：改倍速后两端一起按新倍速播放）
  const [spdOpen, setSpdOpen] = useState(false);
  const spdOpenRef = useRef(false);
  spdOpenRef.current = spdOpen;
  const spdBtnRef = useRef<HTMLButtonElement | null>(null);
  const spdMenuRef = useRef<HTMLDivElement | null>(null);
  const speedRef = useRef(1);
  // 全屏：原生 Fullscreen API（桌面 / Android / iPadOS 多数浏览器）+ 页面内全屏兜底（iPhone Safari 不支持元素全屏）
  const [nativeFs, setNativeFs] = useState(false);
  const [cssFs, setCssFs] = useState(false);
  const isFs = nativeFs || cssFs;
  const cssFsRef = useRef(false);
  cssFsRef.current = cssFs;
  const fsReqRef = useRef(0);
  // 全屏沉浸看护：播放中一段时间无操作自动收起进度条/控制栏/弹幕框，点一下屏幕（或移动鼠标、按键）重新出现
  const [fsIdle, setFsIdle] = useState(false);
  const fsIdleRef = useRef(false);
  const fsWakeRef = useRef<() => void>(() => {});
  const fsActiveAtRef = useRef(0); // 最近一次用户操作（或非播放态结束）的时间
  const fsCanHideRef = useRef(false);
  // 手动旋转屏幕：竖屏下点「旋转屏幕」按钮切换到横屏全屏；
  // - 支持系统方向锁定的浏览器（Android Chrome 等）：原生全屏后尝试 screen.orientation.lock('landscape')，由系统真正把屏幕转成横屏；
  // - 不支持（iPhone Safari 等）：把整个舞台当作「虚拟横屏视口」（宽=视口高、高=视口宽，顺时针 90° 铺满整屏），
  //   内部按与系统横屏完全一致的横屏布局重排（fs-land 类），画面完整显示（contain）不裁切。
  // 不做自动旋转：只由按钮触发；退出全屏、或设备真的变成横屏时自动取消。
  const [vp, setVp] = useState(readViewport);
  const portraitVp = vp.h > vp.w * 1.05;
  const [rotFs, setRotFs] = useState(false); // 伪横屏（CSS 旋转虚拟视口）
  const rotFsRef = useRef(false);
  rotFsRef.current = rotFs;
  const [sysRot, setSysRot] = useState(false); // 系统级横屏锁定生效中（真实屏幕旋转）
  const sysRotRef = useRef(false);
  sysRotRef.current = sysRot;
  const unlockOrient = useCallback(() => {
    try {
      (screen as unknown as { orientation?: { unlock?: () => void } }).orientation?.unlock?.();
    } catch {}
  }, []);
  const showRotTip = useCallback(
    (txt: string) => {
      try {
        if (localStorage.getItem(ROT_TIP_KEY)) return;
        localStorage.setItem(ROT_TIP_KEY, '1');
      } catch {}
      toast(txt);
    },
    [toast],
  );

  const expectedOf = useCallback((s: WatchState | null, at = Date.now()): number => {
    if (!s) return 0;
    const sp = normSpeed(s.speed);
    const t = Math.max(0, s.position + (s.playing ? ((at + offsetRef.current - s.updatedAt) / 1000) * sp : 0));
    const max = durRef.current;
    return max > 0 ? Math.min(t, max) : t;
  }, []);

  const tryPlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    const p = v.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err: { name?: string }) => {
        if (err?.name === 'NotAllowedError') {
          // 浏览器拦截带声音的自动播放：先静音起播，再由用户点一下恢复声音
          v.muted = true;
          setMuted(true);
          setMutedByPolicy(true);
          v.play().catch(() => {});
        }
      });
    }
  }, []);

  /** 轻微变速追赶（以当前倍速为基准最多 ±RATE_MAX；HTMLMediaElement 默认保持音高） */
  const setPlaybackRate = useCallback((rate: number) => {
    const v = videoRef.current;
    if (!v) return;
    const base = speedRef.current || 1;
    const r = Math.max(base * (1 - RATE_MAX), Math.min(base * (1 + RATE_MAX), Math.round(rate * 1000) / 1000));
    if (Math.abs((v.playbackRate || 1) - r) > 0.004) {
      try {
        v.playbackRate = r;
      } catch {}
    }
  }, []);
  const resetPlaybackRate = useCallback(() => {
    softSyncRef.current = false;
    const v = videoRef.current;
    const base = speedRef.current || 1;
    if (v && Math.abs((v.playbackRate || 1) - base) > 0.004) {
      try {
        v.playbackRate = base;
      } catch {}
    }
  }, []);

  const markReady = useCallback(
    (key: string) => {
      if (!key || mediaKeyRef.current !== key) return;
      const v = videoRef.current;
      const cur = watchRef.current;
      if (!v || !cur) return;
      const exp = expectedOf(cur);
      const already = readyKeyRef.current === key;
      readyKeyRef.current = key;
      resetPlaybackRate();
      try {
        v.volume = volumeRef.current;
      } catch {}
      lastProgressAtRef.current = Date.now();
      lastCtRef.current = Number.isFinite(v.currentTime) ? v.currentTime : 0;
      stallSinceRef.current = 0;
      setStallMs(0);
      // 首次就绪（或首次就绪时还不可 seek，例如 hls.js 要等首个分片缓冲完成）时对齐一次；
      // 之后不再在事件里反复对齐，偏差交给 500ms 巡检（变速追赶 / 硬对齐）处理，避免与拖动 / 缓冲互相拉扯
      const seekable = v.readyState >= 1;
      if (!already || (seekable && alignedKeyRef.current !== key)) {
        if (seekable) alignedKeyRef.current = key;
        applyingUntilRef.current = Date.now() + 1500;
        if (seekable && Math.abs(v.currentTime - exp) > 0.3) {
          try {
            v.currentTime = exp;
          } catch {}
        }
      }
      if (Number.isFinite(v.duration) && v.duration > 0) {
        durRef.current = v.duration;
        setDur(v.duration);
      }
      if (!already) {
        setMediaLoading(false);
        setBuffering(false);
      }
      if (cur.playing) tryPlay();
      else v.pause();
    },
    [expectedOf, resetPlaybackRate, tryPlay],
  );

  /** 源站线路失败时：每条「作品|集|线路」只让服务端重解析一次；再失败就明确报错 */
  const refreshOrFail = useCallback((s: WatchState, failMsg: string) => {
    const sk = stableKeyOf(s);
    if (sk && !retriedRef.current.has(sk)) {
      retriedRef.current.add(sk);
      refreshFnRef.current(s, failMsg);
      return;
    }
    setMediaLoading(false);
    setMediaError(failMsg);
    stallSinceRef.current = 0;
    setStallMs(0);
  }, []);

  const destroyHls = useCallback(() => {
    if (hlsRef.current) {
      try {
        hlsRef.current.destroy();
      } catch {}
      hlsRef.current = null;
    }
  }, []);

  const loadMedia = useCallback(
    (s: WatchState, key: string) => {
      const v = videoRef.current;
      if (!v) return;
      destroyHls();
      readyKeyRef.current = '';
      alignedKeyRef.current = '';
      driftStrikesRef.current = 0;
      setMediaError('');
      setEnded(false);
      setMediaLoading(true);
      setBuffering(false);
      resetPlaybackRate();
      durRef.current = 0;
      setDur(0);
      setTcur(0);
      setDrift(null);
      setBuf(0);
      applyingUntilRef.current = Date.now() + 3500;
      loadStartRef.current = Date.now();
      lastProgressAtRef.current = Date.now();
      lastCtRef.current = 0;
      stallSinceRef.current = 0;
      stallSnoozeUntilRef.current = 0;
      setStallMs(0);
      const isHls = s.lineKind === 'm3u8';
      if (isHls) {
        // 优先用 hls.js（MSE）：Chromium 系浏览器（含 Edge）虽然 canPlayType 宣称支持 HLS，但原生播放并不可靠
        if (Hls.isSupported()) {
          // 第三方 m3u8 线路的 CDN 常常较慢，放宽超时与重试，避免刚起播就被判死刑
          const hls = new Hls({
            enableWorker: true,
            manifestLoadingTimeOut: 15000,
            levelLoadingTimeOut: 15000,
            fragLoadingTimeOut: 30000,
            fragLoadingMaxRetry: 4,
            fragLoadingRetryDelay: 1200,
            startPosition: Math.max(0, expectedOf(s)),
          });
          hlsRef.current = hls;
          hls.on(Hls.Events.MANIFEST_PARSED, () => markReady(key));
          hls.on(Hls.Events.FRAG_BUFFERED, () => markReady(key));
          hls.on(Hls.Events.ERROR, (_evt, data) => {
            if (!data?.fatal || mediaKeyRef.current !== key) return;
            refreshOrFail(s, '备用线路播放失败，请在下方换一条线路');
          });
          hls.attachMedia(v);
          hls.loadSource(s.url);
          return;
        }
        if (v.canPlayType('application/vnd.apple.mpegurl') !== '') {
          v.src = s.url;
          v.load();
          return;
        }
        setMediaError('当前浏览器不支持播放 m3u8 线路，请换一条线路');
        setMediaLoading(false);
        return;
      }
      v.src = s.url;
      v.load();
    },
    [destroyHls, expectedOf, markReady, refreshOrFail, resetPlaybackRate],
  );

  const applyStateToVideo = useCallback(
    (s: WatchState) => {
      const v = videoRef.current;
      if (!v) return;
      if (readyKeyRef.current !== mediaKeyRef.current) return; // 媒体尚未就绪，markReady 会处理
      const exp = expectedOf(s);
      applyingUntilRef.current = Date.now() + 1200;
      driftStrikesRef.current = 0;
      resetPlaybackRate();
      if (s.playing) {
        if (Math.abs(v.currentTime - exp) > 0.6) {
          try {
            v.currentTime = exp;
          } catch {}
        }
        if (v.paused) tryPlay();
      } else {
        setBuffering(false);
        if (!v.paused) v.pause();
        const target = Math.max(0, s.position);
        if (Math.abs(v.currentTime - target) > 0.5) {
          try {
            v.currentTime = target;
          } catch {}
        }
        // 被对方拖回中间位置后，本地不应再停留在「已播完」状态
        if (Number.isFinite(v.duration) && v.duration > 0 && target < v.duration - 0.5) setEnded(false);
      }
      if (Number.isFinite(v.duration) && v.duration > 0) {
        durRef.current = v.duration;
        setDur(v.duration);
      }
    },
    [expectedOf, resetPlaybackRate, tryPlay],
  );

  const applyServer = useCallback(
    (state: WatchState | null, serverNow?: number) => {
      const hasSrvNow = typeof serverNow === 'number' && Number.isFinite(serverNow);
      if (state) {
        const rev = Number(state.rev);
        // 乱序到达的旧状态（例如先发的控制请求 HTTP 响应比后一次广播更晚到达）直接丢弃，避免进度被旧状态拉回去
        if (revRef.current >= 0 && Number.isFinite(rev) && rev < revRef.current) return;
        // 时钟基准必须跟着「被采纳的状态」一起更新：旧响应附带的 serverNow 也是旧的，
        // 若先更新 offsetRef 再丢弃状态，会让 offset 被拉后一个往返时长，之后所有进度推算都整体偏移
        if (hasSrvNow) offsetRef.current = serverNow - Date.now();
        if (Number.isFinite(rev)) revRef.current = rev;
      } else {
        if (revRef.current >= 0) return; // 已经有了观看状态，迟到的空状态不再回退成待机
        if (hasSrvNow) offsetRef.current = serverNow - Date.now();
      }
      speedRef.current = normSpeed(state?.speed);
      watchRef.current = state;
      setWatch(state);
      const key = mediaKeyOf(state);
      if (!state || !key) {
        if (mediaKeyRef.current) {
          mediaKeyRef.current = '';
          readyKeyRef.current = '';
          destroyHls();
          const v = videoRef.current;
          if (v) {
            try {
              v.pause();
              v.removeAttribute('src');
              v.load();
            } catch {}
          }
          setMediaLoading(false);
          setMediaError('');
          setEnded(false);
          setDrift(null);
          durRef.current = 0;
          setDur(0);
          setTcur(0);
          setBuf(0);
          stallSinceRef.current = 0;
          setStallMs(0);
        }
        return;
      }
      if (key !== mediaKeyRef.current) {
        mediaKeyRef.current = key;
        loadMedia(state, key);
        return;
      }
      applyStateToVideo(state);
    },
    [applyStateToVideo, destroyHls, loadMedia],
  );

  const control = useCallback(
    async (body: Record<string, unknown>) => {
      const res = await api<{ state: WatchState; serverNow: number }>('/api/watch/control', { body });
      if (res?.state) applyServer(res.state, res.serverNow);
      return res?.state;
    },
    [applyServer],
  );

  /**
   * 卡顿换线：两端拿到同一份线路表，会选到同一条目标线路
   * （推荐线 → 其它官方线 → 若当前是第三方线则回官方线 → 其它任意线）。
   * manual=true 表示用户点「换一条线路」，false 表示卡顿超时自动回退。
   */
  const switchToFallbackLine = useCallback(
    async (manual: boolean) => {
      const s = watchRef.current;
      if (!s || switchBusyRef.current) return;
      switchBusyRef.current = true;
      try {
        const r = await api<{ lines: WatchLine[] }>(`/api/watch/lines?token=${encodeURIComponent(s.episodeToken)}`);
        const lines = (r.lines || []).filter((l) => l && l.key);
        const cur = lines.find((l) => l.key === s.lineKey) || null;
        const pick =
          lines.find((l) => l.selected && l.key !== s.lineKey) ||
          lines.find((l) => l.official && l.key !== s.lineKey) ||
          (cur && !cur.official ? lines.find((l) => l.official) : null) ||
          lines.find((l) => l.key !== s.lineKey) ||
          null;
        if (!pick) {
          if (manual) toast('没有其它线路可换了，请稍后再试');
          return;
        }
        const pos = expectedOf(s);
        const st = await control({ action: 'line', lineKey: pick.key, position: pos });
        if (!st) return;
        const name = st.lineLabel || pick.label || '新线路';
        if (st.lineKey !== pick.key) {
          toast(`这条线路不可用，已回退到 ${name} · 两端同步`);
        } else {
          toast(manual ? `已换到 ${name} · 两端同步` : `当前线路加载缓慢，已自动换到 ${name} · 两端同步`);
        }
      } catch (err) {
        if (manual) toast(errText(err, '换线路没有成功，请稍后再试'));
      } finally {
        switchBusyRef.current = false;
      }
    },
    [control, expectedOf, toast],
  );
  switchFallbackRef.current = (manual: boolean) => {
    void switchToFallbackLine(manual);
  };

  // 当前在播第三方 m3u8 线路时，后台拉一次线路测速：若当前线实测偏慢/不可用且有更快的健康线路，
  // 在播放器下方给出「换到 X」建议（点击即两端同步换线，可忽略；换线/换集后自动重新判断）
  const watchToken = watch?.episodeToken || '';
  const watchLineKey = watch?.lineKey || '';
  const watchLineKind = watch?.lineKind || '';
  useEffect(() => {
    if (!watchToken || !watchLineKey || watchLineKind !== 'm3u8') {
      setLineHint(null);
      return;
    }
    let alive = true;
    // 只测当前在播线路（focus）：结果最快返回，不必等所有线路测完；同时确认官方线路是否要求登录片源站
    api<{ lines: WatchLine[]; officialAuth?: OfficialAuth }>(`/api/watch/lines?token=${encodeURIComponent(watchToken)}&probe=1&focus=${encodeURIComponent(watchLineKey)}`)
      .then((r) => {
        if (!alive) return;
        const lines = r.lines || [];
        const cur = lines.find((l) => l.key === watchLineKey);
        const st = cur?.health?.status;
        if (!cur || (st !== 'slow' && st !== 'dead')) {
          setLineHint(null);
          return;
        }
        // 官方线可用时优先官方线（列表已把官方推荐线排在最前）；官方线要求登录片源站或没有官方线时，
        // 选实测流畅/可用的其它直链（不能建议一条点了必然 401 回退的官方线）
        const officialUsable = r.officialAuth !== 'login_required';
        const target =
          (officialUsable ? lines.find((l) => l.official && l.key !== watchLineKey) : null) ||
          lines.find((l) => l.key !== watchLineKey && (l.health?.status === 'fast' || l.health?.status === 'ok'));
        if (!target) {
          setLineHint(null);
          return;
        }
        if (lineHintDismissRef.current === `${watchToken}|${watchLineKey}`) return;
        setLineHint({ token: watchToken, lineKey: watchLineKey, targetKey: target.key, targetLabel: target.label });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [watchToken, watchLineKey, watchLineKind]);

  const switchToSuggestedLine = useCallback(async () => {
    const s = watchRef.current;
    const h = lineHint;
    if (!s || !h || h.token !== s.episodeToken || h.lineKey !== s.lineKey || switchBusyRef.current) return;
    switchBusyRef.current = true;
    try {
      const pos = expectedOf(s);
      const st = await control({ action: 'line', lineKey: h.targetKey, position: pos });
      if (!st) return;
      const name = st.lineLabel || h.targetLabel || '新线路';
      if (st.lineKey !== h.targetKey) toast(`这条线路不可用，已回退到 ${name} · 两端同步`);
      else toast(`已换到 ${name} · 两端同步`);
      setLineHint(null);
    } catch (err) {
      toast(errText(err, '换线路没有成功，请稍后再试'));
    } finally {
      switchBusyRef.current = false;
    }
  }, [control, expectedOf, lineHint, toast]);

  const dismissLineHint = () => {
    if (!lineHint) return;
    lineHintDismissRef.current = `${lineHint.token}|${lineHint.lineKey}`;
    setLineHint(null);
  };

  // 首屏：拉取当前观看状态（有人已经在放，进来就能直接看）
  useEffect(() => {
    let alive = true;
    api<{ state: WatchState | null; serverNow: number }>('/api/watch/state')
      .then((r) => {
        if (alive) applyServer(r.state, r.serverNow);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [applyServer]);

  // 卸载清理
  useEffect(() => {
    return () => {
      destroyHls();
      const v = videoRef.current;
      if (v) {
        try {
          v.pause();
          v.removeAttribute('src');
          v.load();
        } catch {}
      }
    };
  }, [destroyHls]);

  // 同步巡检（每 500ms）+ 卡顿看护：
  // - 媒体未就绪或进度停滞：不做任何偏差纠正（避免把缓冲中的画面越拉越远），并累计停滞时长；
  //   ≥6s 显示「加载缓慢」面板（换线路 / 再等等 / 重新加载），≥18s 自动换到推荐/官方线路（每集最多一次）；
  // - 偏差 ≤ 0.5s：视为正常（正常抖动/加载差异），不干预；
  // - 偏差 0.5~2.0s：在当前倍速上最多 ±8% 的轻微变速追赶（不跳画面、保持音高），追到 ≤ 0.25s 才恢复所选倍速；
  // - 偏差 > 2.0s 连续两次命中：直接 seek 对齐（同时给出轻提示）；
  // - 远端在播而本地意外停住：补播。页面从后台回到前台时立即巡检一次。
  const hasWatch = !!watch;
  useEffect(() => {
    if (!hasWatch) return;
    const tick = () => {
      const v = videoRef.current;
      const s = watchRef.current;
      if (!v || !s || mediaKeyRef.current === '') return;
      const now = Date.now();
      const ready = readyKeyRef.current === mediaKeyRef.current;

      if (!ready) {
        // 首次接通 / 换线重载还没就绪：看护加载耗时，避免一直停在「正在接通片源…」
        if (s.playing && !mediaErrorRef.current) {
          if (!stallSinceRef.current) stallSinceRef.current = loadStartRef.current || now;
          const ms = now - stallSinceRef.current;
          const snoozed = now < stallSnoozeUntilRef.current;
          setStallMs(snoozed ? 0 : ms);
          if (ms >= 18000 && !snoozed && autoFallbackEpRef.current !== s.episodeToken) {
            autoFallbackEpRef.current = s.episodeToken;
            switchFallbackRef.current(false);
          }
        }
        return;
      }

      const exp = expectedOf(s);
      const d = v.currentTime - exp;
      setDrift(d);
      if (Number.isFinite(v.duration) && v.duration > 0) {
        durRef.current = v.duration;
        setDur(v.duration);
        if (v.buffered.length) {
          try {
            setBuf(v.buffered.end(v.buffered.length - 1) / v.duration);
          } catch {}
        }
      }

      // 进度是否真的在推进（0.5x 播放每 500ms 也约前进 0.25s，远大于 0.02s）
      const playingNow = s.playing && !v.paused && !v.ended;
      const advancing = playingNow && Math.abs(v.currentTime - lastCtRef.current) > 0.02;
      if (advancing) {
        lastCtRef.current = v.currentTime;
        lastProgressAtRef.current = now;
        if (stallSinceRef.current) {
          stallSinceRef.current = 0;
          setStallMs(0);
        }
      }

      if (s.playing) {
        if (playingNow) {
          if (!advancing && !stallSinceRef.current) stallSinceRef.current = now - 500;
          if (stallSinceRef.current) {
            // 缓冲 / 卡顿中：不做偏差纠正，进入看护
            const ms = now - stallSinceRef.current;
            const snoozed = now < stallSnoozeUntilRef.current;
            setStallMs(snoozed ? 0 : ms);
            driftStrikesRef.current = 0;
            resetPlaybackRate();
            if (ms >= 18000 && !snoozed && autoFallbackEpRef.current !== s.episodeToken) {
              autoFallbackEpRef.current = s.episodeToken;
              switchFallbackRef.current(false);
            }
          } else {
            const ad = Math.abs(d);
            if (ad > DRIFT_HARD) {
              driftStrikesRef.current += 1;
              if (driftStrikesRef.current >= DRIFT_STRIKES) {
                driftStrikesRef.current = 0;
                applyingUntilRef.current = Date.now() + 900;
                resetPlaybackRate();
                try {
                  v.currentTime = exp;
                } catch {}
                if (now - lastAutoToastRef.current > 4000) {
                  lastAutoToastRef.current = now;
                  toast('进度偏差已自动对齐');
                }
              } else {
                resetPlaybackRate();
              }
            } else if (ad > DRIFT_SOFT_ON || (softSyncRef.current && ad > DRIFT_SOFT_OFF)) {
              driftStrikesRef.current = 0;
              softSyncRef.current = true;
              const base = speedRef.current || 1;
              const maxAdj = RATE_MAX * base;
              const adjust = Math.max(-maxAdj, Math.min(maxAdj, -d * 0.2));
              setPlaybackRate(base + adjust);
            } else {
              driftStrikesRef.current = 0;
              resetPlaybackRate();
            }
          }
        } else if (v.paused && !v.ended && now > applyingUntilRef.current + 300) {
          // 远端在播但本地意外停住（例如浏览器暂停了媒体）：补播，这段时间不算线路卡顿
          stallSinceRef.current = 0;
          setStallMs(0);
          tryPlay();
        } else if (v.ended) {
          setBuffering(false);
        }
      } else {
        if (stallSinceRef.current) {
          stallSinceRef.current = 0;
          setStallMs(0);
        }
        driftStrikesRef.current = 0;
        resetPlaybackRate();
      }
    };
    const timer = window.setInterval(tick, 500);
    let visTimer = 0;
    const onVis = () => {
      if (document.visibilityState !== 'visible') return;
      // 从后台切回：立刻巡检一次，并在 60ms 后再巡检一次（大偏差需连续两次命中才硬对齐，切回即可完成）
      tick();
      window.clearTimeout(visTimer);
      visTimer = window.setTimeout(tick, 60);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(visTimer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [hasWatch, expectedOf, resetPlaybackRate, setPlaybackRate, toast, tryPlay]);

  /* ------------------------------ 视频事件 ------------------------------ */

  const onVideoMeta = () => {
    const v = videoRef.current;
    if (!v) return;
    if (Number.isFinite(v.duration) && v.duration > 0) {
      durRef.current = v.duration;
      setDur(v.duration);
    }
    if (mediaKeyRef.current) markReady(mediaKeyRef.current);
  };
  const onTimeUpdate = () => {
    const v = videoRef.current;
    if (!v) return;
    setTcur(v.currentTime);
  };
  const onVideoPlay = () => {
    setBuffering(false);
    setEnded(false);
  };
  const onVideoSeeked = () => {
    const v = videoRef.current;
    if (!v) return;
    // 从结尾被拖回中间（对方拖动 / 重播）时清掉本地的 ended 状态
    if (Number.isFinite(v.duration) && v.duration > 0 && v.currentTime < v.duration - 0.5) setEnded(false);
  };
  const onVideoPause = () => {
    setBuffering(false);
    resetPlaybackRate();
    if (Date.now() < applyingUntilRef.current) return;
    const v = videoRef.current;
    const s = watchRef.current;
    if (!v || !s) return;
    if (v.ended) return; // ended 事件里统一处理
    if (s.playing) {
      applyingUntilRef.current = Date.now() + 1200;
      control({ action: 'pause', position: v.currentTime }).catch(() => {});
    }
  };
  const onVideoEnded = () => {
    setEnded(true);
    setBuffering(false);
    resetPlaybackRate();
    const v = videoRef.current;
    const s = watchRef.current;
    if (!v || !s || !s.playing) return;
    applyingUntilRef.current = Date.now() + 1200;
    control({ action: 'pause', position: Number.isFinite(v.duration) ? v.duration : s.position }).catch(() => {});
  };
  const retrySameLine = useCallback(async () => {
    const s = watchRef.current;
    if (!s) return;
    mediaKeyRef.current = '';
    readyKeyRef.current = '';
    alignedKeyRef.current = '';
    destroyHls();
    resetPlaybackRate();
    setMediaError('');
    setMediaLoading(true);
    try {
      const v = videoRef.current;
      const expPos = expectedOf(s);
      const curPos = v && Number.isFinite(v.currentTime) ? v.currentTime : expPos;
      // 媒体还没就绪时 currentTime 可能是 0：只有与实时进度接近时才上送，避免把两端一起拉回开头
      const pos = Math.abs(curPos - expPos) <= 5 ? curPos : expPos;
      // retry=true：让服务端绕过缓存重新向源站解析（同一 URL 失效时也能拿到新地址）
      await control({ action: 'line', lineKey: s.lineKey, position: pos, retry: true });
    } catch (err) {
      setMediaLoading(false);
      setMediaError(errText(err, '片源加载失败，请换一条线路'));
    }
  }, [control, destroyHls, expectedOf, resetPlaybackRate]);
  refreshFnRef.current = () => {
    retrySameLine();
  };
  const manualRetry = () => {
    const s = watchRef.current;
    if (!s) return;
    retriedRef.current.delete(stableKeyOf(s));
    retrySameLine();
  };
  const onVideoError = () => {
    const v = videoRef.current;
    const s = watchRef.current;
    if (!v || !s || !mediaKeyRef.current) return;
    // 只处理「当前正在加载的媒体」自身的错误；切换媒体时旧 load() 被中断的 error 忽略
    if (mediaKeyRef.current !== mediaKeyOf(s)) return;
    refreshOrFail(s, '片源加载失败，请在下方换一条线路');
  };
  const onVideoWaiting = () => {
    if (readyKeyRef.current === mediaKeyRef.current && watchRef.current?.playing) setBuffering(true);
  };
  const onVideoPlaying = () => {
    setBuffering(false);
    // 真正播起来了：清掉卡顿看护计时
    const vv = videoRef.current;
    lastProgressAtRef.current = Date.now();
    lastCtRef.current = vv && Number.isFinite(vv.currentTime) ? vv.currentTime : 0;
    stallSinceRef.current = 0;
    setStallMs(0);
    // 本次媒体已真正播起来：清掉「本集本线路已用掉自动重试」的标记，之后若地址再次失效仍可自动重试一次
    const s = watchRef.current;
    if (s) retriedRef.current.delete(stableKeyOf(s));
  };
  const onVideoCanPlay = () => {
    setBuffering(false);
    if (mediaKeyRef.current) markReady(mediaKeyRef.current);
  };

  useEffect(() => {
    const fsEl = () => document.fullscreenElement || (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement || null;
    const onFs = () => {
      const on = Boolean(fsEl());
      setNativeFs(on);
      if (on) {
        // 原生全屏已生效：作废之前排队的「接口存在但不生效」兜底检查，并退出页面内全屏态
        fsReqRef.current += 1;
        setCssFs(false);
      }
    };
    document.addEventListener('fullscreenchange', onFs);
    document.addEventListener('webkitfullscreenchange', onFs);
    return () => {
      document.removeEventListener('fullscreenchange', onFs);
      document.removeEventListener('webkitfullscreenchange', onFs);
    };
  }, []);

  // 视口尺寸跟踪：竖屏判定（决定「旋转屏幕」按钮是否出现）、旋转舞台的目标尺寸都依赖它
  useEffect(() => {
    const onResize = () => {
      const n = readViewport();
      setVp((p) => (p.w === n.w && p.h === n.h ? p : n));
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    onResize();
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, []);

  // 旋转态自动复位：退出全屏（Esc / 退出按钮 / 系统返回），或设备真的变成横屏（用户开了系统自动旋转）时取消 90° 虚拟旋转
  useEffect(() => {
    if (rotFsRef.current && (!isFs || !portraitVp)) setRotFs(false);
  }, [isFs, portraitVp]);

  // 系统级横屏锁定态：退出全屏时解除锁定；屏幕已恢复竖屏时复位按钮状态
  useEffect(() => {
    if (!isFs && sysRotRef.current) {
      setSysRot(false);
      unlockOrient();
    }
  }, [isFs, unlockOrient]);
  useEffect(() => {
    if (sysRot && portraitVp) setSysRot(false);
  }, [sysRot, portraitVp]);

  // 旋转态期间给 body 打标记：全局轻提示也转 90° 显示在横屏顶部（样式见 body.watch-fs-rot #snack）
  useEffect(() => {
    if (!rotFs) return;
    document.body.classList.add('watch-fs-rot');
    return () => {
      document.body.classList.remove('watch-fs-rot');
    };
  }, [rotFs]);

  // 页面内全屏兜底（iPhone Safari 无元素全屏 API / 原生调用被拒绝）：锁住背景滚动、支持 Esc 退出、尝试锁横屏（不支持则忽略）；样式见 .stage.fs-css
  useEffect(() => {
    if (!cssFs) return;
    const html = document.documentElement;
    const body = document.body;
    const prev = { htmlOverflow: html.style.overflow, bodyOverflow: body.style.overflow, bodyOverscroll: body.style.overscrollBehavior };
    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    body.style.overscrollBehavior = 'none';
    body.classList.add('watch-css-fs');
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCssFs(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      html.style.overflow = prev.htmlOverflow;
      body.style.overflow = prev.bodyOverflow;
      body.style.overscrollBehavior = prev.bodyOverscroll;
      body.classList.remove('watch-css-fs');
      window.removeEventListener('keydown', onKey);
    };
  }, [cssFs]);

  /* ------------------------------ 播放控制（本端操作 → 广播） ------------------------------ */

  const togglePlay = useCallback(() => {
    const s = watchRef.current;
    const v = videoRef.current;
    if (!s || !v) return;
    const ready = readyKeyRef.current === mediaKeyRef.current;
    if (ended || (!s.playing && dur > 0 && s.position >= dur - 0.5)) {
      // 重播
      control({ action: 'seek', position: 0 })
        .then(() => control({ action: 'play', position: 0 }))
        .catch((err) => toast(errText(err, '操作失败')));
      return;
    }
    if (s.playing) {
      const pos = ready ? v.currentTime : expectedOf(s);
      applyingUntilRef.current = Date.now() + 1200;
      resetPlaybackRate();
      v.pause();
      control({ action: 'pause', position: pos }).catch((err) => toast(errText(err, '操作失败')));
    } else {
      // 继续播放始终以服务器记录的暂停点为起点，避免本地残留偏差被带进新一轮播放
      const pos = s.position;
      applyingUntilRef.current = Date.now() + 1200;
      resetPlaybackRate();
      if (ready && Math.abs(v.currentTime - pos) > 0.2) {
        try {
          v.currentTime = pos;
        } catch {}
      }
      tryPlay();
      control({ action: 'play', position: pos }).catch((err) => toast(errText(err, '操作失败')));
    }
  }, [control, dur, ended, expectedOf, resetPlaybackRate, toast, tryPlay]);

  /* ------------------------------ 屏幕单击 / 空格 → 播放暂停；双击 → 全屏 ------------------------------ */

  // 舞台上的控件、菜单与浮层区域不参与「点击画面暂停 / 双击全屏」
  const isStageControlTarget = (target: EventTarget | null): boolean => {
    const el = target as Element | null;
    if (!el || typeof el.closest !== 'function') return false;
    return !!el.closest('.p-ctl, .p-top, .p-idle, .w-loading, .w-stall, .w-error, .w-unmute, .p-center, button, input, textarea, select, a, label, [role="slider"], [role="menu"], [contenteditable="true"]');
  };

  const centerPulseFor = useCallback((kind: 'play' | 'pause' | 'replay') => {
    window.clearTimeout(centerPulseTimerRef.current);
    setCenterPulse({ kind, n: Date.now() });
    centerPulseTimerRef.current = window.setTimeout(() => setCenterPulse(null), 720);
  }, []);

  // 本端主动切换播放时给中央图标一个缩放反馈（对方操作同步过来时不闪烁，避免抢画面）
  const toggleWithFeedback = useCallback(() => {
    const s = watchRef.current;
    if (!s) return;
    const replay = ended || (!s.playing && dur > 0 && s.position >= dur - 0.5);
    centerPulseFor(replay ? 'replay' : s.playing ? 'pause' : 'play');
    setSpdOpen(false);
    togglePlay();
    fsWakeRef.current();
  }, [centerPulseFor, dur, ended, togglePlay]);

  // 暂停时屏幕中央的常驻「播放 / 重播」大按钮：单击（触屏轻点一次）直接播放；随后 420ms 内忽略画面上的其它点按
  const onCenterPlayClick = () => {
    if (centerPulse) return;
    tapSuppressUntilRef.current = performance.now() + 420;
    toggleWithFeedback();
  };

  // 电脑（鼠标）：与 B 站网页端一致 —— 单击画面切换播放/暂停（延迟 300ms 以区分双击），双击画面切换全屏/退出全屏
  // 手机/触屏：双击画面切换播放/暂停（不进入全屏）；单击仅唤醒控制栏/收起菜单，不影响播放
  const registerStageTap = useCallback((x: number, y: number, touch = false) => {
    const now = performance.now();
    if (now < tapSuppressUntilRef.current) return;
    const prev = lastTapRef.current;
    if (touch) {
      if (prev && prev.touch && now - prev.t <= 320 && Math.hypot(x - prev.x, y - prev.y) <= 60) {
        // 触屏双击：取消可能残留的单击状态，切换播放/暂停（带中央图标反馈，且不触发全屏）
        if (tapPendingRef.current) {
          window.clearTimeout(tapPendingRef.current.timer);
          tapPendingRef.current = null;
        }
        lastTapRef.current = null;
        toggleWithFeedback();
        return;
      }
      if (spdOpenRef.current) {
        // 倍速菜单打开时的第一次触屏点击只负责收起菜单，不作为双击的第一击
        setSpdOpen(false);
        lastTapRef.current = null;
        fsWakeRef.current();
        return;
      }
      lastTapRef.current = { t: now, x, y, touch: true };
      setSpdOpen(false);
      fsWakeRef.current();
      return;
    }
    if (prev && !prev.touch && now - prev.t <= 300 && Math.hypot(x - prev.x, y - prev.y) <= 56) {
      const p = tapPendingRef.current;
      if (p) {
        // 双击：取消第一次单击的延迟，改为切换全屏/退出全屏（不改变播放状态）
        window.clearTimeout(p.timer);
        tapPendingRef.current = null;
        lastTapRef.current = null;
        setSpdOpen(false);
        fullscreenRef.current();
        fsWakeRef.current();
        return;
      }
    }
    const pending = tapPendingRef.current;
    if (pending) {
      // 与上一次点击相距较远或超时：上一次按单击立即生效，再为本次重新计时
      window.clearTimeout(pending.timer);
      tapPendingRef.current = null;
      lastTapRef.current = null;
      toggleWithFeedback();
    }
    lastTapRef.current = { t: now, x, y, touch: false };
    const timer = window.setTimeout(() => {
      tapPendingRef.current = null;
      lastTapRef.current = null;
      toggleWithFeedback();
    }, 300);
    tapPendingRef.current = { timer, x, y };
  }, [toggleWithFeedback]);

  const isTouchLike = (e: ReactPointerEvent<HTMLDivElement>) => e.pointerType === 'touch' || e.pointerType === 'pen';

  const onStagePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!watchRef.current) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (isStageControlTarget(e.target)) {
      tapDownRef.current = null;
      return;
    }
    tapDownRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), touch: isTouchLike(e) };
  };
  const onStagePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = tapDownRef.current;
    if (!d || d.id !== e.pointerId) return;
    tapDownRef.current = null;
    if (!watchRef.current) return;
    if (performance.now() - d.t > 700) return;
    const touch = isTouchLike(e);
    // 手指触摸的容错略大于鼠标（拇指点按更容易轻微滑动）
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > (touch ? 22 : 14)) return;
    if (isStageControlTarget(e.target)) return;
    registerStageTap(e.clientX, e.clientY, touch);
  };
  const onStagePointerCancel = () => {
    tapDownRef.current = null;
  };

  useEffect(
    () => () => {
      window.clearTimeout(centerPulseTimerRef.current);
      if (tapPendingRef.current) window.clearTimeout(tapPendingRef.current.timer);
    },
    [],
  );

  // 空格键切换播放/暂停：输入框/文本域/倍速菜单与播放器外的交互控件不拦截
  useEffect(() => {
    let handled = false;
    const isSpace = (e: KeyboardEvent) => e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar';
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isSpace(e)) return;
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as Element | null;
      if (t && typeof t.closest === 'function') {
        if (t.closest('input, textarea, select, [contenteditable="true"], .spd-menu')) return;
        const inPlayer = !!t.closest('.w-player');
        const isRoot = t === document.body || t === document.documentElement;
        if (!inPlayer && !isRoot) return;
      }
      if (!watchRef.current) return;
      e.preventDefault();
      if (e.repeat) return;
      handled = true;
      toggleWithFeedback();
    };
    // 阻止聚焦在按钮上时空格 keyup 触发按钮自身的 click（避免与播放切换叠加成两次操作）
    const onKeyUp = (e: KeyboardEvent) => {
      if (!handled || !isSpace(e)) return;
      handled = false;
      e.preventDefault();
    };
    const onBlur = () => {
      handled = false;
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [toggleWithFeedback]);

  const seekTo = useCallback(
    (t: number) => {
      const s = watchRef.current;
      const v = videoRef.current;
      if (!s || !v) return;
      const max = dur > 0 ? dur : Math.max(s.position, t);
      const target = Math.max(0, Math.min(t, max));
      setEnded(false);
      driftStrikesRef.current = 0;
      applyingUntilRef.current = Date.now() + 1200;
      resetPlaybackRate();
      if (readyKeyRef.current === mediaKeyRef.current) {
        try {
          v.currentTime = target;
        } catch {}
      }
      setTcur(target);
      control({ action: 'seek', position: target }).catch((err) => toast(errText(err, '操作失败')));
    },
    [control, dur, resetPlaybackRate, toast],
  );

  /** 倍速切换：两端共享，服务端用旧倍速把进度推进到切换时刻后按新倍速继续 */
  const changeSpeed = useCallback(
    (raw: number) => {
      setSpdOpen(false);
      const s = watchRef.current;
      if (!s) return;
      const next = normSpeed(raw);
      if (normSpeed(s.speed) === next) return;
      applyingUntilRef.current = Date.now() + 1500;
      control({ action: 'speed', speed: next })
        .then((st) => {
          if (st) toast(next === 1 ? '已恢复 1.0x 倍速 · 两端同步' : `已切到 ${fmtSpeed(next)} 倍速 · 两端同步`);
        })
        .catch((err) => toast(errText(err, '倍速切换没有成功，请稍后再试')));
    },
    [control, toast],
  );

  const toggleMute = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.muted || volumeRef.current <= 0.001) {
      // 取消静音：音量为 0 时恢复到上一次非零音量（默认 100%）
      const vol = volumeRef.current > 0.001 ? volumeRef.current : Math.min(1, Math.max(0.01, lastVolRef.current || 1));
      if (vol !== volumeRef.current) setVolume(vol);
      try {
        v.volume = vol;
      } catch {}
      v.muted = false;
      setMuted(false);
      setMutedByPolicy(false);
    } else {
      v.muted = true;
      setMuted(true);
    }
    fsWakeRef.current();
  }, []);
  /** 拖动音量滑块（0~1，仅本端生效）；拖到 0 等同静音，拖离 0 自动解除静音 */
  const setVolumeTo = useCallback((raw: number) => {
    const v = videoRef.current;
    const vol = Math.max(0, Math.min(1, Math.round(raw * 100) / 100));
    if (v) {
      try {
        v.volume = vol;
      } catch {}
      try {
        v.muted = vol <= 0.001;
      } catch {}
    }
    setVolume(vol);
    setMuted(vol <= 0.001);
    setMutedByPolicy(false);
    fsWakeRef.current();
  }, []);
  const unmute = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    const vol = volumeRef.current > 0.001 ? volumeRef.current : Math.min(1, Math.max(0.01, lastVolRef.current || 1));
    if (vol !== volumeRef.current) setVolume(vol);
    try {
      v.volume = vol;
    } catch {}
    v.muted = false;
    setMuted(false);
    setMutedByPolicy(false);
  }, []);

  // 音量 / 静音状态同步到 video 元素；音量按浏览器本地保存（不影响对方）
  useEffect(() => {
    volumeRef.current = volume;
    if (volume > 0.001) lastVolRef.current = volume;
    const v = videoRef.current;
    if (v) {
      try {
        v.volume = volume;
      } catch {}
    }
    try {
      localStorage.setItem(VOL_KEY, String(volume));
    } catch {}
  }, [volume]);
  useEffect(() => {
    const v = videoRef.current;
    if (v) {
      try {
        v.muted = muted;
      } catch {}
    }
  }, [muted]);

  // 倍速浮层：点击外部或按 Esc 收起；换集/换片时自动收起
  useEffect(() => {
    if (!spdOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (spdMenuRef.current?.contains(t) || spdBtnRef.current?.contains(t)) return;
      setSpdOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSpdOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [spdOpen]);
  useEffect(() => {
    setSpdOpen(false);
  }, [watch?.workId, watch?.episodeToken]);

  const toggleFullscreen = useCallback(() => {
    const el = stageRef.current;
    if (!el) return;
    const seq = ++fsReqRef.current;
    // 页面内全屏兜底中 → 退出（同时取消旋转，恢复竖屏页面）
    if (cssFsRef.current) {
      setRotFs(false);
      if (sysRotRef.current) {
        setSysRot(false);
        unlockOrient();
      }
      setCssFs(false);
      return;
    }
    const d = document as Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => void };
    const nativeEl = document.fullscreenElement || d.webkitFullscreenElement || null;
    // 原生全屏中 → 退出
    if (nativeEl) {
      setRotFs(false);
      if (sysRotRef.current) {
        setSysRot(false);
        unlockOrient();
      }
      try {
        if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => {});
        else d.webkitExitFullscreen?.();
      } catch {}
      return;
    }
    // iPhone Safari 没有元素全屏 API：进入「页面内全屏」（CSS 铺满视口，保留自定义控制栏、弹幕与聊天）
    const req =
      (el as HTMLElement & { requestFullscreen?: () => Promise<void> | void; webkitRequestFullscreen?: () => Promise<void> | void }).requestFullscreen ||
      (el as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void }).webkitRequestFullscreen;
    if (!req) {
      setCssFs(true);
      return;
    }
    const fallback = () => {
      if (fsReqRef.current !== seq) return;
      if (document.fullscreenElement || d.webkitFullscreenElement) return;
      setCssFs(true);
    };
    let ret: unknown;
    try {
      ret = req.call(el);
    } catch {
      fallback();
      return;
    }
    if (ret && typeof (ret as Promise<void>).then === 'function') {
      (ret as Promise<void>).then(
        () => {
          if (fsReqRef.current !== seq) return;
          if (!document.fullscreenElement && !d.webkitFullscreenElement) fallback();
        },
        () => fallback(),
      );
    }
    // 某些内置浏览器/旧版 WebKit 接口存在但既不生效也不报错：稍后确认仍未进入原生全屏则用页面内全屏兜底
    window.setTimeout(() => {
      if (fsReqRef.current !== seq) return;
      if (!document.fullscreenElement && !d.webkitFullscreenElement && !cssFsRef.current) setCssFs(true);
    }, 450);
  }, []);
  fullscreenRef.current = toggleFullscreen;

  // 手动「旋转屏幕」按钮：
  // 1) 能原生全屏且支持 screen.orientation.lock：尝试真正的系统级横屏旋转（视口本身变成 844×390，等同于把手机横过来）；
  // 2) 系统没有真正转屏 / 不支持（iPhone Safari 等）：用「虚拟横屏视口」兜底 —— 把整块舞台设成横屏尺寸（宽=视口高、高=视口宽）
  //    并顺时针旋转 90° 铺满屏幕，内部用 fs-land 类按横屏布局完整重排（与系统横屏一致，视频 contain 完整显示）。
  // 再点一次：系统锁定 → 解锁；虚拟横屏 → 取消旋转。不在全屏时点击会同时进入全屏。
  const toggleRotate = () => {
    if (rotFsRef.current || sysRotRef.current) {
      setRotFs(false);
      if (sysRotRef.current) {
        setSysRot(false);
        unlockOrient();
      }
      fsWakeRef.current();
      return;
    }
    const el = stageRef.current;
    if (!el) return;
    const doc = document as Document & { webkitFullscreenElement?: Element | null };
    const req =
      (el as HTMLElement & { requestFullscreen?: () => Promise<void> | void; webkitRequestFullscreen?: () => Promise<void> | void }).requestFullscreen ||
      (el as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void }).webkitRequestFullscreen;
    const orient = (screen as unknown as { orientation?: { lock?: (o: string) => Promise<void> } }).orientation;
    const canLock = typeof req === 'function' && !!orient && typeof orient.lock === 'function';

    // 兜底：虚拟横屏视口（整屏旋转 90° 并按横屏布局重排）
    const goPseudo = () => {
      if (!document.fullscreenElement && !doc.webkitFullscreenElement) setCssFs(true);
      setRotFs(true);
      showRotTip('已旋转为横屏全屏：把手机横过来看；再点一次旋转按钮可转回竖屏');
      fsWakeRef.current();
    };

    // 1) 先尝试真正的系统级横屏（Android Chrome 等在原生全屏下支持方向锁定）
    if (canLock) {
      const seq = ++fsReqRef.current;
      const waitSystemRotate = () => {
        if (fsReqRef.current !== seq) return;
        let p: Promise<void> | void = undefined;
        try {
          p = orient!.lock!.call(orient, 'landscape');
        } catch {}
        const check = () => {
          window.setTimeout(() => {
            if (fsReqRef.current !== seq) return;
            const cur = readViewport();
            if (cur.w > cur.h * 1.05) {
              // 系统已真正转成横屏：视口本身就是横屏，整页按系统横屏布局重排，不再需要 CSS 旋转
              setSysRot(true);
              if (!document.fullscreenElement && !doc.webkitFullscreenElement) setCssFs(true);
              showRotTip('已切换为横屏全屏；再点一次旋转按钮可转回竖屏');
              fsWakeRef.current();
            } else {
              // 系统没有真正转屏（桌面浏览器 / 锁定被拒绝）：降级为虚拟横屏视口
              goPseudo();
            }
          }, 320);
        };
        if (p && typeof p.then === 'function') p.then(check, check);
        else check();
      };
      const isNativeFs = !!document.fullscreenElement || !!doc.webkitFullscreenElement;
      if (isNativeFs) {
        waitSystemRotate();
        return;
      }
      const fail = () => {
        if (fsReqRef.current !== seq) return;
        goPseudo();
      };
      let ret: Promise<void> | void;
      try {
        ret = req!.call(el);
      } catch {
        fail();
        return;
      }
      if (ret && typeof ret.then === 'function') ret.then(waitSystemRotate, fail);
      else waitSystemRotate();
      return;
    }

    // 2) 不支持系统方向锁定（iPhone Safari 等）：直接页面内全屏 + 虚拟横屏视口
    setRotFs(true);
    if (!isFs) toggleFullscreen();
    showRotTip('已旋转为横屏全屏：把手机横过来看；再点一次旋转按钮可转回竖屏');
    fsWakeRef.current();
  };

  // 进度条拖动（旋转 90° 时进度条在屏幕上是竖向的：本地 x 轴对应屏幕 y 轴，向下为正）
  const barRef = useRef<HTMLDivElement | null>(null);
  const dragTRef = useRef<number | null>(null);
  const [dragT, setDragT] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const ratioFromEvent = (clientX: number, clientY: number): number => {
    const el = barRef.current;
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    const raw = rotFsRef.current ? (clientY - r.top) / Math.max(1, r.height) : (clientX - r.left) / Math.max(1, r.width);
    return Math.max(0, Math.min(1, raw));
  };
  const onBarDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!watch || !dur) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}
    const t = ratioFromEvent(e.clientX, e.clientY) * dur;
    dragTRef.current = t;
    setDragT(t);
    setDragging(true);
  };
  const onBarMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragTRef.current === null) return;
    const t = ratioFromEvent(e.clientX, e.clientY) * dur;
    dragTRef.current = t;
    setDragT(t);
  };
  const onBarUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragTRef.current === null) return;
    const t = ratioFromEvent(e.clientX, e.clientY) * dur;
    dragTRef.current = null;
    setDragT(null);
    setDragging(false);
    seekTo(t);
  };
  // 键盘可访问性：进度条可聚焦，←/→（或 ↑/↓）每次 ±5s，Home/End 跳到开头/结尾（两端同步）
  const onBarKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!watch || !dur) return;
    if (e.key === 'Home') {
      e.preventDefault();
      seekTo(0);
      return;
    }
    if (e.key === 'End') {
      e.preventDefault();
      seekTo(Math.max(0, dur - 0.2));
      return;
    }
    let delta = 0;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') delta = 5;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') delta = -5;
    else return;
    e.preventDefault();
    const v = videoRef.current;
    // 以播放器当前实际进度为基准（比受 timeupdate 节流影响的 tCur 更准）；媒体未就绪时退回 tCur
    const base = dragTRef.current !== null ? dragTRef.current : v && mediaKeyRef.current && readyKeyRef.current === mediaKeyRef.current && Number.isFinite(v.currentTime) ? v.currentTime : tCur;
    seekTo(base + delta);
  };

  /* ------------------------------ 当前作品的选集（用于「下一集」） ------------------------------ */
  const detailCacheRef = useRef<Map<string, WatchDetail>>(new Map());
  const detailInflightRef = useRef<Map<string, Promise<WatchDetail>>>(new Map());
  const fetchDetail = useCallback((id: string): Promise<WatchDetail> => {
    const cached = detailCacheRef.current.get(id);
    if (cached) return Promise.resolve(cached);
    const going = detailInflightRef.current.get(id);
    if (going) return going;
    const p = api<{ work: WatchDetail }>(`/api/watch/detail?id=${encodeURIComponent(id)}`)
      .then((r) => {
        detailCacheRef.current.set(id, r.work);
        detailInflightRef.current.delete(id);
        return r.work;
      })
      .catch((err) => {
        detailInflightRef.current.delete(id);
        throw err;
      });
    detailInflightRef.current.set(id, p);
    return p;
  }, []);
  const [curEpisodes, setCurEpisodes] = useState<WatchEpisode[]>([]);
  const watchWorkId = watch?.workId || '';
  useEffect(() => {
    if (!watchWorkId) {
      setCurEpisodes([]);
      return;
    }
    let alive = true;
    fetchDetail(watchWorkId)
      .then((d) => {
        if (alive) setCurEpisodes(d.episodes || []);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [watchWorkId, fetchDetail]);
  const nextEpisode = useMemo(() => {
    if (!watch || !curEpisodes.length) return null;
    // 按集标识定位当前集在列表中的位置，下一集即列表里的下一条
    // （综艺同一期号有多条视频，按 number 比较会跳过同号或选错）
    const idx = curEpisodes.findIndex((e) => e.token === watch.episodeToken);
    if (idx >= 0) return curEpisodes[idx + 1] || null;
    return curEpisodes.find((e) => e.number > watch.episode) || null;
  }, [curEpisodes, watch]);
  const [switching, setSwitching] = useState(false);
  const switchRef = useRef(false);
  const goNext = () => {
    const s = watchRef.current;
    if (!s || switchRef.current) return;
    if (!nextEpisode) {
      toast('已经是最后一集了');
      return;
    }
    // 切集需要服务端向源站重新解析选集与线路，慢的时候要十几秒：给出明确反馈并防止重复点击
    switchRef.current = true;
    setSwitching(true);
    toast(`正在切到 ${nextEpisode.title}…`);
    control({ action: 'episode', episode: nextEpisode.number, episodeToken: nextEpisode.token })
      .then((st) => {
        if (st) toast(`已切到 ${st.episodeTitle || nextEpisode.title} · 两端同步`);
      })
      .catch((err) => toast(errText(err, '切集没有成功，请稍后再试')))
      .finally(() => {
        switchRef.current = false;
        setSwitching(false);
      });
  };

  /* ------------------------------ 片库与搜索 ------------------------------ */
  const [tab, setTab] = useState<TabKey>('series');
  const [query, setQuery] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [items, setItems] = useState<WatchWork[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setListLoading(true);
    setListError('');
    const url = query
      ? `/api/watch/search?q=${encodeURIComponent(query)}`
      : `/api/watch/catalog?kind=${tab}&limit=24`;
    api<{ items: WatchWork[] }>(url)
      .then((r) => {
        if (alive) setItems(r.items || []);
      })
      .catch((err) => {
        if (alive) {
          setItems([]);
          setListError(errText(err, '片库加载失败'));
        }
      })
      .finally(() => {
        if (alive) setListLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [tab, query, reloadTick]);

  // 网格列数（按容器宽度计算，用于把展开栏插在选中卡片所在行末尾）
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [cols, setCols] = useState(4);
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const calc = () => {
      const w = el.clientWidth;
      if (w <= 0) return;
      const c = w < 250 ? 1 : w < 470 ? 2 : Math.max(2, Math.floor((w + 14) / 178));
      setCols(Math.min(6, c));
    };
    calc();
    const ro = new ResizeObserver(calc);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  /* ------------------------------ 展开：选集 + 选源 ------------------------------ */
  const [selId, setSelId] = useState<string | null>(null);
  const selIdRef = useRef<string | null>(null);
  const [exp, setExp] = useState<{
    loading: boolean;
    error: string;
    work: WatchDetail | null;
    lines: WatchLine[];
    linesLoading: boolean;
    probing: boolean;
    probed: boolean;
    officialAuth: OfficialAuth;
    episode: number;
    episodeToken: string;
    lineKey: string;
  } | null>(null);
  const probeSeqRef = useRef(0);

  const closeExpand = () => {
    selIdRef.current = null;
    setSelId(null);
    setExp(null);
  };

  const pickDefaultLine = (lines: WatchLine[], wanted: string): string => {
    if (wanted && lines.some((l) => l.key === wanted)) return wanted;
    return lines.find((l) => l.selected)?.key || lines.find((l) => l.official)?.key || lines[0]?.key || '';
  };

  // 后台测速：对当前集的线路做健康检查（服务端实测第三方直链速度并排序），完成后更新列表与徽标；
  // 不打断用户已选线路（只有所选线路已不在新列表里时才回退到默认推荐线）。refresh=true 强制回源重取并重新测速。
  const probeLinesFor = (workId: string, token: string, refresh = false) => {
    if (!workId || !token) return;
    const seq = ++probeSeqRef.current;
    setExp((prev) => (prev && prev.episodeToken === token ? { ...prev, probing: true } : prev));
    api<{ lines: WatchLine[]; probedAt?: number; officialAuth?: OfficialAuth }>(`/api/watch/lines?token=${encodeURIComponent(token)}&probe=1${refresh ? '&refresh=1' : ''}`)
      .then((r) => {
        if (seq !== probeSeqRef.current || selIdRef.current !== workId) return;
        const nextLines = (r.lines || []).filter((l) => l && l.key);
        if (!nextLines.length) return;
        setExp((prev) => {
          if (!prev || prev.episodeToken !== token) return prev;
          const keep = nextLines.some((l) => l.key === prev.lineKey) ? prev.lineKey : pickDefaultLine(nextLines, '');
          return { ...prev, lines: nextLines, lineKey: keep, probing: false, probed: true, officialAuth: r.officialAuth || 'unknown' };
        });
      })
      .catch(() => {
        if (seq !== probeSeqRef.current) return;
        setExp((prev) => (prev && prev.episodeToken === token ? { ...prev, probing: false } : prev));
      });
  };

  const openCard = async (work: WatchWork) => {
    if (selIdRef.current === work.id) {
      closeExpand();
      return;
    }
    selIdRef.current = work.id;
    setSelId(work.id);
    const cur = watchRef.current;
    const sameWork = !!cur && cur.workId === work.id;
    const ep = sameWork && cur ? cur.episode : 1;
    const epTok = sameWork && cur ? cur.episodeToken : '';
    setExp({ loading: true, error: '', work: null, lines: [], linesLoading: true, probing: false, probed: false, officialAuth: 'unknown', episode: ep, episodeToken: epTok, lineKey: sameWork && cur ? cur.lineKey : '' });
    try {
      const d = await fetchDetail(work.id);
      if (selIdRef.current !== work.id) return;
      const epObj = (epTok && d.episodes.find((e) => e.token === epTok)) || d.episodes.find((e) => e.number === ep) || d.episodes[0];
      let lines: WatchLine[] = [];
      let officialAuth: OfficialAuth = 'unknown';
      try {
        const r = await api<{ lines: WatchLine[]; officialAuth?: OfficialAuth }>(`/api/watch/lines?token=${encodeURIComponent(epObj.token)}`);
        lines = r.lines || [];
        officialAuth = r.officialAuth || 'unknown';
      } catch {
        lines = [];
      }
      if (selIdRef.current !== work.id) return;
      setExp((prev) =>
        prev
          ? {
              ...prev,
              loading: false,
              work: d,
              episode: epObj.number,
              episodeToken: epObj.token,
              lines,
              linesLoading: false,
              probing: false,
              probed: false,
              officialAuth,
              lineKey: pickDefaultLine(lines, prev.lineKey),
              error: lines.length ? '' : '没有取到可用线路，请稍后再试',
            }
          : prev,
      );
      if (lines.length) probeLinesFor(work.id, epObj.token);
    } catch (err) {
      if (selIdRef.current === work.id) {
        setExp((prev) => (prev ? { ...prev, loading: false, linesLoading: false, probing: false, error: errText(err, '选集读取失败') } : prev));
      }
    }
  };

  const pickEpisode = async (epObj: WatchEpisode) => {
    const workId = selIdRef.current;
    const curWork = exp?.work;
    if (!curWork || !workId || !epObj?.token) return;
    const prevLine = exp.lineKey;
    setExp((prev) => (prev ? { ...prev, episode: epObj.number, episodeToken: epObj.token, linesLoading: true, probing: false, probed: false, officialAuth: 'unknown', error: '' } : prev));
    try {
      const r = await api<{ lines: WatchLine[]; officialAuth?: OfficialAuth }>(`/api/watch/lines?token=${encodeURIComponent(epObj.token)}`);
      if (selIdRef.current !== workId) return;
      const lines = r.lines || [];
      const officialAuth: OfficialAuth = r.officialAuth || 'unknown';
      setExp((prev) => {
        // 用户可能连续点了另一集：迟到的旧响应不能覆盖新选中的集
        if (!prev || prev.episodeToken !== epObj.token) return prev;
        return {
          ...prev,
          lines,
          linesLoading: false,
          probing: false,
          probed: false,
          officialAuth,
          lineKey: pickDefaultLine(lines, prevLine),
          error: lines.length ? '' : '没有取到可用线路，请稍后再试',
        };
      });
      if (lines.length) probeLinesFor(workId, epObj.token);
    } catch (err) {
      if (selIdRef.current === workId) {
        setExp((prev) => (prev && prev.episodeToken === epObj.token ? { ...prev, linesLoading: false, probing: false, error: errText(err, '线路读取失败') } : prev));
      }
    }
  };

  const pickLine = (key: string) => {
    setExp((prev) => (prev ? { ...prev, lineKey: key } : prev));
  };

  const epLabelOf = (d: WatchDetail, token: string): string => {
    const ep = token ? d.episodes.find((e) => e.token === token) : undefined;
    if (!ep) return '当前这一集';
    if (d.episodes.length === 1 && (d.kind === 'movie' || !ep.number)) return ep.title || '正片';
    return ep.title || `第 ${ep.number} 集`;
  };

  const goState = (): { label: string; disabled: boolean } => {
    if (!exp || !exp.work || !selId || !exp.episodeToken) return { label: '正在读取选集…', disabled: true };
    const epLabel = epLabelOf(exp.work, exp.episodeToken);
    const line = exp.lines.find((l) => l.key === exp.lineKey) || null;
    const lineName = line ? line.label : '';
    const cur = watch;
    if (exp.linesLoading) return { label: '正在读取线路…', disabled: true };
    if (!cur) {
      return { label: `▶ 开始播放 · ${epLabel}${lineName ? ` · ${lineName}` : ''}`, disabled: !line };
    }
    // 用 episodeToken 判断是否同一集（综艺同一期号会有多条视频）
    const same = cur.workId === selId && cur.episodeToken === exp.episodeToken && cur.lineKey === exp.lineKey;
    if (same) {
      if (cur.playing) return { label: '✓ 正在播放中', disabled: true };
      return { label: `▶ 继续播放 · ${epLabel}`, disabled: false };
    }
    if (cur.workId === selId && cur.episodeToken === exp.episodeToken) {
      return { label: `换到 ${lineName || '所选线路'}（两端同步）`, disabled: !line };
    }
    if (cur.workId === selId) {
      return { label: `切到 ${epLabel}${lineName ? ` · ${lineName}` : ''}（两端同步）`, disabled: !line };
    }
    return { label: `切到《${exp.work.title}》${epLabel}（两端同步）`, disabled: !line };
  };

  const doStart = async () => {
    if (!exp || !exp.work || !selId || !exp.episodeToken) return;
    const cur = watchRef.current;
    const same = !!cur && cur.workId === selId && cur.episodeToken === exp.episodeToken && cur.lineKey === exp.lineKey;
    try {
      if (same) {
        if (cur && cur.playing) return;
        if (ended || (dur > 0 && cur && cur.position >= dur - 0.5)) {
          // 停在结尾（已播完）：从 0 重播
          await control({ action: 'seek', position: 0 });
          await control({ action: 'play', position: 0 });
          toast('重新播放 · 两端同步');
          return;
        }
        await control({ action: 'play', position: cur ? cur.position : 0 });
        toast('继续播放 · 两端同步');
        return;
      }
      const epLabel = epLabelOf(exp.work, exp.episodeToken);
      if (cur && cur.workId === selId && cur.episodeToken === exp.episodeToken) {
        // 同一集只换线路：保留当前进度，不从头开始（上报本端当前播放点，服务端校验合理性后采用）
        const v = videoRef.current;
        const expPos = expectedOf(cur);
        const curPos = v && Number.isFinite(v.currentTime) ? v.currentTime : expPos;
        const pos = Math.abs(curPos - expPos) <= 5 ? curPos : expPos;
        const st = await control({ action: 'line', lineKey: exp.lineKey, position: pos });
        const lineName = st?.lineLabel || exp.lines.find((l) => l.key === exp.lineKey)?.label || '新线路';
        // 源站的备用线路列表会轮换：所选线路若已不在列表里，服务端会回退到默认线路，按实际结果提示
        toast(st && st.lineKey !== exp.lineKey ? `所选线路已失效，自动换到 ${lineName} · 两端同步` : `已换到 ${lineName} · 两端同步`);
        return;
      }
      if (cur && cur.workId === selId) {
        // 带上展开栏里选好的线路与集标识，避免「按钮写着新线路/新一集、实际沿用旧线路/同号第一集」
        await control({ action: 'episode', episode: exp.episode, episodeToken: exp.episodeToken, lineKey: exp.lineKey });
        toast(`已切到 ${epLabel} · 两端同步起播`);
        return;
      }
      await control({ action: 'start', workId: selId, episode: exp.episode, episodeToken: exp.episodeToken, lineKey: exp.lineKey });
      toast(`开始播放《${exp.work.title}》· 另一端会自动跟上`);
    } catch (err) {
      toast(errText(err, '起播没有成功，请换一条线路试试'));
    }
  };

  const pickTab = (k: TabKey) => {
    setTab(k);
    if (query) {
      setQuery('');
      setSearchInput('');
      closeExpand();
    }
  };

  const submitSearch = (e: FormEvent) => {
    e.preventDefault();
    const q = searchInput.trim();
    closeExpand();
    setQuery(q);
  };

  const clearSearch = () => {
    setSearchInput('');
    setQuery('');
    closeExpand();
  };

  /* ------------------------------ 聊天与弹幕 ------------------------------ */
  const [chat, setChat] = useState<ChatLine[]>([]);
  const [chatText, setChatText] = useState('');
  const [danmuOn, setDanmuOn] = useState(true);
  const danmuRef = useRef(true);
  danmuRef.current = danmuOn;
  const danmuLayerRef = useRef<HTMLDivElement | null>(null);
  const msgsRef = useRef<HTMLDivElement | null>(null);
  const helloDoneRef = useRef(false);

  const flyDanmu = useCallback((text: string, mine: boolean) => {
    const layer = danmuLayerRef.current;
    if (!layer) return;
    while (layer.children.length > 14) layer.removeChild(layer.firstChild as Node);
    const el = document.createElement('span');
    el.className = `danmu${mine ? ' mine' : ''}`;
    el.textContent = text;
    el.style.top = `${8 + Math.random() * 58}%`;
    el.style.animationDuration = `${Math.max(6, 9 + Math.random() * 3)}s`;
    layer.appendChild(el);
    window.setTimeout(() => {
      el.remove();
    }, 13000);
  }, []);

  useEffect(() => {
    let alive = true;
    api<{ messages: WatchMessage[] }>('/api/watch/messages')
      .then((r) => {
        if (!alive) return;
        const hist: ChatLine[] = (r.messages || []).map((m) => ({
          id: m.id,
          kind: 'chat',
          userId: m.userId,
          displayName: m.displayName,
          text: m.text,
          at: m.at,
        }));
        setChat((prev) => {
          const have = new Set(prev.map((m) => m.id));
          return [...hist.filter((m) => !have.has(m.id)), ...prev].sort((a, b) => a.at - b.at);
        });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const sock = getSocket();
    const onState = (p: { state: WatchState | null; serverNow: number }) => applyServer(p.state, p.serverNow);
    const onChat = (p: { message: WatchMessage }) => {
      const m = p.message;
      if (!m?.id) return;
      const mine = m.userId === userRef.current.id;
      setChat((prev) => (prev.some((x) => x.id === m.id) ? prev : [...prev, { id: m.id, kind: 'chat', userId: m.userId, displayName: m.displayName, text: m.text, at: m.at }]));
      if (danmuRef.current) flyDanmu(m.text, mine);
    };
    const onNotice = (p: { kind?: string; text?: string; at?: number }) => {
      if (!p?.text) return;
      const at = p.at || Date.now();
      setChat((prev) => [
        ...prev,
        { id: `n-${at}-${Math.random().toString(36).slice(2, 8)}`, kind: p.kind === 'enter' ? 'enter' : 'sys', text: p.text as string, at },
      ]);
    };
    const onPresence = (p: { onlineUserIds?: string[] }) => {
      if (!Array.isArray(p?.onlineUserIds)) return;
      setRoom((prev) => (prev ? { ...prev, onlineUserIds: p.onlineUserIds as string[] } : prev));
    };
    const mergeMessages = (list: WatchMessage[]) => {
      if (!Array.isArray(list) || !list.length) return;
      setChat((prev) => {
        const have = new Set(prev.map((m) => m.id));
        const add: ChatLine[] = list
          .filter((m) => m?.id && !have.has(m.id))
          .map((m) => ({ id: m.id, kind: 'chat' as const, userId: m.userId, displayName: m.displayName, text: m.text, at: m.at }));
        if (!add.length) return prev;
        return [...prev, ...add].sort((a, b) => a.at - b.at);
      });
    };
    const syncState = () => {
      api<{ state: WatchState | null; serverNow: number }>('/api/watch/state')
        .then((r) => {
          if (r) applyServer(r.state, r.serverNow);
        })
        .catch(() => {});
    };
    const refetchChat = () => {
      api<{ messages: WatchMessage[] }>('/api/watch/messages')
        .then((r) => mergeMessages(r.messages || []))
        .catch(() => {});
    };
    // 断线重连（切网/锁屏/弱网）：Socket.IO 自动重连并会由服务端重新加入书房房间，
    // 这里补发 hello 并主动拉一次最新观看状态与错过的聊天记录，避免重连后停在旧进度、漏消息。
    let wasConnected = sock.connected;
    const onConnect = () => {
      if (wasConnected) {
        sock.emit('watch:hello', {}, (res: { ok?: boolean }) => {
          if (res?.ok) {
            syncState();
            refetchChat();
          }
        });
      }
      wasConnected = true;
    };
    sock.on('connect', onConnect);
    sock.on('watch:state', onState);
    sock.on('watch:chat', onChat);
    sock.on('watch:notice', onNotice);
    sock.on('room:presence', onPresence);
    sock.emit('watch:hello', {}, (res: { ok?: boolean }) => {
      if (res?.ok) {
        if (!helloDoneRef.current) {
          helloDoneRef.current = true;
          setChat((prev) => [
            ...prev,
            { id: `self-enter-${Date.now()}`, kind: 'enter', text: `${userRef.current.displayName} 进入了一起看视频`, at: Date.now() },
          ]);
        }
        // 补齐 HTTP 历史请求与 socket 订阅之间的消息空窗（按 id 去重）
        refetchChat();
      }
    });
    return () => {
      sock.off('connect', onConnect);
      sock.off('watch:state', onState);
      sock.off('watch:chat', onChat);
      sock.off('watch:notice', onNotice);
      sock.off('room:presence', onPresence);
    };
  }, [applyServer, flyDanmu]);

  useEffect(() => {
    const el = msgsRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chat.length]);

  const sendChat = (e: FormEvent) => {
    e.preventDefault();
    const text = chatText.trim();
    if (!text) return;
    const prev = chatText;
    setChatText('');
    getSocket().emit('watch:chat', { text: text.slice(0, 200) }, (res: { ok?: boolean; error?: string }) => {
      if (!res?.ok) {
        toast(res?.error || '发送失败');
        setChatText(prev);
      }
    });
  };

  /* ------------------------------ 渲染数据 ------------------------------ */
  const isPlaying = !!watch?.playing;
  const curSpeed = normSpeed(watch?.speed);
  const volPct = Math.round(volume * 100);
  const silent = muted || volume <= 0.001;
  const shownPos = dragT !== null ? dragT : tCur;
  const pct = dur > 0 ? Math.max(0, Math.min(1, shownPos / dur)) : 0;
  const bufPct = Math.max(0, Math.min(1, buf || 0));
  const absDrift = drift === null ? 0 : Math.abs(drift);
  const stallSlow = stallMs >= 6000;
  const inStall = stallSinceRef.current > 0;
  // 缓冲/卡顿/加载/出错时不显示偏差胶囊：此时偏差不是「没对齐」，而是画面停住了，显示「我慢了」只会误导
  const chipState: 'ok' | 'warn' | 'paused' | 'hidden' = !watch
    ? 'hidden'
    : mediaLoading || inStall || stallMs > 0 || buffering || !!mediaError
      ? 'hidden'
      : !watch.playing
        ? 'paused'
        : drift === null
          ? 'ok'
          : absDrift > CHIP_WARN
            ? 'warn'
            : 'ok';
  // 服务端记录停在结尾附近即视为「已播完」：对端播放器本地 video 不会触发 ended，仍需与播完端保持一致文案
  const atEnd = !!watch && !watch.playing && dur > 0 && watch.position >= dur - 0.6;
  // 中央常驻播放/重播图标：暂停且非加载/缓冲/出错时显示；播放中仅在切换瞬间显示脉冲反馈
  const centerPersistent: 'play' | 'replay' | null =
    watch && !isPlaying && !mediaError && !mediaLoading && !stallSlow && !buffering && !inStall
      ? (ended || atEnd ? 'replay' : 'play')
      : null;
  const centerKind = centerPulse?.kind || centerPersistent;
  const chipText = !watch
    ? ''
    : !watch.playing
      ? ended || atEnd
        ? '已播完 · 两端同步'
        : '已暂停 · 两端同步'
      : drift === null
        ? '同步中'
        : absDrift > CHIP_WARN
          ? `偏差 ${absDrift.toFixed(1)}s · ${drift && drift > 0 ? '我快了' : '我慢了'}`
          : `同步中 · 偏差 ${absDrift.toFixed(1)}s`;
  const gs = goState();
  const selWork = exp?.work || null;
  const selPos = selId ? items.findIndex((w) => w.id === selId) : -1;
  const rowStart = selPos >= 0 ? Math.floor(selPos / cols) * cols : -1;
  const rowEnd = rowStart >= 0 ? Math.min(items.length - 1, rowStart + cols - 1) : -1;
  const titleSub = watch
    ? `${watch.episodeTitle} · ${watch.lineLabel}`
    : '晚间书房里两个人共用这一块屏幕';
  const nowMain = watch ? `正在看：《${watch.title}》${watch.episodeTitle} · ${watch.lineLabel}` : '还没有人放片 · 从下面挑一部开播';
  const catLabel = CATS.find((c) => c.key === tab)?.label || '电视剧';

  // 虚拟横屏（旋转 90°）时：舞台本地（横屏）尺寸 = 视口高 × 视口宽，旋转后恰好铺满整块竖屏；弹幕飞行距离 --dm-w 也按舞台宽算
  const stageStyle = rotFs
    ? ({ '--fs-rw': `${vp.h}px`, '--fs-rh': `${vp.w}px`, '--dm-w': `${vp.h}px` } as CSSProperties)
    : undefined;
  // 横屏布局（与手机系统横屏完全一致）：
  // - 真实横屏全屏：视口本身就是横屏且为手机矮屏（高 ≤ 500）；
  // - 虚拟横屏：旋转后本地宽高对调（本地高 = 竖屏视口宽 ≤ 500 视为手机屏）。
  // 两者共用同一套 .fs-land 样式，保证旋转后的布局/控件尺寸与系统横屏一致，且不受竖屏 max-width 媒体查询干扰。
  const fsLand = rotFs ? vp.w <= 500 : isFs && !portraitVp && vp.h <= 500;

  // 全屏沉浸：播放中 3.5 秒无操作 → 进度条 / 控制栏 / 标题栏 / 弹幕输入框一起淡出；
  // 暂停、拖拽进度、缓冲/卡顿、出错或正在输入弹幕时不收起（参考 B 站/YouTube 全屏播放器的行为）。
  // 用「最近操作时间 + 定时检查」而不是每次状态变化重置定时器，避免缓冲抖动把自动隐藏一直往后推。
  fsCanHideRef.current = !!watch?.playing && !dragging && !chatText && !stallSlow && !mediaError && !mediaLoading && !buffering && !spdOpen;
  useEffect(() => {
    if (!isFs) {
      fsIdleRef.current = false;
      setFsIdle(false);
      return;
    }
    fsActiveAtRef.current = Date.now();
    const wake = () => {
      fsActiveAtRef.current = Date.now();
      if (fsIdleRef.current) {
        fsIdleRef.current = false;
        setFsIdle(false);
      }
    };
    fsWakeRef.current = wake;
    const events = ['pointermove', 'pointerdown', 'touchstart', 'keydown', 'wheel'];
    for (const n of events) document.addEventListener(n, wake, { passive: true });
    const tick = () => {
      const ae = document.activeElement as HTMLElement | null;
      const typing = !!(ae && typeof ae.closest === 'function' && ae.closest('.fs-chat'));
      if (!fsCanHideRef.current || typing) {
        // 暂停/缓冲/卡顿/输入中不累计无操作时间；回到播放态后重新计时
        fsActiveAtRef.current = Date.now();
        if (fsIdleRef.current) {
          fsIdleRef.current = false;
          setFsIdle(false);
        }
        return;
      }
      if (!fsIdleRef.current && Date.now() - fsActiveAtRef.current >= FS_CTL_HIDE_MS) {
        fsIdleRef.current = true;
        setFsIdle(true);
      }
    };
    const iv = window.setInterval(tick, 250);
    return () => {
      window.clearInterval(iv);
      for (const n of events) document.removeEventListener(n, wake);
    };
  }, [isFs]);

  const renderExpand = () => {
    if (!exp || !selId) return null;
    const work = exp.work;
    const base = (work || items.find((w) => w.id === selId)) as WatchWork | undefined;
    if (!base) return null;
    const poster = work?.poster || base.poster || '';
    const epList = work?.episodes || [];
    // 综艺每期常带多条视频（同一集号重复），或其它片源出现重号时：
    // 按钮改为展示完整标题（宽按钮，超长省略 + 悬停看全），不能只显示一个数字
    const dupNumbers = new Set(epList.map((e) => e.number)).size < epList.length;
    const wideEps = work?.kind === 'variety' || dupNumbers;
    return (
      <div className="expand" id="expand">
        <div className="ex-head">
          <div className="ex-poster">
            {poster ? (
              <img src={imgUrl(poster)} alt="" onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} />
            ) : null}
          </div>
          <div className="ex-t">
            <b>{work?.title || base.title}</b>
            {watch?.workId === selId ? <span className="badge ok">正在看</span> : null}
            <div className="m">
              {metaLine({ year: work?.year ?? base.year, kind: work?.kind || base.kind, remarks: work?.remarks || base.remarks, episodes: work?.episodeCount || base.episodes })}
              {work ? ` · 共 ${work.episodes.length} ${unitOf(work.kind)} · ${exp.lines.length || orSans} 条线路` : ''}
            </div>
          </div>
          <button type="button" className="x" onClick={closeExpand} aria-label="收起"><IcoClose /></button>
        </div>

        {exp.loading ? (
          <div className="ex-state">正在读取选集…</div>
        ) : !work ? (
          <div className="ex-state err">{exp.error || '选集读取失败'}<button type="button" className="retry-link" onClick={() => { const w = items.find((x) => x.id === selId); if (w) { selIdRef.current = null; openCard(w); } }}>重试</button></div>
        ) : (
          <>
            <div className="ex-row">
              <div className="lab">选集</div>
              <div className={`eps${wideEps ? ' wide' : ''}`} role="group" aria-label="选集">
                {work.episodes.map((ep) => {
                  // 以集标识 token 判断选中/正在看：综艺同号多集时不会把同号的所有期都点亮
                  const isOn = exp.episodeToken === ep.token;
                  const isCur = watch?.workId === selId && watch.episodeToken === ep.token;
                  const label = wideEps ? ep.title || `第 ${ep.number} 集` : work.episodes.length === 1 && work.kind === 'movie' ? '正片' : ep.number;
                  return (
                    <button
                      key={ep.token}
                      type="button"
                      className={`ep${wideEps ? ' wide' : ''}${isOn ? ' on' : ''}${isCur ? ' cur' : ''}`}
                      title={`${ep.title}${isCur ? '（正在看）' : ''}`}
                      aria-pressed={isOn}
                      onClick={() => pickEpisode(ep)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="ex-row">
              <div className="lab">选源</div>
              <div className="srcs" role="group" aria-label="播放线路">
                {exp.linesLoading ? (
                  <div className="ex-state">正在读取线路…</div>
                ) : exp.lines.length === 0 ? (
                  <div className="ex-state err">{exp.error || '暂时没有可用线路'}</div>
                ) : (
                  exp.lines.map((l) => {
                    const hb = lineHealthBadge(l);
                    const hTitle = lineHealthTitle(l);
                    const needLogin = !!l.official && exp.officialAuth === 'login_required';
                    const kindText = l.official
                      ? `官方线路 · ${l.quality || '高清'} · ${l.kind === 'm3u8' ? 'HLS' : 'MP4'}`
                      : `第三方备用线路 · m3u8 直连${lineHealthDesc(l)}`;
                    return (
                      <button
                        key={l.key}
                        type="button"
                        className={`src${exp.lineKey === l.key ? ' on' : ''}${needLogin ? ' needlogin' : ''}`}
                        title={`${l.label} · ${l.kind === 'm3u8' ? (l.official ? '官方 HLS 线路' : '第三方 m3u8 直连') : '官方线路 MP4'}${needLogin ? ' · 片源站要求登录（一般仅前几集可免费试看），播放时会自动改用备用线路' : ''}${hTitle ? ` · ${hTitle}` : ''}`}
                        onClick={() => pickLine(l.key)}
                      >
                        <span className="radio" />
                        <span className="sname">
                          <b>{l.label}</b>
                          <span className="sd">{kindText}{needLogin ? ' · 片源站要求登录（试看集除外），播放时会自动改用备用线路' : ''}</span>
                        </span>
                        <span className="st">
                          {needLogin ? <span className="badge warn">需登录</span> : hb ? <span className={`badge ${hb.cls}`}>{hb.text}</span> : null}
                          {l.selected ? <span className="badge ok">推荐</span> : l.official ? <span className="badge ok">官方</span> : <span className="badge mut">备用</span>}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
            <div className="ex-act">
              <button type="button" className="btn-primary" disabled={gs.disabled || exp.linesLoading} onClick={doStart}>{gs.label}</button>
              <div className="hint">
                {exp.error && !exp.linesLoading
                  ? exp.error
                  : exp.lines.length
                    ? `${exp.officialAuth === 'login_required' ? '本集官方线路需登录片源站（一般仅前几集可免费试看），播放时会自动改用备用线路。' : ''}已选：${epLabelOf(work, exp.episodeToken)} · ${exp.lines.find((l) => l.key === exp.lineKey)?.label || ''}（共 ${exp.lines.length} 条线路${exp.probing ? ' · 正在实测各线路速度…' : exp.probed ? ' · 已按实测速度排序' : ''}）`
                    : '选好集数与线路后，这块屏幕会对书房里的两个人同时起播'}
              </div>
              {exp.lines.length && !exp.linesLoading ? (
                <button
                  type="button"
                  className="probe-btn"
                  disabled={exp.probing}
                  title="重新向源站拉取最新线路并实测各条线路的速度（流畅/可用/较慢/不可用）"
                  onClick={() => {
                    if (selId && exp.episodeToken) probeLinesFor(selId, exp.episodeToken, true);
                  }}
                >
                  {exp.probing ? '测速中…' : '重新测速'}
                </button>
              ) : null}
            </div>
          </>
        )}
      </div>
    );
  };

  /* ------------------------------ 渲染 ------------------------------ */

  return (
    <div className="watch-view">
      <header className="wtop">
        <div className="wtop-in">
          <button className="backbtn" type="button" title="返回书房的娱乐天地" onClick={onBack}>
            <IcoBack />
            书房
          </button>
          <div className="wtitle">
            <b>一起看视频</b>
            <span className="wsub"><i />{room?.name || '书房'} · 已连接 · {onlineCount} 人在线</span>
          </div>
          <span className="wtop-sp" />
          <div className="ctl-group">
            <span className="ctl-lab">聊天位置</span>
            <div className="seg" role="group" aria-label="聊天位置">
              <button type="button" className={layout === 'below' ? 'on' : ''} title="仿 B 站直播的弹幕区：聊天框小，放在播放器正下方" onClick={() => setLayout('below')}>视频下方</button>
              <button type="button" className={layout === 'side' ? 'on' : ''} title="仿 B 站直播网页版：右侧窄聊天栏，与播放器并排" onClick={() => setLayout('side')}>直播式侧栏</button>
            </div>
          </div>
        </div>
      </header>

      <div className={`watch-wrap lay-${layout}`}>
        {/* ---------- 播放器 ---------- */}
        <section className="w-player" aria-label="一起看播放器">
          <div
            className={`stage${watch ? '' : ' idle'}${watch && !watch.playing ? ' paused' : ''}${isFs && fsIdle ? ' fs-idle' : ''}${cssFs ? ' fs-css' : ''}${fsLand ? ' fs-land' : ''}${rotFs ? ' fs-rot' : ''}`}
            style={stageStyle}
            ref={stageRef}
            data-rot={rotFs ? '1' : sysRot ? 'sys' : '0'}
            data-land={fsLand ? '1' : '0'}
            onPointerDown={onStagePointerDown}
            onPointerUp={onStagePointerUp}
            onPointerCancel={onStagePointerCancel}
          >
            <video
              ref={videoRef}
              className="w-video"
              playsInline
              preload="auto"
              style={{ opacity: watch ? 1 : 0 }}
              onLoadedMetadata={onVideoMeta}
              onCanPlay={onVideoCanPlay}
              onTimeUpdate={onTimeUpdate}
              onPlay={onVideoPlay}
              onPause={onVideoPause}
              onSeeked={onVideoSeeked}
              onEnded={onVideoEnded}
              onError={onVideoError}
              onWaiting={onVideoWaiting}
              onPlaying={onVideoPlaying}
            />
            <div className="p-scrim" />

            <div className="p-top">
              <div className="p-title">
                <span>{watch ? `《${watch.title}》` : '一起看视频'}</span>
                <small>{titleSub}</small>
              </div>
              <div className="p-presence">
                <span className="avs">
                  {members.map((m) => (
                    <span key={m.id} className={`av ${m.id === user.id ? 'me' : 'su'}`}>{Array.from(m.displayName || '读')[0]}</span>
                  ))}
                </span>
                <span className="p-online"><b>{onlineCount}</b> 人在线</span>
              </div>
            </div>

            {!watch ? (
              <div className="p-idle">
                <div className="ring">▶</div>
                <b>还没有人放片</b>
                <span>从下面挑一部，点开选好集数和线路，这块屏幕就会对书房里的两个人同时起播。</span>
              </div>
            ) : null}

            {watch && mediaLoading && !mediaError && !stallSlow ? (
              <div className="w-loading"><span className="spin" />正在接通片源…</div>
            ) : null}

            {watch && !mediaLoading && !mediaError && !stallSlow && (buffering || inStall) ? (
              <div className="w-loading small"><span className="spin" />{inStall ? '线路较慢，缓冲中…' : '缓冲中…'}</div>
            ) : null}

            {watch && !mediaError && stallSlow ? (
              <div className="w-stall" role="status">
                <b>这条线路加载有点慢</b>
                <span>可能线路信号不稳定，已经卡了 {Math.max(1, Math.round(stallMs / 1000))} 秒。可以换一条线路，或再等等（再等 30 秒仍卡住会自动换线）。</span>
                <div className="w-error-act">
                  <button type="button" onClick={() => switchFallbackRef.current(true)}>换一条线路</button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => {
                      stallSnoozeUntilRef.current = Date.now() + 30000;
                      setStallMs(0);
                      toast('好的，再等一会儿；仍卡住会自动换线路');
                    }}
                  >
                    再等等
                  </button>
                  <button type="button" className="ghost" onClick={manualRetry}>重新加载</button>
                </div>
              </div>
            ) : null}

            {watch && mediaError ? (
              <div className="w-error">
                <b>播放出了点问题</b>
                <span>{mediaError}</span>
                <div className="w-error-act">
                  <button type="button" onClick={manualRetry}>重试</button>
                  {selId !== watch.workId ? (
                    <button type="button" className="ghost" onClick={() => { const w = items.find((x) => x.id === watch.workId); if (w) openCard(w); else toast('请在下方片库中找到这部片，展开后更换线路'); }}>换线路</button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {watch && mutedByPolicy ? (
              <button type="button" className="w-unmute" onClick={unmute}>
                <IcoMute />
                浏览器已静音自动播放 · 点此开启声音
              </button>
            ) : null}

            {/* 全屏时聊天栏在舞台外不可见：弹幕输入框收进底部控制区（进度条正上方），
                与控制栏一起在无操作 3.5s 后淡出，点一下画面再出现，不长期遮挡字幕 */}
            <div className="p-ctl">
              {isFs ? (
                <form className="fs-chat" autoComplete="off" onSubmit={sendChat}>
                  <input
                    type="text"
                    maxLength={200}
                    enterKeyHint="send"
                    placeholder="发个弹幕…（回车发送）"
                    aria-label="全屏弹幕输入"
                    value={chatText}
                    onChange={(e) => setChatText(e.target.value)}
                    onFocus={() => fsWakeRef.current()}
                    onBlur={() => fsWakeRef.current()}
                  />
                  <button type="submit" aria-label="发送弹幕">发送</button>
                </form>
              ) : null}
              <div
                className={`bar${dragging ? ' drag' : ''}`}
                ref={barRef}
                onPointerDown={onBarDown}
                onPointerMove={onBarMove}
                onPointerUp={onBarUp}
                onPointerCancel={onBarUp}
                role="slider"
                aria-label="播放进度"
                aria-orientation="horizontal"
                aria-valuemin={0}
                aria-valuemax={Math.round(dur)}
                aria-valuenow={Math.round(shownPos)}
                aria-valuetext={`${fmtTime(shownPos)} / ${fmtTime(dur)}`}
                tabIndex={0}
                onKeyDown={onBarKey}
              >
                <div className="track"><div className="buf" style={{ width: `${bufPct * 100}%` }} /><div className="fill" style={{ width: `${pct * 100}%` }} /></div>
                <div className="knob" style={{ left: `${pct * 100}%` }} />
              </div>
              <div className="ctl-row">
                <button className="iconbtn" type="button" title="播放 / 暂停（两端同步）" aria-label={isPlaying ? '暂停（两端同步）' : '播放（两端同步）'} disabled={!watch} onClick={togglePlay}>
                  {isPlaying ? <IcoPause /> : <IcoPlay />}
                </button>
                <button className={`iconbtn${switching ? ' busy' : ''}`} type="button" title={switching ? '正在切到下一集…' : '下一集（两端同步）'} aria-label="下一集（两端同步）" disabled={!watch || !nextEpisode || switching} onClick={goNext}>
                  {switching ? <span className="spin" /> : <IcoNext />}
                </button>
                <span className="time"><span>{fmtTime(shownPos)}</span> / <span>{fmtTime(dur)}</span></span>
                {chipState !== 'hidden' ? (
                  <span className={`syncchip ${chipState}`}><i className="dot" /><span>{chipText}</span></span>
                ) : null}
                {chipState === 'warn' ? (
                  <button className="alignbtn" type="button" onClick={() => { const s = watchRef.current; if (s) seekTo(expectedOf(s)); }}>一键对齐</button>
                ) : null}
                <span className="ctl-sp" />
                {watch ? (
                  <>
                    <button
                      ref={spdBtnRef}
                      className={`spdbtn${curSpeed !== 1 ? ' on' : ''}`}
                      type="button"
                      title="播放倍速（两端同速）"
                      aria-label={`播放倍速，当前 ${fmtSpeed(curSpeed)}`}
                      aria-haspopup="menu"
                      aria-expanded={spdOpen}
                      onClick={() => setSpdOpen((v) => !v)}
                    >
                      {fmtSpeed(curSpeed)}
                    </button>
                    <div className={`vol${silent ? ' off' : ''}`}>
                      <button
                        className="iconbtn ghost"
                        type="button"
                        title={silent ? `开启声音（当前音量 ${volPct}%）` : `静音（当前音量 ${volPct}%）`}
                        aria-label={silent ? '开启声音' : '静音'}
                        onClick={toggleMute}
                      >
                        {silent ? <IcoMute /> : volume < 0.5 ? <IcoVolLow /> : <IcoVol />}
                      </button>
                      <input
                        className="vrange"
                        type="range"
                        min={0}
                        max={100}
                        step={1}
                        value={volPct}
                        style={{ '--v': `${volPct}%` } as CSSProperties}
                        title={`音量 ${volPct}%`}
                        aria-label="音量"
                        aria-valuetext={`${volPct}%`}
                        onChange={(e) => setVolumeTo(Number(e.currentTarget.value) / 100)}
                      />
                    </div>
                  </>
                ) : null}
                {portraitVp || rotFs || sysRot ? (
                  <button
                    className={`iconbtn ghost rotbtn${rotFs || sysRot ? ' on' : ''}`}
                    type="button"
                    title={rotFs || sysRot ? '转回竖屏方向' : '旋转屏幕（横屏全屏，把手机横过来看）'}
                    aria-label={rotFs || sysRot ? '转回竖屏方向' : '旋转屏幕'}
                    aria-pressed={rotFs || sysRot}
                    onClick={toggleRotate}
                  >
                    <IcoRotate />
                  </button>
                ) : null}
                <button className="iconbtn ghost" type="button" title={isFs ? '退出全屏' : '全屏'} aria-label={isFs ? '退出全屏' : '全屏'} onClick={toggleFullscreen}>
                  <IcoFull />
                </button>
              </div>
              {spdOpen && watch ? (
                <div className="spd-menu" role="menu" aria-label="播放倍速" ref={spdMenuRef}>
                  {SPEEDS.slice()
                    .reverse()
                    .map((sp) => {
                      const on = Math.abs(curSpeed - sp) < 0.001;
                      return (
                        <button
                          key={sp}
                          type="button"
                          role="menuitemradio"
                          aria-checked={on}
                          className={`spd-opt${on ? ' on' : ''}`}
                          onClick={() => changeSpeed(sp)}
                        >
                          {fmtSpeed(sp)}
                        </button>
                      );
                    })}
                </div>
              ) : null}
            </div>

            <div className="danmu-layer" ref={danmuLayerRef} aria-hidden="true" />
            {watch && centerKind ? (
              <div
                className={`p-center${centerPulse ? ' show pulse' : ' show persistent'}${centerPulse ? ` ${centerPulse.kind}` : ''}`}
                key={centerPulse ? `pulse-${centerPulse.n}` : `idle-${centerKind}`}
                aria-hidden={centerPulse ? 'true' : undefined}
              >
                <button
                  type="button"
                  className="p-center-btn"
                  tabIndex={centerPulse ? -1 : 0}
                  aria-label={centerKind === 'replay' ? '重新播放' : centerKind === 'pause' ? '暂停' : '播放'}
                  title={centerPulse ? undefined : centerKind === 'replay' ? '重新播放（空格）' : '播放（空格）'}
                  onClick={centerPulse ? undefined : onCenterPlayClick}
                >
                  {centerKind === 'pause' ? <IcoCenterPause /> : centerKind === 'replay' ? <IcoCenterReplay /> : <IcoCenterPlay />}
                </button>
              </div>
            ) : null}

          </div>

          <div className="pmeta">
            <div className="now">
              <span className={`live-dot${watch ? (watch.playing ? ' ok' : ' warn') : ''}`} />
              <span className="n-main">{nowMain}</span>
            </div>
            {watch && lineHint && lineHint.token === watch.episodeToken && lineHint.lineKey === watch.lineKey ? (
              <span className="linehint">
                <button
                  type="button"
                  className="lh-go"
                  onClick={switchToSuggestedLine}
                  title="当前第三方线路实测偏慢，切换到更快的线路（两端同步）"
                >
                  当前线路偏慢 · 换到「{lineHint.targetLabel}」
                </button>
                <button type="button" className="lh-x" aria-label="忽略换线建议" title="忽略" onClick={dismissLineHint}>×</button>
              </span>
            ) : null}
            <span className="meta-sp" />
            <span className="meta-note">{watch ? '进度以书房服务器时间为准，两端自动对齐' : '片源来自 kanju42.com，播放时两端各自直连 CDN'}</span>
          </div>
        </section>

        {/* ---------- 聊天框（B 站直播弹幕区样式） ---------- */}
        <aside className="w-chat" aria-label="一起看聊天">
          <div className="chat">
            <div className="chat-h">
              <span className="ch-t">聊天</span>
              <span className="ch-cnt"><i />{onlineCount} 人在线</span>
              <span className="ch-sp" />
              <button className={`ch-opt${danmuOn ? '' : ' off'}`} type="button" aria-pressed={danmuOn} title="弹幕开关" onClick={() => setDanmuOn((v) => !v)}>
                弹幕 {danmuOn ? '开' : '关'}
              </button>
            </div>
            <div className="msgs" ref={msgsRef}>
              {chat.length === 0 ? <div className="chat-empty">边看边聊，发一句弹幕吧</div> : null}
              {chat.map((m) =>
                m.kind === 'chat' ? (
                  <div key={m.id} className="ln">
                    <span className={`un ${m.userId === user.id ? 'me' : 'su'}`}>{m.displayName}：</span>
                    <span className="tx">{m.text}</span>
                  </div>
                ) : (
                  <div key={m.id} className={`sysln${m.kind === 'enter' ? ' enter' : ''}`}>
                    <span><i className="tm">{hm(m.at)}</i>{m.text}</span>
                  </div>
                ),
              )}
            </div>
            <form className="chat-f" autoComplete="off" onSubmit={sendChat}>
              <span className="cf-av">{Array.from(user.displayName || '读')[0]}</span>
              <input
                type="text"
                maxLength={200}
                placeholder="发个弹幕，一起吐槽…"
                aria-label="聊天输入"
                value={chatText}
                onChange={(e) => setChatText(e.target.value)}
              />
              <button className="cf-send" type="submit">发送</button>
            </form>
          </div>
        </aside>

        {/* ---------- 片库 ---------- */}
        <section className="w-catalog cat" aria-label="片库">
          <div className="cat-head">
            <div className="tabs">
              {CATS.map((c) => (
                <button key={c.key} type="button" className={`tab${!query && tab === c.key ? ' on' : ''}`} onClick={() => pickTab(c.key)}>{c.label}</button>
              ))}
            </div>
            <form className="search" autoComplete="off" onSubmit={submitSearch}>
              <IcoSearch />
              <input
                type="search"
                placeholder="搜索全站：漫长的季节 / 三体 / 繁花 / 狂飙"
                aria-label="搜索全站剧名"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
              />
              {query ? <button type="button" className="search-clear" title="清除搜索" onClick={clearSearch}>清除</button> : null}
              <button type="submit">搜索</button>
            </form>
          </div>
          <div className="cat-note">
            <span className="nd" />
            {query ? (
              <>
                搜索「<b>{query}</b>」· {listLoading ? '搜索中…' : `共 ${items.length} 条`} <span className="sep">|</span> 与看剧AI站内搜索同源（实时结果）
              </>
            ) : (
              <>
                内容来自 <b>kanju42.com</b> · {catLabel} · {listLoading ? '加载中…' : `共 ${items.length} 部`} <span className="sep">|</span> 服务端每 30 分钟同步一次，封面 / 选集 / 线路随源站更新
              </>
            )}
          </div>

          <div className="grid" ref={gridRef} style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
            {listLoading && items.length === 0 ? (
              Array.from({ length: Math.max(4, cols) }).map((_, i) => (
                <div key={`sk-${i}`} className="card sk">
                  <div className="poster shimmer" />
                  <div className="sk-line" />
                  <div className="sk-line short" />
                </div>
              ))
            ) : listError ? (
              <div className="empty">
                <b>{listError}</b>
                <button type="button" className="retry-link" onClick={() => setReloadTick((v) => v + 1)}>重新加载</button>
              </div>
            ) : items.length === 0 ? (
              <div className="empty">
                <b>没有找到「{query}」</b>
                换个关键词试试，例如：漫长的季节、三体、繁花、狂飙
              </div>
            ) : (
              items.map((w, i) => {
                const isCur = watch?.workId === w.id;
                const isOn = selId === w.id;
                return (
                  <Fragment key={w.id}>
                    <button
                      type="button"
                      className={`card${isCur ? ' playing' : ''}${isOn ? ' on' : ''}`}
                      aria-expanded={isOn}
                      onClick={() => openCard(w)}
                    >
                      <div className="poster">
                        {w.poster ? <img src={imgUrl(w.poster)} alt={w.title} loading="lazy" onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} /> : null}
                        <span className="nowb"><i />正在看</span>
                        <span className="srcn">{w.episodes ? `${w.episodes} ${unitOf(w.kind)}` : KIND_LABEL[w.kind] || '片源'}</span>
                      </div>
                      <div className="c-title">{w.title}</div>
                      <div className="c-meta">{metaLine(w)}</div>
                    </button>
                    {i === rowEnd ? renderExpand() : null}
                  </Fragment>
                );
              })
            )}
          </div>
          <p className="foot-note">片库、封面与搜索结果来自 kanju42.com 的实时接口；视频由两端浏览器各自直连源站 CDN 播放，书房服务器只同步进度、选集与聊天。</p>
        </section>
      </div>

      <div id="snack" className={snack ? 'on' : ''} role="status" aria-live="polite">{snack}</div>
    </div>
  );
}
