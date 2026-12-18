# Hearth Calendar — Design Specification

**Status:** Proposed design specification (companion to [`DESIGN_TOKENS.md`](./DESIGN_TOKENS.md), [`SPACES_DESIGN.md`](./SPACES_DESIGN.md), and [`CONTRACTS.md`](../CONTRACTS.md))  
**Interactive Desktop Prototype:** [`prototypes/hearth-calendar.html`](./prototypes/hearth-calendar.html)

---

## 1. Product Vision & Inspirations

Hearth Calendar brings **local-first, keyboard-driven time management** directly into Hearth Mail without turning a calm email client into a bloated suite. It fuses the strongest interaction patterns from the best modern calendar apps while enforcing Hearth's architectural restraint, privacy guarantees, and monochrome glass aesthetic:

| Inspiration | What We Adopt | What We Intentionally Reject |
|---|---|---|
| **Cron / Notion Calendar** | Ultra-crisp time grid, dual time-zone gutter, keyboard-first view switching (`1`–`7`, `D`, `W`, `M`, `T`), right-hand event inspector, floating **Up Next + Join** pill, and free-slot painting for sharing availability. | Cloud-only storage, forced workspace accounts, telemetry, and Notion database chrome. |
| **Fantastical** | Instant **natural-language event entry** (`"Design review tomorrow 2-3pm at Studio B /work"`) with live token highlighting, drag-select date ranges on the mini-calendar, and **Calendar Sets** synced to Spaces. | Heavy subscription upsells, bright saturated red chrome, and busy multi-column sidebar clutter. |
| **Amie** | Calm architectural card surfaces, joyful micro-interactions (< 180 ms), effortless **email-to-timeblock** drag/shortcut (`B`), and inline private notes. | Playful pastel confetti, gamified badges, and cloud-hosted AI wrappers. |
| **Vimcal** | Zero-mouse speed, **Share Times** (paint candidate slots directly on the grid and insert clean timezone-aware text into an email reply), and instant timezone scrubbing. | External booking links that leak schedule metadata to third-party servers. |
| **Superhuman (Mail + Calendar)** | **Calendar Peek** right rail inside Mail so you never leave an email thread to check availability or RSVP to an `.ics` invite. | Heavy purple gradients and cloud tracking pixels. |
| **Apple Calendar / BusyCal** | Native macOS/Windows system feel, first-class **CalDAV & `.ics`** standards, offline reliability, and rock-solid recurring-event handling (`RRULE` + `EXDATE`). | Dated split-pane inspector forms and sluggish Inspector popovers. |

### Core Design Tenets
1. **One Architectural Language:** Identical Smoked Glass & Graphite (Dark), Frosted Glass & Mist Grey (Light), and Windows High Contrast (`forced-colors`) tokens from [`tokens.css`](../src/ui/shared/tokens.css) and [`forcedColors.css`](../src/ui/shared/forcedColors.css).
2. **Mail & Calendar Are One Workflow, Not Two Apps:** Checking an invite, sharing free times, timeblocking a `Needs Reply` thread, and prepping for a meeting from recent emails happen with zero window-juggling.
3. **Calm Monochrome Chrome, Purposeful Color:** Navigation, gridlines, and controls stay cool-neutral graphite/mist. Color is reserved strictly for:
   - Calendar lane identity (reusing the 6 WCAG-AA Space presets: `cobalt`, `emerald`, `amber`, `rose`, `violet`, `teal`),
   - The current-time indicator (`--red`),
   - Privacy scope badges (`--green`, `--blue`, `--amber`), and
   - Explicit outbound confirmation CTAs (`--send-bg` emerald for **Send Invite** / **Send RSVP**).
4. **Local-First & Explicit Outbound Only (Hard Rule #1 Extended):** All events, calendars, and private notes live in Hearth's AES-256 SQLCipher database. Local edits and timeblocks are optimistic and undoable (`Z`). Sending external calendar invitations, updates, or RSVP emails to other people **always** requires explicit user confirmation.

---

## 2. Visual Continuity with Hearth Mail

Every structural measurement, surface layer, and typographic rule maps 1:1 to Hearth Mail:

| Element | Hearth Mail Token / Pattern | Hearth Calendar Application |
|---|---|---|
| **Window & Vibrancy** | `--bg-canvas`, transparent Tauri root with `NSVisualEffectView` (macOS) / Mica (Windows) | Identical shell `.app-shell`; zero opaque canvas overrides. |
| **Top Chrome Rhythm** | `--topbar-height: 44px`, `--titlebar-inset: 88px` (macOS traffic lights), `--win-caption-width: 138px` (Windows) | Sidebar titlebar, Calendar toolbar, and Inspector topbar all lock to `44px` so horizontal hairlines align edge-to-edge. |
| **Left Sidebar** | `224px` (`180px–320px` resizable via `PaneDivider`), `--bg-sidebar`, `--glass-backdrop`, `--specular-top` | Same `.sidebar` shell, same `.btn-compose` CTA (`+ New Event C`), same `.sidebar-footer` (`Settings ⌘,`, Theme `L`, Shortcuts `?`). |
| **Main Workspace** | `--bg-list` (list pane) + `--bg-reader` (reader pane) | Time grid canvas uses `--bg-list` (calm low-glare backdrop); right-hand Event Inspector uses `--bg-reader`. |
| **Event Accent Bar** | `.row-account-bar` (`3px` left edge color bar on thread rows) | Every event block uses a `3px` left accent bar in its calendar's preset color, paired with a subtle tinted glass fill and `--specular-top`. |
| **Typography** | `SF Pro Display` / `SF Pro Text` / `SF Mono` (macOS), `Segoe UI Variable` / `Cascadia Mono` (Windows), `.tabular` numerals | All hours, durations, mini-month dates, countdowns, and secondary timezone labels use `font-variant-numeric: tabular-nums`. |
| **Keycap Chips** | `<KeyboardHint>` (`.kbd`, `.kbd-subtle`, raised `.kbd` inside primary buttons) | Used consistently on `+ New Event C`, `Today T`, `Join ⌘J`, `Share Times S`, and Command Palette `⌘K`. |
| **Explicit Outbound CTA** | `--send-bg` / `--send-fg` (mineral emerald) | Used exclusively for **Send Invite**, **Update Attendees**, and **Send RSVP** — never for local-only saves or navigation. |
| **Privacy Badges** | `.badge-mac` (green), `.badge-lan` (blue), `.badge-cloud` (amber) | Shown at moments of action: Local-only calendars, Private Notes (`Stays on this Mac`), Local Natural-Language Parser, and optional Meeting Prep summaries. |

### Calendar Color Tokens (Derived from Space Presets)
Rather than introducing bright rainbow Google Calendar hues that clash with Smoked Glass, Hearth Calendar maps calendar colors onto the 6 existing WCAG-AA tokens (`--space-cobalt`, `--space-emerald`, `--space-amber`, `--space-rose`, `--space-violet`, `--space-teal`) plus a neutral graphite preset (`--accent`) for local timeblocks:

```css
/* Derived automatically via color-mix() in both Dark and Light themes */
.cal-event {
  --cal-bg: color-mix(in srgb, var(--cal-color) 14%, var(--bg-surface));
  --cal-bg-hover: color-mix(in srgb, var(--cal-color) 21%, var(--bg-surface-hover));
  --cal-bg-selected: color-mix(in srgb, var(--cal-color) 26%, var(--bg-surface));
  --cal-border: color-mix(in srgb, var(--cal-color) 32%, transparent);
  --cal-bar: var(--cal-color);
}
```
In Light Mode (`[data-theme="light"]`), the tint reduces to `10%` fill / `26%` border so text stays crisp at `>= 7:1` contrast on frosted alabaster. In `@media (forced-colors: active)`, fills become `Canvas`, borders become `1px solid CanvasText` (or `2px solid Highlight` when selected), and the left bar uses `Highlight` with zero translucency.

---

## 3. Navigation & Mail ↔ Calendar Integration

### 3.1 Primary Mode Switcher (Zero Chrome Bloat)
Inside the existing `224px` sidebar, directly below the `44px` `.titlebar` (`HearthEmblem` + `Hearth`), sits a compact `28px` **2-segment smoked-glass mode switcher**:

```
┌──────────────────────────────┐
│  [ ✉ Mail ]   [ ▦ Calendar ] │   ← ⌘1 / ⌘2  (or G M / G C)
└──────────────────────────────┘
```

- **Why here (and not an extra far-left icon rail)?** Adding a 56 px icon rail steals horizontal space from the 3-pane Mail view and breaks Hearth's clean 3-column geometry. A segmented pill inside the existing sidebar keeps total chrome width unchanged (`224px`), preserves the `44px` titlebar alignment, and lets users flip workspaces in `< 90 ms`.
- **Up-Next Indicator Dot:** When in **Mail** mode and a meeting starts within 10 minutes, the `Calendar` segment subtly displays a live countdown badge (`4m`) so you never miss a call while triaging inbox zero.
- **Multi-Window Support:** Reuses Hearth's existing `openPopout` mechanism (`⌘⇧2` opens Calendar in a dedicated companion window for dual-monitor setups).

### 3.2 Calendar Peek Drawer (Inside Mail Mode)
Inspired by Superhuman and Cron, users can toggle a collapsible **280 px right-hand Calendar Peek** while inside Mail (`P` or topbar calendar icon):
- Shows **Today's Timeline** (or the date referenced by the currently selected email!).
- If the active email contains an `.ics` invite or date mention, the Peek highlights the exact slot on your day timeline so you see conflicts before replying.
- Includes a 1-click **"Propose times"** button that drops formatted available slots directly into your active Reply/Compose editor.

### 3.3 Inline Invite Cards & Email-to-Timeblock
1. **Inline `.ics` Invite Card in Thread Reader:** Rendered cleanly above the sanitized HTML email body using `--bg-surface` + `--specular-top`:
   - Left: Crisp calendar date tile (`THU / 17`), event title, time & timezone, organizer, and location/video icon.
   - Middle: Live conflict indicator computed locally from SQLite (`Free at this time` in `--green`, or `Overlaps with "Q4 Architecture Sync"` in `--amber`).
   - Right: `Yes` / `Maybe` / `No` RSVP segmented buttons + `Open in Calendar ↗`. Clicking an RSVP shows a brief review confirmation before sending the iTIP reply (Hard Rule #1).
2. **Email-to-Timeblock (`B`):** Pressing `B` on any email thread (or dragging a thread onto the Calendar mode tab / Peek timeline) creates a **local focus block** titled with the thread subject, pre-linked to `thread_id`. Clicking that block in Calendar shows a **"Open linked thread ↗"** action in the Inspector.
3. **Local Meeting Prep (On-Demand AI):** Inside the Event Inspector, clicking **"Prep from recent mail"** queries local FTS5 for the last 5 threads with the event's attendees and generates a 3-bullet context brief via Hearth's existing `DraftProvider`, displaying the exact URL-derived `PrivacyBadge` (`Stays on this Mac` / `Stays on your network`). Never runs automatically in the background without user trigger.

---

## 4. Core Calendar Layout & Anatomy

Calendar mode maintains Hearth's familiar **3-column architecture** (`Sidebar 224px` · `Time Grid flex: 1` · `Collapsible Event Inspector 320px`):

```
┌──────────────┬───────────────────────────────────────────────────┬─────────────────────┐
│ 44px Titlebar│ 44px Calendar Topbar                              │ 44px Inspector Bar  │
│ [Hearth]     │ [<] [Today T] [>]  Dec 2026 W51  [D|3|W|M|A] [S]  │ Event Details   [✕] │
├──────────────┼───────────────────────────────────────────────────┼─────────────────────┤
│ [Mail | Cal] │ All-day: [Q4 Freeze] [Maya OOO]                   │ Design Review       │
│ [+ Event  C] ├──────┬────────┬────────┬────────┬────────┬────────┤ Thu, Dec 17         │
│              │  CT  │ Mon 14 │ Tue 15 │ Wed 16 │ THU 17 │ Fri 18 │ 10:00 – 10:45 AM CT │
│  < Dec 2026 >│  PT  │        │        │        │        │        │                     │
│  M T W T F S │ 9 AM │        │ ▌Stand │        │ ▌Design│        │ [Join Google Meet]  │
│  ...mini-cal │      │        │ │up    │        │ │Review│        │                     │
│              │10 AM │ ▌Sync  │        │ ▌1:1   │ ───────┼─────── │ Attendees (4)       │
│ TIME ZONES   │      │        │        │        │ ● 10:18│        │ ✓ Maya Lin          │
│ ● CT  Local  │11 AM │        │ ▌Deep  │        │        │ ▌Lunch │ ✓ Devon Park        │
│ ○ PT  -2h    │      │        │ │Work  │        │ ░░░░░░░│        │ ? Sam Rivera        │
│ ○ LON +6h    │12 PM │        │        │        │ ░Free░░│        │                     │
│              │      │        │        │        │ ░Slot░░│        │ Linked Email Thread │
│ CALENDARS    │ 1 PM │        │        │ ▌Arch  │        │        │ ✉ Q4 Motion Spec ↗  │
│ ▼ Work Space │      │        │        │        │ ▌Focus │        │                     │
│  ☑ Team      │ 2 PM │        │        │        │ │Block │        │ Private Notes       │
│  ☑ Releases  │      │        │        │        │        │        │ 🔒 Stays on this Mac│
│ ▼ Personal   │      │        │        │        │        │        │                     │
│  ☑ Home      │      │        │        │        │        │        ├─────────────────────┤
│  ☑ Local Only│      │        │        │        │        │        │ RSVP: [Yes][?][No]  │
├──────────────┴──────┴────────┴────────┴────────┴────────┴────────┴─────────────────────┤
│ [Settings ⌘,] [☀] [?]     ● Up next in 12m: Design Review  [Join Meet ⌘J]              │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

### 4.1 Left Sidebar (224 px Smoked Glass)
1. **Mode Switcher:** `Mail` (`⌘1`) | `Calendar` (`⌘2`).
2. **Primary CTA:** `+ New Event` (`C`) — uses exact `.btn-compose` styling (`--accent`, `--border-specular`, raised `<kbd>C</kbd>`).
3. **Interactive Mini Month Calendar:**
   - Mon–Sun or Sun–Sat (follows OS locale, configurable in Settings).
   - `SF Mono` / tabular numerals, `26px` touch/click targets.
   - Subtle 3 px dot underneath dates that have events; active visible range gets a soft `--bg-surface-active` capsule; Today gets a crisp `--accent` filled pill.
   - **Drag-to-Select Range (Fantastical/Cron):** Drag across any 2–7 days on the mini-calendar to immediately render a custom N-day view.
4. **Time Zones Section (Collapsible):**
   - Displays local timezone + up to 2 secondary timezones (e.g., `PT -2h`, `UTC +6h`).
   - Clicking a checkbox adds/removes that timezone column in the time-grid gutter immediately.
5. **Calendars & Spaces Section:**
   - Calendars grouped by **Space** (`All`, `Work`, `Personal`) matching Hearth Mail's sidebar structure. Switching Spaces (`Ctrl+\``) filters visible calendars automatically (like Fantastical Calendar Sets) while letting users toggle individual calendars on/off.
   - Includes a built-in **Local Only** calendar (green lock icon, never synced to any server).
6. **Shared Footer:** Identical to Mail (`Settings ⌘,`, Theme toggle `L`, Shortcuts `?`).

### 4.2 Calendar Topbar (44 px Locked Height)
- **Left:** Sidebar toggle, `<` / `Today T` / `>` date stepper, Month + Year (`December 2026`) with subtle ISO week chip (`W51`).
- **Center:** Segmented view switcher: `Day` (`D`), `3-Day` (`3`), `Week` (`W`), `Month` (`M`), `Agenda` (`A`). Number keys `1`–`7` dynamically set an N-day view (Cron standard).
- **Right:**
  - `Share times S` toggle button (enters emerald slot-painting mode),
  - Search / Command Palette trigger (`⌘K`),
  - Sync button (`.sync-btn` with spin feedback),
  - Inspector toggle (`I`).
  - On Windows Tauri (`data-windows-chrome="true"`), reserves `calc(var(--win-caption-width) + var(--space-3))` right padding automatically.

### 4.3 Time Grid & Event Block Anatomy
- **Grid Geometry:**
  - Default `56px / hour` (`comfortable`) or `42px / hour` (`compact`, synced with `config.layout.density`).
  - Hour lines: `1px solid var(--border-hairline)`. Half-hour lines: subtle dashed hairline at 45% opacity.
  - Weekend columns & outside-working-hours bands (before 8 AM / after 6 PM): subtly recessed (`rgba(0,0,0,0.12)` dark / `rgba(22,26,34,0.025)` light) so prime working hours read cleanly without harsh contrast.
  - **Dual Timezone Gutter:** Primary local hours (`52px`) + optional secondary timezone (`44px`, muted ink, subtle vertical divider).
- **All-Day & Multi-Day Strip:**
  - Pinned above the scrollable grid with crisp pill bars spanning multi-day events. Collapses cleanly after 2 rows with a `+N more` pill.
- **Event Card Visual Grammar:**
  - **Minimum height:** `22px` (for 15-min events: single-line `Title · 10:00` layout).
  - **Standard (30–60m+):** `3px` solid left bar (`--cal-bar`), Title (`12px`, `font-weight: 560`, `--text-primary`), Time range (`11px`, tabular, `--text-secondary`), optional subtle location/video icon (`12px`).
  - **RSVP States:**
    - `accepted` — solid left bar, clean tinted glass fill.
    - `needs_action` — hollow left bar (outline only), crisp `1px dashed` border, subtle unread-style dot (`--cal-bar`) in top-right corner.
    - `tentative` — `45deg` ultra-subtle diagonal stripe overlay (`4%` opacity) + dashed border.
    - `declined` — transparent fill, muted hairline border, `text-decoration: line-through`, `opacity: 0.55` (hideable via `V` toggle).
    - `timeblock` (from Mail) — cool-neutral graphite card with subtle mail icon badge and dashed left accent bar.
- **Direct Manipulation:**
  - **Drag-to-Create:** Pointer down + drag anywhere on empty grid snaps to 15-min intervals, rendering a translucent preview card with live tabular start–end + duration pill (`14:00 – 14:45 · 45m`). Releasing opens inline Quick Create popover anchored to the block (no disruptive full-screen modal).
  - **Drag-to-Move / Resize:** Smooth `transform` drag with ghost outline of original slot; holding `Alt/Option` switches snap from 15 min to 5 min; dropping triggers optimistic update + `UndoToast` (`Moved "Design Review" to 2:00 PM · Undo Z`). If the event has external attendees, a clean non-blocking prompt asks **`Send update to 3 attendees?`** (`Send Update` emerald / `Keep Local` / `Revert`).

### 4.4 Right Event Inspector (320 px, Collapsible)
Follows the exact layout rhythm of Thread Reader (`--bg-reader`, 44 px header, clean hairline sections):
1. **Header:** Calendar color dot + calendar name selector, `Delete`, `Pop-out`, and `Close` (`Esc`).
2. **Identity Block:** Inline-editable title (`16px` `SF Pro Display`, `-0.018em` tracking), crisp Date + Start–End Time + Timezone row, Recurrence pill (`Every Thu`), and **Join Video Call** primary pill button when a verified Meet/Zoom/Teams/FaceTime URL is detected (plus 1-click Copy Link).
3. **Attendees & RSVP:**
   - Status summary (`3 yes · 1 awaiting`), compact attendee rows with status glyph (`✓`, `?`, `✕`), organizer tag, and a 1-click **`Email attendees`** button that opens Hearth Compose pre-addressed to the group.
4. **Linked Email Context:**
   - If the event came from an `.ics` email or was timeblocked from Mail, shows a compact thread card (`Subject · Sender · 2h ago`) with **`Open thread ↗`** and an on-demand **`Prep from recent mail`** local AI summary button.
5. **Dual Notes Surface:**
   - **Shared Description:** Synced event description/agenda (sanitized, links validated).
   - **Private Notes:** Clearly separated block with green `.badge-mac` (`Stays on this Mac`) — stored strictly in local encrypted SQLCipher, never transmitted to Google/CalDAV or attendees!
6. **Footer Action Bar:**
   - For received invites: `Going` (`Y`) · `Maybe` (`M`) · `Decline` (`N`) segmented RSVP buttons.
   - For authored events with attendees: neutral `Save locally` vs emerald `--send-bg` **`Send invites (⌘↵)`** (enforcing Hard Rule #1).

### 4.5 Natural-Language Quick Add (`C` / `Q`)
A centered floating `.surface-glass` command sheet (`520px` wide, mirrors `CommandPalette.tsx`):
- Single focused input: `"Sync with Maya & Devon Thu 2:30-3:15pm @ Studio B /work"`
- **Live Deterministic Local Parser (Zero Network):** Runs purely in TypeScript/Rust on-device (`Stays on this Mac` green pill in bottom-left). Highlights recognized entities as subtle inline chips below the input:
  - `📅 Thu, Dec 17` · `🕒 2:30 – 3:15 PM (45m)` · `📍 Studio B` · `👥 Maya, Devon` (autocompleted from local Hearth Contacts!) · `● Work`
- Shows an instant conflict check (`✓ Free` or `⚠ Overlaps with Release Triage`).
- Press `Enter` to create local event immediately (or `⌘↵` to send invites if attendees were added, with explicit emerald button).

### 4.6 Share Times Mode (`S`) — Privacy-First Availability Sharing
Instead of requiring a third-party booking page that exposes your calendar to a cloud SaaS:
1. Press `S` (or click **Share times**) to enter **Availability Paint Mode**.
2. Drag over 1–5 open slots across the week grid. Painted slots render in crisp mineral emerald (`--green-soft` fill, `1.5px dashed var(--green)` border, `Hold #1`, `Hold #2`).
3. A sleek floating bottom-center smoked-glass toolbar (`--surface-overlay`, matching the unified Undo toast position) shows:
   - Timezone selector (`CT`, `PT`, `ET`, `UTC`),
   - Optional toggle: **`Place tentative holds`** (creates local soft-hold blocks so you don't double-book while waiting),
   - **`Insert into Reply`** (if a Hearth compose/reply is open) and **`Copy slots (⌘C)`** (copies clean formatted availability text).
4. Exiting (`Esc`) clears the paint overlay cleanly.

### 4.7 Up-Next Floating Pill (Cross-Mode)
When an upcoming meeting is `<= 15 min` away (or currently live):
- Renders a subtle smoked-glass pill in the topbar or bottom bar: `● Design Review · in 4m` + **`Join Meet ⌘J`**.
- Clicking `Join` validates the URL (`https://` allowlist or explicit user confirmation for unknown hosts) and launches via `open_external_url`.
- Dismissible per-event (`×`) without mutating the event.

---

## 5. Complete Keyboard Shortcut Map (Conflict-Checked)

All Calendar shortcuts follow Hearth Mail's zero-mouse grammar and never collide with Mail bindings (mode-scoped when in Calendar; global mode switches work everywhere):

| Shortcut | Scope | Action |
|---|---|---|
| `⌘1` / `Ctrl+1` (or `G M`) | Global | Switch to **Mail** |
| `⌘2` / `Ctrl+2` (or `G C`) | Global | Switch to **Calendar** |
| `P` | Mail | Toggle **Calendar Peek** right rail |
| `B` | Mail | **Timeblock** selected thread onto Calendar |
| `C` or `Q` | Calendar | Open **Natural-Language Quick Add** |
| `T` | Calendar | Jump to **Today** |
| `J` / `→` and `K` / `←` | Calendar | Next / Previous period (Day, Week, Month) |
| `D`, `W`, `M`, `A` | Calendar | Switch to **Day**, **Week**, **Month**, **Agenda** view |
| `1` – `7` | Calendar | Switch to **1-day … 7-day** custom grid |
| `S` | Calendar | Toggle **Share Times** slot-painting mode |
| `⌘J` / `Ctrl+J` | Global | **Join** active / up-next video meeting |
| `Y` / `M` / `N` | Event Selected | RSVP **Yes** / **Maybe** / **No** (shows send confirm) |
| `E` or `Enter` | Event Selected | Focus / Edit in **Event Inspector** |
| `I` | Calendar | Toggle **Event Inspector** pane |
| `Z` | Calendar | **Undo** last move, resize, delete, or local edit |
| `Ctrl+\`` | Global | Cycle **Spaces** (syncs active Calendar Set) |
| `⌘K` / `/` | Global | **Command Palette** (unified Mail + Calendar search & jump) |
| `L` | Global | Toggle **Light / Dark** appearance |
| `?` | Global | Open **Keyboard Shortcuts HUD** |

---

## 6. Motion, Accessibility & High Contrast

### Motion Budget (GPU-Only, `< 200 ms`)
- **Mode Switch (`Mail ↔ Calendar`):** Instant state swap (`0 ms`), subtle `120 ms` cross-opacity settle (`--dur-mid`). Input is never gated.
- **View / Period Navigation (`J`/`K`, `D`/`W`/`M`):** Crisp `140 ms` (`--dur-travel`) subtle directional translate (`12px`) + opacity fade, strictly `transform` & `opacity`.
- **Event Selection Accent:** Reuses the `#209` selection accent glide rhythm (`160 ms` critically damped spring) for Agenda / Inspector focus transitions; zero layout thrashing.
- **Reduced Motion:** `@media (prefers-reduced-motion: reduce)` collapses all directional slides and fades to instant/opacity-only (`<= 90 ms`).

### Accessibility & Windows Parity
- **WCAG AA Contrast Gate:** Every calendar preset tint + text pair must pass `>= 4.5:1` in both Dark and Light modes, added directly to `scripts/__tests__/contrast.test.ts`.
- **Keyboard Grid Traversal:** Full roving `tabindex` across days and events (`↑`/`↓` steps through a day's events, `←`/`→` moves across days), with `aria-live="polite"` announcements on date navigation, drag-drop, and RSVP actions.
- **Windows High Contrast (`forced-colors: active`):** All translucent event fills collapse to `Canvas` with `1px solid CanvasText` borders, selected events use `Highlight` / `HighlightText`, current-time line uses `Highlight`, and all glass blur/shadows are removed cleanly in `src/ui/shared/forcedColors.css`.
- **macOS & Windows Chrome Parity:** Identical `44px` topbar height, platform-aware shortcut formatting (`⌘` vs `Ctrl`), Windows `Alt` menu bar integration (`Calendar` menu), and `WindowControls` right-edge clearance.

---

## 7. Local-First Data Architecture & Privacy Contracts

To keep Hearth's security and OAuth posture rock-solid:

1. **SQLCipher Local Storage (`crates/core/migrations/0016_calendar.sql`):**
   - `calendars(id, account_id, provider, provider_calendar_id, name, color_preset, is_primary, is_visible, is_read_only, is_local_only, sync_token, updated_at)`
   - `events(id, calendar_id, uid, provider_event_id, title, description, location, video_url, start_at, end_at, timezone, is_all_day, rrule, status, self_rsvp, organizer_json, linked_thread_id, is_timeblock, created_at, updated_at)`
   - `event_attendees(event_id, email, display_name, rsvp_status, is_optional, is_organizer)`
   - `private_event_notes(event_id, markdown, updated_at)` — **local-only table, never serialized in any sync payload**.
   - `calendar_op_queue(...)` — optimistic offline queue for local moves/edits/deletes; **explicitly excludes silent attendee invitation/RSVP sends** (mirroring `op_queue`'s Hard Rule #1 `CHECK` constraint).
2. **Provider Strategy & Google OAuth Protection:**
   - **Local-Only Calendars + `.ics` Import/Export:** Ships with zero extra permissions or network calls.
   - **CalDAV (iCloud, Fastmail, Nextcloud, Radicale):** Direct provider sync using OS Keychain / Credential Manager app passwords, logged to `network_log` (`purpose: "calendar_sync"`).
   - **Google Calendar (Optional Standalone OAuth):** Requests `https://www.googleapis.com/auth/calendar.events` + `calendar.calendarlist.readonly` **only when the user explicitly clicks "Connect Google Calendar"** in Settings → Calendar, without `include_granted_scopes`. Existing Hearth Mail sign-in stays strictly at its 3 mail/contacts scopes (`gmail.modify`, `contacts.readonly`, `contacts.other.readonly`) until Calendar sync is opted into.
3. **"What Left My Mac / PC" Transparency:** Every CalDAV / Google Calendar API request logs method, host, path, bytes, duration, and `calendar_sync` / `calendar_mutation` purpose in `network_log`.

---

## 8. Recommended Phased Delivery

| Phase | Scope | Key Value |
|---|---|---|
| **Phase 1 — Local Calendar & Email Bridge** | SQLCipher schema, `Mail \| Calendar` switcher, Week/Day/Month/Agenda views, Natural-Language Quick Add, Local-only calendars, Private Notes, Inline `.ics` Invite Cards in Thread Reader, Email-to-Timeblock (`B`), Calendar Peek in Mail. | Immediate daily utility with **zero** new OAuth scopes; full Mac & Windows parity. |
| **Phase 2 — Direct Provider Sync** | CalDAV sync engine (`crates/cal-caldav`) + optional standalone Google Calendar sync (`src-tauri/src/google_calendar.rs`), offline `calendar_op_queue` with `Z` undo, explicit emerald RSVP / Invite confirmation, `network_log` audit entries. | Real two-way calendar sync across iCloud, Fastmail, Google, and self-hosted servers. |
| **Phase 3 — Power Workflows** | **Share Times** (`S`) slot painting + Compose insertion, Dual Timezone gutter, Up-Next floating Join pill (`⌘J`), Space-bound Calendar Sets, and on-demand local AI Meeting Prep from recent mail. | Best-in-class Cron/Fantastical/Vimcal daily workflow inside Hearth. |
