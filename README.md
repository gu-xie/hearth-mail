<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" alt="Hearth Mail — Origami Flame Icon" width="112" height="112" />
</p>

<h1 align="center">Hearth Mail</h1>

<p align="center">
  A local-first, privacy-transparent desktop email client for macOS built with Tauri 2, Rust, SQLite, and React/TypeScript.
</p>

<p align="center">
  <a href="CONTRACTS.md">Architecture &amp; Contracts</a> ·
  <a href="design/DESIGN_TOKENS.md">Obsidian Precision Design Tokens</a> ·
  <a href="LICENSE">AGPL-3.0 License</a>
</p>

---

## Core Design & Hard Invariants

Hearth Mail enforces four strict safety and privacy guarantees at the type, SQLite, and UI levels:

1. **Manual Send Only:** Hearth Mail never sends email automatically.
   - `op_queue` has no `send` variant (enforced in Rust `OpKind` and via SQLite `CHECK` constraint).
   - `MailProvider::send_message` requires a `UserInitiatedSend` constructed exclusively with `user_confirmed_send == true` from an explicit UI Send action.
   - AI drafting generates review-only text (`AI Draft — Review Only (never auto-sent)`) and has zero send capability.
2. **No Secrets in Config, SQLite, or Repo:** OAuth tokens and AI provider API keys live exclusively in macOS Keychain (`com.hearthmail.app`) via `SecretStore` (or `InMemorySecretStore` in tests / `HEARTH_DEMO_MODE=1`). `config.toml` only stores `keychain_item` references and uses `#[serde(deny_unknown_fields)]`.
3. **Zero Telemetry:** No analytics, crash reporting, or phone-home calls.
4. **Full Network Transparency:** Every outbound HTTP call (`mail_sync`, `mail_mutation`, `mail_send`, `oauth`, `classify`, `draft`, `external_approved`) is logged to SQLite `network_log` and inspectable live under **Settings → What Left My Mac**.

---

## Design Language: Obsidian Precision

Hearth Mail follows the **Obsidian Precision** UI specification ([`design/DESIGN_TOKENS.md`](design/DESIGN_TOKENS.md)):

- **Obsidian Dark Default + Light Toggle:** Deep charcoal-obsidian surfaces (`#090b0e` canvas, `#0d1015` thread list, `#101319` reader) with crisp hairline borders and indigo/copper-amber accents, plus instant `L` toggle to a clean light palette.
- **Snappy Micro-Interactions:** `<120ms` (`--dur-fast: 90ms`, `--dur-mid: 120ms`) transitions with `tabular-nums` alignment on counts, timestamps, latencies, confidence percentages, and byte counts.
- **Clean 3-Pane Inbox Workspace:** Left translucent macOS sidebar (Accounts + Split Inbox + Shortcuts + single `Settings ⌘,` footer button), virtualized middle thread list (`10,000+` threads at 60fps), and right thread reader with sanitized bodies and inline review-only reply drafting.
- **Dedicated 2-Column Settings Panel (`⌘,` / `Esc`):** Keeps all AI, privacy, and network transparency controls out of the main triage sidebar, with tabs for:
  - **AI Classification** (`jev`, `jev_compatible`, `logprob`, `off`, fallback chain, compare mode, connection test)
  - **AI Drafting** (`openai_compatible`, `off`, fallback chain, Keychain item wiring)
  - **Notifications** (per-account, per-category, quiet hours)
  - **Layout & Shortcuts** (split inbox, density, theme, shortcut map)
  - **Privacy & Controls** (`local_only_mode`, `ask_before_cloud_fallback`, strict URL privacy badges, config export)
  - **What Left My Mac** (live `network_log` inspector with `hearth://network-logged` streaming)

---

## Keyboard Shortcuts

| Action | Shortcut | Notes |
|---|---|---|
| Next / Previous thread | `J` / `K` (or `↓` / `↑`) | Virtualized scroll-into-view |
| Open thread | `Enter` / `O` | Loads full messages from SQLite / provider |
| Archive | `E` | Optimistic local mutation + Undo toast |
| Undo last action | `Z` | Instant local revert if pending; compensating op if synced |
| Reply | `R` | Opens inline review-only `ReplyDraftCard` |
| Compose | `C` | Opens `ComposeModal` |
| Toggle Star / Unread | `S` / `U` | Optimistic queue + remote sync |
| Jump Split Inbox tab | `1`–`5`, `0` | Important, Needs Reply, Newsletters, Receipts, Notifications, All |
| Switch Account | `Ctrl+0`, `Ctrl+1`–`9` | Superhuman-style account filter (`Ctrl+0` = All Accounts) |
| Command Palette | `⌘K` (or `Ctrl+K`) | Fuzzy action & navigation launcher |
| Sync Now / Force Refresh | `⌘R` (or topbar sync button) | Triggers immediate sync without reloading the webview |
| Open Settings | `⌘,` (or `Ctrl+,`) | Opens dedicated Settings panel (`Esc` returns to inbox) |
| Toggle Theme | `L` | Switches Dark / Light mode |

---

## Architecture

| Workspace Path | Crate / Module | Responsibility |
|---|---|---|
| [`crates/core`](crates/core) | `hearth-core` | SQLite schema & migrations, domain/wire types, `MailProvider`/`DecisionProvider`/`DraftProvider`/`SecretStore` traits, `config.toml` loader, strict URL privacy classifier |
| [`crates/core/ops`](crates/core/ops) | `hearth-ops` | `OpEngine` optimistic local state, `op_queue`, instant & compensating undo, deterministic exponential backoff retry |
| [`crates/mail-gmail`](crates/mail-gmail) | `hearth-mail-gmail` | Gmail OAuth 2.0 loopback + PKCE (`S256`), `history.list` incremental sync (with 404 fallback), MIME parser, thread mutations, manual-only RFC 2822 send |
| [`crates/mail-outlook`](crates/mail-outlook) | `hearth-mail-outlook` | Microsoft Graph delta sync stub (`MailProvider` returning `Unsupported` until Phase 2 Graph wiring) |
| [`crates/classify`](crates/classify) | `hearth-classify` | `ClassifierRouter` & providers (`jev`, `jev_compatible` for Clef/llama.cpp `/v1/systemone` & Ollama, `logprob`, `off`), ordered fallback, cloud approval guard, `compare` mode |
| [`crates/draft`](crates/draft) | `hearth-draft` | `DraftRouter`, OpenAI-compatible `/v1/chat/completions` drafting, tone controls (`concise`/`warm`/`formal`/`direct`), `off` provider |
| [`src-tauri`](src-tauri) | `hearth-mail` | Tauri 2 runtime, `AppState`, 20 IPC commands, adaptive `SyncScheduler` (`10s` focused / `45s` background + `SyncTrigger` channel), `should_notify_for_message` quiet-hours gate, `hearth://*` events, `FakeMailProvider`, CLI `--smoke-test` |
| [`src/contracts`](src/contracts) | TypeScript contracts | 1:1 TS mirror of Rust types, `hearthApi` wrappers, `listenHearthEvent` listeners |
| [`src/ui`](src/ui) | React UI | `SplitInboxView`, `ThreadView`, `ReplyDraftCard` & `ComposeModal`, `SettingsPanel`, `NetworkLogView` & `PrivacyBadge` |

See [`CONTRACTS.md`](CONTRACTS.md) for full schema, trait, IPC, and JSON format specifications.

---

## Swappable AI & Strict URL Privacy Badges

Hearth Mail shares 5 split-inbox categories across all classifiers (`important`, `needs-reply`, `newsletters`, `receipts`, `notifications`):

- **`jev`**: Hosted Jev API (`https://api.jev.ai`, API key stored in Keychain under `hearth.jev`).
- **`jev_compatible`**: Self-hosted Jev-compatible endpoints such as **Clef / llama.cpp** (`/v1/systemone`) or **Ollama** (`http://127.0.0.1:11434`).
- **`logprob`**: Stubbed until provider support is enabled.
- **`off`**: Zero network calls; threads remain unsorted until triaged manually.
- **Fallback & Compare Mode:** Configure `classifier.fallback` with `ask_before_cloud_fallback` / `local_only_mode` enforcement, or enable `[classifier.compare]` to benchmark a primary and secondary profile side-by-side.

Every endpoint displays a **Strict URL Privacy Badge** computed solely from its URL (`crates/core/src/privacy.rs` and `src/ui/privacy/privacyBadge.ts`):

| Scope | Endpoint Host | Badge |
|---|---|---|
| `on_this_mac` | `127.0.0.1`, `::1`, `localhost`, `*.localhost`, or `off` | **Stays on this Mac** |
| `on_your_network` | RFC1918 LAN (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local, `*.local` | **Stays on your network** |
| `external_host` | Any external host | **Sends email text to `<host>`** |

---

## Development, Testing & Packaging

### Prerequisites
- Rust toolchain (`cargo`, `rustc`) + `tauri-cli` (`cargo install tauri-cli --version "^2" --locked`)
- Node.js + `pnpm`

### Run Tests & Build
```bash
# Rust workspace unit & integration tests (core, ops, gmail, outlook, classify, draft, src-tauri)
cargo test --workspace

# Frontend typecheck, unit tests, and production bundle
pnpm install
pnpm typecheck && pnpm test && pnpm build

# Build native macOS .app bundle (outputs target/release/bundle/macos/Hearth Mail.app)
# bundle.createUpdaterArtifacts needs the updater signing key; local builds without it can skip
# the updater artifacts:
cargo tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

### Demo Mode & Built-Binary Smoke Test (No Real Account or API Key Required)
```bash
# Launch with synthetic multi-account Personal + Work Gmail threads in memory/SQLite
HEARTH_DEMO_MODE=1 pnpm tauri dev

# Run the built app binary end-to-end smoke test (sync -> classify -> network_log -> archive/undo -> review-only draft)
HEARTH_DEMO_MODE=1 HEARTH_DB_PATH=/tmp/hearth-smoke.db HEARTH_CONFIG_PATH=/tmp/hearth-smoke.toml \
  "./target/release/bundle/macos/Hearth Mail.app/Contents/MacOS/hearth-mail" --smoke-test
```

Environment overrides:
- `HEARTH_DB_PATH`: override default `~/Library/Application Support/Hearth Mail/hearth.db`
- `HEARTH_CONFIG_PATH`: override default `~/Library/Application Support/Hearth Mail/config.toml`
- `HEARTH_DEMO_MODE=1`: seed synthetic multi-account threads via `FakeMailProvider` with `InMemorySecretStore`

### Continuous Integration

GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs two fast jobs on every `pull_request` to `main` (and `workflow_dispatch`):

- **`frontend`** (`ubuntu-latest`): `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, `pnpm build` (with pnpm store caching).
- **`macos-rust-and-smoke`** (`[self-hosted, macOS, hearth-mail-mac]`): uses a persistent shared `CARGO_TARGET_DIR` for incremental builds, installs frontend deps (`pnpm install --frozen-lockfile && pnpm build`), and runs `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`, and `cargo run -p hearth-mail -- --smoke-test` under `HEARTH_DEMO_MODE=1`.

### Releases (manual)

Releases are cut deliberately, not on every merge. Running [`.github/workflows/release.yml`](.github/workflows/release.yml) by hand (`gh workflow run release.yml -f bump=auto`, or Actions → Release → Run workflow) bundles everything merged since the last tag into one release. It runs on `[self-hosted, macOS, hearth-mail-mac]` (also using the persistent shared `CARGO_TARGET_DIR`) to automatically version, gate, build, smoke-test, and publish a GitHub Release:

- **Conventional Commit version bumping (`scripts/bump-version.mjs`):**
  - First release (no `v*` tag yet): uses the current manifest version (e.g. `0.1.0` → `v0.1.0`).
  - Subsequent releases inspect commits since the latest `v*` tag:
    - `BREAKING CHANGE` or Conventional Commit `!:` (e.g. `feat!:`, `fix(scope)!:`) → **major**
    - `feat:` or `feat(scope):` → **minor**
    - Anything else (`fix:`, `ci:`, `docs:`, `chore:`, etc.) → **patch**
  - The optional `bump` input is `auto` (the default: the highest Conventional Commit bump since the last tag), `patch`, `minor` or `major`.
- **Lockstep manifests & artifacts:** Updates `Cargo.toml` (`[workspace.package]`), `package.json`, and `src-tauri/tauri.conf.json`, verifies `pnpm typecheck && pnpm test`, `cargo clippy --workspace --all-targets -- -D warnings`, and `HEARTH_DEMO_MODE=1 --smoke-test`, tags `vX.Y.Z`, and uploads `Hearth-Mail-vX.Y.Z-macos-aarch64.dmg`, `Hearth-Mail-vX.Y.Z-macos-aarch64.app.tar.gz`, and `SHA256SUMS.txt` to GitHub Releases.
- **Signed, notarized, and stapled:** Official macOS releases are signed with an Apple Developer ID Application certificate (Hardened Runtime + secure timestamp), notarized by Apple (`xcrun notarytool`, see [`scripts/notarize-macos.sh`](scripts/notarize-macos.sh)), and stapled (`xcrun stapler`), so the `.dmg` and `.app.tar.gz` open without Gatekeeper "damaged" / "move to Trash" warnings. The release job fails rather than publishing an unsigned build. `SHA256SUMS.txt` covers the final stapled artifacts. Required repository secrets (never committed): `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`, and either `APPLE_SIGNING_IDENTITY` (identity already in the runner's keychain) or `MACOS_CERT_P12_BASE64` + `MACOS_CERT_PASSWORD` (imported into an isolated temporary keychain for the job).
- **Built-in updater (`tauri-plugin-updater`):** The release job re-creates `Hearth-Mail-vX.Y.Z-macos-aarch64.app.tar.gz` from the notarized, stapled `.app`, signs it with the Ed25519 updater key (`cargo tauri signer sign --app-version`, producing `.app.tar.gz.sig`), and uploads `latest.json` (`version`, `notes`, `pub_date`, `platforms.darwin-aarch64`, built by [`scripts/make-updater-manifest.mjs`](scripts/make-updater-manifest.mjs)). The release is created as a draft and only published once `latest.json` is attached. The app checks only `https://github.com/gu-xie/hearth-mail/releases/latest/download/latest.json`, verifies the signature against the public key in `src-tauri/tauri.conf.json` (with `requireSignedVersion`), never checks in local-only mode, logs every check and download in `network_log`, and installs only when the user clicks **Download & Restart**. Required secrets: `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. The private key is backed up in the maintainer's macOS login Keychain; losing it means installed apps can no longer be updated.

---

## Connecting Your Own Gmail OAuth & AI Server

On first launch (no mail account yet), Hearth Mail opens a 3-step setup wizard: **AI & privacy** (where AI sorting runs: on this Mac, on your network, Jev cloud or off, each with its privacy badge, plus local-only mode) → **Mail account** (import the OAuth client and connect Gmail, as below) → **Health check** (a live check of the account, the first sync and the AI server). You can leave it at any step with **Skip setup**, or open **Explore the demo inbox** to try Hearth Mail on sample mail; the demo lives in memory only and never touches your database. Finishing or skipping saves `[onboarding] completed = true`. In the browser preview, open `/?onboarding` to see the wizard.

### 1. Gmail OAuth (Desktop Loopback + PKCE)
1. In Google Cloud Console, create an **OAuth 2.0 Client ID** of type **Desktop app** and enable the **Gmail API**.
2. On the **OAuth consent screen**, set **Publishing status** to **External / In Production (Unverified)** for personal BYO Desktop OAuth. Keeping it in *Testing* mode causes refresh tokens to expire every 7 days; publishing as *In Production (Unverified)* avoids that 7-day expiry without needing a CASA security assessment (for personal use, you simply confirm Google's unverified-app prompt once during sign-in).
3. Click **Download JSON** for the Desktop client, then open **Settings (`⌘,`) → Accounts & Connections** and drop the `client_secret_*.json` file onto the drop zone (or paste the Client ID). Hearth Mail stores the client only in macOS Keychain (`hearth.gmail.oauth_client`), never in `config.toml` or the repo. The tab also has a short checklist with links to each Google Cloud Console page.
   - Fallback: the legacy `HEARTH_GMAIL_CLIENT_ID` / `HEARTH_GMAIL_CLIENT_SECRET` environment variables still work when no client is in Keychain.
4. Click **Connect Gmail**. Hearth Mail opens Google's sign-in page in your browser, binds an ephemeral `127.0.0.1:<port>` loopback listener, uses PKCE (`S256`), and stores OAuth access/refresh tokens exclusively in macOS Keychain (`hearth.gmail.<account_id>.tokens`).
5. The health bar at the top of **Accounts & Connections** shows, without any network calls, whether each account is signed in (Keychain token) and recently synced, where the OAuth client comes from, and where sorting and drafting send mail text. Signed-out accounts get **Reconnect**, and any account can be removed there. **Test sorting server** runs a live check of the active classifier.

### 2. Configuring Jev or a LAN AI Server (e.g. `10.110.30.99`)
The quickest way is **Settings (`⌘,`) → Accounts & Connections → AI servers** (also in the first-run wizard): click **Scan this Mac**, or type a LAN host such as `10.110.30.99` or `studio.local:8081` and click **Scan host**. Hearth Mail checks Ollama (11434), LM Studio (1234), llama.cpp (8080, 8081) and vLLM (8000) only when you click, lists each server's models with its privacy badge, and **Use for sorting** / **Use for drafting** adds or updates a profile (`jev_compatible` at `<server>/v1/chat/completions`, or `openai_compatible` at `<server>/v1`) and makes it active. Public hosts are never scanned, and every probe appears in **What Left My Mac**.

Or open **Settings (`⌘,`)** or edit `~/Library/Application Support/Hearth Mail/config.toml` by hand:

```toml
[classifier]
active = "strix"
fallback = ["local"]
timeout_ms = 1500
min_confidence = 0.6
ask_before_cloud_fallback = true

[classifier.profiles.strix]
kind = "jev_compatible"
base_url = "http://10.110.30.99:8081"
model = "clef-flash"

[classifier.profiles.local]
kind = "jev_compatible"
base_url = "http://127.0.0.1:11434"
model = "clef-flash"

[classifier.profiles.jev]
kind = "jev"
model = "jev-1.14"
keychain_item = "hearth.jev"

[drafting]
active = "strix"
fallback = []
timeout_ms = 8000
ask_before_cloud_fallback = true

[drafting.profiles.strix]
kind = "openai_compatible"
base_url = "http://10.110.30.99:8081/v1"
model = "qwen2.5-14b-instruct"
```

Enter your Jev or cloud API key inside **Settings → AI Classification / AI Drafting**; Hearth Mail saves it directly to macOS Keychain (`com.hearthmail.app`) and never writes secrets to `config.toml`.

---

## License

Hearth Mail is licensed under the **GNU Affero General Public License v3.0** (`AGPL-3.0-only`). See [`LICENSE`](LICENSE) for the full license text.
