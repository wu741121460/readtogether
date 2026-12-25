import type { CSSProperties, ReactNode } from 'react';

/** 轻量内联图标集（线性图标，currentColor 描边） */
const PATHS: Record<string, ReactNode> = {
  dashboard: (
    <>
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.6" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.6" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.6" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="1.6" />
    </>
  ),
  users: (
    <>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M3.5 19.5c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5" />
      <path d="M15.5 5.2a3 3 0 0 1 0 5.6M17.2 14.8c1.8.6 3 2.2 3.3 4.7" />
    </>
  ),
  room: (
    <>
      <path d="M3.5 11.2 12 4l8.5 7.2" />
      <path d="M5.5 9.6v9.9h13V9.6" />
      <path d="M9.6 19.5v-5.6h4.8v5.6" />
    </>
  ),
  book: (
    <>
      <path d="M4 5.2c2.8-.8 5.4-.5 8 1 2.6-1.5 5.2-1.8 8-1v13c-2.8-.8-5.4-.5-8 1-2.6-1.5-5.2-1.8-8-1z" />
      <path d="M12 6.2v13" />
    </>
  ),
  watch: (
    <>
      <rect x="3" y="5" width="18" height="12.5" rx="2.4" />
      <path d="M10 8.8v5l4.2-2.5z" />
      <path d="M8 20.5h8" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3.2 19.5 6v5.4c0 4.2-3 7.4-7.5 9.4-4.5-2-7.5-5.2-7.5-9.4V6z" />
      <path d="m9 12 2.2 2.2L15.2 10" />
    </>
  ),
  audit: (
    <>
      <path d="M6 3.5h9l3.5 3.5v13.5H6z" />
      <path d="M14.5 3.8V7.5h3.6" />
      <path d="M9 11.5h6.5M9 15h6.5M9 18h4" />
    </>
  ),
  login: (
    <>
      <path d="M13.5 4.5H6.2A1.7 1.7 0 0 0 4.5 6.2v11.6a1.7 1.7 0 0 0 1.7 1.7h7.3" />
      <path d="M10 12h10M16.3 8.3 20 12l-3.7 3.7" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m16 16 4.5 4.5" />
    </>
  ),
  refresh: (
    <>
      <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
      <path d="M19.8 4.5v4.2h-4.2" />
    </>
  ),
  close: <path d="M6 6l12 12M18 6 6 18" />,
  chevron: <path d="m9 5.5 6.5 6.5L9 18.5" />,
  down: <path d="m5.5 9 6.5 6.5L18.5 9" />,
  alert: (
    <>
      <path d="M12 4 2.8 19.5h18.4z" />
      <path d="M12 9.5v4.6M12 17v.2" />
    </>
  ),
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  eye: (
    <>
      <path d="M2.8 12S6.2 5.8 12 5.8 21.2 12 21.2 12 17.8 18.2 12 18.2 2.8 12 2.8 12z" />
      <circle cx="12" cy="12" r="2.8" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10.5" width="14" height="9.5" rx="2" />
      <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
    </>
  ),
  key: (
    <>
      <circle cx="8" cy="15.5" r="3.5" />
      <path d="m10.8 13 8.7-8.7M16 7.8l2.6 2.6M13.4 10.4l1.8 1.8" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  logout: (
    <>
      <path d="M10.5 4.5H6.2A1.7 1.7 0 0 0 4.5 6.2v11.6a1.7 1.7 0 0 0 1.7 1.7h4.3" />
      <path d="M14.5 8 19 12l-4.5 4M19 12H9.5" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.2" />
      <path d="M12 7.5V12l3.2 2" />
    </>
  ),
  bolt: <path d="M13.2 3.5 5.5 13.5h5.6l-1 7 7.9-10h-5.6z" />,
  trash: (
    <>
      <path d="M4.5 7h15M9.5 7V4.8h5V7M6.5 7l.8 12.2h9.4L17.5 7" />
      <path d="M10 11v5M14 11v5" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.3" />
      <path d="M12 11v5M12 8v.2" />
    </>
  ),
  server: (
    <>
      <rect x="3.5" y="4.5" width="17" height="6" rx="1.8" />
      <rect x="3.5" y="13.5" width="17" height="6" rx="1.8" />
      <path d="M7 7.5h.2M7 16.5h.2" />
    </>
  ),
};

export function Icon({
  name,
  size = 18,
  className = '',
  style,
}: {
  name: string;
  size?: number;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <svg
      className={`ic ${className}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={style}
      aria-hidden="true"
    >
      {PATHS[name] || PATHS.info}
    </svg>
  );
}
