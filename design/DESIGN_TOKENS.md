# Hearth Mail — Design System & Tokens Spec

Canonical visual identity and token specification for Hearth Mail (`src/ui/shared/tokens.css`, `src/ui/shared/components.css`, `src/ui/shared/interactions.css`).

Hearth Mail ships **one uncompromising signature visual identity** across two equal-first-class appearances — no palette picker and zero legacy `[data-palette]` overrides:

- **Dark Mode — Smoked Glass & Cast Iron** (`:root, [data-theme="dark"]`): Deep neutral-warm cast-iron surfaces with zero blue-slate cast, translucent smoked-glass sidebar & overlays, crisp 1px top-edge specular highlights, obsidian-warm elevation shadows, and a **burnished ember/copper** focal accent reserved strictly for active focus and primary intent.
- **Light Mode — Warm Stone & Frosted Paper** (`[data-theme="light"]`): Warm travertine & alabaster paper surfaces with zero sterile blue-grey cast, frosted-paper sidebar & overlays, warm umber hairline borders, subtle paper elevation, and a deep **burnished terracotta/copper** focal accent.

Theme follows macOS system appearance by default (`theme = "system"` in `config.toml`), resolved onto `[data-theme="dark"]` or `[data-theme="light"]` on `<html>` / root shell, with instant manual override.

---

## 1. Surface, Specular & Color Tokens

Defined in [`src/ui/shared/tokens.css`](../src/ui/shared/tokens.css). Every text/surface pair, soft privacy badge, button CTA, `<kbd>` chip, and disabled state is enforced by `scripts/__tests__/contrast.test.ts` at **WCAG AA (`>= 4.5:1` text, `>= 3.0:1` UI controls)**.

### Surfaces & Glass
| Token | Dark (Smoked Glass & Cast Iron) | Light (Warm Stone & Frosted Paper) | Role |
|---|---|---|---|
| `--bg-canvas` | `#0b0a09` | `#efede8` | App backdrop / window canvas |
| `--bg-sidebar` | `rgba(19, 17, 15, 0.84)` | `rgba(244, 241, 236, 0.86)` | Translucent sidebar (`backdrop-filter: blur(var(--glass-blur))`) |
| `--bg-list` | `#11100e` | `#faf8f5` | Thread list & secondary chrome |
| `--bg-reader` | `#151311` | `#ffffff` | Primary reading canvas |
| `--bg-surface` | `#1b1815` | `#f4f1ec` | Message cards, toolbar controls, sections |
| `--bg-surface-hover` | `#231f1b` | `#ebe6de` | Tactile hover surface |
| `--bg-surface-active` | `rgba(208, 96, 46, 0.18)` | `#f2dfd2` | Active selected row / active pill surface |
| `--bg-elevated` | `#1e1b18` | `#ffffff` | Popovers, modals, command palette |
| `--bg-input` | `#0e0d0b` | `#ffffff` | Recessed text inputs & selects |
| `--bg-glass` | `rgba(24, 21, 18, 0.8)` | `rgba(250, 248, 245, 0.86)` | Smoked glass / frosted paper floating overlays (Shortcuts HUD, pickers) |
| `--email-canvas` | `#ffffff` | `#ffffff` | Sandboxed HTML email document canvas |

### Specular Hairlines & Borders
| Token | Dark | Light | Role |
|---|---|---|---|
| `--specular-top` | `inset 0 1px 0 rgba(255, 245, 235, 0.075)` | `inset 0 1px 0 rgba(255, 255, 255, 0.85)` | 1px top-edge light catch on elevated panels & primary buttons |
| `--border-specular` | `rgba(255, 245, 235, 0.11)` | `rgba(255, 255, 255, 0.92)` | Top bevel stroke on forged primary controls |
| `--border-hairline` | `rgba(255, 244, 232, 0.08)` | `rgba(38, 30, 22, 0.085)` | Pane dividers, row separators, subtle card borders |
| `--border-strong` | `rgba(255, 244, 232, 0.16)` | `rgba(38, 30, 22, 0.17)` | Inputs, active borders, popover framing |

### Ink, Focal Accent & Explicit Send CTA
| Token | Dark | Light | Role |
|---|---|---|---|
| `--text-primary` | `#f4efe8` | `#1c1916` | Headlines, senders, primary reading copy |
| `--text-secondary` | `#b8afa5` | `#4c453d` | Navigation labels, button labels, metadata |
| `--text-muted` | `#9c9287` | `#5f564c` | Snippets, timestamps, section captions |
| `--text-faint` | `#70685f` | `#877d72` | Decorative separators & structural hints |
| `--fg-disabled` / `--bg-disabled` | `#9e948a` / `#2d2824` | `#5a5248` / `#e3ded6` | Accessible disabled buttons (`>= 4.5:1`) |
| `--accent` / `--accent-hover` | `#c04f1f` / `#ab4419` | `#b34416` / `#983811` | Primary intent CTA (`Compose`), active selection bar, focus halo |
| `--accent-text` / `--accent-soft` | `#f29863` / `rgba(208, 96, 46, 0.16)` | `#983811` / `rgba(179, 68, 22, 0.11)` | Active text counters, active nav tint, subtle ember accents |
| `--text-on-accent` | `#fffaf5` | `#ffffff` | Ink on filled `--accent` controls |
| `--send-bg` / `--send-hover` / `--send-fg` | `#147555` / `#106347` / `#f7fffb` | `#0d6949` / `#0a573c` / `#ffffff` | Explicit human-confirmed Send CTA (distinct from focal copper) |

### Strict `PrivacyBadge` & Status Color Contract
Privacy badges appear at **moments of action** (AI classification chip in Thread Reader, AI draft/compose destination pill, and Settings -> What Left My Mac) rather than cluttering idle inbox chrome.

| `PrivacyScope` / Status | Badge Class | Dark (`fg` / `soft`) | Light (`fg` / `soft`) | Copy |
|---|---|---|---|---|
| `on_this_mac` | `.badge-mac` | `--green` (`#4ade9a`) on `--green-soft` | `--green` (`#0d6949`) on `--green-soft` | `Stays on this Mac` |
| `on_your_network` | `.badge-lan` | `--blue` (`#64bcf2`) on `--blue-soft` | `--blue` (`#125c8c`) on `--blue-soft` | `Stays on your network` |
| `external_host` | `.badge-cloud` | `--amber` (`#f2af46`) on `--amber-soft` | `--amber` (`#854803`) on `--amber-soft` | `Sends email text to <host>` |
| Destructive / Error | — | `--red` (`#f98896`) on `--red-soft` | `--red` (`#b01c37`) on `--red-soft` | Trash / error states |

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

All UI symbols must use [`Icon`](../src/ui/shared/Icon.tsx), brand marks use [`HearthEmblem`](../src/ui/shared/HearthEmblem.tsx), and keycap chips use [`KeyboardHint`](../src/ui/shared/KeyboardHint.tsx) (enforced by `scripts/__tests__/design-tokens.test.ts`).

### Shared CSS Utilities (`src/ui/shared/components.css`)
- **Typography:** `.tabular`, `.tabular-nums`, `.type-display`, `.type-heading`, `.type-caps`, `.type-mono`
- **Surfaces & Chrome:** `.topbar-shell`, `.surface-specular`, `.surface-glass` (smoked glass / frosted paper overlay with `--glass-blur`, `--border-strong`, `--specular-top`, and `--shadow-popover`)
- **Controls:** `.hearth-btn-primary`, `.hearth-btn-ghost`, `.hearth-input`, `.hearth-chip`, `.kbd`, `.kbd-subtle`, `.hearth-icon`, `.hearth-icon-label`, `.hearth-emblem`

### `Icon` Names (`src/ui/shared/Icon.tsx`)
Exports `IconName` and supports `size?: 14 | 16 | 20`:
- Navigation & chrome: `inbox`, `sidebar`, `paneList`, `popout`, `settings`, `search`, `sync`, `back`, `forward`, `chevronDown`, `chevronRight`, `close`, `check`
- Theme & brand: `sun`, `moon`, `sparkle`, `star`
- Zero-mouse triage & mail actions: `mail`, `reply`, `replyAll`, `forwardMail`, `archive`, `trash`, `folderMove`, `send`, `paperclip`, `checkSquare`, `square`, `keyboard`, `help`
- Privacy & status: `lock`, `server`, `shield`, `warning`

---

## 5. Micro-Interactions, Keyboard Feel & Hard Rule #1

- **Timing:** Hover, focus, and state switches use `--dur-fast` (`90ms`) with `--ease-snappy`; panels, toasts, and draft reveals use `--dur-mid` (`120ms`). All animations collapse to `0.01ms` under `@media (prefers-reduced-motion: reduce)`.
- **Focus & Tactile Press:** Every interactive element uses `:focus-visible` with `var(--focus-ring)` (never `outline: none` without replacement) and unified `filter: brightness(0.9)` press feedback without layout-shifting scale transforms.
- **Explicit Send Only (Hard Rule #1):** Compose and inline AI Reply Draft surfaces show a clear `REVIEW ONLY` / `Manual Send Only` indicator and style the explicit human-confirmed Send button with `--send-bg` / `--send-fg` (emerald, visually separated from burnished copper navigation accents).
