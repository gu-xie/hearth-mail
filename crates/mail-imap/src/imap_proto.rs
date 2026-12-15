//! Async IMAP4rev1 client over mandatory `rustls` TLS/STARTTLS.
//!
//! Supports RFC 6154 special-use `LIST`, Gmail `X-GM-EXT-1` (`X-GM-THRID`, `X-GM-MSGID`,
//! `X-GM-LABELS`), RFC 6851 `UID MOVE` (with `COPY`+`\Deleted`+`EXPUNGE` fallback),
//! `APPEND`, and RFC 2177 `IDLE`.

use std::collections::HashSet;
use std::time::{Duration, Instant};

use hearth_core::{ImapTlsMode, NetworkLogPurpose};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::watch;
use tokio_rustls::client::TlsStream;

use crate::labels::ImapMailbox;
use crate::network::{record_command, CommandLogRecord, NetworkLogSink};
use crate::presets::sanitize_secret_text;
use crate::tls::{connect_implicit_tls, connect_tcp, upgrade_to_tls, TlsClientConfig};

const MAX_IMAP_LITERAL_BYTES: usize = 64 * 1024 * 1024;

/// Structured IMAP protocol errors preserving auth, timeout, and network classification.
#[derive(Debug, Clone)]
pub enum ImapProtoError {
    Connect(String),
    AuthFailed(String),
    Timeout(String),
    Protocol(String),
    NotFound(String),
    Disconnected(String),
}

impl std::fmt::Display for ImapProtoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Connect(m)
            | Self::AuthFailed(m)
            | Self::Timeout(m)
            | Self::Protocol(m)
            | Self::NotFound(m)
            | Self::Disconnected(m) => f.write_str(m),
        }
    }
}

impl ImapProtoError {
    pub fn is_auth_failure(&self) -> bool {
        matches!(self, Self::AuthFailed(_))
    }

    pub fn into_hearth_error(self) -> hearth_core::HearthError {
        match self {
            Self::AuthFailed(message) => hearth_core::HearthError::AuthRequired {
                provider: "imap".to_string(),
                message,
            },
            Self::Timeout(message) => hearth_core::HearthError::Timeout {
                provider: "imap".to_string(),
                message,
            },
            Self::Connect(message) | Self::Disconnected(message) => {
                hearth_core::HearthError::Network {
                    provider: "imap".to_string(),
                    message,
                }
            }
            Self::NotFound(message) => hearth_core::HearthError::NotFound(message),
            Self::Protocol(message) => hearth_core::HearthError::Provider {
                provider: "imap".to_string(),
                message,
            },
        }
    }
}

pub type ProtoResult<T> = std::result::Result<T, ImapProtoError>;

#[derive(Debug, Clone, Default)]
pub struct SelectedMailbox {
    pub name: String,
    pub exists: u32,
    pub uid_validity: u32,
    pub uid_next: u32,
}

#[derive(Debug, Clone)]
pub struct FetchedImapMessage {
    pub uid: u32,
    pub flags: Vec<String>,
    pub internal_date: Option<String>,
    pub x_gm_thrid: Option<u64>,
    pub x_gm_msgid: Option<u64>,
    pub x_gm_labels: Option<Vec<String>>,
    pub raw_rfc822: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IdleOutcome {
    MailboxChanged,
    Refresh,
    Cancelled,
    Disconnected(String),
}

#[derive(Debug, Clone)]
enum ImapChunk {
    Text(String),
    Literal(Vec<u8>),
}

#[derive(Debug, Clone)]
struct UntaggedLine {
    chunks: Vec<ImapChunk>,
}

impl UntaggedLine {
    fn joined_text(&self) -> String {
        let mut out = String::new();
        for chunk in &self.chunks {
            if let ImapChunk::Text(s) = chunk {
                out.push_str(s);
            }
        }
        out
    }
}

struct CommandResponse {
    ok: bool,
    status_text: String,
    untagged: Vec<UntaggedLine>,
}

/// Authenticated TLS-only IMAP session.
pub struct ImapSession {
    reader: BufReader<TlsStream<TcpStream>>,
    host: String,
    timeout: Duration,
    next_tag: u32,
    capabilities: HashSet<String>,
}

impl ImapSession {
    /// Connects to `host:port` enforcing TLS (implicit TLS or mandatory `STARTTLS`).
    ///
    /// Plaintext connections are NEVER permitted; if `STARTTLS` is requested and the server
    /// refuses or fails the TLS upgrade, this returns an error before any credentials are sent.
    pub async fn connect(
        host: &str,
        port: u16,
        tls_mode: ImapTlsMode,
        tls_config: &TlsClientConfig,
        timeout: Duration,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<Self> {
        let started = Instant::now();
        let tls_stream = match tls_mode {
            ImapTlsMode::Tls => {
                let stream = connect_implicit_tls(host, port, tls_config, timeout)
                    .await
                    .map_err(|e| {
                        let msg = e.to_string();
                        record_command(
                            sink,
                            CommandLogRecord {
                                purpose,
                                protocol: "IMAP",
                                host,
                                command: "CONNECT",
                                status_code: None,
                                bytes_sent: 0,
                                bytes_received: 0,
                                duration_ms: started.elapsed().as_millis() as u64,
                                error: Some(msg.clone()),
                            },
                        );
                        ImapProtoError::Connect(msg)
                    })?;
                let mut reader = BufReader::new(stream);
                let (greeting, rx) = read_line_timeout(&mut reader, timeout)
                    .await
                    .map_err(|e| ImapProtoError::Connect(format!("IMAP greeting failed: {e}")))?;
                if !greeting.to_ascii_uppercase().starts_with("* OK")
                    && !greeting.to_ascii_uppercase().starts_with("* PREAUTH")
                {
                    return Err(ImapProtoError::Connect(format!(
                        "unexpected IMAP greeting: {}",
                        greeting.trim()
                    )));
                }
                record_command(
                    sink,
                    CommandLogRecord {
                        purpose,
                        protocol: "IMAP",
                        host,
                        command: "CONNECT",
                        status_code: Some(200),
                        bytes_sent: 0,
                        bytes_received: rx,
                        duration_ms: started.elapsed().as_millis() as u64,
                        error: None,
                    },
                );
                let mut session = Self {
                    reader,
                    host: host.to_string(),
                    timeout,
                    next_tag: 1,
                    capabilities: HashSet::new(),
                };
                session.parse_capabilities_from_line(&greeting);
                return Ok(session);
            }
            ImapTlsMode::StartTls => {
                let tcp = connect_tcp(host, port, timeout).await.map_err(|e| {
                    let msg = e.to_string();
                    record_command(
                        sink,
                        CommandLogRecord {
                            purpose,
                            protocol: "IMAP",
                            host,
                            command: "CONNECT",
                            status_code: None,
                            bytes_sent: 0,
                            bytes_received: 0,
                            duration_ms: started.elapsed().as_millis() as u64,
                            error: Some(msg.clone()),
                        },
                    );
                    ImapProtoError::Connect(msg)
                })?;

                let mut plain_reader = BufReader::new(tcp);
                let (greeting, mut rx) = read_line_timeout(&mut plain_reader, timeout)
                    .await
                    .map_err(|e| ImapProtoError::Connect(format!("IMAP greeting failed: {e}")))?;
                if !greeting.to_ascii_uppercase().starts_with("* OK") {
                    return Err(ImapProtoError::Connect(format!(
                        "unexpected IMAP greeting before STARTTLS: {}",
                        greeting.trim()
                    )));
                }

                // Issue mandatory STARTTLS before any authentication.
                let cmd = "A0001 STARTTLS\r\n";
                write_all_timeout(plain_reader.get_mut(), cmd.as_bytes(), timeout)
                    .await
                    .map_err(|e| ImapProtoError::Connect(format!("STARTTLS write failed: {e}")))?;
                let mut starttls_ok = false;
                loop {
                    let (line, n) = read_line_timeout(&mut plain_reader, timeout)
                        .await
                        .map_err(|e| ImapProtoError::Connect(format!("STARTTLS failed: {e}")))?;
                    rx += n;
                    let upper = line.to_ascii_uppercase();
                    if upper.starts_with("A0001 OK") {
                        starttls_ok = true;
                        break;
                    } else if upper.starts_with("A0001 NO") || upper.starts_with("A0001 BAD") {
                        break;
                    }
                }
                if !starttls_ok {
                    let msg = format!(
                        "IMAP server {host}:{port} refused mandatory STARTTLS; plaintext fallback is disabled"
                    );
                    record_command(
                        sink,
                        CommandLogRecord {
                            purpose,
                            protocol: "IMAP",
                            host,
                            command: "STARTTLS",
                            status_code: Some(500),
                            bytes_sent: cmd.len() as u64,
                            bytes_received: rx,
                            duration_ms: started.elapsed().as_millis() as u64,
                            error: Some(msg.clone()),
                        },
                    );
                    return Err(ImapProtoError::Connect(msg));
                }

                let tcp = plain_reader.into_inner();
                let upgraded = upgrade_to_tls(tcp, host, tls_config, timeout)
                    .await
                    .map_err(|e| {
                        let msg = e.to_string();
                        record_command(
                            sink,
                            CommandLogRecord {
                                purpose,
                                protocol: "IMAP",
                                host,
                                command: "STARTTLS",
                                status_code: Some(500),
                                bytes_sent: cmd.len() as u64,
                                bytes_received: rx,
                                duration_ms: started.elapsed().as_millis() as u64,
                                error: Some(msg.clone()),
                            },
                        );
                        ImapProtoError::Connect(msg)
                    })?;

                record_command(
                    sink,
                    CommandLogRecord {
                        purpose,
                        protocol: "IMAP",
                        host,
                        command: "STARTTLS",
                        status_code: Some(200),
                        bytes_sent: cmd.len() as u64,
                        bytes_received: rx,
                        duration_ms: started.elapsed().as_millis() as u64,
                        error: None,
                    },
                );
                upgraded
            }
        };

        Ok(Self {
            reader: BufReader::new(tls_stream),
            host: host.to_string(),
            timeout,
            next_tag: 2,
            capabilities: HashSet::new(),
        })
    }

    pub fn has_capability(&self, cap: &str) -> bool {
        self.capabilities.contains(&cap.to_ascii_uppercase())
    }

    pub fn supports_idle(&self) -> bool {
        self.has_capability("IDLE")
    }

    pub fn is_gmail_ext(&self) -> bool {
        self.has_capability("X-GM-EXT-1")
    }

    pub fn supports_move(&self) -> bool {
        self.has_capability("MOVE")
    }

    /// Queries server capabilities (`CAPABILITY`).
    pub async fn capability(
        &mut self,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<()> {
        let resp = self
            .run_command("CAPABILITY", "CAPABILITY", sink, purpose, &[])
            .await?;
        for line in &resp.untagged {
            self.parse_capabilities_from_line(&line.joined_text());
        }
        self.parse_capabilities_from_line(&resp.status_text);
        if !resp.ok {
            return Err(ImapProtoError::Protocol(format!(
                "CAPABILITY failed: {}",
                resp.status_text
            )));
        }
        Ok(())
    }

    /// Authenticates with `LOGIN <user> <pass>`.
    ///
    /// The password is ALWAYS redacted from all error strings and NEVER logged to `network_log`.
    pub async fn login(
        &mut self,
        username: &str,
        password: &str,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<()> {
        let cmd = format!(
            "LOGIN {} {}",
            quote_imap_string(username),
            quote_imap_string(password)
        );
        let resp = self
            .run_command("LOGIN", &cmd, sink, purpose, &[password])
            .await?;
        for line in &resp.untagged {
            self.parse_capabilities_from_line(&line.joined_text());
        }
        self.parse_capabilities_from_line(&resp.status_text);
        if !resp.ok {
            let clean = sanitize_secret_text(&resp.status_text, password);
            return Err(ImapProtoError::AuthFailed(format!(
                "IMAP login failed: {}",
                clean.trim()
            )));
        }
        // Refresh capabilities post-login (many servers only advertise X-GM-EXT-1 / MOVE / IDLE after auth).
        let _ = self.capability(sink, purpose).await;
        Ok(())
    }

    /// Lists all mailboxes via `LIST "" "*"` (preserving RFC 6154 special-use attributes).
    pub async fn list_mailboxes(
        &mut self,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<Vec<ImapMailbox>> {
        let resp = self
            .run_command("LIST", r#"LIST "" "*""#, sink, purpose, &[])
            .await?;
        if !resp.ok {
            return Err(ImapProtoError::Protocol(format!(
                "IMAP LIST failed: {}",
                resp.status_text
            )));
        }
        let mut mailboxes = Vec::new();
        for line in &resp.untagged {
            if let Some(mb) = parse_list_response(&line.chunks) {
                mailboxes.push(mb);
            }
        }
        Ok(mailboxes)
    }

    /// Selects a mailbox (`SELECT "<name>"`) and returns `UIDVALIDITY`, `UIDNEXT`, and `EXISTS`.
    pub async fn select(
        &mut self,
        mailbox: &str,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<SelectedMailbox> {
        let cmd = format!("SELECT {}", quote_imap_string(mailbox));
        let resp = self
            .run_command("SELECT", &cmd, sink, purpose, &[])
            .await?;
        if !resp.ok {
            return Err(ImapProtoError::NotFound(format!(
                "IMAP SELECT '{mailbox}' failed: {}",
                resp.status_text
            )));
        }

        let mut selected = SelectedMailbox {
            name: mailbox.to_string(),
            ..SelectedMailbox::default()
        };
        for line in &resp.untagged {
            let text = line.joined_text();
            let trimmed = text.trim();
            if let Some(rest) = trimmed.strip_prefix("* ") {
                let parts: Vec<&str> = rest.split_whitespace().collect();
                if parts.len() >= 2 && parts[1].eq_ignore_ascii_case("EXISTS") {
                    if let Ok(n) = parts[0].parse::<u32>() {
                        selected.exists = n;
                    }
                }
                if let Some(val) = extract_bracket_u32(rest, "UIDVALIDITY") {
                    selected.uid_validity = val;
                }
                if let Some(val) = extract_bracket_u32(rest, "UIDNEXT") {
                    selected.uid_next = val;
                }
            }
        }
        Ok(selected)
    }

    /// Executes `UID SEARCH <criteria>` and returns sorted matching UIDs.
    pub async fn uid_search(
        &mut self,
        criteria: &str,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<Vec<u32>> {
        let cmd = format!("UID SEARCH {criteria}");
        let resp = self
            .run_command("UID SEARCH", &cmd, sink, purpose, &[])
            .await?;
        if !resp.ok {
            return Err(ImapProtoError::Protocol(format!(
                "IMAP UID SEARCH failed: {}",
                resp.status_text
            )));
        }
        let mut uids = Vec::new();
        for line in &resp.untagged {
            let text = line.joined_text();
            let trimmed = text.trim();
            if let Some(rest) = strip_prefix_ignore_ascii_case(trimmed, "* SEARCH") {
                for tok in rest.split_whitespace() {
                    if let Ok(uid) = tok.parse::<u32>() {
                        uids.push(uid);
                    }
                }
            }
        }
        uids.sort_unstable();
        uids.dedup();
        Ok(uids)
    }

    /// Executes Gmail's `UID SEARCH X-GM-RAW "<query>"` (strictly gated on `X-GM-EXT-1`).
    ///
    /// Returns `Ok(None)` when the server does not advertise `X-GM-EXT-1` or replies `NO`/`BAD`
    /// to the `X-GM-RAW` search, allowing callers to fall back cleanly to local classification.
    pub async fn uid_search_gmail_raw(
        &mut self,
        raw_query: &str,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<Option<Vec<u32>>> {
        if !self.is_gmail_ext() {
            return Ok(None);
        }
        let criteria = format!("X-GM-RAW {}", quote_imap_string(raw_query));
        match self.uid_search(&criteria, sink, purpose).await {
            Ok(uids) => Ok(Some(uids)),
            Err(ImapProtoError::Protocol(_)) => Ok(None),
            Err(err) => Err(err),
        }
    }

    /// Fetches full RFC 822 messages + metadata (`UID`, `FLAGS`, `INTERNALDATE`, and Gmail
    /// `X-GM-THRID`, `X-GM-MSGID`, `X-GM-LABELS` ONLY when `gmail_ext` is requested and
    /// `X-GM-EXT-1` was advertised by the server).
    pub async fn uid_fetch_messages(
        &mut self,
        uids: &[u32],
        gmail_ext: bool,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<Vec<FetchedImapMessage>> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let uid_set = format_uid_set(uids);
        let use_gmail_ext = gmail_ext && self.is_gmail_ext();
        let items = if use_gmail_ext {
            "(UID FLAGS INTERNALDATE X-GM-THRID X-GM-MSGID X-GM-LABELS BODY.PEEK[])"
        } else {
            "(UID FLAGS INTERNALDATE BODY.PEEK[])"
        };
        let cmd = format!("UID FETCH {uid_set} {items}");
        let resp = self
            .run_command("UID FETCH", &cmd, sink, purpose, &[])
            .await?;
        if !resp.ok {
            return Err(ImapProtoError::Protocol(format!(
                "IMAP UID FETCH failed: {}",
                resp.status_text
            )));
        }

        let mut out = Vec::new();
        for line in &resp.untagged {
            if let Some(msg) = parse_fetch_response(&line.chunks) {
                out.push(msg);
            }
        }
        Ok(out)
    }

    /// Fetches lightweight message identity metadata (`UID` + `X-GM-THRID` in Gmail mode,
    /// or `UID` + `Message-ID`/`In-Reply-To`/`References` headers in generic mode) without
    /// downloading full bodies. Used by one-time archive repair.
    pub async fn uid_fetch_inbox_identities(
        &mut self,
        uids: &[u32],
        gmail_ext: bool,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<Vec<FetchedImapMessage>> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let uid_set = format_uid_set(uids);
        let items = if gmail_ext {
            "(UID X-GM-THRID X-GM-MSGID)"
        } else {
            "(UID BODY.PEEK[HEADER.FIELDS (MESSAGE-ID IN-REPLY-TO REFERENCES)])"
        };
        let cmd = format!("UID FETCH {uid_set} {items}");
        let resp = self
            .run_command("UID FETCH", &cmd, sink, purpose, &[])
            .await?;
        if !resp.ok {
            return Err(ImapProtoError::Protocol(format!(
                "IMAP UID FETCH identities failed: {}",
                resp.status_text
            )));
        }

        let mut out = Vec::new();
        for line in &resp.untagged {
            if let Some(msg) = parse_fetch_response(&line.chunks) {
                out.push(msg);
            }
        }
        Ok(out)
    }

    /// Runs `UID STORE <uids> <action> (<items>)` (used for `±FLAGS.SILENT` and `±X-GM-LABELS`).
    pub async fn uid_store(
        &mut self,
        uids: &[u32],
        action: &str,
        items: &[String],
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<()> {
        if uids.is_empty() || items.is_empty() {
            return Ok(());
        }
        let uid_set = format_uid_set(uids);
        let list = items.join(" ");
        let cmd = format!("UID STORE {uid_set} {action} ({list})");
        let resp = self
            .run_command("UID STORE", &cmd, sink, purpose, &[])
            .await?;
        if !resp.ok {
            return Err(ImapProtoError::Protocol(format!(
                "IMAP UID STORE failed: {}",
                resp.status_text
            )));
        }
        Ok(())
    }

    /// Copies `uids` from the currently selected mailbox to `dest_mailbox` without removing
    /// the source copy (used e.g. for Gmail IMAP Unarchive from `[Gmail]/All Mail` to `INBOX`).
    pub async fn uid_copy(
        &mut self,
        uids: &[u32],
        dest_mailbox: &str,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<()> {
        if uids.is_empty() {
            return Ok(());
        }
        let uid_set = format_uid_set(uids);
        let quoted_dest = quote_imap_string(dest_mailbox);
        let copy_cmd = format!("UID COPY {uid_set} {quoted_dest}");
        let copy_resp = self
            .run_command("UID COPY", &copy_cmd, sink, purpose, &[])
            .await?;
        if !copy_resp.ok {
            return Err(ImapProtoError::Protocol(format!(
                "IMAP UID COPY to '{dest_mailbox}' failed: {}",
                copy_resp.status_text
            )));
        }
        Ok(())
    }

    /// Marks `uids` as `\Deleted` and expunges them from the currently selected mailbox.
    ///
    /// On Gmail IMAP when `[Gmail]/All Mail` is hidden from IMAP, deleting and expunging from
    /// `INBOX` removes the `\Inbox` label (archiving the message in Gmail).
    pub async fn uid_delete_and_expunge(
        &mut self,
        uids: &[u32],
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<()> {
        if uids.is_empty() {
            return Ok(());
        }
        let uid_set = format_uid_set(uids);
        self.uid_store(
            uids,
            "+FLAGS.SILENT",
            &["\\Deleted".to_string()],
            sink,
            purpose,
        )
        .await?;

        let expunge_cmd = if self.has_capability("UIDPLUS") {
            format!("UID EXPUNGE {uid_set}")
        } else {
            "EXPUNGE".to_string()
        };
        let expunge_resp = self
            .run_command("EXPUNGE", &expunge_cmd, sink, purpose, &[])
            .await?;
        if !expunge_resp.ok {
            return Err(ImapProtoError::Protocol(format!(
                "IMAP EXPUNGE failed: {}",
                expunge_resp.status_text
            )));
        }
        Ok(())
    }

    /// Moves `uids` from the currently selected mailbox to `dest_mailbox`.
    ///
    /// Uses RFC 6851 `UID MOVE` when supported, falling back to `UID COPY` + `+FLAGS.SILENT (\Deleted)` + `EXPUNGE`.
    pub async fn uid_move_or_copy_expunge(
        &mut self,
        uids: &[u32],
        dest_mailbox: &str,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<()> {
        if uids.is_empty() {
            return Ok(());
        }
        let uid_set = format_uid_set(uids);
        let quoted_dest = quote_imap_string(dest_mailbox);

        if self.supports_move() {
            let cmd = format!("UID MOVE {uid_set} {quoted_dest}");
            let resp = self
                .run_command("UID MOVE", &cmd, sink, purpose, &[])
                .await?;
            if resp.ok {
                return Ok(());
            }
        }

        // Standard RFC 3501 fallback: UID COPY -> +FLAGS.SILENT (\Deleted) -> EXPUNGE.
        self.uid_copy(uids, dest_mailbox, sink, purpose).await?;
        self.uid_delete_and_expunge(uids, sink, purpose).await
    }

    /// Appends a raw RFC 822 message into `mailbox` (used for Sent-folder dedup when SMTP
    /// does not auto-file outbound messages).
    pub async fn append(
        &mut self,
        mailbox: &str,
        flags: &[&str],
        raw_message: &[u8],
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> ProtoResult<()> {
        let started = Instant::now();
        let tag = self.alloc_tag();
        let flags_str = flags.join(" ");
        let header = format!(
            "{tag} APPEND {} ({flags_str}) {{{}}}\r\n",
            quote_imap_string(mailbox),
            raw_message.len()
        );
        let mut bytes_sent = header.len() as u64;
        let mut bytes_received = 0u64;

        write_all_timeout(self.reader.get_mut(), header.as_bytes(), self.timeout)
            .await
            .map_err(|e| ImapProtoError::Disconnected(format!("IMAP APPEND write failed: {e}")))?;

        // Wait for continuation `+ ` before sending literal bytes.
        let (cont, n) = read_line_timeout(&mut self.reader, self.timeout)
            .await
            .map_err(|e| ImapProtoError::Disconnected(format!("IMAP APPEND continuation failed: {e}")))?;
        bytes_received += n;
        if !cont.starts_with('+') {
            let msg = format!("IMAP APPEND rejected before literal: {}", cont.trim());
            record_command(
                sink,
                CommandLogRecord {
                    purpose,
                    protocol: "IMAP",
                    host: &self.host,
                    command: "APPEND",
                    status_code: Some(500),
                    bytes_sent,
                    bytes_received,
                    duration_ms: started.elapsed().as_millis() as u64,
                    error: Some(msg.clone()),
                },
            );
            return Err(ImapProtoError::Protocol(msg));
        }

        write_all_timeout(self.reader.get_mut(), raw_message, self.timeout)
            .await
            .map_err(|e| ImapProtoError::Disconnected(format!("IMAP APPEND body failed: {e}")))?;
        write_all_timeout(self.reader.get_mut(), b"\r\n", self.timeout)
            .await
            .map_err(|e| ImapProtoError::Disconnected(format!("IMAP APPEND CRLF failed: {e}")))?;
        bytes_sent += raw_message.len() as u64 + 2;

        let (ok, status_text) = loop {
            let (line, n) = read_line_timeout(&mut self.reader, self.timeout)
                .await
                .map_err(|e| ImapProtoError::Disconnected(format!("IMAP APPEND read failed: {e}")))?;
            bytes_received += n;
            if let Some(rest) = line.strip_prefix(&tag) {
                let rest = rest.trim();
                break (rest.to_ascii_uppercase().starts_with("OK"), rest.to_string());
            }
        };

        record_command(
            sink,
            CommandLogRecord {
                purpose,
                protocol: "IMAP",
                host: &self.host,
                command: "APPEND",
                status_code: Some(if ok { 200 } else { 500 }),
                bytes_sent,
                bytes_received,
                duration_ms: started.elapsed().as_millis() as u64,
                error: if ok { None } else { Some(status_text.clone()) },
            },
        );

        if !ok {
            return Err(ImapProtoError::Protocol(format!(
                "IMAP APPEND failed: {status_text}"
            )));
        }
        Ok(())
    }

    /// Enters RFC 2177 `IDLE` on the currently selected mailbox until the server pushes a change,
    /// closes the connection, `refresh_after` elapses, or `cancel` signals `true`.
    pub async fn idle_once(
        &mut self,
        refresh_after: Duration,
        cancel: &mut watch::Receiver<bool>,
        sink: &dyn NetworkLogSink,
    ) -> ProtoResult<IdleOutcome> {
        let started = Instant::now();
        let tag = self.alloc_tag();
        let cmd = format!("{tag} IDLE\r\n");
        let mut bytes_sent = cmd.len() as u64;
        let mut bytes_received = 0u64;

        write_all_timeout(self.reader.get_mut(), cmd.as_bytes(), self.timeout)
            .await
            .map_err(|e| ImapProtoError::Disconnected(format!("IMAP IDLE write failed: {e}")))?;

        // Wait for `+ idling` continuation.
        loop {
            let (line, n) = read_line_timeout(&mut self.reader, self.timeout)
                .await
                .map_err(|e| ImapProtoError::Disconnected(format!("IMAP IDLE start failed: {e}")))?;
            bytes_received += n;
            if line.starts_with('+') {
                break;
            }
            if line.starts_with(&tag) {
                let err = format!("IMAP IDLE rejected: {}", line.trim());
                record_command(
                    sink,
                    CommandLogRecord {
                        purpose: NetworkLogPurpose::MailSync,
                        protocol: "IMAP",
                        host: &self.host,
                        command: "IDLE",
                        status_code: Some(500),
                        bytes_sent,
                        bytes_received,
                        duration_ms: started.elapsed().as_millis() as u64,
                        error: Some(err.clone()),
                    },
                );
                return Err(ImapProtoError::Protocol(err));
            }
        }

        let sleep = tokio::time::sleep(refresh_after);
        tokio::pin!(sleep);

        let outcome = loop {
            let mut line_buf = String::new();
            tokio::select! {
                changed = cancel.changed() => {
                    if changed.is_err() || *cancel.borrow() {
                        break IdleOutcome::Cancelled;
                    }
                }
                () = &mut sleep => {
                    break IdleOutcome::Refresh;
                }
                read_res = self.reader.read_line(&mut line_buf) => {
                    match read_res {
                        Ok(0) => {
                            break IdleOutcome::Disconnected("server closed IDLE session".to_string());
                        }
                        Ok(n) => {
                            bytes_received += n as u64;
                            let upper = line_buf.trim().to_ascii_uppercase();
                            if upper.starts_with("* BYE") {
                                break IdleOutcome::Disconnected(format!("server ended IDLE session: {}", line_buf.trim()));
                            }
                            if upper.starts_with("* ")
                                && (upper.contains(" EXISTS")
                                    || upper.contains(" EXPUNGE")
                                    || upper.contains(" RECENT")
                                    || upper.contains(" FETCH"))
                            {
                                break IdleOutcome::MailboxChanged;
                            }
                        }
                        Err(e) => {
                            break IdleOutcome::Disconnected(format!("IDLE read error: {e}"));
                        }
                    }
                }
            }
        };

        if !matches!(outcome, IdleOutcome::Disconnected(_))
            && write_all_timeout(self.reader.get_mut(), b"DONE\r\n", self.timeout)
                .await
                .is_ok()
        {
            bytes_sent += 6;
            while let Ok((line, n)) = read_line_timeout(&mut self.reader, self.timeout).await {
                bytes_received += n;
                if line.starts_with(&tag) {
                    break;
                }
            }
        }

        let error = match &outcome {
            IdleOutcome::Disconnected(reason) => Some(reason.clone()),
            _ => None,
        };
        record_command(
            sink,
            CommandLogRecord {
                purpose: NetworkLogPurpose::MailSync,
                protocol: "IMAP",
                host: &self.host,
                command: "IDLE",
                status_code: Some(if error.is_some() { 500 } else { 200 }),
                bytes_sent,
                bytes_received,
                duration_ms: started.elapsed().as_millis() as u64,
                error,
            },
        );

        Ok(outcome)
    }

    /// Gracefully sends `LOGOUT`.
    pub async fn logout(&mut self, sink: &dyn NetworkLogSink, purpose: NetworkLogPurpose) {
        let _ = self
            .run_command("LOGOUT", "LOGOUT", sink, purpose, &[])
            .await;
    }

    fn alloc_tag(&mut self) -> String {
        let tag = format!("A{:04}", self.next_tag);
        self.next_tag = self.next_tag.wrapping_add(1);
        tag
    }

    fn parse_capabilities_from_line(&mut self, line: &str) {
        let upper = line.to_ascii_uppercase();
        if let Some(idx) = upper.find("CAPABILITY") {
            let tail = &upper[idx + "CAPABILITY".len()..];
            let section = tail.split(']').next().unwrap_or(tail);
            for tok in section.split_whitespace() {
                let clean = tok.trim_matches(|c| c == '[' || c == ']');
                if !clean.is_empty() {
                    self.capabilities.insert(clean.to_string());
                }
            }
        }
    }

    async fn run_command(
        &mut self,
        log_verb: &str,
        command_body: &str,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
        secrets_to_redact: &[&str],
    ) -> ProtoResult<CommandResponse> {
        let started = Instant::now();
        let tag = self.alloc_tag();
        let wire = format!("{tag} {command_body}\r\n");
        let bytes_sent = wire.len() as u64;

        if let Err(err) =
            write_all_timeout(self.reader.get_mut(), wire.as_bytes(), self.timeout).await
        {
            let mut msg = format!("IMAP {log_verb} write error: {err}");
            for secret in secrets_to_redact {
                msg = sanitize_secret_text(&msg, secret);
            }
            record_command(
                sink,
                CommandLogRecord {
                    purpose,
                    protocol: "IMAP",
                    host: &self.host,
                    command: log_verb,
                    status_code: None,
                    bytes_sent,
                    bytes_received: 0,
                    duration_ms: started.elapsed().as_millis() as u64,
                    error: Some(msg.clone()),
                },
            );
            if msg.contains("timed out") {
                return Err(ImapProtoError::Timeout(msg));
            }
            return Err(ImapProtoError::Disconnected(msg));
        }

        let mut untagged = Vec::new();
        let mut bytes_received = 0u64;

        loop {
            let (line, n) = match read_line_timeout(&mut self.reader, self.timeout).await {
                Ok(v) => v,
                Err(err) => {
                    let mut msg = format!("IMAP {log_verb} read error: {err}");
                    for secret in secrets_to_redact {
                        msg = sanitize_secret_text(&msg, secret);
                    }
                    record_command(
                        sink,
                        CommandLogRecord {
                            purpose,
                            protocol: "IMAP",
                            host: &self.host,
                            command: log_verb,
                            status_code: None,
                            bytes_sent,
                            bytes_received,
                            duration_ms: started.elapsed().as_millis() as u64,
                            error: Some(msg.clone()),
                        },
                    );
                    if msg.contains("timed out") {
                        return Err(ImapProtoError::Timeout(msg));
                    }
                    return Err(ImapProtoError::Disconnected(msg));
                }
            };
            bytes_received += n;

            if let Some(rest) = line.strip_prefix(&tag) {
                let rest = rest.trim();
                let upper = rest.to_ascii_uppercase();
                let ok = upper.starts_with("OK");
                let mut status_text = rest.to_string();
                for secret in secrets_to_redact {
                    status_text = sanitize_secret_text(&status_text, secret);
                }
                let status_code = if ok {
                    200
                } else if log_verb == "LOGIN" {
                    401
                } else {
                    500
                };
                record_command(
                    sink,
                    CommandLogRecord {
                        purpose,
                        protocol: "IMAP",
                        host: &self.host,
                        command: log_verb,
                        status_code: Some(status_code),
                        bytes_sent,
                        bytes_received,
                        duration_ms: started.elapsed().as_millis() as u64,
                        error: if ok { None } else { Some(status_text.clone()) },
                    },
                );
                return Ok(CommandResponse {
                    ok,
                    status_text,
                    untagged,
                });
            }

            // Untagged response: handle any trailing `{N}` literal payload(s).
            let mut chunks = Vec::new();
            let mut cur_line = line;
            loop {
                if let Some((prefix, lit_len)) = split_trailing_literal(&cur_line) {
                    if lit_len > MAX_IMAP_LITERAL_BYTES {
                        return Err(ImapProtoError::Protocol(format!(
                            "IMAP literal size {lit_len} exceeds safety limit"
                        )));
                    }
                    if !prefix.is_empty() {
                        chunks.push(ImapChunk::Text(prefix.to_string()));
                    }
                    let mut lit_buf = vec![0u8; lit_len];
                    read_exact_timeout(&mut self.reader, &mut lit_buf, self.timeout)
                        .await
                        .map_err(|e| {
                            ImapProtoError::Disconnected(format!(
                                "IMAP literal read error ({lit_len} bytes): {e}"
                            ))
                        })?;
                    bytes_received += lit_len as u64;
                    chunks.push(ImapChunk::Literal(lit_buf));

                    let (next_line, n2) = read_line_timeout(&mut self.reader, self.timeout)
                        .await
                        .map_err(|e| {
                            ImapProtoError::Disconnected(format!(
                                "IMAP post-literal read error: {e}"
                            ))
                        })?;
                    bytes_received += n2;
                    cur_line = next_line;
                } else {
                    chunks.push(ImapChunk::Text(cur_line));
                    break;
                }
            }
            untagged.push(UntaggedLine { chunks });
        }
    }
}

/// Quotes an IMAP string using RFC 3501 quoted-string escaping.
pub fn quote_imap_string(value: &str) -> String {
    let clean = value.replace(['\r', '\n'], "");
    let escaped = clean.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

/// Formats a sorted slice of UIDs into a compact IMAP UID sequence set (e.g. `1:3,7,10:12`).
pub fn format_uid_set(uids: &[u32]) -> String {
    let mut sorted = uids.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    if sorted.is_empty() {
        return String::new();
    }
    let mut ranges = Vec::new();
    let mut start = sorted[0];
    let mut prev = sorted[0];
    for &u in &sorted[1..] {
        if u == prev + 1 {
            prev = u;
        } else {
            if start == prev {
                ranges.push(start.to_string());
            } else {
                ranges.push(format!("{start}:{prev}"));
            }
            start = u;
            prev = u;
        }
    }
    if start == prev {
        ranges.push(start.to_string());
    } else {
        ranges.push(format!("{start}:{prev}"));
    }
    ranges.join(",")
}

fn split_trailing_literal(line: &str) -> Option<(&str, usize)> {
    let trimmed = line.trim_end_matches(['\r', '\n']);
    if !trimmed.ends_with('}') {
        return None;
    }
    let open = trimmed.rfind('{')?;
    let inside = &trimmed[open + 1..trimmed.len() - 1];
    let digits = inside.strip_suffix('+').unwrap_or(inside);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let len = digits.parse::<usize>().ok()?;
    Some((&trimmed[..open], len))
}

fn extract_bracket_u32(line: &str, keyword: &str) -> Option<u32> {
    let upper = line.to_ascii_uppercase();
    let needle = format!("[{} ", keyword.to_ascii_uppercase());
    let start = upper.find(&needle)? + needle.len();
    let rest = &line[start..];
    let token = rest
        .split(|c: char| c == ']' || c.is_ascii_whitespace())
        .next()?;
    token.parse::<u32>().ok()
}

fn strip_prefix_ignore_ascii_case<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    if s.len() >= prefix.len() && s[..prefix.len()].eq_ignore_ascii_case(prefix) {
        Some(&s[prefix.len()..])
    } else {
        None
    }
}

#[derive(Debug, Clone)]
enum ImapToken {
    LParen,
    RParen,
    Word(String),
    Literal(Vec<u8>),
}

fn tokenize_chunks(chunks: &[ImapChunk]) -> Vec<ImapToken> {
    let mut tokens = Vec::new();
    for chunk in chunks {
        match chunk {
            ImapChunk::Literal(bytes) => tokens.push(ImapToken::Literal(bytes.clone())),
            ImapChunk::Text(text) => tokenize_text(text, &mut tokens),
        }
    }
    tokens
}

fn tokenize_text(text: &str, out: &mut Vec<ImapToken>) {
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if ch == '(' {
            out.push(ImapToken::LParen);
            i += 1;
            continue;
        }
        if ch == ')' {
            out.push(ImapToken::RParen);
            i += 1;
            continue;
        }
        if ch == '"' {
            i += 1;
            let mut s = String::new();
            while i < chars.len() {
                if chars[i] == '\\'
                    && i + 1 < chars.len()
                    && matches!(chars[i + 1], '\\' | '"')
                {
                    s.push(chars[i + 1]);
                    i += 2;
                } else if chars[i] == '"' {
                    i += 1;
                    break;
                } else {
                    s.push(chars[i]);
                    i += 1;
                }
            }
            out.push(ImapToken::Word(s));
            continue;
        }
        let mut s = String::new();
        while i < chars.len()
            && !chars[i].is_ascii_whitespace()
            && chars[i] != '('
            && chars[i] != ')'
        {
            s.push(chars[i]);
            i += 1;
        }
        out.push(ImapToken::Word(s));
    }
}

fn parse_list_response(chunks: &[ImapChunk]) -> Option<ImapMailbox> {
    let tokens = tokenize_chunks(chunks);
    // Expected: `*` `LIST` `(` attrs... `)` delim name
    if tokens.len() < 6 {
        return None;
    }
    match (&tokens[0], &tokens[1]) {
        (ImapToken::Word(star), ImapToken::Word(cmd))
            if star == "*" && cmd.eq_ignore_ascii_case("LIST") => {}
        _ => return None,
    }
    let mut idx = 2;
    let mut attributes = Vec::new();
    if matches!(tokens.get(idx), Some(ImapToken::LParen)) {
        idx += 1;
        while idx < tokens.len() {
            match &tokens[idx] {
                ImapToken::RParen => {
                    idx += 1;
                    break;
                }
                ImapToken::Word(w) => {
                    attributes.push(w.clone());
                    idx += 1;
                }
                _ => idx += 1,
            }
        }
    }
    let delimiter = match tokens.get(idx) {
        Some(ImapToken::Word(w)) if w.eq_ignore_ascii_case("NIL") => {
            idx += 1;
            None
        }
        Some(ImapToken::Word(w)) => {
            idx += 1;
            Some(w.clone())
        }
        _ => return None,
    };
    let name = match tokens.get(idx) {
        Some(ImapToken::Word(w)) => w.clone(),
        Some(ImapToken::Literal(bytes)) => String::from_utf8_lossy(bytes).into_owned(),
        _ => return None,
    };
    Some(ImapMailbox {
        name,
        attributes,
        delimiter,
    })
}

fn parse_fetch_response(chunks: &[ImapChunk]) -> Option<FetchedImapMessage> {
    let tokens = tokenize_chunks(chunks);
    // Expected: `*` `<seq>` `FETCH` `(` key val ... `)`
    if tokens.len() < 5 {
        return None;
    }
    match (&tokens[0], &tokens[2], &tokens[3]) {
        (ImapToken::Word(star), ImapToken::Word(cmd), ImapToken::LParen)
            if star == "*" && cmd.eq_ignore_ascii_case("FETCH") => {}
        _ => return None,
    }

    let mut uid = None;
    let mut flags = Vec::new();
    let mut internal_date = None;
    let mut x_gm_thrid = None;
    let mut x_gm_msgid = None;
    let mut x_gm_labels = None;
    let mut raw_rfc822 = None;

    let mut idx = 4;
    while idx < tokens.len() {
        match &tokens[idx] {
            ImapToken::RParen => break,
            ImapToken::Word(key) => {
                let upper = key.to_ascii_uppercase();
                idx += 1;
                match upper.as_str() {
                    "UID" => {
                        if let Some(ImapToken::Word(v)) = tokens.get(idx) {
                            uid = v.parse::<u32>().ok();
                            idx += 1;
                        }
                    }
                    "FLAGS" => {
                        let (items, next_idx) = parse_word_list(&tokens, idx);
                        flags = items;
                        idx = next_idx;
                    }
                    "INTERNALDATE" => {
                        if let Some(ImapToken::Word(v)) = tokens.get(idx) {
                            internal_date = Some(v.clone());
                            idx += 1;
                        }
                    }
                    "X-GM-THRID" => {
                        if let Some(ImapToken::Word(v)) = tokens.get(idx) {
                            x_gm_thrid = v.parse::<u64>().ok();
                            idx += 1;
                        }
                    }
                    "X-GM-MSGID" => {
                        if let Some(ImapToken::Word(v)) = tokens.get(idx) {
                            x_gm_msgid = v.parse::<u64>().ok();
                            idx += 1;
                        }
                    }
                    "X-GM-LABELS" => {
                        let (items, next_idx) = parse_word_list(&tokens, idx);
                        x_gm_labels = Some(items);
                        idx = next_idx;
                    }
                    k if k.starts_with("BODY[") || k == "RFC822" => {
                        match tokens.get(idx) {
                            Some(ImapToken::Literal(bytes)) => {
                                raw_rfc822 = Some(bytes.clone());
                                idx += 1;
                            }
                            Some(ImapToken::Word(s)) => {
                                if !s.eq_ignore_ascii_case("NIL") {
                                    raw_rfc822 = Some(s.as_bytes().to_vec());
                                }
                                idx += 1;
                            }
                            _ => {}
                        }
                    }
                    _ => {
                        idx = skip_imap_value(&tokens, idx);
                    }
                }
            }
            _ => idx += 1,
        }
    }

    Some(FetchedImapMessage {
        uid: uid?,
        flags,
        internal_date,
        x_gm_thrid,
        x_gm_msgid,
        x_gm_labels,
        raw_rfc822: raw_rfc822.unwrap_or_default(),
    })
}

fn parse_word_list(tokens: &[ImapToken], start: usize) -> (Vec<String>, usize) {
    if !matches!(tokens.get(start), Some(ImapToken::LParen)) {
        return (Vec::new(), start);
    }
    let mut items = Vec::new();
    let mut idx = start + 1;
    let mut depth = 1usize;
    while idx < tokens.len() && depth > 0 {
        match &tokens[idx] {
            ImapToken::LParen => depth += 1,
            ImapToken::RParen => depth -= 1,
            ImapToken::Word(w) if depth == 1 => items.push(w.clone()),
            ImapToken::Literal(b) if depth == 1 => {
                items.push(String::from_utf8_lossy(b).into_owned());
            }
            _ => {}
        }
        idx += 1;
    }
    (items, idx)
}

fn skip_imap_value(tokens: &[ImapToken], start: usize) -> usize {
    match tokens.get(start) {
        Some(ImapToken::LParen) => {
            let mut idx = start + 1;
            let mut depth = 1usize;
            while idx < tokens.len() && depth > 0 {
                match tokens[idx] {
                    ImapToken::LParen => depth += 1,
                    ImapToken::RParen => depth -= 1,
                    _ => {}
                }
                idx += 1;
            }
            idx
        }
        Some(_) => start + 1,
        None => start,
    }
}

async fn read_line_timeout<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    timeout: Duration,
) -> std::result::Result<(String, u64), String> {
    let mut line = String::new();
    let n = tokio::time::timeout(timeout, reader.read_line(&mut line))
        .await
        .map_err(|_| "timed out waiting for IMAP response".to_string())?
        .map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("connection closed by IMAP server".to_string());
    }
    Ok((line, n as u64))
}

async fn read_exact_timeout<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    buf: &mut [u8],
    timeout: Duration,
) -> std::result::Result<(), String> {
    tokio::time::timeout(timeout, reader.read_exact(buf))
        .await
        .map_err(|_| "timed out reading IMAP literal".to_string())?
        .map_err(|e| e.to_string())?;
    Ok(())
}

async fn write_all_timeout<W: AsyncWrite + Unpin>(
    writer: &mut W,
    data: &[u8],
    timeout: Duration,
) -> std::result::Result<(), String> {
    tokio::time::timeout(timeout, async {
        writer.write_all(data).await?;
        writer.flush().await
    })
    .await
    .map_err(|_| "timed out writing IMAP command".to_string())?
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_compact_uid_sets() {
        assert_eq!(format_uid_set(&[1, 2, 3, 7, 10, 11, 12]), "1:3,7,10:12");
        assert_eq!(format_uid_set(&[42]), "42");
    }

    #[test]
    fn parses_gmail_fetch_response_with_literal() {
        let chunks = vec![
            ImapChunk::Text(
                "* 1 FETCH (UID 55 FLAGS (\\Seen \\Flagged) INTERNALDATE \"15-Dec-2026 10:00:00 +0000\" X-GM-THRID 1785010837835343350 X-GM-MSGID 1785010837835343351 X-GM-LABELS (\"\\Inbox\" \"\\Important\" \"Work\") BODY[] "
                    .to_string(),
            ),
            ImapChunk::Literal(b"Subject: Test\r\n\r\nHello".to_vec()),
            ImapChunk::Text(")\r\n".to_string()),
        ];
        let parsed = parse_fetch_response(&chunks).expect("fetch response should parse");
        assert_eq!(parsed.uid, 55);
        assert_eq!(parsed.flags, vec!["\\Seen", "\\Flagged"]);
        assert_eq!(parsed.x_gm_thrid, Some(1_785_010_837_835_343_350));
        assert_eq!(parsed.x_gm_msgid, Some(1_785_010_837_835_343_351));
        assert_eq!(
            parsed.x_gm_labels.as_deref(),
            Some(&["\\Inbox".to_string(), "\\Important".to_string(), "Work".to_string()][..])
        );
        assert_eq!(parsed.raw_rfc822, b"Subject: Test\r\n\r\nHello");
    }
}
