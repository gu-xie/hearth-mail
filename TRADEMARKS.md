# Trademarks and OAuth Client Policy

Hearth Mail's source code is open source under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`, see [`LICENSE`](LICENSE)). The AGPL-3.0 license grants rights to use, modify, and redistribute the source code, but it does **not** grant rights to Hearth Mail's trademarks, branding, or official Google OAuth credentials.

## Official Google OAuth Client

- Official signed and notarized macOS releases published by [`gu-xie/hearth-mail`](https://github.com/gu-xie/hearth-mail) embed Hearth Mail's own Google OAuth client at build time to power **Sign in with Google**.
- **Forks, modified builds, and third-party redistributions MUST NOT ship, reuse, or extract Hearth Mail's Google OAuth client ID or client secret.**
- If you build or distribute a fork and want **Sign in with Google**, you MUST create and configure your own Google Cloud OAuth client (with your own app identity, privacy policy, and Google OAuth verification).
- If you build from source without setting the release build-time OAuth environment variables (`HEARTH_GOOGLE_CLIENT_ID` / `HEARTH_GOOGLE_CLIENT_SECRET`), Hearth Mail compiles cleanly with **Sign in with Google** hidden and falls back to IMAP + app passwords and bring-your-own OAuth.

## Name, Logo, and Branding

- The **Hearth Mail** name, app icon and logo, `hearthmail.app` domain, and `com.hearthmail.app` bundle identifier identify official releases published by `gu-xie/hearth-mail`.
- Forks and modified builds should use a distinct application name, icon, bundle identifier, and OAuth consent screen branding so users and Google's OAuth consent screen can clearly tell official Hearth Mail releases apart from modified or third-party builds.
- You may truthfully state that your software is forked from or based on Hearth Mail.
