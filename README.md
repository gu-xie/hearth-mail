<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" alt="Hearth Mail" width="112" height="112" />
</p>

<h1 align="center">Hearth Mail</h1>

<p align="center">
  A local-first, privacy-transparent macOS email client with keyboard-first triage and swappable local or cloud AI.
</p>

<p align="center">
  <a href="https://github.com/gu-xie/hearth-mail/releases/latest">
    <img src="https://img.shields.io/github/v/release/gu-xie/hearth-mail?label=release" alt="Latest Release" />
  </a>
  <img src="https://img.shields.io/badge/macOS-Apple%20Silicon-black?logo=apple" alt="macOS Apple Silicon" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="AGPL-3.0 License" />
  </a>
</p>

<p align="center">
  <a href="https://hearthmail.app">Website</a> ·
  <a href="https://github.com/gu-xie/hearth-mail/releases/latest">Download Latest</a> ·
  <a href="#features">Features</a> ·
  <a href="#quick-start--configuration">Quick Start</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="CONTRACTS.md">Architecture &amp; Contracts</a>
</p>

---

Hearth Mail is a native macOS desktop email client built with Tauri 2, Rust, SQLite, and React/TypeScript. It syncs directly with Gmail, stores your mail locally, lets you run AI inbox sorting and reply drafting on your Mac, on your local network, or in the cloud—and logs every outbound network request in real time.

Project site, Privacy Policy, and Terms of Use: [hearthmail.app](https://hearthmail.app).

## Contents

- [Features](#features)
- [Install](#install)
- [Quick Start & Configuration](#quick-start--configuration)
- [Privacy & Safety](#privacy--safety)
- [Keyboard Shortcuts](#keyboard-shortcuts)
- [Build from Source](#build-from-source)
- [Development & Releases](#development--releases)
- [Project Structure](#project-structure)
- [Contributing](#contributing)
- [License](#license)

## Features

- **Local-first Gmail sync:** Direct multi-account Gmail sync into a local SQLite database with incremental updates, offline optimistic triage, instant undo, spam quarantine, and attachment downloads with Quick Look preview.
- **AI split-inbox sorting:** Automatically categorizes incoming mail into **Important**, **Needs Reply**, **Newsletters**, **Receipts**, and **Notifications** (with **Other** for unsorted mail) using a local model on your Mac, a server on your LAN, **Jev Cloud**, or turned off completely.
- **Review-only AI replies & ghost text:** Draft inline replies, Reply All, or forwards in four tones (**Concise**, **Warm**, **Formal**, **Direct**), with a pre-request preview showing exactly what will be sent to the model. When using a local or LAN drafting server, Hearth Mail can automatically suggest a ghost-text reply when you open an empty reply—press `Tab` to accept or `Esc` to dismiss (auto-suggestions never run on cloud endpoints).
- **Manual send only:** AI has zero ability to send email. Only your own explicit **Send** (clicking **Send** or confirming `⌘↵` twice) creates a queued message, and nothing is ever sent without one; a user-confirmed send may wait out the undo delay before going out, backed by an idempotent send ledger to prevent duplicate sends.
- **Keyboard-first workspace:** Resizable 3-pane layout, unified **All Accounts** or per-account views, local Spotlight-style search (`/` with `from:`, `has:attachment`, `is:unread`, `is:starred`, and `is:archived` operators), a fuzzy command palette (`⌘K`), multi-select triage, and native pop-out windows for threads, replies, and compose.
- **Live network transparency:** Every outbound HTTP call is logged and inspectable under **Settings → What Left My Mac**, and every AI endpoint shows a non-editable privacy badge computed directly from its URL.
- **Adaptive appearance & opt-in updates:** System, Dark, and Light themes (`L` to toggle), Compact / Comfortable / Spacious density, zoom controls, and an Ed25519-verified updater that installs only when you click **Download & Restart**.

## Install

Prebuilt downloads are available for **macOS on Apple Silicon (`aarch64`)**:

1. Download `Hearth-Mail-v*-macos-aarch64.dmg` from the [latest GitHub Release](https://github.com/gu-xie/hearth-mail/releases/latest).
2. Open the `.dmg` and drag **Hearth Mail** to **Applications**.
3. Launch **Hearth Mail**. Official releases are signed with an Apple Developer ID certificate, notarized by Apple, and stapled, so the app opens normally under Gatekeeper.

On first launch, a 5-step setup wizard walks you through connecting Gmail and choosing your AI privacy setup—or click **Explore the demo inbox** on any step to try the app with sample mail stored only in memory.

Future updates can be checked and installed from **Settings (`⌘,`) → Updates**. Updates are signature-verified against the app's bundled public key, logged in **What Left My Mac**, and automatically disabled when **Local-only mode** is enabled.

## Quick Start & Configuration

### First-Run Setup Wizard

When no mail account is configured, Hearth Mail opens a 5-step wizard:

1. **Google OAuth** — Drop your Google Cloud Desktop `client_secret_*.json` (or paste a Client ID) into macOS Keychain, with an inline checklist linking directly to each Google Cloud Console page.
2. **Sign in** — Connect one or more Gmail accounts via local loopback OAuth (`127.0.0.1`) with PKCE.
3. **Classifier** — Choose **Jev Cloud**, a server **On this Mac / Local Network**, or **No AI sorting**, with an optional **Local-only mode** switch.
4. **Intelligence** — Configure reply drafting with a local/LAN server, a cloud OpenAI-compatible API, or **Off**.
5. **Ready** — Review your choices, run a live health check, and open Hearth Mail.

You can **Explore the demo inbox** or **Skip setup** from any step, and re-run the wizard later from **Settings (`⌘,`) → Accounts & Connections**.

### Connecting Gmail

Hearth Mail talks directly from your Mac to Google's Gmail API—there is no intermediary server holding your tokens.

- **Official signed releases** include **Sign in with Google** next to **IMAP + app password** setup, with bring-your-own OAuth available under **Advanced**.
- **Local development builds and forks** compiled without the release build-time OAuth environment variables automatically hide **Sign in with Google** and fall back to **IMAP + app password** and bring-your-own OAuth.
- **Forks and third-party redistributions** must configure their own Google OAuth client and must not ship or reuse Hearth Mail's client ID—see [`TRADEMARKS.md`](TRADEMARKS.md).

#### Bring Your Own Desktop OAuth (Advanced)

1. In [Google Cloud Console](https://console.cloud.google.com/), create or select a project and enable the **Gmail API**.
2. Open **OAuth consent screen**, configure your app, and set **Publishing status** to **External → In Production (Unverified)** for personal use.
   > Keeping the consent screen in *Testing* causes Google refresh tokens to expire every 7 days. Publishing as *In Production (Unverified)* avoids that 7-day expiry for personal Desktop OAuth without third-party verification—you simply confirm Google's unverified-app prompt once when signing in.
3. Under **Credentials**, create an **OAuth 2.0 Client ID** of type **Desktop app** and click **Download JSON**.
4. In the setup wizard or **Settings (`⌘,`) → Accounts & Connections**, drop `client_secret_*.json` onto the drop zone (or paste the Client ID) and click **Connect Gmail**.

Your OAuth client and account tokens are stored exclusively in **macOS Keychain** (`com.hearthmail.app`). If no client is saved in Keychain, Hearth Mail also supports the legacy `HEARTH_GMAIL_CLIENT_ID` and `HEARTH_GMAIL_CLIENT_SECRET` environment variables.

### AI Providers & LAN Server Discovery

Configure sorting and drafting independently in **Settings (`⌘,`) → AI** (**Classifier** and **General Intelligence** tabs) or in **Accounts & Connections**:

- **On this Mac:** Connect to local servers such as **Ollama** (`11434`), **LM Studio** (`1234`), **llama.cpp** (`8080`, `8081`), or **vLLM** (`8000`).
- **On your local network (LAN):** Point Hearth Mail at another machine on your network (for example `192.168.1.10:8081` or `studio.local:8081`).
- **Cloud:** Use **Jev Cloud** (`https://api.typesafe.ai`, default model `jev-latest`) for classification, or any OpenAI-compatible API for drafting. API keys are saved in macOS Keychain.
- **Off:** Disable classification and/or drafting for zero AI traffic.

**Built-in LAN scanner:** In the setup wizard or **Settings (`⌘,`) → Accounts & Connections**, click **Scan this Mac** or enter a local host (such as `192.168.1.10` or `studio.local:8081`) and click **Scan host**. Scans run only when you click, refuse public hosts, probe Ollama (`11434`), LM Studio (`1234`), llama.cpp (`8080`, `8081`), and vLLM (`8000`), and let you assign discovered models with **Use for sorting** or **Use for drafting**.

#### Strict URL Privacy Badges

Every AI endpoint displays a non-editable privacy badge computed strictly from its URL:

| Scope | Endpoint Host | Badge |
|---|---|---|
| On this Mac | `127.0.0.1` (`127.0.0.0/8`), `::1`, `localhost`, `*.localhost`, or `off` | **Stays on this Mac** |
| Local network | RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local (`169.254.0.0/16`, `fe80::/10`), IPv6 ULA (`fc00::/7`), `*.local` | **Stays on your network** |
| Built-in Jev Cloud | `api.typesafe.ai` | **Jev Cloud** |
| Other external host | Any other public host | **Sends email text to `<host>`** |

Settings are persisted to `~/Library/Application Support/Hearth Mail/config.toml` (without secrets). See [`CONTRACTS.md`](CONTRACTS.md) for the full configuration reference, fallback chains, and side-by-side compare mode.

## Privacy & Safety

- **Mail stays on your Mac:** Messages, threads, and local search indexes live in SQLite at `~/Library/Application Support/Hearth Mail/hearth.db`.
- **Zero telemetry:** No analytics, crash reporting, tracking, or background phone-home calls.
- **Secrets only in macOS Keychain:** Gmail OAuth credentials, OAuth tokens, and AI API keys live exclusively in macOS Keychain (`com.hearthmail.app`). `config.toml` stores only Keychain item references and rejects plaintext secret fields.
- **Manual send only:** Only your own explicit Send creates a queued message, and nothing is ever sent without one; a user-confirmed send may wait out the undo delay before it goes out. AI drafting is strictly review-only and has no send capability.
- **Tight outbound network controls:** Traffic goes only to Gmail, your chosen AI provider(s), and—unless **Local-only mode** is enabled—the GitHub Releases update check. Gmail and AI HTTP clients never follow redirects.
- **What Left My Mac:** Every outbound request (provider, method, host, path without query strings or bodies, HTTP status, byte counts, and latency) is logged locally and visible live under **Settings (`⌘,`) → What Left My Mac**. You can export a secret-free config and network audit JSON from **Settings → Privacy**.

## Keyboard Shortcuts

Press `?` anytime inside Hearth Mail to view the in-app shortcuts HUD.

### Navigation & Search

| Action | Shortcut |
|---|---|
| Next / previous thread | `J` / `K` or `↓` / `↑` |
| Previous / next Split Inbox category | `←` / `→` |
| Open / focus selected thread | `Enter` |
| Scroll thread reader down / up | `Space` / `⇧Space` |
| Expand or collapse focused message / all messages *(in reader)* | `O` / `⇧O` |
| All Inbox / Split Inbox tabs (`Important` … `Notifications`) | `0` / `1`–`5` |
| All Accounts / switch to account 1–9 | `⌃0` / `⌃1`–`⌃9` |
| Search local mail | `/` |

### Triage & Selection

| Action | Shortcut |
|---|---|
| Archive / unarchive | `E` |
| Move to Trash | `#` |
| Move to category | `V` |
| Star / unstar | `S` |
| Mark read / unread | `U` |
| Toggle multi-select thread | `X` |
| Extend range selection | `⇧J` / `⇧K` (or `⇧↓` / `⇧↑`) |
| Undo last action *(also works in pop-out thread windows)* | `Z` |
| Clear selection or close modal / search / Settings | `Esc` |

### Compose & Reply

| Action | Shortcut |
|---|---|
| Compose new message | `C` or `⌘N` |
| Reply / Reply All / Forward | `R` / `A` / `F` |
| Pop out Compose / Reply / selected Thread window | `⇧C` (or `⌘⇧N`) / `⇧R` / `⌘⇧O` |
| Accept ghost-text AI reply *(local/LAN drafting; `Esc` dismisses)* | `Tab` |
| Send message *(press once to confirm, again to send)* | `⌘↵` |

### Workspace & App

| Action | Shortcut |
|---|---|
| Command Palette | `⌘K` |
| Sync now | `⌘R` |
| Open Settings | `⌘,` |
| Toggle Light / Dark theme | `L` |
| Toggle sidebar rail | `⌘⌥S` |
| Zoom in / zoom out / actual size | `⌘=` / `⌘-` / `⌘0` |
| Toggle Keyboard Shortcuts HUD | `?` |

## Build from Source

### Prerequisites

- macOS (Apple Silicon) with Xcode Command Line Tools (`xcode-select --install`)
- [Rust](https://rustup.rs/) (`cargo`, `rustc`) and Tauri CLI v2:
  ```bash
  cargo install tauri-cli --version "^2" --locked
  ```
- [Node.js](https://nodejs.org/) (22+) and [pnpm](https://pnpm.io/) (12+)

### Run Locally

```bash
pnpm install

# Launch the native desktop app in development mode (starts Vite automatically)
cargo tauri dev

# Launch with synthetic demo accounts (no Gmail account or API key required)
HEARTH_DEMO_MODE=1 cargo tauri dev
```

For quick UI iteration in a browser, `pnpm dev` serves a synthetic demo inbox at `http://localhost:5173` (open `http://localhost:5173/?onboarding` to preview the setup wizard).

### Test & Build

```bash
# Rust workspace tests and clippy
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings

# Frontend typecheck, unit tests, and production bundle
pnpm typecheck && pnpm test && pnpm build

# End-to-end demo-mode CLI smoke test
HEARTH_DEMO_MODE=1 HEARTH_DB_PATH=/tmp/hearth-smoke.db HEARTH_CONFIG_PATH=/tmp/hearth-smoke.toml \
  cargo run -p hearth-mail -- --smoke-test
```

To build a local macOS `.app` bundle without the release updater signing key, disable updater artifact generation:

```bash
cargo tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

This outputs `target/release/bundle/macos/Hearth Mail.app`.

### Environment Overrides

- `HEARTH_DEMO_MODE=1` — Seeds synthetic Personal and Work demo accounts with an in-memory secret store.
- `HEARTH_DB_PATH` — Overrides the default SQLite path (`~/Library/Application Support/Hearth Mail/hearth.db`).
- `HEARTH_CONFIG_PATH` — Overrides the default config path (`~/Library/Application Support/Hearth Mail/config.toml`).

## Development & Releases

- **CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)):** Runs on pull requests to `main` and manual dispatch, executing frontend typechecks, tests, and builds alongside macOS Rust clippy, workspace tests, and the demo-mode `--smoke-test`.
- **Releases ([`.github/workflows/release.yml`](.github/workflows/release.yml)):** Triggered manually on `main` to bump versions from Conventional Commits, build a Developer ID-signed, Apple-notarized, and stapled Apple Silicon `.dmg` and signed updater archive, and publish them with `latest.json` and `SHA256SUMS.txt` to GitHub Releases.

For architecture details, SQLite schema, Rust traits, IPC commands, and full `config.toml` specifications, see [`CONTRACTS.md`](CONTRACTS.md).

## Project Structure

| Path | Description |
|---|---|
| [`src/`](src) | React 19 + TypeScript UI (`ui/`) and Tauri IPC contracts (`contracts/`) |
| [`src-tauri/`](src-tauri) | Tauri 2 macOS app, IPC commands, sync scheduler, updater, LAN AI discovery, and attachments |
| [`crates/`](crates) | Rust workspace crates: SQLite core, offline ops queue, Gmail sync, AI classification, and AI drafting |
| [`public/`](public) | Static web assets |
| [`site/`](site) | Public website for [hearthmail.app](https://hearthmail.app) (homepage, privacy policy, terms), deployed via GitHub Pages |
| [`scripts/`](scripts) | Release automation scripts and tests |
| [`design/`](design) | Design tokens and UI prototypes |
| [`.github/workflows/`](.github/workflows) | CI and release GitHub Actions workflows |

## Contributing

Issues and pull requests are welcome. If your change updates schemas, config fields, or IPC contracts, review [`CONTRACTS.md`](CONTRACTS.md) first, and run the full check suite locally before opening a PR:

```bash
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
pnpm typecheck && pnpm test && pnpm build
```

## License

Hearth Mail is licensed under the **GNU Affero General Public License v3.0** (`AGPL-3.0-only`). See [`LICENSE`](LICENSE) for the full license text.

For trademark guidelines and official Google OAuth client rules for forks and redistributions, see [`TRADEMARKS.md`](TRADEMARKS.md).
