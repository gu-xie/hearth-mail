const shapes = {
  star: <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z" />,
  sparkle: <path d="M12 3c1 5 4 8 9 9-5 1-8 4-9 9-1-5-4-8-9-9 5-1 8-4 9-9Z" />,
  settings: (
    <>
      <path d="M10 3h4l.6 2.8 1.5.9 2.8-.9 2 3.5-2.1 1.9v1.6l2.1 1.9-2 3.5-2.8-.9-1.5.9L14 21h-4l-.6-2.8-1.5-.9-2.8.9-2-3.5 2.1-1.9v-1.6L3.1 9.3l2-3.5 2.8.9 1.5-.9L10 3Z" />
      <circle cx="12" cy="12" r="3.2" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
    </>
  ),
  inbox: <path d="M3 13l3-8h12l3 8v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5h5l2 2h4l2-2h5" />,
  sync: <path d="M20 11a8 8 0 1 0-1.5 5.7M20 5v6h-6" />,
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="6" />
      <path d="m15 15 5 5" />
    </>
  ),
  mail: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m4 7 8 6 8-6" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10" width="14" height="11" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </>
  ),
  server: (
    <>
      <rect x="3" y="4" width="18" height="6" rx="2" />
      <rect x="3" y="14" width="18" height="6" rx="2" />
      <path d="M7 7h.1M7 17h.1" />
    </>
  ),
  warning: <path d="M12 3 22 20H2L12 3Zm0 6v5m0 3h.1" />,
  check: <path d="m5 12 4 4L19 6" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  back: <path d="m10 5-7 7 7 7M3 12h18" />,
  forward: <path d="m14 5 7 7-7 7M21 12H3" />,
  sidebar: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
    </>
  ),
  paneList: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M12 4v16" />
    </>
  ),
  popout: (
    <>
      <path d="M14 4h6v6" />
      <path d="M10 14 20 4" />
      <path d="M20 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4" />
    </>
  ),
};

export function Icon({
  name,
  size = 14,
  label,
}: {
  name: keyof typeof shapes;
  size?: 14 | 16 | 20;
  label?: string;
}) {
  return (
    <svg
      className="hearth-icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      focusable="false"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {shapes[name]}
    </svg>
  );
}
