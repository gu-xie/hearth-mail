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
  moon: <path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z" />,
  contrast: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 3a9 9 0 0 1 0 18V3Z" fill="currentColor" stroke="none" />
    </>
  ),
  inbox: <path d="M3 13l3-8h12l3 8v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5h5l2 2h4l2-2h5" />,
  archive: (
    <>
      <rect x="3" y="4" width="18" height="4" rx="1" />
      <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8" />
      <path d="M10 12h4" />
    </>
  ),
  sweep: (
    <>
      <path d="m14 3 1.2 2.8L18 7l-2.8 1.2L14 11l-1.2-2.8L10 7l2.8-1.2L14 3Z" />
      <path d="M5 13h10l2.5 6.2a1 1 0 0 1-.9 1.3H3.4a1 1 0 0 1-.9-1.3L5 13Z" />
      <path d="M8.5 13v7.5M12 13v7.5" />
    </>
  ),
  trash: (
    <>
      <path d="M4 7h16" />
      <path d="M9 7V4h6v3" />
      <path d="M6 7l1 13a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-13" />
      <path d="M10 11v6M14 11v6" />
    </>
  ),
  reply: (
    <>
      <path d="M9 14 4 9l5-5" />
      <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
    </>
  ),
  replyAll: (
    <>
      <path d="M7 14 2 9l5-5" />
      <path d="M12 14 7 9l5-5" />
      <path d="M22 20v-7a4 4 0 0 0-4-4H7" />
    </>
  ),
  forwardMail: (
    <>
      <path d="m15 14 5-5-5-5" />
      <path d="M4 20v-7a4 4 0 0 1 4-4h12" />
    </>
  ),
  folderMove: (
    <>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
      <path d="m12 11 3 2.5-3 2.5M9 13.5h6" />
    </>
  ),
  keyboard: (
    <>
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <path d="M6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15h8" />
    </>
  ),
  help: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9.2a2.5 2.5 0 0 1 4.8.9c0 1.6-2.3 2.1-2.3 3.4" />
      <path d="M12 17h.1" />
    </>
  ),
  paperclip: <path d="m20.4 11.4-8.5 8.5a5 5 0 0 1-7.1-7.1l9.2-9.2a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.6 1.6 0 0 1-2.3-2.3l7.8-7.8" />,
  image: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="m21 16-5-5-4 4-2-2-5 5" />
    </>
  ),
  chevronDown: <path d="m6 9 6 6 6-6" />,
  chevronRight: <path d="m9 6 6 6-6 6" />,
  checkSquare: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="3" />
      <path d="m8 12 3 3 5-6" />
    </>
  ),
  square: <rect x="3" y="3" width="18" height="18" rx="3" />,
  send: (
    <>
      <path d="M21 3 10 14" />
      <path d="m21 3-7 18-4-7-7-4 18-7Z" />
    </>
  ),
  shield: <path d="M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3Z" />,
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
  eye: (
    <>
      <path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="2.75" />
    </>
  ),
  eyeOff: (
    <>
      <path d="M3 3l18 18" />
      <path d="M10.6 10.6a2.75 2.75 0 0 0 3.8 3.8" />
      <path d="M9.9 5.6A9.8 9.8 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16.8 16.8 0 0 1-3.1 4" />
      <path d="M6.4 7.7A16.5 16.5 0 0 0 2.5 12s3.5 6.5 9.5 6.5a9.4 9.4 0 0 0 3.6-.7" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </>
  ),
  key: (
    <>
      <circle cx="8" cy="15" r="4" />
      <path d="m11 12 8-8m-3 3 2 2m-4-1 2 2" />
    </>
  ),
  download: (
    <>
      <path d="M12 4v11" />
      <path d="m7.5 11.5 4.5 4.5 4.5-4.5" />
      <path d="M5 19.5h14" />
    </>
  ),
  layers: (
    <>
      <path d="m12 3 9 4.5-9 4.5-9-4.5L12 3Z" />
      <path d="m3 12 9 4.5 9-4.5" />
      <path d="m3 16.5 9 4.5 9-4.5" />
    </>
  ),
  code: <path d="m8 8-4 4 4 4m8-8 4 4-4 4m-5 2 2-12" />,
  codeBlock: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="m9 10-2 2 2 2m6-4 2 2-2 2m-3.5 1 1-6" />
    </>
  ),
  signature: (
    <>
      <path d="M4 19h16" />
      <path d="M5 15c1.5-4.5 3.5-7 5-7 1.2 0 1 3 .2 5-.4 1 0 1.8.8 1.8 1.2 0 2.5-1.8 3.5-3.3.5-.7 1.3-.3 1.1.6-.2.9.2 1.7 1.2 1.7 1 0 1.8-.6 2.2-1.3" />
    </>
  ),
  pen: <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5Z" />,
  fileText: (
    <>
      <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6Z" />
      <path d="M14 3v6h6M8 13h8M8 17h6" />
    </>
  ),
  undo: (
    <>
      <path d="M9 14 4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
    </>
  ),
  quote: (
    <path d="M10 11H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h3a1 1 0 0 1 1 1v5c0 3-1.5 5.5-4.5 7M20 11h-4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h3a1 1 0 0 1 1 1v5c0 3-1.5 5.5-4.5 7" />
  ),
  listOrdered: (
    <>
      <path d="M10 6h10M10 12h10M10 18h10" />
      <path d="M4 6h1.5v4M4 10h3M4 15.5c0-.8.7-1.5 1.5-1.5s1.5.7 1.5 1.5c0 .9-.7 1.4-1.5 2L4 19h3" />
    </>
  ),
  listUnordered: (
    <>
      <path d="M9 6h11M9 12h11M9 18h11" />
      <circle cx="5" cy="6" r="1" fill="currentColor" stroke="none" />
      <circle cx="5" cy="12" r="1" fill="currentColor" stroke="none" />
      <circle cx="5" cy="18" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  link: (
    <>
      <path d="M10 13a5 5 0 0 0 7.1 0l2.1-2.1a5 5 0 0 0-7.1-7.1l-1.2 1.2" />
      <path d="M14 11a5 5 0 0 0-7.1 0l-2.1 2.1a5 5 0 0 0 7.1 7.1l1.2-1.2" />
    </>
  ),
  bold: <path d="M7 5h6a3.5 3.5 0 0 1 0 7H7V5Zm0 7h7a3.5 3.5 0 0 1 0 7H7v-7Z" />,
  italic: <path d="M14 5h5M5 19h5m4-14-4 14" />,
  underline: (
    <>
      <path d="M6 4v7a6 6 0 0 0 12 0V4" />
      <path d="M5 20h14" />
    </>
  ),
  strikethrough: (
    <>
      <path d="M4 12h16" />
      <path d="M16 7.5C16 5.6 14.2 4 12 4S8 5.4 8 7.2c0 1.4.8 2.2 2.4 2.8" />
      <path d="M14.2 14.3c1.1.5 1.8 1.3 1.8 2.4 0 1.9-1.8 3.3-4 3.3s-4-1.4-4-3.3" />
    </>
  ),
  refresh: <path d="M20 11a8 8 0 1 0-1.5 5.7M20 5v6h-6" />,
  alertCircle: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v5m0 3.5h.1" />
    </>
  ),
  wifiOff: (
    <>
      <path d="M3 3l18 18" />
      <path d="M8.5 16.5a5 5 0 0 1 5.9-.9" />
      <path d="M5 12.6a10 10 0 0 1 5.2-2.4" />
      <path d="M14.7 10.6a10 10 0 0 1 4.3 2" />
      <path d="M12 19.5h.1" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  bell: (
    <>
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </>
  ),
  users: (
    <>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </>
  ),
  activity: <path d="M22 12h-4l-3 9L9 3l-3 9H2" />,
  rotateCcw: (
    <>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </>
  ),
  stop: <rect x="6" y="6" width="12" height="12" rx="2" />,
  calendar: (
    <>
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M16 3v4M8 3v4M3 10h18" />
    </>
  ),
  video: (
    <>
      <rect x="3" y="6" width="13" height="12" rx="2" />
      <path d="m16 10 5-3v10l-5-3" />
    </>
  ),
  mapPin: (
    <>
      <path d="M12 21s-6-5.2-6-10a6 6 0 1 1 12 0c0 4.8-6 10-6 10Z" />
      <circle cx="12" cy="11" r="2.2" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  globe: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
    </>
  ),
  chevronLeft: <path d="m15 18-6-6 6-6" />,
  upload: (
    <>
      <path d="M12 16V5" />
      <path d="m7.5 9.5 4.5-4.5 4.5 4.5" />
      <path d="M4 19h16" />
    </>
  ),
  arrowUpCircle: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 16V8" />
      <path d="m8.5 11.5 3.5-3.5 3.5 3.5" />
    </>
  ),
};

export type IconName = keyof typeof shapes;

export function Icon({
  name,
  size = 14,
  label,
}: {
  name: IconName;
  size?: 12 | 14 | 16 | 20;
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

export type WindowCaptionGlyph = "minimize" | "maximize" | "restore" | "close";

/** Crisp 10×10 1px Windows 10/11 caption glyphs used exclusively by `WindowControls`. */
export function WindowCaptionIcon({ glyph }: { glyph: WindowCaptionGlyph }) {
  return (
    <svg
      className="win-caption-icon"
      width="10"
      height="10"
      viewBox="0 0 10 10"
      aria-hidden="true"
      focusable="false"
    >
      {glyph === "minimize" && (
        <line
          x1="0"
          y1="5.5"
          x2="10"
          y2="5.5"
          stroke="currentColor"
          strokeWidth="1"
          shapeRendering="crispEdges"
        />
      )}
      {glyph === "maximize" && (
        <rect
          x="0.5"
          y="0.5"
          width="9"
          height="9"
          stroke="currentColor"
          strokeWidth="1"
          fill="none"
          shapeRendering="crispEdges"
        />
      )}
      {glyph === "restore" && (
        <>
          <rect
            x="0.5"
            y="2.5"
            width="7"
            height="7"
            stroke="currentColor"
            strokeWidth="1"
            fill="none"
            shapeRendering="crispEdges"
          />
          <path
            d="M2.5 2.5V0.5H9.5V7.5H7.5"
            stroke="currentColor"
            strokeWidth="1"
            fill="none"
            shapeRendering="crispEdges"
          />
        </>
      )}
      {glyph === "close" && (
        <path
          d="M0.5 0.5L9.5 9.5M9.5 0.5L0.5 9.5"
          stroke="currentColor"
          strokeWidth="1"
          fill="none"
        />
      )}
    </svg>
  );
}

/**
 * Official 4-color Google "G" logo mark (inline SVG, zero external requests)
 * for Google-branded "Sign in with Google" buttons.
 */
export function GoogleGLogo() {
  return (
    <svg
      className="hearth-google-signin-svg"
      viewBox="0 0 48 48"
      width="20"
      height="20"
      aria-hidden="true"
      focusable="false"
    >
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
      <path fill="none" d="M0 0h48v48H0z" />
    </svg>
  );
}

/**
 * Inline SVG provider icons (zero external requests) for mail provider tiles
 * in onboarding and Settings → Accounts & Connections.
 */
export function ProviderLogo({ preset }: { preset: string }) {
  switch (preset) {
    case "gmail":
    case "google_workspace":
      return <GoogleGLogo />;
    case "icloud":
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
          <path
            fill="#38A1F3"
            d="M17.5 19H7a4.5 4.5 0 0 1-.82-8.92A5.75 5.75 0 0 1 17.3 8.35 4.25 4.25 0 0 1 17.5 19z"
          />
        </svg>
      );
    case "fastmail":
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#3B66F5" />
          <path
            fill="#FFFFFF"
            d="M7.5 7h9v2.6h-6.1v2.2h5.2v2.4h-5.2V17H7.5V7z"
          />
        </svg>
      );
    case "yahoo":
      return (
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#720E9E" />
          <path
            fill="#FFFFFF"
            d="M6.4 7.5h2.6l2.1 4.4 2.1-4.4h2.5l-3.4 6.7V17H9.9v-2.8L6.4 7.5zm10.2 5.4h2l-.3-5.4h-1.4l-.3 5.4zm1 3.9a1.2 1.2 0 1 0 0-2.4 1.2 1.2 0 0 0 0 2.4z"
          />
        </svg>
      );
    default:
      return (
        <svg
          viewBox="0 0 24 24"
          width="18"
          height="18"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          focusable="false"
        >
          <rect x="3" y="5" width="18" height="14" rx="2.5" />
          <path d="m3.5 7 8.5 6 8.5-6" />
        </svg>
      );
  }
}
