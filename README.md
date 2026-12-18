<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" alt="Hearth Mail" width="112" height="112" />
</p>

<h1 align="center">Hearth Mail</h1>

<p align="center">
  A free, open-source, local-first email client for macOS and Windows, with keyboard-first triage and AI that can run on your own machine.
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
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="https://github.com/gu-xie/hearth-mail/releases">Changelog</a>
</p>

<p align="center">
  <img src="docs/images/hearth-main.png" alt="Hearth Mail inbox with split categories" width="960" />
</p>

Hearth Mail is a desktop email and calendar client built with Tauri 2, Rust, SQLite and React. It syncs straight from your computer to your mail and calendar providers (including native two-way Google Calendar and optional CalDAV) and stores everything in one encrypted local database. AI sorting and drafting can run on your own machine or your local network, or in the cloud only if you opt in. Every outbound request is logged so you can see what left your computer.

## Built-in Calendar & Mail Bridges

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/hearth-calendar.png" />
    <img src="docs/images/hearth-calendar-light.png" alt="Hearth Mail Calendar workspace with Week view, dual timezone gutter, Mini Month, Event Inspector with local Meeting Prep, and Up-Next Join pill" width="960" />
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/hearth-calendar-peek.png" />
    <img src="docs/images/hearth-calendar-peek-light.png" alt="Hearth Mail split inbox with the collapsible right-hand Calendar Peek rail showing today's schedule and Propose times" width="960" />
  </picture>
</p>

## Features

- **Split inbox.** Gmail's own tabs (Primary, Social, Promotions, Updates, Forums), with Updates split into Receipts, Shipping, Security and Notifications. **Needs Reply** collects threads waiting on you from every category, clears automatically once you reply (or when you click the reader badge to dismiss it), and re-flags if the other person writes back. New mail appears at the top of the list and pushes older mail down.
- **Spaces.** Group connected accounts into focused workspaces (such as Personal or Work) in **Settings → Spaces**, each with a name, a preset color dot, a thin topbar accent line, and its own unread count. Cycle Spaces with `⌃\`` (`Ctrl+\`` on Windows), switch from the sidebar or command palette (`⌘K` / `Ctrl+K`), scope the list, categories, folders and local search to the active Space, and default new messages to that Space's first account. Notifications still alert per account and category regardless of the active Space.
- **Synced Calendar, Mail bridges, Google Calendar & CalDAV sync.** Switch between **Mail** and **Calendar** directly in the sidebar (`⌘1` / `⌘2` on macOS, or `G I` / `G C` on macOS and Windows) with matching Smoked Glass & Graphite / Frosted Glass & Mist Grey and High Contrast styling. Includes **Day**, **3-Day**, **Week**, **Month**, **Agenda**, and custom `1`–`7`-day views, a dual-timezone gutter, natural-language Quick Add (`C`), **Share Times** (`S`) slot painting with optional tentative holds and clean copy/Compose insertion, an **Up-Next** join pill (`⌘J`), encrypted on-device **Private Notes**, RFC 5545 `.ics` import/export, a collapsible **Calendar Peek** rail inside Mail (`P`), inline `.ics` **Invite Cards** with local conflict checks and explicit RSVP confirmation, on-demand local **Meeting Prep** from recent mail, and **Settings → Calendar** for default calendar, default view, Monday/Sunday week start, working hours, secondary timezones, **native two-way Google Calendar sync** (optional standalone OAuth with isolated tokens in macOS Keychain / Windows Credential Manager, `sendUpdates=none` so edits never email attendees automatically, and Private Notes kept strictly on device; new connections temporarily paused in public releases pending Google verification), plus optional direct **CalDAV sync** (iCloud, Fastmail, Nextcloud, or custom HTTPS CalDAV servers — app passwords stored only in Keychain / Credential Manager and every request logged in What Left My Mac / PC).
- **Keyboard-first & instant local search.** Single keys for triage (including **Snooze** with `B` and **Go to Snoozed** with `G B`, plus automatic wake-up when a snoozed thread is due or receives a reply; **Sweep Inbox** with `⇧E` / `Shift+E` for on-demand, local-only batch archiving with grouped buckets, built-in *Daily* / *Weekly* / *Clean Slate* recipes, safety rails for starred/Needs Reply/drafts/snoozed/security alerts/recent unread Primary, atomic single-`Z` undo, and persistent Sweep History), a command palette (`⌘K` / `Ctrl+K`), multi-select, **One-click Unsubscribe** (RFC 8058 `List-Unsubscribe-Post`, browser link, or review-only `mailto:` draft—always confirmed by you and logged in What Left My Mac / PC), pop-out windows for threads and compose, and encrypted local FTS5 full-text search (`/` or `Ctrl+F` on Windows) supporting multi-term queries, `"quoted phrases"`, `-negation`, and filters (`from:`, `to:`, `subject:`, `has:attachment`, `is:unread`, `is:read`, `is:starred`, `in:`, `category:`, `after:`, `before:`, `newer_than:`, `older_than:`).
- **Write and reply.** Rich-text compose with a `/` slash menu (AI, Format and Insert commands), per-account signatures, recipient suggestions from your synced mail and Google contacts, and a **Drafts** view. Forwarded originals and quoted replies start folded so you can focus on what you're writing, and forwards carry over the original attachments and inline images.
- **Attachments and inline images.** Add file attachments and inline images in New Message, inline replies, and pop-out compose windows via the paperclip button (`⌘⇧A` / `Ctrl+Shift+A`), drag-and-drop, paste, or the `/` menu. Inline images support resize presets (**Small**, **Medium**, **Large**, **Original**) and drag handles, alt text, automatic HEIC-to-JPEG conversion, EXIF and location metadata stripping, and zero remote image fetches. Messages support up to **25 MB encoded total** and **50 items**, and block executable file types (including inside `.zip` archives).
- **Dark mode for HTML emails.** In dark mode, light HTML email bodies are darkened automatically (Dark Reader style) while preserving hue and leaving images alone. **Settings → Appearance & Shortcuts** offers **Always**, **Only when needed** (default), and **Off**, and pressing `H` or clicking the header icon toggles **Show original** (with an optional per-sender Remember choice). Everything runs locally: stored messages stay unchanged, forwarding uses the original, and behavior is identical on macOS and Windows.
- **Atmospheres & Paper & Ink.** Personalize the app with 100% offline curated scenery (peaks, woodland, water & sky, hearth, and studio minimal gradients/contours) or a local photo (EXIF stripped and resized on-device, never uploaded). Tune glass frost (**Crystal**, **Frosted**, **Solid**), backdrop blur and readability dim, OKLCH accent harmony (**Auto**, **Titanium**, or six curated hues), **Seamless** vs. **Framed** panes, local wall-clock **Solar drift** (no location), **Daily rotation**, subtle ambient motion, and **Inbox Zero** clear-window reveal. Under **Paper & Ink**, pick local-only email reading paper (**Auto**, **Crisp White**, **Warm Newsprint**, **Smoked Slate**, **Match Scene**, **Frosted Sheet**), reading font (**Sans**, **Serif**, **Mono**), line spacing, column width, subtle paper grain, and **Focus desk** compose dimming—stored HTML and outbound messages are never altered. Quick-switch presets from **Settings → Appearance & Shortcuts** (with live hover preview) or the Command Palette (`⌘K` / `Ctrl+K`).
- **Sent, Outbox and undo send.** Sent mail and messages waiting to go out share one view. After you press Send, a message waits 10 seconds by default so you can undo it (returning the message to Drafts and reopening the composer). You can set the delay from Off to 5 minutes.
- **Send later.** Schedule messages from any composer (`⌘⇧↵` / `Ctrl+Shift+Enter` or the chevron beside Send) with presets (**Later today**, **Tomorrow morning**, **Monday morning**) or a custom date and time (1 minute to 1 year ahead). Manage scheduled mail under **Drafts → Scheduled** with a read-only view, **Reschedule**, **Cancel schedule**, and a 12-hour late safety hold so overdue messages are never sent silently. An optional background send helper (`--background-send`) sends scheduled messages on time even when Hearth is quit—registered as a per-user LaunchAgent via Login Items on macOS and a per-user Task Scheduler logon task on Windows—and can be toggled off anytime in **Settings → Sending** to fall back to sending at next launch.
- **Draft sync with Gmail.** Two-way draft sync with Gmail Drafts, including attachments and inline images (up to 25 MB encoded). On by default for Gmail accounts after a one-time disclosure, with a per-account switch in **Settings → Accounts & Connections** (IMAP drafts stay local). Drafts save locally first—even offline—and sync when back online. If the same draft changes in both places, choose **Keep this version**, **Keep Gmail version**, or **Keep both** before sending. Scheduled messages and pending AI replies are excluded from draft sync.
- **AI sorting, summaries, and drafting (optional).** Sorting, on-demand thread summaries (**Summarize** in the reader or Command Palette: TL;DR, key points, action items, and review-only quick-reply starters), and compose drafting run on a model on your computer, a server on your network, or a cloud provider you choose. In **Settings → AI → Classification**, a built-in **Classifier Test Area** lets you test built-in synthetic samples or pasted text against one profile or compare two profiles side by side (showing category, confidence, latency, and agreement without reading real mail; any remote call appears in **What Left My Mac** / **What Left My PC**). In the editor, local or network models can suggest text as you type (press `Tab` to accept or `Esc` to dismiss; ghost text never uses cloud AI), and `⌘J` / `Ctrl+J` (or the selection toolbar: **Shorten**, **Friendlier**, **Fix grammar**, **Custom…**) asks AI to rewrite or shorten. Every AI change and quick reply is shown for review before it is kept or sent. AI never sends mail.
- **Portable settings profiles.** Export and import `hearth-profile.toml` in **Settings → Privacy** to move your AI profiles, fallback order, layout, shortcuts, notification rules, sending delay, and privacy settings between Macs and Windows PCs. File-only with zero network calls—secrets never leave macOS Keychain or Windows Credential Manager and are strictly rejected on import.
- **Fast, searchable Settings.** Press `/` or `⌘F` (`Ctrl+F` on Windows) inside **Settings** to search across every control and jump straight to it with automatic section expansion and highlight, jump directly to any Settings section from the Command Palette (`⌘K` / `Ctrl+K`), undo session edits with `⌘Z` (`Ctrl+Z` on Windows), tune list density and confidence thresholds visually, and inspect live privacy and AI posture across macOS and Windows.
- **Default mail app.** Set Hearth Mail as your default mail app, and `mailto:` links open a pre-filled compose window.
- **Updates with release notes.** Signed automatic updates show the release notes before you install, and a one-time **What's new** appears after updating.
- **Privacy you can inspect.** **What Left My Mac** (called **What Left My PC** on Windows) logs every outbound request live.
- **Native on macOS and Windows.** Overlay title bar with vibrancy on macOS; slim custom title bar with caption buttons, Windows 11 Mica backdrop, an `Alt`-toggled menu bar (`File`, `Edit`, `View`, `Window`, `Help`), system tray hide-on-close, and Windows High Contrast (`forced-colors`) support on Windows.

## Download

Get the latest version from [GitHub Releases](https://github.com/gu-xie/hearth-mail/releases/latest).

| Platform | File | Notes |
|---|---|---|
| macOS, Apple Silicon | `Hearth-Mail-v*-macos-aarch64.dmg` | Signed with an Apple Developer ID and notarized by Apple. |
| Windows 10/11, x64 | `Hearth-Mail-v*-windows-x86_64-setup.exe` | Signed. Installs for your user only, with no admin rights needed. |

**Intel Macs are not supported.** Releases ship an Apple Silicon build only.

**macOS:** open the `.dmg` and drag **Hearth Mail** to **Applications**.

**Windows:** run the installer. Windows SmartScreen may show "Windows protected your PC" while the app is new. Click **More info**, check the publisher, then click **Run anyway**.

Once installed, Hearth Mail checks for updates on its own. You can also use **Check for Updates…** in the menu bar (**Hearth Mail** on macOS, **Help** on Windows — press `Alt` to show the menu bar) or open **Settings → Updates**.

## Connect your accounts

Hearth Mail connects directly from your computer to your mail and calendar providers; there is no Hearth server in between.

### Connect your Google account

1. Open Hearth Mail.
2. Select **Sign in with Google**.
3. Choose your Google account.
4. Review and grant the requested permissions.
5. Optionally enable Google Contacts and Google Calendar.

You do not need to create a Google Cloud project or provide Google OAuth credentials. Official Hearth Mail releases use Hearth Mail's official Google OAuth desktop application, and OAuth tokens are stored exclusively in **macOS Keychain** or **Windows Credential Manager**.

You can also connect Gmail or Google Workspace using **IMAP/SMTP with an app password**, or connect iCloud, Fastmail, Yahoo, and other IMAP providers with an app password.

### Google permissions

| Scope | Required or optional | Purpose |
|---|---|---|
| `https://www.googleapis.com/auth/gmail.modify` | Required | Synchronize and display messages and attachments, organize conversations, manage drafts, and send messages you explicitly send or schedule. (Never permanently deletes received or sent messages.) |
| `https://www.googleapis.com/auth/contacts.readonly` | Optional | Suggest saved Google Contacts (names and email addresses only) when composing email. Also used to verify your account email when reconnecting Contacts. |
| `https://www.googleapis.com/auth/contacts.other.readonly` | Optional | Suggest previously contacted recipients ("Other contacts", names and email addresses only) when composing email. |
| `https://www.googleapis.com/auth/calendar.calendarlist.readonly` | Optional | Discover your subscribed Google Calendars (names, colors, and access roles). Requested only when you explicitly connect Google Calendar. |
| `https://www.googleapis.com/auth/calendar.events` | Optional | Synchronize, create, edit, respond to, and delete events on calendars you own or can edit (`sendUpdates=none`). Requested only when you explicitly connect Google Calendar. |

- **Optional integrations:** You can decline Google Contacts permissions during sign-in and still use Gmail. Google Calendar is never requested during Gmail sign-in; it is authorized separately when you click **Connect Google Calendar** in **Settings → Calendar** (new Google Calendar connections are temporarily disabled in public releases pending Google OAuth verification; existing connections and CalDAV continue to work).
- **Disconnecting and revoking:** Removing an account in **Settings → Accounts & Connections** attempts to revoke Hearth Mail's OAuth token with Google, deletes its tokens from your OS credential store, and removes its synced local data. You can also revoke access directly in your [Google Account third-party access settings](https://myaccount.google.com/permissions). Disabling Google Contacts removes imported contact records from the local database. Disconnecting Google Calendar removes its isolated calendar tokens and lets you choose whether to keep or delete synced local calendars and events.
- **Upgrading from an older version with a custom (BYO) Google OAuth client:** Bring-your-own Google OAuth has been removed. Existing official Google accounts stay signed in. Any account previously connected with a custom Google OAuth client is marked **Reconnect required** while keeping all local mail, drafts, scheduled sends, attachments, labels, contacts, calendars, events, and private notes intact. Click **Reconnect** to sign in with Hearth Mail's official Google sign-in; your obsolete custom OAuth client credentials are automatically removed once no legacy accounts remain.
- **About the Google sign-in warning:** While Google OAuth verification is in progress, Google may show an "unverified app" warning when you sign in with Google. You can continue past it, or connect Gmail with an app password instead.

## Privacy

- **Your mail stays on your device.** Mail, drafts, signatures, contacts and the search index are stored in an encrypted local SQLite database: `~/Library/Application Support/Hearth Mail/` on macOS and `%LOCALAPPDATA%\Hearth Mail\` on Windows (`config.toml` stays in `%APPDATA%\Hearth Mail\` on Windows). Attachment and inline-image bytes for drafts are stored in the same encrypted local SQLite database—never in plaintext files or IndexedDB—and are cleaned up when references are removed or accounts are deleted.
- **Encrypted at rest.** Mail, drafts, attachments and inline images stored on your device are encrypted with SQLCipher (AES-256) using a key kept in macOS Keychain, or Windows Credential Manager on Windows. This is set up automatically with no passphrase to manage.
- **Credentials and keys are stored by the operating system:** OAuth tokens, app passwords, optional AI API keys and the local database encryption key are stored in macOS Keychain, or Windows Credential Manager on Windows.
- **Hearth runs no mail servers.** Mail syncs between your computer and your provider.
- **AI is optional and local by default.** If you point Hearth at a cloud AI provider with your own key, the mail text needed for sorting or drafting goes to that provider. Every AI endpoint shows a badge for where it runs ("Stays on this Mac" / "Stays on this PC", "Stays on your network" or "Sends email text"), and the composer always shows where AI requests go. **Local-only mode** blocks cloud AI and update checks.
- **No telemetry.** No analytics, tracking or ads.
- **Manual send only.** A message goes out only when you press Send or schedule it yourself. AI drafts are never sent on their own.
- **Background send helper.** When enabled, scheduled sends use the same signed Hearth Mail binary (`--background-send`) with no window, Dock icon, or tray icon. It reads database keys and account credentials only from macOS Keychain or Windows Credential Manager (never storing secrets in LaunchAgent plists, scheduled tasks, config files, or logs), runs no AI, and makes requests only to the scheduled account's mail provider—logged in the local network audit log. Turning the helper off in **Settings → Sending** unregisters it immediately, and uninstalling Hearth Mail removes it automatically (macOS removes the embedded LaunchAgent when `Hearth Mail.app` is moved to Trash; the Windows uninstaller removes the scheduled task).
- **Gmail draft sync.** For Gmail accounts, drafts (including attachments and inline images) sync directly with that account's Gmail Drafts folder by default after a one-time disclosure, and can be turned off per account in **Settings → Accounts & Connections**. IMAP drafts stay local on your device, and scheduled sends and pending AI replies are never synced as drafts.
- **What left your computer.** Every outbound request is logged locally under **Settings → What Left My Mac** (or **What Left My PC** on Windows). Outbound traffic goes to your mail provider, Google (for sign-in and, if granted, contacts), an AI provider only if you configured one, and GitHub for update and release-notes checks. In the log, AI requests (and any unidentified external callers) carry a badge for where they go ("Stays on this Mac" / "Stays on this PC", "Stays on your network", or "Sends email text"); mail sync and send, Google OAuth, Google Contacts, and app update checks carry no AI badge (shown as `—` under **Mail & App**).

Full details: [Privacy Policy](https://hearthmail.app/privacy.html) · [Terms of Use](https://hearthmail.app/terms.html).

## Keyboard shortcuts

Press `?` in the app to see all shortcuts. On Windows, use `Ctrl` in place of `⌘` (for example `Ctrl+K`, `Ctrl+N`, `Ctrl+Enter`, `Ctrl+Shift+A`, `Ctrl+J`, `Ctrl+,`), plus `Ctrl+F` for search, `F5` to sync, `Menu` or `Shift+F10` for the thread context menu, and `Alt` to toggle the menu bar.

| Action | Shortcut |
|---|---|
| Next / previous thread | `J` / `K` |
| Archive | `E` |
| Sweep inbox (batch-archive preview & history) | `⇧E` / `Shift+E` |
| Snooze | `B` |
| Reply / Reply All / Forward | `R` / `A` / `F` |
| Compose | `C` or `⌘N` |
| Move to Trash | `Delete` or `D` |
| Star / mark read or unread | `S` / `U` |
| Show original / dark email colors | `H` |
| Select thread / select all in view | `X` / `⌘A` |
| Undo last action | `Z` |
| Search | `/` (or `Ctrl+F` on Windows) |
| Sync now | `⌘R` (`Ctrl+R` or `F5` on Windows) |
| Switch account | `⌃0`–`⌃9` (`Ctrl+0`–`Ctrl+9` on Windows) |
| Cycle Spaces | `⌃\`` (`Ctrl+\`` on Windows) |
| Command palette | `⌘K` |
| Go to Inbox / Calendar / Snoozed / Archived / Starred / Drafts | `G` then `I` / `C` / `B` / `A` / `S` / `D` (`⌘2` for Calendar on macOS) |
| Send | `⌘↵` |
| Send later (in compose) | `⌘⇧↵` (`Ctrl+Shift+Enter` on Windows) |
| Attach files (in compose) | `⌘⇧A` |
| Ask AI (in compose) | `⌘J` |
| Zoom in / out / reset | `⌘+` / `⌘-` / `⌘0` (`Ctrl+=` / `Ctrl+-` / `Ctrl+Numpad0` or `Ctrl+Shift+0` on Windows) |
| Thread context menu (Windows) | `Menu` or `Shift+F10` |
| Settings | `⌘,` |

## Build from source

### Prerequisites

- **macOS (Apple Silicon)** with Xcode Command Line Tools (`xcode-select --install`), or **Windows 10/11 (x64)** with the Microsoft C++ Build Tools and WebView2.
- [Rust](https://rustup.rs/)
- [Node.js](https://nodejs.org/) 22+ and [pnpm](https://pnpm.io/) 12 (the versions CI uses)
- Tauri CLI v2: `cargo install tauri-cli --version "^2" --locked`

### Run and build

```bash
pnpm install

# Run the app in development mode
cargo tauri dev

# Run with synthetic demo accounts (no mail account needed)
HEARTH_DEMO_MODE=1 cargo tauri dev

# Build a local bundle without the release updater signing key
cargo tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

On macOS this produces `target/release/bundle/macos/Hearth Mail.app`. On Windows it produces the NSIS installer under `target/release/bundle/nsis/`.

### Developer Google OAuth configuration

Builds compiled from source without `HEARTH_GOOGLE_CLIENT_ID` compile cleanly with **Sign in with Google** hidden and support IMAP/SMTP + app passwords and demo mode (`HEARTH_DEMO_MODE=1`).

To test Google sign-in locally in your own development build, set your own Google OAuth Desktop app client credentials at **compile time** (never in end-user settings or committed files):

- `HEARTH_GOOGLE_CLIENT_ID` — your development OAuth client ID
- `HEARTH_GOOGLE_CLIENT_SECRET` — your development OAuth client secret (if applicable)
- `HEARTH_ENABLE_GOOGLE_CALENDAR_OAUTH` — optional (`1`/`true` or `0`/`false`); defaults to enabled in debug/test builds and disabled in release builds until Google Calendar verification completes

Third-party forks and redistributions must use their own Google OAuth client credentials and must not reuse, extract, or redistribute Hearth Mail's official production OAuth credentials. See [`TRADEMARKS.md`](TRADEMARKS.md).

### Test

```bash
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
pnpm typecheck && pnpm test && pnpm build
```

## Contributing

Issues and pull requests are welcome. Run the test commands above before opening a PR. For architecture, the database schema and IPC contracts, see [`CONTRACTS.md`](CONTRACTS.md). The website source is in [`site/`](site).

## Support

Support: [hearth-mail-support@googlegroups.com](mailto:hearth-mail-support@googlegroups.com)

## License

Hearth Mail is licensed under the **GNU Affero General Public License v3.0** ([`AGPL-3.0-only`](LICENSE)).

For trademark guidelines and Google OAuth client rules for forks, see [`TRADEMARKS.md`](TRADEMARKS.md).
