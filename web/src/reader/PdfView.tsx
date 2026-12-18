import { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

export function PdfView({
  url,
  page,
  onLoaded,
  onPrev,
  onNext,
  onToggleChrome,
}: {
  url: string;
  page: number;
  onLoaded: (total: number) => void;
  onPrev: () => void;
  onNext: () => void;
  onToggleChrome?: () => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const docRef = useRef<any>(null);
  const renderTaskRef = useRef<any>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState('');
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const skipClickUntil = useRef(0);

  useEffect(() => {
    let cancelled = false;
    setError('');
    (async () => {
      try {
        const doc = await pdfjsLib.getDocument({ url, withCredentials: true }).promise;
        if (cancelled) {
          doc.destroy();
          return;
        }
        docRef.current = doc;
        setTotal(doc.numPages);
        onLoaded(doc.numPages);
      } catch (e: any) {
        if (!cancelled) setError('PDF 加载失败，请检查网络后重试');
      }
    })();
    return () => {
      cancelled = true;
      try { docRef.current?.destroy(); } catch {}
      docRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  useEffect(() => {
    if (!docRef.current || total === 0) return;
    let cancelled = false;
    (async () => {
      const doc = docRef.current;
      const host = hostRef.current;
      const canvas = canvasRef.current;
      if (!doc || !host || !canvas) return;
      try {
        try { renderTaskRef.current?.cancel?.(); } catch {}
        const safePage = Math.max(1, Math.min(total, page));
        const pdfPage = await doc.getPage(safePage);
        if (cancelled) return;
        const base = pdfPage.getViewport({ scale: 1 });
        const cssWidth = Math.max(200, host.clientWidth - 12);
        const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
        const viewport = pdfPage.getViewport({ scale: (cssWidth / base.width) * dpr });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const task = pdfPage.render({ canvasContext: ctx, viewport });
        renderTaskRef.current = task;
        await task.promise.catch(() => {});
        host.scrollTop = 0;
      } catch {
        /* 渲染被取消或失败，保留上一页画面 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [page, total]);

  return (
    <div
      className="pdf-host"
      ref={hostRef}
      onTouchStart={(e) => {
        const t = e.touches[0];
        touchStart.current = { x: t.clientX, y: t.clientY };
      }}
      onTouchEnd={(e) => {
        const s = touchStart.current;
        touchStart.current = null;
        if (!s) return;
        const t = e.changedTouches[0];
        const dx = t.clientX - s.x;
        const dy = t.clientY - s.y;
        if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.25) {
          skipClickUntil.current = Date.now() + 400;
          if (dx < 0) onNext();
          else onPrev();
        }
      }}
      onClick={(e) => {
        if (Date.now() < skipClickUntil.current) return;
        const t = e.target as Element | null;
        // 两侧热区按钮自己处理翻页；中间点按呼出/收起上下菜单（同微信读书）
        if (t && typeof (t as any).closest === 'function' && (t as any).closest('.pdf-zone')) return;
        onToggleChrome?.();
      }}
    >
      {error ? (
        <div className="pdf-error">{error}</div>
      ) : (
        <canvas ref={canvasRef} className="pdf-canvas" />
      )}
      <button className="pdf-zone left" onClick={onPrev} aria-label="上一页" disabled={page <= 1} />
      <button className="pdf-zone right" onClick={onNext} aria-label="下一页" disabled={page >= total && total > 0} />
      {total > 0 && (
        <div className="pdf-page-chip">
          {page} / {total}
        </div>
      )}
    </div>
  );
}
