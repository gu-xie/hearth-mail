# Hearth Mail — UX Prototype Comparison

Open `design/prototypes/index.html` in any browser to preview and switch between all three interactive prototypes (`1`, `2`, `3`), or open each standalone HTML file directly.

All prototypes are **100% self-contained** (zero external network calls/CDNs, system macOS SF Pro font stacks, inline SVGs, 100% synthetic sample data) and enforce **review-only AI drafts** with an explicit **Send** action.

---

## Side-by-Side Comparison

| Dimension | Direction A — **Obsidian Precision** | Direction B — **Warm Hearth** | Direction C — **Focused Command** |
|---|---|---|---|
| **Visual Reference** | Linear / Superhuman | Craft / Things 3 | Raycast / Arc |
| **Default Theme** | Dark Obsidian (`L` toggles light) | Warm Alabaster Light (`L` toggles Deep Espresso dark) | Dark Slate (`L` toggles light) |
| **Spatial Layout** | Classic 3-pane: translucent sidebar (`224px`) · high-density list (`410px`) · reader | Tactile 3-pane: warm sidebar (`236px`) · card list (`392px`) · centered editorial reader (`680px` measure) + floating glassmorphic action pill | Slim multi-account icon rail (`66px`) · focused triage feed · collapsible slide-over Thread & AI Inspector drawer + bottom HUD |
| **Color Tokens** | Canvas `#090b0e`, List `#0d1015`, Accent `#6366f1`, Hairline `rgba(255,255,255,0.075)` | Canvas `#f3efe8`, Paper `#ffffff`, Accent `#c85a2b`, Warm Ink `#1f1b17` | Stage `#0e1117`, Rail `#11141c`, Accent `#22d3ee`, Drawer `rgba(20,24,34,0.94)` |
| **Typography** | Compact `13px` SF Pro Text, `11px` mono metadata, tabular counters, `17px` subject | Relaxed `13.5px`–`14.5px` SF Pro Text, `23px` SF Pro Display / New York serif headline, `1.68` line-height | `13px` SF Pro Text, crisp `12px` command chips, monospace AI Router & latency telemetry |
| **Keyboard Feel** | Ultra-snappy (`<120ms`), instant row highlight, bottom toast with `Z` undo | Calm & tactile, floating action pill reinforces `R`/`E`/`S`/`U`/`⌘K`, top undo pill | Command-first: `⌘K`/`/` search bar centered at top, `↵` opens/focuses Inspector drawer, `Esc` collapses drawer, persistent bottom shortcut HUD |
| **Privacy Visibility** | Clean main sidebar (`Settings ⌘,` footer button); dedicated Settings panel houses **AI Classification**, **AI Drafting**, and **What Left My Mac** network log + per-thread badge | Top-left **Privacy Shield Pill** in reader bar + sidebar shield card + calm Settings & Network Log views | Persistent bottom **AI Router & Privacy Status Bar** + inline **AI Inspector** strip inside thread drawer |

---

## Shared Interactive Capabilities (Implemented in All 3)

- **Keyboard triage:** `J`/`K` (or `↑`/`↓`) move selection, `Enter` open/focus thread, `E` optimistic archive with instant `Z` undo toast, `S` star, `U` unread, `1`–`5` split inbox category jump (`0` for All), `L` light/dark toggle.
- **Command Palette:** `Cmd+K` / `Ctrl+K` / `/` opens live-filtered command palette with keyboard navigation.
- **Review-Only AI Reply (`R`):** Opens an AI draft review card clearly labeled **REVIEW ONLY — Never auto-sent**, with tone pills (`Concise`, `Warm`, `Formal`, `Direct`), `Regenerate`, editable body, and explicit **Send** (`Cmd+Enter`).
- **Compose (`C`):** Multi-account compose modal with optional review-only AI draft helper and explicit **Send**.
- **AI Classification & Privacy Settings:** Profile cards (`strix` LAN -> *"Stays on your network"*, `local` Ollama -> *"Stays on this Mac"*, `jev` cloud -> *"Sends email text to api.jev.ai"*), active switcher, drag/arrow-reorderable fallback chain, *"Ask before falling back to cloud"* & *"Local-only mode"* toggles, and live **Test Connection** showing latency + sample `DecisionResponse`.
- **"What Left My Mac" Network Log:** Filterable audit table (`All`, `On this Mac`, `LAN`, `Cloud`) that updates live when testing AI profiles, drafting replies, or sending messages.

---

## What Phase 1C / 1E / 1F Will Adopt Once Chosen

1. **Phase 1C (`src/ui/inbox`, `src/ui/thread`):** Adopts the chosen direction's CSS design tokens, 2- or 3-pane spatial geometry (fixed list vs. slide-over drawer), split-inbox tab strip, row density, and keyboard triage focus ring / optimistic `Z` undo toast wired to `hearthApi.enqueueOp` & `hearthApi.undoOp`.
2. **Phase 1E (`src/ui/settings`, `src/ui/privacy`):** Adopts the chosen direction's privacy status surface (sidebar card, top shield pill, or bottom AI Router HUD), AI profile list + drag/arrow fallback chain mirrored 1:1 to `config.toml`, strict URL `PrivacyBadge` colors (`on_this_mac` green, `on_your_network` blue, `external_host` amber), and `network_log` table.
3. **Phase 1F (`src/ui/compose`):** Adopts the chosen direction's **Review-Only AI Draft Card** (tone selector, regenerate, explicit `Send` button passing `user_confirmed_send: true` to `hearthApi.sendMessage`) and Compose modal/sheet.
