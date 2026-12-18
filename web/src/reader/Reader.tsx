import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ePub from 'epubjs';
import { api } from '../api';
import { getSocket } from '../socket';
import type { Annotation, Book, ReaderSettings, ThemeKey, User } from '../types';
import { HL_FILL } from '../types';
import { IconAa, IconBack, IconBookmark, IconNote, IconToc } from '../ui';
import { SelBar, type SelSavePayload } from './SelBar';
import { NotesSheet } from './NotesSheet';
import { TocSheet, type TocItem } from './TocSheet';
import { SettingsSheet } from './SettingsSheet';
import { PdfView } from './PdfView';

const THEME_MAP: Record<ThemeKey, { bg: string; ink: string; muted: string; soft: string }> = {
  paper: { bg: '#fbf8f0', ink: '#2b2622', muted: '#9a8f80', soft: 'rgba(60,45,25,.06)' },
  sepia: { bg: '#f1e3c9', ink: '#3b2f22', muted: '#93806a', soft: 'rgba(80,55,20,.07)' },
  green: { bg: '#dfead9', ink: '#22352a', muted: '#6f8574', soft: 'rgba(30,60,40,.07)' },
  dark: { bg: '#15171b', ink: '#c8c2b6', muted: '#7d776d', soft: 'rgba(255,255,255,.07)' },
};

const DEFAULT_SETTINGS: ReaderSettings = { theme: 'paper', fontSize: 19, lineHeight: 1.85, font: 'serif' };
const SETTINGS_KEY = 'rt_reader_settings_v1';

function loadSettings(): ReaderSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return { ...DEFAULT_SETTINGS, ...parsed };
    }
  } catch {}
  return DEFAULT_SETTINGS;
}

function flattenToc(toc: any[], depth = 0): TocItem[] {
  const out: TocItem[] = [];
  for (const item of toc || []) {
    if (!item) continue;
    const label = String(item.label || '').replace(/\s+/g, ' ').trim();
    out.push({ href: String(item.href || ''), label, depth });
    if (Array.isArray(item.subitems) && item.subitems.length) {
      out.push(...flattenToc(item.subitems, depth + 1));
    }
  }
  return out;
}

const normHref = (h: string) => (h || '').split('#')[0].replace(/^\.?\//, '');

/**
 * 统一跳转入口。epub.js 跨章节首次渲染时新视图尚未完成布局，
 * 直接按 CFI 定位可能只停在章节首页；等视图就绪后再定位一次即可落到准确页
 * （章节已可见时重复定位无副作用，因为 iframe 内部坐标不随外层滚动变化）。
 */
async function displayPrecise(rendition: any, target: any) {
  if (target == null || target === '') {
    await rendition.display();
    return;
  }
  await rendition.display(target);
  if (typeof target === 'string' && target.startsWith('epubcfi')) {
    await new Promise((r) => setTimeout(r, 90));
    try {
      await rendition.display(target);
    } catch {}
  }
}

/**
 * 计算“当前这一页第一个可见字符”的精确 CFI。
 * epub.js 自带的 relocated.start.cfi 只定位到所在文本节点的起始位置，
 * 若该段跨越分页（常见于中文长段落），对方按它跳转可能落在上一页；
 * 这里用字符级 Range 二分找到页面首个可见字符，跳转双方就落在同一页。
 */
function preciseVisibleCfi(rendition: any): string | null {
  try {
    const manager = rendition.manager;
    const container = manager.container;
    const delta = manager.layout?.delta || container.clientWidth;
    if (!delta) return null;
    const scrollLeft = container.scrollLeft || 0;
    const viewLeft = scrollLeft;
    const viewRight = scrollLeft + delta;
    const contents = rendition.getContents();
    for (const c of contents) {
      const doc = c.document;
      if (!doc?.body) continue;
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, null);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.nodeValue || '';
        if (!text.trim()) continue;
        const probe = doc.createRange();
        probe.selectNodeContents(node);
        const rects = probe.getClientRects();
        if (!rects.length) continue;
        if (rects[rects.length - 1].right <= viewLeft + 2) continue; // 整段在可视页之前
        if (rects[0].left >= viewRight - 2) break; // 已到下一页内容
        // 在文本节点内二分：第一个“右边界越过可视页左边”的字符
        let lo = 0;
        let hi = text.length - 1;
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2);
          probe.setStart(node, mid);
          probe.setEnd(node, mid + 1);
          const r = probe.getBoundingClientRect();
          if (r.right > viewLeft + 1.5) hi = mid;
          else lo = mid + 1;
        }
        probe.setStart(node, lo);
        probe.setEnd(node, Math.min(lo + 1, text.length));
        return c.cfiFromRange(probe);
      }
    }
  } catch {
    /* 忽略，回退到 relocated 的 CFI */
  }
  return null;
}

function styleDoc(doc: Document, s: ReaderSettings) {
  const t = THEME_MAP[s.theme];
  const html = doc.documentElement as HTMLElement | null;
  const body = doc.body as HTMLElement | null;
  if (!html || !body) return;
  const fontStack =
    s.font === 'serif'
      ? '"Noto Serif SC","Songti SC","STSong","Source Han Serif SC","SimSun",serif'
      : '"PingFang SC","Noto Sans SC","Microsoft YaHei","Heiti SC",sans-serif';
  html.style.setProperty('background', t.bg, 'important');
  body.style.setProperty('background', t.bg, 'important');
  // 横向手势交给阅读器识别翻页（否则移动端浏览器会把横滑当成滚动而 pointercancel）
  html.style.setProperty('touch-action', 'pan-y', 'important');
  body.style.setProperty('touch-action', 'pan-y', 'important');
  html.style.setProperty('-webkit-tap-highlight-color', 'transparent', 'important');
  body.style.setProperty('color', t.ink, 'important');
  body.style.setProperty('font-family', fontStack, 'important');
  body.style.setProperty('font-size', `${s.fontSize}px`, 'important');
  body.style.setProperty('line-height', String(s.lineHeight), 'important');
  body.style.setProperty('padding', '10px 24px 14px', 'important');
  body.style.setProperty('margin', '0', 'important');
  body.style.setProperty('letter-spacing', '0.01em', 'important');
  body.style.setProperty('text-align', 'justify', 'important');
  body.style.setProperty('-webkit-user-select', 'text', 'important');
  body.style.setProperty('user-select', 'text', 'important');
  let st = doc.getElementById('rt-extra-style') as HTMLStyleElement | null;
  if (!st) {
    st = doc.createElement('style');
    st.id = 'rt-extra-style';
    doc.head?.appendChild(st);
  }
  st.textContent = `
    p { color: ${t.ink}; }
    a { color: ${s.theme === 'dark' ? '#e08a63' : '#b4532a'}; }
    ::selection { background: ${s.theme === 'dark' ? 'rgba(224,138,99,.35)' : 'rgba(180,84,50,.22)'}; }
    svg.rt-hl { cursor: pointer; }
  `;
}

/**
 * 给 EPUB 的每个 iframe 文档绑定手势（参考微信读书）：
 * - 轻点左侧 32% / 右侧 32%：上一页 / 下一页
 * - 轻点中间 36%：呼出 / 收起上下菜单
 * - 左右滑动：左滑下一页、右滑上一页
 * - 滚轮 / 方向键 / 空格：翻页（桌面端）
 * 注意：epub 正文渲染在 iframe 里，事件不会冒泡到外层，因此必须绑在 iframe document 上。
 */
function attachContentGestures(
  contents: any,
  h: {
    turn: (dir: 1 | -1) => void;
    toggleChrome: () => void;
    isBlocked: () => boolean;
    visibleBounds: () => { left: number; width: number } | null;
  },
) {
  const doc: Document | undefined = contents?.document;
  const win: Window | undefined = contents?.window;
  if (!doc || !win) return;
  if ((doc as any).__rtGestureBound) return;
  (doc as any).__rtGestureBound = true;

  let start: { x: number; y: number; t: number; id: number; hadSel: boolean; blocked: boolean } | null = null;

  const onDown = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.isPrimary === false) return;
    const target = e.target as Element | null;
    let blocked = false;
    try {
      blocked = Boolean(
        target && typeof (target as any).closest === 'function' &&
        (target as any).closest('a, button, input, select, textarea, label, svg.rt-hl, svg.rt-ul'),
      );
    } catch {}
    let hadSel = false;
    try {
      hadSel = (win.getSelection()?.toString() || '').trim().length > 0;
    } catch {}
    start = { x: e.clientX, y: e.clientY, t: Date.now(), id: e.pointerId, hadSel, blocked };
  };

  const onUp = (e: PointerEvent) => {
    if (!start || e.pointerId !== start.id) return;
    const s = start;
    start = null;
    if (s.hadSel || h.isBlocked()) return;
    try {
      // 正在选字 / 已有选区时不翻页，避免选字抬起手指误触
      if ((win.getSelection()?.toString() || '').trim().length > 0) return;
    } catch {}
    const now = Date.now();
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;
    const dur = now - s.t;

    // 1) 横向滑动翻页：左滑下一页，右滑上一页
    //    从划线/链接/高亮上开始的横滑也算翻页（只有轻点才留给它们自己的点击行为）
    if (dur < 900 && Math.abs(dx) >= 42 && Math.abs(dx) > Math.abs(dy) * 1.25) {
      h.turn(dx < 0 ? 1 : -1);
      return;
    }
    // 2) 轻点：两侧翻页，中间呼出/收起菜单；点在链接/高亮/按钮上的轻点交给它们自己处理
    if (s.blocked) return;
    if (dur <= 650 && Math.abs(dx) < 14 && Math.abs(dy) < 14) {
      // 注意：epub.js 的 iframe 宽度常常是可见宽度的 2 倍甚至更多，且会随翻页
      // 被容器横向滚动（iframe 的 clientX 可能是 390~780 而不是 0~390）。
      // 所以必须把 iframe 内坐标换算成外层视口坐标，再和阅读区可见范围比较。
      let outerX = e.clientX;
      try {
        const frame = win.frameElement as HTMLElement | null;
        if (frame) outerX += frame.getBoundingClientRect().left;
      } catch {}
      const bounds = h.visibleBounds();
      const left = bounds ? bounds.left : 0;
      const width = bounds?.width || win.innerWidth || doc.documentElement?.clientWidth || 1;
      const rel = outerX - left;
      if (rel < width * 0.32) h.turn(-1);
      else if (rel > width * 0.68) h.turn(1);
      else h.toggleChrome();
    }
  };

  const onCancel = () => {
    start = null;
  };

  // 桌面端滚轮翻页（节流，避免一次滚动翻多页）
  let wheelAt = 0;
  const onWheel = (e: WheelEvent) => {
    if (h.isBlocked()) return;
    const now = Date.now();
    if (now - wheelAt < 480) return;
    const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(d) < 18) return;
    wheelAt = now;
    h.turn(d > 0 ? 1 : -1);
  };

  const onKey = (e: KeyboardEvent) => {
    if (h.isBlocked()) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
      e.preventDefault();
      h.turn(1);
    } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault();
      h.turn(-1);
    }
  };

  doc.addEventListener('pointerdown', onDown, true);
  doc.addEventListener('pointerup', onUp, true);
  doc.addEventListener('pointercancel', onCancel, true);
  doc.addEventListener('wheel', onWheel, { passive: true });
  doc.addEventListener('keydown', onKey);
}

export function Reader({ bookId, me, onClose }: { bookId: string; me: User; onClose: () => void }) {
  const [book, setBook] = useState<Book | null>(null);
  const [finishedAt, setFinishedAt] = useState<number | null>(null);
  const [finishBusy, setFinishBusy] = useState(false);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [settings, setSettings] = useState<ReaderSettings>(() => loadSettings());
  const [panel, setPanel] = useState<'none' | 'notes' | 'toc' | 'settings'>('none');
  const [selection, setSelection] = useState<{ cfiRange: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [toc, setToc] = useState<TocItem[]>([]);
  const [currentHref, setCurrentHref] = useState('');
  const [percent, setPercent] = useState(0);
  const [dragPercent, setDragPercent] = useState<number | null>(null);
  const [follow, setFollow] = useState(true);
  const [partner, setPartner] = useState<{
    userId: string;
    displayName: string;
    percent: number | null;
    location: string;
    at: number | null;
  } | null>(null);
  const [partnerOnline, setPartnerOnline] = useState(false);
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfTotal, setPdfTotal] = useState(0);
  const [menusOpen, setMenusOpen] = useState(false);

  const hostRef = useRef<HTMLDivElement>(null);
  const epubBookRef = useRef<any>(null);
  const renditionRef = useRef<any>(null);
  const appliedRef = useRef<Map<string, { cfi: string; method: string }>>(new Map());
  const annotationsRef = useRef<Annotation[]>([]);
  const settingsRef = useRef<ReaderSettings>(settings);
  const followRef = useRef(true);
  const suppressEmitRef = useRef(false);
  const applyingBusyRef = useRef(false);
  const pendingRemoteRef = useRef<{ location: string; percent: number | null } | null>(null);
  const partnerLocRef = useRef('');
  const lastSentRef = useRef('');
  const selectionContentsRef = useRef<any>(null);
  const readyRef = useRef(false);
  const pdfTotalRef = useRef(0);
  const pdfPageRef = useRef(1);
  const toastTimer = useRef<number | undefined>(undefined);
  const applyRemoteRef = useRef<(location: string, percent?: number | null) => void>(() => {});
  const turnPageRef = useRef<(dir: 1 | -1) => void>(() => {});
  const toggleChromeRef = useRef<() => void>(() => {});
  const atStartRef = useRef(false);
  const atEndRef = useRef(false);
  const ignoreTapUntilRef = useRef(0);
  const blockedRef = useRef(false);
  blockedRef.current = panel !== 'none' || Boolean(selection);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 2400);
  }, []);

  /** 手动标记 / 取消“已读完”（自动判定见 relocated 的 atEnd 与进度 100%） */
  const toggleFinished = useCallback(async () => {
    if (finishBusy) return;
    setFinishBusy(true);
    const next = !finishedAt;
    try {
      const res = await api<{ finishedAt: number | null }>(`/api/books/${bookId}/finished`, { body: { finished: next } });
      setFinishedAt(res.finishedAt ?? null);
      showToast(res.finishedAt ? '已标记为读完' : '已取消“已读完”标记');
    } catch (err: any) {
      showToast(err.message || '操作失败');
    } finally {
      setFinishBusy(false);
    }
  }, [bookId, finishBusy, finishedAt, showToast]);

  /* ------------------------------ 初始数据 ------------------------------ */

  // 打开即静默记录“最近打开”（只影响我自己书架的排序，不广播、不带动对方）
  useEffect(() => {
    api(`/api/books/${bookId}/opened`, { body: {} }).catch(() => {});
  }, [bookId]);

  // 换书时回到沉浸阅读（只保留底部进度与章节，轻点中间再呼出菜单）
  useEffect(() => {
    setMenusOpen(false);
    atStartRef.current = false;
    atEndRef.current = false;
  }, [bookId]);

  const refreshAnnotations = useCallback(async () => {
    try {
      const res = await api<{ annotations: Annotation[] }>(`/api/books/${bookId}/annotations`);
      setAnnotations(res.annotations);
    } catch {}
  }, [bookId]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [{ book: b }, { annotations: list }] = await Promise.all([
          api<{ book: Book }>(`/api/books/${bookId}`),
          api<{ annotations: Annotation[] }>(`/api/books/${bookId}/annotations`),
        ]);
        if (cancelled) return;
        setBook(b);
        setFinishedAt(b.myFinishedAt ?? null);
        setAnnotations(list);
        setPercent(b.myPercent || 0);
        const other = b.progress.find((p) => p.userId !== me.id);
        if (other) {
          setPartner({
            userId: other.userId,
            displayName: other.displayName,
            percent: other.percent,
            location: other.location || '',
            at: other.updatedAt,
          });
          if (other.location) partnerLocRef.current = other.location;
        }
        if (b.format === 'pdf') {
          const m = /^pdf:(\d+)/.exec(b.myLocation || '');
          const start = m ? Number(m[1]) : 1;
          setPdfPage(start);
          pdfPageRef.current = start;
        }
      } catch (err: any) {
        if (!cancelled) setLoadError(err.message || '书籍加载失败');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookId, me.id]);

  /* ------------------------------ 标注应用 ------------------------------ */

  const applyHighlightsToAll = useCallback(() => {
    const rendition = renditionRef.current;
    if (!rendition) return;
    for (const [, info] of appliedRef.current) {
      try {
        rendition.annotations.remove(info.cfi, info.method);
      } catch {}
    }
    appliedRef.current.clear();
    for (const a of annotationsRef.current) {
      if (!a.cfi || a.cfi.startsWith('pdf:') || a.type === 'bookmark') continue;
      const method = a.type === 'underline' ? 'underline' : 'highlight';
      try {
        if (method === 'highlight') {
          rendition.annotations.highlight(
            a.cfi,
            { id: a.id },
            () => setPanel('notes'),
            'rt-hl',
            { fill: HL_FILL[a.color] || HL_FILL.yellow, 'fill-opacity': '0.46', 'mix-blend-mode': 'normal' },
          );
        } else {
          rendition.annotations.underline(
            a.cfi,
            { id: a.id },
            () => setPanel('notes'),
            'rt-ul',
            { stroke: HL_FILL[a.color] || HL_FILL.yellow, 'stroke-width': '2', 'stroke-opacity': '0.95', 'mix-blend-mode': 'normal' },
          );
        }
        appliedRef.current.set(a.id, { cfi: a.cfi, method });
      } catch {
        /* 该书的 CFI 不适用，跳过 */
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    annotationsRef.current = annotations;
    applyHighlightsToAll();
  }, [annotations, applyHighlightsToAll]);

  /* ------------------------------ 阅读设置 ------------------------------ */

  useEffect(() => {
    settingsRef.current = settings;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {}
    const rendition = renditionRef.current;
    if (rendition) {
      try {
        rendition.getContents().forEach((c: any) => styleDoc(c.document, settings));
      } catch {}
    }
    document.documentElement.style.background = THEME_MAP[settings.theme].bg;
  }, [settings]);

  /* ------------------------------ 翻页同步 ------------------------------ */

  /**
   * passive=true 表示“跟随对方跳转后回执自己的新进度”，只更新双方界面与数据库，
   * 不会再触发对方跟随，避免两人互相把对方的进度当成主动翻页而回环。
   */
  const emitSync = useCallback((location: string, pct: number, passive = false) => {
    const s = getSocket();
    if (!s.connected) return;
    s.emit('sync:location', { bookId, location, percent: Math.max(0, Math.min(1, pct || 0)), passive });
    // 离线兜底
    api(`/api/books/${bookId}/progress`, { body: { location, percent: pct || 0 } }).catch(() => {});
  }, [bookId]);

  const pdfStep = useCallback((delta: number) => {
    const total = pdfTotalRef.current || 0;
    const next = Math.max(1, Math.min(total || 1, pdfPageRef.current + delta));
    if (next === pdfPageRef.current) return;
    pdfPageRef.current = next;
    setPdfPage(next);
    const pct = total ? next / total : 0;
    setPercent(pct);
    if (total && next === total) setFinishedAt((prev) => prev ?? Date.now());
    lastSentRef.current = `pdf:${next}`;
    emitSync(`pdf:${next}`, pct);
  }, [emitSync]);

  /** 翻页统一入口：EPUB 走 epub.js 队列（连续轻点会自动排队），PDF 走按页步进 */
  const turnPage = useCallback((dir: 1 | -1) => {
    if (book?.format === 'pdf') {
      pdfStep(dir);
      return;
    }
    const rendition = renditionRef.current;
    if (!rendition || !readyRef.current) return;
    if (dir > 0 && atEndRef.current) {
      showToast('已经是最后一页了');
      return;
    }
    if (dir < 0 && atStartRef.current) {
      showToast('已经是第一页了');
      return;
    }
    try {
      const p = dir > 0 ? rendition.next() : rendition.prev();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      /* 翻页失败忽略，下一次点击会重试 */
    }
  }, [book?.format, pdfStep, showToast]);

  const toggleChrome = useCallback(() => {
    setMenusOpen((v) => !v);
  }, []);

  turnPageRef.current = turnPage;
  toggleChromeRef.current = toggleChrome;

  const pdfGoTo = useCallback((page: number, sync: boolean) => {
    const total = pdfTotalRef.current || 0;
    const next = Math.max(1, Math.min(total || page, page));
    pdfPageRef.current = next;
    setPdfPage(next);
    const pct = total ? next / total : 0;
    setPercent(pct);
    if (total && next === total) setFinishedAt((prev) => prev ?? Date.now());
    if (sync) {
      lastSentRef.current = `pdf:${next}`;
      emitSync(`pdf:${next}`, pct);
    }
  }, [emitSync]);

  const applyRemote = useCallback(async (location: string, pct?: number | null) => {
    if (!location) return;
    if (location.startsWith('pdf:')) {
      const n = Number(location.slice(4));
      if (Number.isFinite(n) && n > 0) {
        pdfGoTo(n, false);
        const total = pdfTotalRef.current || 0;
        lastSentRef.current = location;
        emitSync(location, pct != null ? pct : total ? n / total : 0, true);
      }
      return;
    }
    const rendition = renditionRef.current;
    if (!rendition) return;
    pendingRemoteRef.current = { location, percent: pct ?? null };
    if (applyingBusyRef.current) return;
    applyingBusyRef.current = true;
    while (pendingRemoteRef.current) {
      const job = pendingRemoteRef.current;
      pendingRemoteRef.current = null;
      let applied = true;
      suppressEmitRef.current = true;
      try {
        await displayPrecise(rendition, job.location);
      } catch (e) {
        console.warn('[rt] remote display failed', e);
        applied = false;
        try {
          if (job.percent != null) {
            await displayPrecise(rendition, job.percent);
            applied = true;
          }
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 120));
      suppressEmitRef.current = false;
      if (!applied) continue;
      // 跟随完成：把我的当前位置也写回服务端并回执给对方（被动更新，不触发对方再跳转），
      // 这样对方界面上的“我的进度”会同步前进，而不是停在我上一次主动翻页的位置。
      lastSentRef.current = job.location;
      emitSync(job.location, job.percent ?? 0, true);
    }
    applyingBusyRef.current = false;
  }, [pdfGoTo, emitSync]);

  useEffect(() => {
    applyRemoteRef.current = (loc, pct) => { void applyRemote(loc, pct); };
  }, [applyRemote]);

  const resumeFollow = useCallback(() => {
    followRef.current = true;
    setFollow(true);
    const loc = partnerLocRef.current;
    if (loc) {
      void applyRemote(loc, partner?.percent ?? null);
      showToast('已恢复跟随，回到对方所在的位置');
    }
  }, [applyRemote, partner, showToast]);

  const pauseFollow = useCallback(() => {
    followRef.current = false;
    setFollow(false);
  }, []);

  /* ------------------------------ 打开 EPUB ------------------------------ */

  useEffect(() => {
    if (!book || book.format !== 'epub') return;
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    setReady(false);
    readyRef.current = false;
    setLoadError('');

    let epubBook: any;
    let rendition: any;
    try {
      // 文件接口没有 .epub 后缀，必须显式声明 openAs，否则 epub.js 会把它当成解包目录
      epubBook = ePub(`/api/books/${bookId}/file`, { openAs: 'epub', requestCredentials: true });
      rendition = epubBook.renderTo(host, {
        width: '100%',
        height: '100%',
        flow: 'paginated',
        spread: 'none',
        allowScriptedContent: true,
      });
    } catch (e) {
      setLoadError('阅读器初始化失败');
      return;
    }
    epubBookRef.current = epubBook;
    renditionRef.current = rendition;
    (window as any).__rt = {
      book: epubBook,
      rendition,
      isReady: () => readyRef.current,
      getAnnotations: () => annotationsRef.current,
      preciseCfi: () => preciseVisibleCfi(renditionRef.current),
      turn: (d: number) => turnPageRef.current(d < 0 ? -1 : 1),
      debugState: () => ({
        busy: applyingBusyRef.current,
        pending: pendingRemoteRef.current,
        follow: followRef.current,
        suppress: suppressEmitRef.current,
        lastSent: lastSentRef.current,
        cfi: (() => { try { return renditionRef.current?.currentLocation()?.start?.cfi; } catch { return 'err'; } })(),
      }),
    };

    rendition.hooks.content.register((contents: any) => {
      try {
        styleDoc(contents.document, settingsRef.current);
      } catch {}
      attachContentGestures(contents, {
        turn: (dir) => turnPageRef.current(dir),
        toggleChrome: () => toggleChromeRef.current(),
        isBlocked: () => blockedRef.current || Date.now() < ignoreTapUntilRef.current,
        visibleBounds: () => {
          const el = hostRef.current;
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, width: r.width };
        },
      });
    });

    rendition.on('relocated', (location: any) => {
      const start = location?.start;
      if (!start?.cfi) return;
      setCurrentHref(start.href || '');
      let p = typeof start.percentage === 'number' && !Number.isNaN(start.percentage) ? start.percentage : undefined;
      if (p === undefined) {
        try {
          p = epubBook.locations.percentageFromCfi(start.cfi);
        } catch {}
      }
      const atEnd = Boolean(location?.atEnd);
      atStartRef.current = Boolean(location?.atStart);
      atEndRef.current = atEnd;
      let pctVal = typeof p === 'number' && Number.isFinite(p) ? p : 0;
      // 到达最后一页（epub.js 的 atEnd）时进度直接记 100%，并盖“已读完”标记
      if (atEnd) {
        pctVal = 1;
        setFinishedAt((prev) => prev ?? Date.now());
      }
      setPercent(pctVal);
      setDragPercent(null);
      if (suppressEmitRef.current) return;
      const precise = preciseVisibleCfi(rendition) || start.cfi;
      if (precise !== lastSentRef.current) {
        lastSentRef.current = precise;
        emitSync(precise, pctVal);
      }
    });

    rendition.on('selected', (cfiRange: string, contents: any) => {
      try {
        const text = (contents.window.getSelection()?.toString() || '').trim();
        if (!text) return;
        selectionContentsRef.current = contents;
        // 选字结束后短暂忽略手势，避免松手瞬间被当成轻点翻页
        ignoreTapUntilRef.current = Date.now() + 450;
        setMenusOpen(true);
        setSelection({ cfiRange, text: text.slice(0, 320) });
        setPanel('none');
      } catch {}
    });

    (async () => {
      try {
        // 先读目录：没有阅读记录时，从第一章正文开始（跳过扉页/封面）
        let tocList: TocItem[] = [];
        try {
          await epubBook.loaded.navigation;
          tocList = flattenToc(epubBook.navigation?.toc || []);
          if (!disposed) setToc(tocList);
        } catch {}
        if (disposed) return;
        const savedLoc = book.myLocation && !book.myLocation.startsWith('pdf:') ? book.myLocation : '';
        const firstHref = (tocList.find((t) => t.href && !t.href.startsWith('#')) || {}).href || '';
        const initial = savedLoc || firstHref || undefined;
        suppressEmitRef.current = true;
        try {
          await displayPrecise(rendition, initial);
        } catch {
          try { await displayPrecise(rendition, undefined); } catch {}
        }
        if (disposed) return;
        // 立即记录初始位置，避免异步 relocated 把“打开书”误当成用户翻页广播出去
        try {
          const loc0 = rendition.currentLocation() as any;
          if (loc0?.start?.cfi) lastSentRef.current = preciseVisibleCfi(rendition) || loc0.start.cfi;
        } catch {}
        await new Promise((r) => setTimeout(r, 120));
        suppressEmitRef.current = false;
        try {
          await epubBook.locations.generate(1400);
        } catch {}
        if (disposed) return;
        const loc = rendition.currentLocation() as any;
        if (loc?.start?.cfi) {
          lastSentRef.current = loc.start.cfi;
          setCurrentHref(loc.start.href || '');
          try {
            const p = loc.start.percentage ?? epubBook.locations.percentageFromCfi(loc.start.cfi);
            if (typeof p === 'number' && Number.isFinite(p)) setPercent(p);
          } catch {}
        }
        if (disposed) return;
        setReady(true);
        readyRef.current = true;
        applyHighlightsToAll();
      } catch (e) {
        console.error('[reader] epub init failed', e);
        if (!disposed) {
          setLoadError('书籍加载失败，请返回书架后重试');
          suppressEmitRef.current = false;
        }
      }
    })();

    return () => {
      disposed = true;
      readyRef.current = false;
      setReady(false);
      try { rendition.destroy?.(); } catch {}
      try { epubBook.destroy?.(); } catch {}
      renditionRef.current = null;
      epubBookRef.current = null;
      appliedRef.current.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book?.id, book?.format]);

  /* ------------------------------ 实时连接 ------------------------------ */

  useEffect(() => {
    const s = getSocket();
    const applyUsers = (users: any[]) => {
      const other = users.find((u) => u.userId !== me.id);
      if (other) {
        setPartnerOnline(true);
        setPartner({
          userId: other.userId,
          displayName: other.displayName,
          percent: other.percent ?? null,
          location: other.location || '',
          at: other.updatedAt ?? null,
        });
        if (other.location) partnerLocRef.current = other.location;
      } else {
        setPartnerOnline(false);
      }
    };
    const join = () => {
      s.emit('book:join', { bookId }, (res: any) => {
        if (res?.ok) applyUsers(res.users || []);
      });
    };
    const onConnect = () => join();
    const onPresence = (d: any) => {
      if (d.bookId === bookId) applyUsers(d.users || []);
    };
    const onSync = (d: any) => {
      if (d.bookId !== bookId || d.userId === me.id) return;
      setPartnerOnline(true);
      setPartner({ userId: d.userId, displayName: d.displayName, percent: d.percent, location: d.location, at: d.at });
      partnerLocRef.current = d.location;
      // 被动回执只代表“对方跟着我到了同一个位置”，绝不能再把我拉回去
      if (d.passive) return;
      if (followRef.current && d.location !== lastSentRef.current) applyRemoteRef.current(d.location, d.percent);
    };
    const onAnn = (d: any) => {
      if (d.bookId === bookId) void refreshAnnotations();
    };
    s.on('connect', onConnect);
    s.on('presence', onPresence);
    s.on('sync:location', onSync);
    s.on('annotations:refresh', onAnn);
    if (s.connected) join();
    return () => {
      s.off('connect', onConnect);
      s.off('presence', onPresence);
      s.off('sync:location', onSync);
      s.off('annotations:refresh', onAnn);
      s.emit('book:leave', { bookId });
    };
  }, [bookId, me.id, refreshAnnotations]);

  /* ------------------------------ 交互动作 ------------------------------ */

  const closeReader = useCallback(() => {
    try { document.documentElement.style.background = ''; } catch {}
    onClose();
  }, [onClose]);

  const commitSlider = () => {
    if (dragPercent == null) return;
    const p = dragPercent;
    if (book?.format === 'pdf') {
      const total = pdfTotalRef.current || 1;
      pdfGoTo(Math.max(1, Math.round(p * total)), true);
      return;
    }
    const rendition = renditionRef.current;
    if (rendition) {
      setDragPercent(null);
      rendition.display(p).catch(() => {});
    }
  };

  const createFromSelection = async (payload: SelSavePayload) => {
    if (!selection || busy) return;
    setBusy(true);
    try {
      const res = await api<{ annotation: Annotation }>(`/api/books/${bookId}/annotations`, {
        body: {
          type: payload.type,
          cfi: selection.cfiRange,
          text: selection.text,
          note: payload.note,
          color: payload.color,
          tags: payload.tags,
          visibility: payload.visibility,
        },
      });
      try {
        selectionContentsRef.current?.window.getSelection()?.removeAllRanges();
      } catch {}
      setSelection(null);
      setAnnotations((prev) => [...prev.filter((a) => a.id !== res.annotation.id), res.annotation]);
      showToast(payload.visibility === 'private' ? '已保存为私密笔记' : '已保存，对方可以看到');
    } catch (err: any) {
      showToast(err.message || '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const cancelSelection = () => {
    try {
      selectionContentsRef.current?.window.getSelection()?.removeAllRanges();
    } catch {}
    setSelection(null);
  };

  // 键盘翻页（桌面端）：←/PageUp 上一页，→/PageDown/空格 下一页，Esc 关闭面板或选区
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const tag = t?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t?.isContentEditable) return;
      if (panel !== 'none') {
        if (e.key === 'Escape') setPanel('none');
        return;
      }
      if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
        e.preventDefault();
        turnPage(1);
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        turnPage(-1);
      } else if (e.key === 'Escape') {
        if (selection) cancelSelection();
        else if (menusOpen) setMenusOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel, selection, menusOpen, turnPage]);

  const toggleBookmark = async () => {
    if (!book) return;
    const isPdf = book.format === 'pdf';
    const loc = isPdf ? `pdf:${pdfPageRef.current}` : (() => {
      try {
        return (renditionRef.current?.currentLocation() as any)?.start?.cfi || '';
      } catch {
        return '';
      }
    })();
    if (!loc) return;
    const existing = annotations.find((a) => a.type === 'bookmark' && a.userId === me.id && a.cfi === loc);
    try {
      if (existing) {
        await api(`/api/annotations/${existing.id}`, { method: 'DELETE' });
        setAnnotations((prev) => prev.filter((a) => a.id !== existing.id));
        showToast('已取消本页书签');
      } else {
        const res = await api<{ annotation: Annotation }>(`/api/books/${bookId}/annotations`, {
          body: { type: 'bookmark', cfi: loc, page: isPdf ? pdfPageRef.current : null, text: '', color: 'blue', tags: [], visibility: 'shared' },
        });
        setAnnotations((prev) => [...prev, res.annotation]);
        showToast('已添加书签');
      }
    } catch (err: any) {
      showToast(err.message || '操作失败');
    }
  };

  const locateAnnotation = (a: Annotation) => {
    setPanel('none');
    if (a.cfi.startsWith('pdf:')) {
      const n = Number(a.cfi.slice(4));
      if (n > 0) pdfGoTo(n, true);
      return;
    }
    if (a.page && book?.format === 'pdf') {
      pdfGoTo(a.page, true);
      return;
    }
    const rendition = renditionRef.current;
    if (rendition && a.cfi) {
      displayPrecise(rendition, a.cfi).catch(() => {});
    }
  };

  const deleteAnnotation = async (a: Annotation) => {
    try {
      await api(`/api/annotations/${a.id}`, { method: 'DELETE' });
      setAnnotations((prev) => prev.filter((x) => x.id !== a.id));
      showToast('已删除');
    } catch (err: any) {
      showToast(err.message || '删除失败');
    }
  };

  const patchAnnotation = async (a: Annotation, patch: { note?: string; tags?: string[]; visibility?: 'shared' | 'private' }) => {
    try {
      const res = await api<{ annotation: Annotation }>(`/api/annotations/${a.id}`, { method: 'PATCH', body: patch });
      setAnnotations((prev) => prev.map((x) => (x.id === a.id ? res.annotation : x)));
      if (patch.visibility) showToast(patch.visibility === 'private' ? '已设为仅自己可见' : '已设为两人可见');
    } catch (err: any) {
      showToast(err.message || '保存失败');
    }
  };

  const onTocSelect = (item: TocItem) => {
    setPanel('none');
    const rendition = renditionRef.current;
    if (rendition && item.href) rendition.display(item.href).catch(() => {});
  };

  /* ------------------------------ 衍生数据 ------------------------------ */

  const theme = THEME_MAP[settings.theme];
  const partnerName = partner?.displayName || (book ? book.progress.find((p) => p.userId !== me.id)?.displayName : '') || '';
  const shownPercent = dragPercent != null ? dragPercent : percent;
  const pctText = Math.round(shownPercent * 100);
  const chapterLabel = useMemo(() => {
    if (!currentHref) return '';
    const cur = normHref(currentHref);
    const found = toc.find((t) => normHref(t.href) === cur);
    return found?.label || '';
  }, [toc, currentHref]);
  const existingTags = useMemo(() => {
    const set = new Set<string>();
    for (const a of annotations) for (const t of a.tags) set.add(t);
    return [...set];
  }, [annotations]);
  const bookmarkedHere = useMemo(() => {
    return annotations.some((a) => a.type === 'bookmark' && a.userId === me.id && a.cfi === (book?.format === 'pdf' ? `pdf:${pdfPage}` : ''));
  }, [annotations, me.id, pdfPage, book?.format]);

  const loading = !loadError && (!book || (book.format === 'epub' && !ready) || (book.format === 'pdf' && pdfTotal === 0 && !book));

  const cssVars = {
    '--r-bg': theme.bg,
    '--r-ink': theme.ink,
    '--r-muted': theme.muted,
    '--r-soft': theme.soft,
    '--r-online': settings.theme === 'dark' ? '#5cc28f' : '#2f8a5f',
  } as React.CSSProperties;

  // 菜单收起时，底部进度条区域同样支持“两侧翻页 / 中间呼出菜单”（EPUB 正文在 iframe 内，点不到外层）
  const menusVisible = menusOpen || Boolean(selection);
  const onReaderPointerUp = (e: React.PointerEvent) => {
    if (menusVisible || panel !== 'none') return;
    const t = e.target as HTMLElement | null;
    if (t && typeof t.closest === 'function' && t.closest('.reader-body, button, .sel-bar, .follow-banner, .sheet-mask, .sheet, .progress-wrap, .reader-bar')) return;
    const inner = e.currentTarget.querySelector('.reader-inner') as HTMLElement | null;
    if (!inner) return;
    const rect = inner.getBoundingClientRect();
    const x = (e.clientX - rect.left) / Math.max(1, rect.width);
    if (x < 0.32) turnPage(-1);
    else if (x > 0.68) turnPage(1);
    else setMenusOpen(true);
  };

  return (
    <div className={`reader ${menusVisible ? 'menus-open' : 'menus-closed'}`} style={cssVars} onPointerUp={onReaderPointerUp}>
      <div className="reader-inner">
        <header className="reader-top">
          <button className="icon-btn" onClick={closeReader} aria-label="返回书架">
            <IconBack />
          </button>
          <div className="reader-title">{book?.title || '正在打开…'}</div>
          <div className={`partner-pill ${partnerOnline ? 'online' : ''}`} title={partnerOnline ? `${partnerName} 在线` : partnerName ? `${partnerName} 暂时离线` : '等待对方加入'}>
            <span className="partner-mini-avatar">{partnerName ? Array.from(partnerName)[0] : '·'}</span>
            <span className="partner-pill-text">{partnerName || '等待对方'}</span>
            <i className="partner-online-dot" />
          </div>
        </header>

        <div className="reader-body">
          {book?.format === 'epub' && <div className="epub-host" ref={hostRef} />}
          {book?.format === 'pdf' && (
            <PdfView
              url={`/api/books/${bookId}/file`}
              page={pdfPage}
              onLoaded={(total) => {
                pdfTotalRef.current = total;
                setPdfTotal(total);
                // 刚打开时按“当前页 / 总页数”初始化进度，除非已有更靠后的本地进度
                setPercent((prev) => (prev > 0 ? prev : Math.min(1, pdfPageRef.current / total)));
              }}
              onPrev={() => pdfStep(-1)}
              onNext={() => pdfStep(1)}
              onToggleChrome={toggleChrome}
            />
          )}

          {loading && (
            <div className="reader-loading">
              <span className="spinner" />
              <p>正在翻开书页…</p>
            </div>
          )}
          {loadError && (
            <div className="reader-loading">
              <p>{loadError}</p>
              <button className="mini-btn primary" onClick={closeReader}>返回书架</button>
            </div>
          )}

          {!follow && !loading && (
            <div className="follow-banner">
              <span>
                已暂停跟随{partner?.percent != null ? ` · 对方读到 ${Math.round((partner.percent || 0) * 100)}%` : ''}
              </span>
              <button onClick={resumeFollow}>恢复跟随</button>
            </div>
          )}

          {selection && (
            <SelBar
              text={selection.text}
              existingTags={existingTags}
              onCancel={cancelSelection}
              onSave={createFromSelection}
              busy={busy}
            />
          )}
        </div>

        <footer className="reader-foot">
          <div className="reader-meta">
            <span className="meta-chapter">
              {book?.format === 'pdf'
                ? `PDF · 第 ${pdfPage} 页${pdfTotal ? ` / 共 ${pdfTotal} 页` : ''}`
                : chapterLabel || book?.title || ''}
            </span>
            <button
              className={`follow-toggle ${follow ? 'following' : 'paused'}`}
              onClick={follow ? pauseFollow : resumeFollow}
              title={follow ? '正在跟随对方翻页，点击可暂停、自己先翻看' : '已暂停跟随，点击恢复并回到对方所在位置'}
              aria-pressed={!follow}
            >
              <i className="follow-toggle-dot" aria-hidden="true" />
              <span>{follow ? '跟随中' : '恢复跟随'}</span>
            </button>
          </div>

          <div className="progress-wrap">
            <div className="progress-track">
              <div className="progress-rail">
                <div className="progress-fill" style={{ width: `${shownPercent * 100}%` }} />
              </div>
              {partner && partner.percent != null && partner.percent > 0.001 && (
                <span className="partner-marker" style={{ left: `${Math.min(100, Math.max(0, partner.percent * 100))}%` }} />
              )}
              <span className="progress-thumb" style={{ left: `${shownPercent * 100}%` }} />
              <input
                className="progress-input"
                type="range"
                min={0}
                max={1000}
                value={Math.round(shownPercent * 1000)}
                aria-label="阅读进度"
                onChange={(e) => setDragPercent(Number(e.target.value) / 1000)}
                onPointerUp={commitSlider}
                onTouchEnd={commitSlider}
                onKeyUp={commitSlider}
              />
            </div>
            <div className="progress-legend">
              <span className="legend-me">我 {pctText}%</span>
              {partner ? (
                <span
                  className={`legend-partner ${partnerOnline ? 'online' : 'offline'}`}
                  title={partnerOnline ? `${partnerName} 正在和你一起读这本书` : `${partnerName} 暂时不在读这本书`}
                >
                  <i className="partner-dot" aria-hidden="true" />
                  <span className="legend-partner-name">{partnerName}</span>
                  <span className="legend-partner-state">{partnerOnline ? '在线' : '离线'}</span>
                  <span className="legend-partner-pct">{Math.round((partner.percent ?? 0) * 100)}%</span>
                </span>
              ) : (
                <span className="legend-partner waiting">等待对方加入</span>
              )}
            </div>
          </div>

          <nav className="reader-bar">
            <button className="bar-btn" onClick={() => setPanel('toc')}>
              <IconToc size={21} />
              <span>目录</span>
            </button>
            <button className={`bar-btn ${panel === 'notes' ? 'active' : ''}`} onClick={() => setPanel('notes')}>
              <span className="bar-ico">
                <IconNote size={21} />
                {annotations.length > 0 && <i className="badge">{annotations.length}</i>}
              </span>
              <span>笔记</span>
            </button>
            <button className={`bar-btn ${bookmarkedHere ? 'active' : ''}`} onClick={toggleBookmark}>
              <IconBookmark size={21} />
              <span>书签</span>
            </button>
            <button className={`bar-btn ${panel === 'settings' ? 'active' : ''}`} onClick={() => setPanel('settings')}>
              <IconAa size={21} />
              <span>设置</span>
            </button>
          </nav>
        </footer>

        {panel === 'notes' && (
          <NotesSheet
            myId={me.id}
            annotations={annotations}
            onClose={() => setPanel('none')}
            onLocate={locateAnnotation}
            onDelete={deleteAnnotation}
            onPatch={patchAnnotation}
            exportHref={`/api/books/${bookId}/export`}
          />
        )}
        {panel === 'toc' && (
          <TocSheet items={toc} currentHref={currentHref} onSelect={onTocSelect} onClose={() => setPanel('none')} />
        )}
        {panel === 'settings' && (
          <SettingsSheet
            settings={settings}
            onChange={(patch) => setSettings((s) => ({ ...s, ...patch }))}
            onClose={() => setPanel('none')}
            finished={Boolean(finishedAt)}
            finishBusy={finishBusy}
            onToggleFinished={toggleFinished}
          />
        )}

        {toast && <div className="toast reader-toast">{toast}</div>}
      </div>
    </div>
  );
}
