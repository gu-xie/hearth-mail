# Hearth Mail — Design Tokens & UI Spec (Direction A: **Obsidian Precision**)

Canonical UI specification for Phase 1 frontend agents (`src/ui/inbox`, `src/ui/thread`, `src/ui/settings`, `src/ui/privacy`, `src/ui/compose`), derived from the approved prototype [`design/prototypes/direction-a.html`](prototypes/direction-a.html).

---

## 1. CSS Custom Properties (Dark Default + Light Theme)

Set `[data-theme="dark"]` (default) or `[data-theme="light"]` on `<html>` (mirroring `config.toml` `[layout].theme`, toggleable with `L`).

### Shared Tokens (`:root`)
```css
:root {
  --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "Helvetica Neue", Arial, sans-serif;
  --font-mono: "SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;
  --radius-xs: 4px;
  --radius-sm: 6px;
  --radius-md: 8px;
  --radius-lg: 12px;
  --ease-snappy: cubic-bezier(0.2, 0.8, 0.2, 1);
  --dur-fast: 90ms;
  --dur-mid: 120ms;
}
```

### Dark Theme (`html[data-theme="dark"]` — Default)
```css
html[data-theme="dark"] {
  --bg-canvas: #090b0e;
  --bg-sidebar: rgba(16, 19, 25, 0.86);
  --bg-list: #0d1015;
  --bg-reader: #101319;
  --bg-surface: #151922;
  --bg-surface-hover: #1b202b;
  --bg-surface-active: rgba(99, 102, 241, 0.13);
  --bg-elevated: #171b24;
  --bg-input: #0c0e13;
  --border-hairline: rgba(255, 255, 255, 0.075);
  --border-strong: rgba(255, 255, 255, 0.14);
  --text-primary: #f3f5f8;
  --text-secondary: #98a2b3;
  --text-muted: #667085;
  --accent: #6366f1;
  --accent-hover: #7c7ff6;
  --accent-soft: rgba(99, 102, 241, 0.16);
  --accent-text: #a5b4fc;
  --green: #10b981;
  --green-soft: rgba(16, 185, 129, 0.14);
  --blue: #38bdf8;
  --blue-soft: rgba(56, 189, 248, 0.14);
  --amber: #f59e0b;
  --amber-soft: rgba(245, 158, 11, 0.14);
  --red: #f43f5e;
  --red-soft: rgba(244, 63, 94, 0.14);
  --shadow-window: 0 28px 80px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.08);
  --shadow-popover: 0 18px 48px rgba(0, 0, 0, 0.6), 0 0 0 1px rgba(255, 255, 255, 0.12);
  --kbd-bg: rgba(255, 255, 255, 0.07);
  --kbd-border: rgba(255, 255, 255, 0.12);
}
```

### Light Theme (`html[data-theme="light"]`)
```css
html[data-theme="light"] {
  --bg-canvas: #eceff4;
  --bg-sidebar: rgba(244, 245, 248, 0.88);
  --bg-list: #ffffff;
  --bg-reader: #fafbfc;
  --bg-surface: #f4f6f9;
  --bg-surface-hover: #edf0f5;
  --bg-surface-active: rgba(79, 70, 229, 0.09);
  --bg-elevated: #ffffff;
  --bg-input: #ffffff;
  --border-hairline: rgba(15, 23, 42, 0.08);
  --border-strong: rgba(15, 23, 42, 0.16);
  --text-primary: #0f172a;
  --text-secondary: #475569;
  --text-muted: #94a3b8;
  --accent: #4f46e5;
  --accent-hover: #4338ca;
  --accent-soft: rgba(79, 70, 229, 0.1);
  --accent-text: #4338ca;
  --green: #059669;
  --green-soft: rgba(5, 150, 105, 0.11);
  --blue: #0284c7;
  --blue-soft: rgba(2, 132, 199, 0.11);
  --amber: #d97706;
  --amber-soft: rgba(217, 119, 6, 0.12);
  --red: #e11d48;
  --red-soft: rgba(225, 29, 72, 0.11);
  --shadow-window: 0 24px 64px rgba(15, 23, 42, 0.15), 0 0 0 1px rgba(15, 23, 42, 0.08);
  --shadow-popover: 0 16px 40px rgba(15, 23, 42, 0.14), 0 0 0 1px rgba(15, 23, 42, 0.1);
  --kbd-bg: rgba(15, 23, 42, 0.05);
  --kbd-border: rgba(15, 23, 42, 0.13);
}
```

### Strict `PrivacyBadge` Semantic Mapping
| `PrivacyScope` | Badge Class | Colors | Copy |
|---|---|---|---|
| `on_this_mac` | `.badge-mac` | `--green` on `--green-soft` | `Stays on this Mac` |
| `on_your_network` | `.badge-lan` | `--blue` on `--blue-soft` | `Stays on your network` |
| `external_host` | `.badge-cloud` | `--amber` on `--amber-soft` | `Sends email text to <host>` |

---

## 2. Typography & Spacing Scale

- **Base body:** `13px` (`--font-sans`), `line-height: 1.45`, `-webkit-font-smoothing: antialiased`.
- **Tabular numbers:** Always apply `font-variant-numeric: tabular-nums` on unread counts, timestamps, latencies (`ms`), confidence percentages, and byte counts.
- **Section headers (sidebar / table):** `10px`–`10.5px`, `font-weight: 600`, `letter-spacing: 0.04em`–`0.06em`, `text-transform: uppercase`, `--text-muted`.
- **Thread list row:** `12.5px` sender (`600` unread / `500` read), `12.5px` subject (`500`), `11.5px` snippet (`--text-muted`), `11px` time.
- **Thread reader headline:** `17px`, `font-weight: 600`, `letter-spacing: -0.02em`, `line-height: 1.3`.
- **Message body:** `13px`, `line-height: 1.58`.
- **Settings page H1:** `18px`, `font-weight: 650`, `letter-spacing: -0.02em`.
- **Monospace metadata:** `11px`–`12px` (`--font-mono`) for email addresses, URLs, endpoints, request/response badges, and `<kbd>` chips (`10px`, `18px` height, `4px` radius).
- **Spacing rhythm:** `4px / 6px / 8px / 10px / 12px / 16px / 20px / 24px`.

---

## 3. Layout Geometry & Surface Hierarchy

### Main Inbox View (3-Pane Pro Mail)
1. **Left Translucent macOS Sidebar (`width: 224px`, `flex-shrink: 0`)**
   - `backdrop-filter: blur(24px)`, `border-right: 1px solid var(--border-hairline)`.
   - Top titlebar (`height: 44px`): macOS window traffic lights + Hearth Mail mark.
   - Top action row: Primary `Compose (C)` button (`height: 30px`, `--accent`) + `30x30` theme toggle (`L`).
   - Scrollable nav focused strictly on mail triage:
     - **Inbox:** `All Split Categories` + total unread badge.
     - **Split Inbox:** `Important`, `Needs Reply`, `Newsletters`, `Receipts`, `Notifications` with per-category color dot and thread counts.
     - **Accounts:** `All Accounts` (unified) + per-account items (`Personal Gmail`, `Work Gmail`, `Outlook`) with unread counters.
     - **Shortcuts:** Compact cheat sheet (`J/K`, `E/Z`, `R`, `1–5`, `⌘K`, `⌘,`).
   - **Footer:** Single dedicated **Settings (`⌘,`)** button (`height: 32px`). *AI & Privacy / Network Log are NOT placed in the main inbox sidebar.*
2. **Thread List Pane (`width: 410px`, `flex-shrink: 0`)**
   - Topbar (`height: 44px`): active account title, thread count pill, `Command (⌘K)` trigger.
   - Split Inbox tab strip (`padding: 6px 8px`): `1 Important`, `2 Needs Reply`, `3 Newsletters`, `4 Receipts`, `5 Notifications`, `0 All`.
   - Thread rows (`padding: 9px 12px 9px 14px`, `1px solid var(--border-hairline)` divider): unread dot, sender, star, hover quick actions (`E` archive, `★` star) replacing timestamp on hover/select, subject + `[count]`, snippet + account chip, and `2.5px` left `--accent` selection bar.
3. **Thread Reader Pane (`flex: 1`, `min-width: 0`)**
   - Toolbar (`height: 44px`): `Reply (R)`, `Archive (E)`, `Star (S)`, `Unread (U)` + account badge.
   - Scrollable thread canvas (`padding: 20px 26px 28px`): subject header, AI category + confidence pill (`receipts · 94% · strix`), privacy scope badge, stacked `.message-card` items (`padding: 15px 18px`, `--radius-md`), and inline **Review-Only AI Draft Card** when replying.

### Dedicated Settings Panel (`view === "settings"`, opened via `Settings` button or `⌘,`)
- **Topbar (`height: 44px`):** `← Back to Inbox (ESC)`, `Settings` title, `Command (⌘K)` trigger.
- **Two-column Settings Shell (`.settings-shell`):**
  - **Left Sub-Navigation (`width: 220px`, `padding: 16px 10px`):**
    1. `classification` — **AI Classification** (active profile badge; profiles list with strict `PrivacyBadge`, drag/arrow-reorderable fallback chain, `ask_before_cloud_fallback` & `local_only_mode` toggles, `Test Connection` latency + sample `DecisionResponse`)
    2. `drafting` — **AI Drafting** (active drafting profile, default `DraftTone` selector, explicit `Manual Send Only` policy notice)
    3. `notifications` — **Notifications** (enable toggle, per-category alerts for `important` & `needs-reply`, quiet hours `22:00–08:00`)
    4. `layout` — **Layout & Shortcuts** (theme, density `comfortable`/`compact`, split inbox toggle, full `shortcut_map = "hearth"` reference)
    5. `privacy` — **What Left My Mac** (loopback/LAN/cloud summary stat tiles, scope filter pills, live `network_log` audit table)
  - **Right Content Area (`.settings-content`, `max-width: 820px`):** Renders the active tab's `.section-card` groups mirroring `config.toml` 1:1.

---

## 4. Animation Timing & Keyboard Feel

- **All micro-interactions stay under `120ms`:**
  - Hover / focus / switch states: `--dur-fast` (`90ms`) with `--ease-snappy` (`cubic-bezier(0.2, 0.8, 0.2, 1)`).
  - Draft card reveal / modal pop-in / undo toast slide: `--dur-mid` (`120ms`) with `--ease-snappy`.
- **Optimistic Triage & Undo:** Pressing `E` removes the thread immediately from the active list, advances selection to the adjacent thread, and displays a bottom-center `.toast` (`Undo Z`).
- **Key Guarding:** Single-key shortcuts (`J/K/E/Z/S/U/R/C/L/1-5/0/ /`) are suppressed whenever focus is inside `<input>`, `<textarea>`, or `<select>`; `Esc`, `Cmd+K`, `Cmd+,`, and `Cmd+Enter` (explicit send) work globally.
- **Hard Rule #1 UI Enforcement:** Both Reply AI Draft Cards and Compose Modals display an amber `REVIEW ONLY` / `Manual Send Only` indicator and require an explicit click on **Send** (or `Cmd+Enter`) to dispatch `user_confirmed_send: true`.
