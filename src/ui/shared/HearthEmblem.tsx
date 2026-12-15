export function HearthEmblem() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="hearth-emblem"
    >
      <defs>
        <linearGradient id="hearth-wing-left" x1="3" y1="7" x2="12" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#646d7b" />
          <stop offset="100%" stopColor="#23272f" />
        </linearGradient>
        <linearGradient id="hearth-wing-right" x1="21" y1="7" x2="12" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#434a55" />
          <stop offset="100%" stopColor="#16191f" />
        </linearGradient>
        <linearGradient id="hearth-origami-ribbon" x1="12" y1="2.5" x2="12" y2="19.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#f4f7fb" />
          <stop offset="52%" stopColor="#b8c2d0" />
          <stop offset="100%" stopColor="#697382" />
        </linearGradient>
      </defs>
      {/* Left origami smoked-graphite wing */}
      <path
        d="M3.2 8.2 12 14.5 12 19.6 5.4 15.2Z"
        fill="url(#hearth-wing-left)"
        stroke="rgba(255,255,255,0.24)"
        strokeWidth="0.7"
        strokeLinejoin="round"
      />
      {/* Right origami anodized-graphite wing */}
      <path
        d="M20.8 8.2 12 14.5 12 19.6 18.6 15.2Z"
        fill="url(#hearth-wing-right)"
        stroke="rgba(255,255,255,0.14)"
        strokeWidth="0.7"
        strokeLinejoin="round"
      />
      {/* Sculpted brushed-platinum & frosted-silver origami ribbon */}
      <path
        d="M12.2 2.8c1.4 1.6 1.5 3.3 0 4.9-1.6 1.6-1.5 3.2.2 4.6 1.2 1 1.4 2.8-.1 4.6-.4.5-.8 1.2-.8 2.3-1.2-1.6-1.8-3.3-.6-5 .9-1.2.6-2.4-.7-3.4-1.5-1.2-1.6-3.1.1-4.8 1-1 1.7-2 1.9-3.2Z"
        fill="url(#hearth-origami-ribbon)"
      />
      <path
        d="M12.2 7.8c1.1 1 1.4 2.2.3 3.5"
        stroke="#ffffff"
        strokeWidth="0.9"
        strokeLinecap="round"
        opacity="0.86"
      />
    </svg>
  );
}
