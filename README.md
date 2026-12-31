<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" alt="Hearth Mail" width="112" height="112" />
</p>

<h1 align="center">Hearth Mail</h1>

<p align="center">
  A free, open-source, local-first email and calendar client for macOS and Windows — keyboard-first triage, encrypted local storage, and optional on-device AI.
</p>

<p align="center">
  <a href="https://github.com/gu-xie/hearth-mail/releases/latest"><img src="https://img.shields.io/github/v/release/gu-xie/hearth-mail?label=release" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/macOS-Apple%20Silicon-black?logo=apple" alt="macOS Apple Silicon" />
  <img src="https://img.shields.io/badge/Windows-10%2F11%20x64-0078D4?logo=windows" alt="Windows 10/11 x64" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="AGPL-3.0 License" /></a>
</p>

<p align="center">
  <a href="https://hearthmail.app">Website</a> ·
  <a href="#download">Download</a> ·
  <a href="#features">Features</a> ·
  <a href="#connect-your-google-account">Setup</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="https://github.com/gu-xie/hearth-mail/releases">Changelog</a>
</p>

<p align="center">
  <img src="docs/images/hearth-main.png" alt="Hearth Mail inbox with split categories" width="960" />
</p>

Built with Tauri 2, Rust, SQLite (SQLCipher), and React. Hearth Mail connects directly from your computer to your mail and calendar providers with no Hearth servers in between.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/hearth-calendar.png" />
    <img src="docs/images/hearth-calendar-light.png" alt="Hearth Mail Calendar workspace with Week view, dual timezone gutter, Mini Month, and Event Inspector with local Meeting Prep" width="960" />
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/hearth-calendar-peek.png" />
    <img src="docs/images/hearth-calendar-peek-light.png" alt="Hearth Mail split inbox with the collapsible right-hand Calendar Peek rail showing today's schedule and Propose times" width="960" />
  </picture>
</p>

## Features

- **Split inbox & Needs Reply** — Gmail tabs (Primary, Social, Promotions, Updates, Forums) with Receipts/Shipping/Security/Notifications sub-labels and automatic **Needs Reply** tracking.
- **Spaces** — Group accounts into focused workspaces with independent unread counts, colors, and scoped search (`⌃\`` / `Ctrl+\``).
- **Synced Calendar** — Day, 3-Day, Week (Sunday start by default), Month, Agenda, and custom 1–7-day views, custom secondary timezones, editable event locations and descriptions (with AI autocomplete), Quick Add (`C`), Share Times (`S`), Calendar Peek rail (`P`), inline `.ics` invites, local Meeting Prep, and encrypted private notes. Supports optional two-way **Google Calendar** and direct **CalDAV** (iCloud, Fastmail, Nextcloud, custom HTTPS).
- **Keyboard-first triage & search** — Single-key actions, Snooze (`B`), **Sweep Inbox** batch archiving (`⇧E`), one-click unsubscribe, undo (`Z`), command palette (`⌘K` / `Ctrl+K`), pop-out windows, and instant local FTS5 search (`/` / `Ctrl+F`) with Gmail-style filters.
- **Resilient local-first sync** — Keeps showing cached mail and automatically retries transient sync failures and pending local changes in the background (resuming on wake, focus, and network reconnect), surfacing only a subtle account indicator in the sidebar and Settings if re-authentication or action is needed.
- **1-click verification codes** — Detects sign-in and 2FA codes 100% locally (suppressed on spam and flagged phishing) with a 1-click Copy button in the inbox list, thread reader, Command Palette, context menu, and native macOS & Windows notifications (copies in the background without stealing focus).
- **Compose, attachments & drafts** — Rich-text editor with `/` slash menu, inline images (HEIC→JPEG, EXIF stripped, up to 25 MB / 50 items), folded quotes, two-way **Gmail draft sync** (IMAP stays local), customizable **Undo Send**, and **Send later** with an optional background helper.
- **Optional local-first AI (off by default)** — Both AI Sorter and AI Drafting default to **Off** on fresh installations. Optionally enable a local model on your machine, a LAN server, or an opt-in third-party cloud provider with your own API key for split-inbox sorting, side-by-side testing, natural-language Smart Rules, opt-in semantic search reranking, on-demand thread summaries, review-only AI drafting/rewrites (`⌘J` / `Ctrl+J`), and local/LAN ghost text. AI never sends mail.
- **Inbox layout** — Pick **3-Panel Split** for a side-by-side list and reader, or **2-Panel Focus** to scan one line per thread and open mail at 100%–150% zoom. Narrow lists stack the sender and subject automatically. Use `J`/`K` to scan, `Enter` to read, and `Esc` to return. Choose a layout during setup or switch in **Settings → Appearance & Shortcuts → Inbox Layout**, the Command Palette, or the View menu. Settings also lets you choose Compact, Comfortable, or Spacious rows.
- **Appearance & dark emails** — Includes automatic local dark-mode remapping for HTML emails (`H` to toggle original), offline **Atmospheres** backdrops (sharp sidebar flowing into frosted translucent glass panes), seamless or framed panes, and **Paper & Ink** reading themes.
- **Native macOS & Windows** — Vibrancy overlay title bar on macOS; slim custom title bar, Mica backdrop, tray hide-on-close, and High Contrast (`forced-colors`) on Windows. Searchable Settings (`/`), portable `hearth-profile.toml` profiles (zero secrets), and hourly signed update checks with dismissible alerts and a bottom-left update reminder.

## Download

Get the latest release from [GitHub Releases](https://github.com/gu-xie/hearth-mail/releases/latest).

| Platform | File | Notes |
|---|---|---|
| macOS (Apple Silicon) | `Hearth-Mail-v*-macos-aarch64.dmg` | Signed and notarized. Intel Macs are not supported. |
| Windows 10/11 (x64) | `Hearth-Mail-v*-windows-x86_64-setup.exe` | Signed per-user installer; no admin rights needed. |

- **macOS:** Open the `.dmg` and drag **Hearth Mail** to **Applications**.
- **Windows:** Run the installer. If SmartScreen shows a prompt while the app is new, click **More info**, confirm the verified publisher, and click **Run anyway**.

## Connect your Google account

1. Open Hearth Mail.
2. Review the pre-consent disclosure and select **Sign in with Google**.
3. Choose your Google account.
4. Allow Gmail access (required) and optionally allow saved Google Contacts and/or Google Calendar on Google's consent screen.

No Google Cloud project or custom OAuth credentials are needed. Official releases use Hearth Mail's official Google OAuth desktop client, storing tokens solely in **macOS Keychain** or **Windows Credential Manager**. You can also connect Gmail, Google Workspace, iCloud, Fastmail, Yahoo, and other providers via **IMAP/SMTP with an app password**.

### Google OAuth permissions

| Permission | Required | Purpose |
|---|---|---|
| `https://www.googleapis.com/auth/gmail.modify` | Yes | Gmail management (read, organize, compose, drafts, and manual/scheduled send) |
| `https://www.googleapis.com/auth/contacts.readonly` | No | Saved Google Contacts autocomplete & account verification on reconnect |
| `https://www.googleapis.com/auth/calendar.calendarlist.readonly` | No | Calendar discovery (names, colors, and access roles) |
| `https://www.googleapis.com/auth/calendar.events` | No | Calendar event management on writable owned and shared calendars (`sendUpdates=none`) |

- **Declining optional permissions:** Gmail continues working if you decline Contacts and/or Calendar on Google's consent screen. Calendar works without Contacts, and Contacts work without Calendar. You can enable or disable Contacts and Calendar independently anytime in **Settings → Accounts & Connections**.
- **Local recipient autocomplete:** Hearth Mail builds a local recipient index from your synchronized email (plus optional saved Google Contacts and optional macOS Contacts on macOS). No per-keystroke Google API calls are made while typing.
- **Disconnecting & revoking:** Removing an account in **Settings → Accounts & Connections** revokes its OAuth token with Google, clears stored credentials from your OS credential store, and deletes its local mail, search index entries, sweep history, imported Google contacts, and synced Google calendars. You can also revoke access directly at [Google Account permissions](https://myaccount.google.com/permissions). Disconnecting Google Calendar alone stops calendar sync without affecting Gmail (letting you choose whether to keep or delete local calendars).
- **Unverified app screen:** While Google OAuth verification is in progress, Google may show an "unverified app" warning. You can continue past it or connect Gmail with an app password.

## Privacy

- **Encrypted local storage:** Mail, drafts, attachments, contacts, calendars, and search indexes live in an AES-256 SQLCipher database (`~/Library/Application Support/Hearth Mail/` on macOS; `%LOCALAPPDATA%\Hearth Mail\` and `%APPDATA%\Hearth Mail\config.toml` on Windows) — no passphrase to manage.
- **OS credential stores:** Database keys, OAuth tokens, app passwords, and optional AI API keys stay in macOS Keychain or Windows Credential Manager.
- **No Hearth servers, no telemetry:** Hearth Mail runs no backend servers that receive, proxy, or store your data, collects zero analytics or telemetry, and does not sell your Google user data. Manual send only (AI never sends mail).
- **Optional cloud AI:** Both AI sorting and AI drafting are **Off** by default on fresh installs. Connecting a Google account never enables cloud AI. If you explicitly enable a third-party cloud AI provider and supply your own API key, relevant email or calendar content is sent directly from your device to that provider to perform the features you enable.
- **Live network log:** **What Left My Mac** / **What Left My PC** records every outbound request locally (with source badges for AI endpoints), and **Local-only mode** blocks cloud AI and update checks.

Full details: [Privacy Policy](https://hearthmail.app/privacy.html) · [Terms of Use](https://hearthmail.app/terms.html).

## Keyboard shortcuts

Press `?` in the app for the full list. On Windows, replace `⌘` with `Ctrl` (plus `Ctrl+F` search, `F5` sync, `Alt` menu bar).

<details>
<summary>Common shortcuts</summary>

| Action | Shortcut |
|---|---|
| Next / previous thread | `J` / `K` |
| Archive / Sweep inbox | `E` / `⇧E` |
| Snooze / Undo | `B` / `Z` |
| Reply / Reply All / Forward | `R` / `A` / `F` |
| Compose / Send / Send later | `C` or `⌘N` / `⌘↵` / `⌘⇧↵` |
| Attach files / Ask AI (compose) | `⌘⇧A` / `⌘J` |
| Trash / Star / Read | `D` or `Delete` / `S` / `U` |
| Toggle original email colors | `H` |
| Select / Select all | `X` / `⌘A` |
| Search / Command palette | `/` / `⌘K` |
| Sync / Settings | `⌘R` / `⌘,` |
| All Inbox / Inbox tabs | `` ` `` / `1`–`6` (`9` Spam) |
| Switch account / Cycle Spaces | `` ⌃` ``, `⌃1`–`⌃9` / `⌃Tab` |
| Go to Inbox / Calendar / Snoozed / Archived / Starred / Drafts | `G` then `I` / `C` / `B` / `A` / `S` / `D` (`⌘2` Calendar on macOS) |

</details>

## Build from source

**Prerequisites:** macOS (Apple Silicon) with Xcode CLI tools or Windows 10/11 (x64) with C++ Build Tools & WebView2, [Rust](https://rustup.rs/), [Node.js](https://nodejs.org/) 22+, [pnpm](https://pnpm.io/) 12, and Tauri CLI v2 (`cargo install tauri-cli --version "^2" --locked`).

```bash
pnpm install
cargo tauri dev                                                      # dev mode
HEARTH_DEMO_MODE=1 cargo tauri dev                                   # synthetic demo data
cargo tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'  # local bundle
```

<details>
<summary>Developer Google OAuth configuration &amp; tests</summary>

Source builds without `HEARTH_GOOGLE_CLIENT_ID` compile with **Sign in with Google** hidden and support IMAP/SMTP app passwords and demo mode. To test Google sign-in locally, provide your own Desktop OAuth client credentials at **compile time** (never in end-user settings or committed files):

- `HEARTH_GOOGLE_CLIENT_ID` — development OAuth client ID
- `HEARTH_GOOGLE_CLIENT_SECRET` — development OAuth client secret (if applicable)
- `HEARTH_ENABLE_GOOGLE_CALENDAR_OAUTH` — optional (`1`/`true` or `0`/`false`; enabled by default; set `0`/`false` at build time to disable new Google Calendar connections)

Third-party forks must use their own Google OAuth credentials and must not reuse or redistribute Hearth Mail's official credentials. See [`TRADEMARKS.md`](TRADEMARKS.md).

```bash
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
pnpm typecheck && pnpm test && pnpm build
```

</details>

<details>
<summary>iOS prototype (SwiftUI, Xcode — iPhone &amp; iPhone Duo)</summary>

A native SwiftUI iOS prototype lives under [`ios/HearthMail`](ios/HearthMail) using synthetic `example.com` fixtures and on-device rules (no network requests). It adapts automatically across standard iPhones, iPhone Duo Closed (cover display), and iPhone Duo Open (split Mail + Conversation, side-by-side Mail + Calendar Split, 5-day Calendar with inline Event Inspector, and two-column Compose + Ask AI).

```bash
python3 ios/scripts/generate_xcodeproj.py              # regenerate HearthMail.xcodeproj from Sources/ & Tests/
./ios/scripts/verify_ios.sh                            # build & run XCTest + DST suite on iPhone 18 Pro Simulator
./ios/scripts/verify_ios.sh --simulator "iPhone Duo"   # build & run XCTest + DST suite on iPhone Duo Simulator
```

</details>

## Contributing, Support & License

- **Contributing:** Issues and PRs welcome. See [`CONTRACTS.md`](CONTRACTS.md) for architecture/IPC contracts and [`site/`](site) for the website.
- **Support:** [hearth-mail-support@googlegroups.com](mailto:hearth-mail-support@googlegroups.com)
- **License:** [`AGPL-3.0-only`](LICENSE). See [`TRADEMARKS.md`](TRADEMARKS.md) for branding and fork rules.
