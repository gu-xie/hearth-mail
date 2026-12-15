# Hearth Mail — Design System & Tokens Spec

Canonical visual identity and token specification for Hearth Mail (`src/ui/shared/tokens.css`, `src/ui/shared/components.css`, `src/ui/shared/interactions.css`, `src/index.css`).

Hearth Mail ships **one calm, architectural translucent neutral grey visual identity** across two equal-first-class appearances — zero copper/orange/brown tint, no palette picker, and zero legacy `[data-palette]` overrides:

- **Dark Mode — Smoked Glass & Graphite** (`:root, [data-theme="dark"]`): Pure cool-neutral architectural graphite surfaces, layered smoked-glass translucency backed by native macOS `NSVisualEffectView` vibrancy, crisp 1px white specular top-edge hairlines, obsidian elevation shadows, and an **anodized titanium / platinum** focal accent.
- **Light Mode — Frosted Glass & Mist Grey** (`[data-theme="light"]`): Pure cool-neutral mist grey & frosted alabaster surfaces, layered frosted-glass translucency backed by native macOS vibrancy, crisp white specular highlights, neutral mineral hairlines, and a deep **anodized graphite** focal accent.

Theme follows macOS system appearance by default (`theme = "system"` in `config.toml`), resolved onto `[data-theme="dark"]` or `[data-theme="light"]` on `<html>` / root shell, with instant manual override.

---

## 1. Surface, Translucency & Color Tokens

Defined in [`src/ui/shared/tokens.css`](../src/ui/shared/tokens.css). Every text/surface pair (including translucent RGBA panes composited against `--bg-canvas` and `--bg-list`), soft privacy badge, button CTA, `<kbd>` chip, and disabled state is enforced by `scripts/__tests__/contrast.test.ts` at **WCAG AA (`>= 4.5:1` text, `>= 3.0:1` UI controls)**.

### Native macOS Translucency & Browser Depth Fallback (`src/index.css`)
- **Tauri Desktop (`:root[data-tauri="true"]`):** `html`, `body`, `#root`, `.app-shell`, and `.hearth-first-run` render with `background: transparent`, allowing macOS `NSVisualEffectView` (`Effect::UnderWindowBackground`, `FollowsWindowActiveState` in `src-tauri/src/window_craft.rs`) desktop vibrancy to shine directly through the translucent glass panes (`--bg-sidebar`, `--bg-list`, `--bg-reader`, `--bg-glass`).
- **Browser Preview Fallback:** `html, body` renders `--bg-canvas-backdrop` (a subtle architectural graphite / mist-grey radial depth gradient over `--bg-canvas`) so translucent glass layers retain clear material depth outside Tauri.
- **Glass Backdrop Filter:** `--glass-blur: 28px`, `--glass-saturate: 140%`, `--glass-backdrop: blur(var(--glass-blur)) saturate(var(--glass-saturate))`.

### Surfaces & Layered Glass
| Token | Dark (Smoked Glass & Graphite) | Light (Frosted Glass & Mist Grey) | Role |
|---|---|---|---|
| `--bg-canvas` | `#0c0d0f` | `#eceef1` | Reference app canvas / non-macOS fallback backdrop |
| `--bg-sidebar` | `rgba(20, 22, 26, 0.56)` | `rgba(240, 242, 246, 0.58)` | Translucent vibrancy sidebar (`backdrop-filter: var(--glass-backdrop)`) |
| `--bg-list` | `rgba(15, 17, 20, 0.80)` | `rgba(250, 251, 252, 0.84)` | Smoked/frosted translucent thread list pane |
| `--bg-reader` | `rgba(19, 21, 25, 0.86)` | `rgba(255, 255, 255, 0.90)` | Calm translucent reading canvas |
| `--bg-surface` | `rgba(31, 34, 40, 0.76)` | `rgba(242, 244, 247, 0.86)` | Message cards, toolbar controls, sections |
| `--bg-surface-hover` | `rgba(39, 43, 50, 0.82)` | `rgba(232, 236, 242, 0.92)` | Tactile hover surface |
| `--bg-surface-active` | `rgba(216, 224, 236, 0.16)` | `rgba(45, 51, 61, 0.12)` | Active selected row / active pill frosted tint |
| `--bg-elevated` | `#1f2228` | `#ffffff` | Popovers, modals, elevated cards |
| `--bg-input` | `rgba(13, 15, 18, 0.86)` | `rgba(255, 255, 255, 0.94)` | Recessed text inputs & selects |
| `--bg-glass` | `rgba(22, 24, 29, 0.70)` | `rgba(248, 249, 251, 0.74)` | Smoked/frosted glass floating overlays (Shortcuts HUD, pickers, command palette) |
| `--email-canvas` | `#ffffff` | `#ffffff` | Sandboxed HTML email document canvas |

### Specular Hairlines & Borders
| Token | Dark | Light | Role |
|---|---|---|---|
| `--specular-top` | `inset 0 1px 0 rgba(255, 255, 255, 0.085)` | `inset 0 1px 0 rgba(255, 255, 255, 0.88)` | 1px top-edge light catch on glass panels & primary buttons |
| `--border-specular` | `rgba(255, 255, 255, 0.14)` | `rgba(255, 255, 255, 0.92)` | Top bevel stroke on primary controls |
| `--border-hairline` | `rgba(235, 240, 248, 0.085)` | `rgba(22, 26, 34, 0.085)` | Pane dividers, row separators, subtle card borders |
| `--border-strong` | `rgba(235, 240, 248, 0.16)` | `rgba(22, 26, 34, 0.16)` | Inputs, active borders, popover framing |

### Ink, Neutral Focal Accent & Explicit Send CTA
| Token | Dark | Light | Role |
|---|---|---|---|
| `--text-primary` | `#f0f2f5` | `#16191e` | Headlines, senders, primary reading copy |
| `--text-secondary` | `#b7bec9` | `#404652` | Navigation labels, button labels, metadata |
| `--text-muted` | `#9aa2b0` | `#515864` | Snippets, timestamps, section captions |
| `--text-faint` | `#6e7684` | `#7e8694` | Decorative separators & structural hints |
| `--fg-disabled` / `--bg-disabled` | `#9ba3b0` / `#272b33` | `#535a66` / `#dfe3e9` | Accessible disabled buttons (`>= 4.5:1`) |
| `--accent` / `--accent-hover` | `#6a7280` / `#5b6370` | `#2d333d` / `#1f242c` | Primary intent CTA (`Compose`), active selection bar, toggle fill |
| `--accent-text` / `--accent-soft` | `#dde3ed` / `rgba(216, 224, 236, 0.11)` | `#2d333d` / `rgba(45, 51, 61, 0.08)` | Active text counters, active nav tint, frosted silver/graphite highlights |
| `--text-on-accent` | `#ffffff` | `#ffffff` | Ink on filled `--accent` controls |
| `--send-bg` / `--send-hover` / `--send-fg` | `#157556` / `#116348` / `#f7fffb` | `#0e6b4b` / `#0a583d` / `#ffffff` | Explicit human-confirmed Send CTA (emerald, distinct from monochrome chrome) |

### Strict `PrivacyBadge` & Status Color Contract
Privacy badges appear at **moments of action** (AI classification chip in Thread Reader, AI draft/compose destination pill, and Settings -> What Left My Mac) rather than cluttering idle inbox chrome.

| `PrivacyScope` / Status | Badge Class | Dark (`fg` / `soft`) | Light (`fg` / `soft`) | Copy |
|---|---|---|---|---|
| `on_this_mac` | `.badge-mac` | `--green` (`#4ade9a`) on `--green-soft` | `--green` (`#0d6949`) on `--green-soft` | `Stays on this Mac` |
| `on_your_network` | `.badge-lan` | `--blue` (`#6cc0f5`) on `--blue-soft` | `--blue` (`#125c8c`) on `--blue-soft` | `Stays on your network` |
| `external_host` | `.badge-cloud` | `--amber` (`#f0b44c`) on `--amber-soft` | `--amber` (`#854803`) on `--amber-soft` | `Sends email text to <host>` |
| Destructive / Error | — | `--red` (`#f98a98`) on `--red-soft` | `--red` (`#b01c37`) on `--red-soft` | Trash / error states |

---

## 2. Typography (100% Offline macOS Native)

Zero external webfont requests — Hearth Mail uses native Apple SF optical families and system monospace:

- `--font-display`: `"SF Pro Display", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif`
- `--font-sans`: `"SF Pro Text", -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif`
- `--font-mono`: `"SF Mono", ui-monospace, Menlo, Monaco, monospace`

### Optical Tracking & Scale
- `--tracking-display`: `-0.025em` (page titles, thread subject headline `17px–22px`)
- `--tracking-heading`: `-0.018em` (pane headers, section headings `14px–16px`)
- `--tracking-ui`: `-0.006em` (default UI body `12px–13px`)
- `--tracking-caps`: `0.06em` (uppercase `10px` nav & table section labels)
- **Type scale:** `--text-xs` (`10px`), `--text-sm` (`11px`), `--text-md` (`12px`), `--text-base` (`13px`), `--text-lg` (`14px`), `--text-xl` (`16px`), `--text-2xl` (`18px`), `--text-3xl` (`22px`).
- **Line heights:** `--leading-none` (`1`), `--leading-tight` (`1.3`), `--leading-normal` (`1.45`), `--leading-relaxed` (`1.58`).
- **Tabular numerals:** Apply `.tabular` / `.tabular-nums` (`font-variant-numeric: tabular-nums`) on all unread counts, timestamps, latencies (`ms`), confidence percentages, and byte counts.

---

## 3. Spacing & Unified 44px Chrome Rhythm

- **Spacing scale:** `--space-0-5` (`2px`), `--space-1` (`4px`), `--space-1-5` (`6px`), `--space-2` (`8px`), `--space-2-5` (`10px`), `--space-3` (`12px`), `--space-4` (`16px`), `--space-5` (`20px`), `--space-6` (`24px`), `--space-7` (`28px`), `--space-8` (`32px`), `--space-9` (`36px`), `--space-12` (`48px`).
- **Unified Topbar Rhythm (`--topbar-height: 44px`):** Every top chrome bar across Sidebar titlebar, Thread List topbar, Thread Reader toolbar, Settings topbar, Onboarding header, and Popout windows locks to `var(--topbar-height)` (`44px`) with `--titlebar-inset` (`88px`) clearance for macOS overlay traffic lights so horizontal hairlines align cleanly edge-to-edge.
- **Radii:** `--radius-xs` (`4px`), `--radius-sm` (`6px`), `--radius-md` (`8px`), `--radius-lg` (`12px`), `--radius-pill` (`999px`), `--radius-round` (`50%`).

---

## 4. Shared Primitives & Components

All UI symbols must use [`Icon`](../src/ui/shared/Icon.tsx), brand marks use [`HearthEmblem`](../src/ui/shared/HearthEmblem.tsx) (brushed platinum/silver & smoked graphite origami emblem), and keycap chips use [`KeyboardHint`](../src/ui/shared/KeyboardHint.tsx) (enforced by `scripts/__tests__/design-tokens.test.ts`).

### Shared CSS Utilities (`src/ui/shared/components.css`)
- **Typography:** `.tabular`, `.tabular-nums`, `.type-display`, `.type-heading`, `.type-caps`, `.type-mono`
- **Surfaces & Chrome:** `.topbar-shell`, `.surface-specular`, `.surface-glass` (smoked/frosted glass overlay with `--glass-backdrop`, `--border-strong`, `--specular-top`, and `--shadow-popover`)
- **Controls:** `.hearth-btn-primary`, `.hearth-btn-ghost`, `.hearth-input`, `.hearth-chip`, `.kbd`, `.kbd-subtle`, `.hearth-icon`, `.hearth-icon-label`, `.hearth-emblem`

### `Icon` Names (`src/ui/shared/Icon.tsx`)
Exports `IconName` and supports `size?: 14 | 16 | 20`:
- Navigation & chrome: `inbox`, `sidebar`, `paneList`, `popout`, `settings`, `search`, `sync`, `back`, `forward`, `chevronDown`, `chevronRight`, `close`, `check`
- Theme & brand: `sun`, `moon`, `sparkle`, `star`
- Zero-mouse triage & mail actions: `mail`, `reply`, `replyAll`, `forwardMail`, `archive`, `trash`, `folderMove`, `send`, `paperclip`, `checkSquare`, `square`, `keyboard`, `help`
- Privacy & status: `lock`, `server`, `shield`, `warning`

---

## 5. Micro-Interactions, Motion Language & Hard Rule #1

- **Timing & Curves:** Hover, focus, and state switches use `--dur-fast` (`90ms`) with `--ease-snappy`; exits use `--dur-exit` (`120ms`) with `--ease-in`; list shifts and panel reveals use `--dur-travel` (`140ms`) and `--dur-enter` (`180ms`) with `--ease-out` / `--ease-spring` (`cubic-bezier(0.22, 1.12, 0.36, 1)`); toasts and context motions cap at `--dur-toast` / `--dur-context` (`200ms`).
- **GPU-Only & Reduced Motion:** Animations animate only `transform` and `opacity` (including `::after` skeleton sheens, update sweep bars, and stepper fills) and avoid layout-thrashing width/height/background-position transitions. Exiting overlays mark themselves `inert` immediately and restore focus so animations never delay keyboard or pointer actions. All animations collapse under `@media (prefers-reduced-motion: reduce)`.
- **Focus & Tactile Press:** Every interactive element uses `:focus-visible` with `var(--focus-ring)` (never `outline: none` without replacement) and unified `filter: brightness(0.9)` press feedback without layout-shifting scale transforms.
- **Explicit Send Only (Hard Rule #1):** Compose and inline AI Reply Draft surfaces show a clear `REVIEW ONLY` / `Manual Send Only` indicator and style the explicit human-confirmed Send button with `--send-bg` / `--send-fg` (emerald, visually separated from monochrome graphite navigation chrome).
