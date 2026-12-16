//! Async SMTP client over mandatory `rustls` TLS (port 465) or `STARTTLS` (port 587).
//!
//! Plaintext authentication and plaintext mail submission are strictly forbidden.
//! Connection testing authenticates and immediately sends `QUIT` without issuing `MAIL FROM`,
//! `RCPT TO`, or `DATA` (AC 5).

use std::time::{Duration, Instant};

use base64::Engine as _;
use hearth_core::{ImapTlsMode, NetworkLogPurpose};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;

use crate::network::{record_command, CommandLogRecord, NetworkLogSink};
use crate::presets::sanitize_secret_text;
use crate::tls::{connect_implicit_tls, connect_tcp, upgrade_to_tls, TlsClientConfig};

/// Dot-stuffed SMTP DATA payload size above which the DATA timeout is extended to at least 120s.
pub const SMTP_LARGE_DATA_TIMEOUT_THRESHOLD_BYTES: usize = 1024 * 1024;
/// Minimum SMTP DATA write/reply timeout for payloads exceeding [`SMTP_LARGE_DATA_TIMEOUT_THRESHOLD_BYTES`].
pub const SMTP_LARGE_DATA_TIMEOUT: Duration = Duration::from_secs(120);

pub(crate) fn smtp_data_timeout(base_timeout: Duration, stuffed_len: usize) -> Duration {
    if stuffed_len > SMTP_LARGE_DATA_TIMEOUT_THRESHOLD_BYTES {
        base_timeout.max(SMTP_LARGE_DATA_TIMEOUT)
    } else {
        base_timeout
    }
}

/// Structured SMTP errors separating connect vs auth vs submission failures.
#[derive(Debug, Clone)]
pub enum SmtpProtoError {
    Connect(String),
    AuthFailed(String),
    Submission(String),
}

impl std::fmt::Display for SmtpProtoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Connect(m) | Self::AuthFailed(m) | Self::Submission(m) => f.write_str(m),
        }
    }
}

impl SmtpProtoError {
    pub fn is_auth_failure(&self) -> bool {
        matches!(self, Self::AuthFailed(_))
    }

    pub fn into_hearth_error(self) -> hearth_core::HearthError {
        match self {
            Self::AuthFailed(message) => hearth_core::HearthError::AuthRequired {
                provider: "imap".to_string(),
                message,
            },
            Self::Connect(message) | Self::Submission(message) => {
                hearth_core::HearthError::Provider {
                    provider: "imap".to_string(),
                    message,
                }
            }
        }
    }
}

pub type SmtpResult<T> = std::result::Result<T, SmtpProtoError>;

struct SmtpReply {
    code: u16,
    lines: Vec<String>,
    bytes_received: u64,
}

impl SmtpReply {
    fn summary(&self) -> String {
        self.lines.join(" / ")
    }
}

/// Authenticated TLS-only SMTP session.
pub struct SmtpSession {
    reader: BufReader<TlsStream<TcpStream>>,
    host: String,
    timeout: Duration,
    auth_mechanisms: Vec<String>,
}

impl SmtpSession {
    /// Connects to `host:port` enforcing TLS (implicit TLS or mandatory `STARTTLS`) and completes `EHLO`.
    pub async fn connect(
        host: &str,
        port: u16,
        tls_mode: ImapTlsMode,
        tls_config: &TlsClientConfig,
        timeout: Duration,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> SmtpResult<Self> {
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
                                protocol: "SMTP",
                                host,
                                command: "CONNECT",
                                status_code: None,
                                bytes_sent: 0,
                                bytes_received: 0,
                                duration_ms: started.elapsed().as_millis() as u64,
                                error: Some(msg.clone()),
                            },
                        );
                        SmtpProtoError::Connect(msg)
                    })?;
                let mut reader = BufReader::new(stream);
                let greeting = read_smtp_reply(&mut reader, timeout)
                    .await
                    .map_err(|e| SmtpProtoError::Connect(format!("SMTP greeting failed: {e}")))?;
                if greeting.code != 220 {
                    return Err(SmtpProtoError::Connect(format!(
                        "unexpected SMTP greeting {}: {}",
                        greeting.code,
                        greeting.summary()
                    )));
                }
                record_command(
                    sink,
                    CommandLogRecord {
                        purpose,
                        protocol: "SMTP",
                        host,
                        command: "CONNECT",
                        status_code: Some(greeting.code),
                        bytes_sent: 0,
                        bytes_received: greeting.bytes_received,
                        duration_ms: started.elapsed().as_millis() as u64,
                        error: None,
                    },
                );
                let mut session = Self {
                    reader,
                    host: host.to_string(),
                    timeout,
                    auth_mechanisms: Vec::new(),
                };
                session.ehlo(sink, purpose).await?;
                return Ok(session);
            }
            ImapTlsMode::StartTls => {
                let tcp = connect_tcp(host, port, timeout).await.map_err(|e| {
                    let msg = e.to_string();
                    record_command(
                        sink,
                        CommandLogRecord {
                            purpose,
                            protocol: "SMTP",
                            host,
                            command: "CONNECT",
                            status_code: None,
                            bytes_sent: 0,
                            bytes_received: 0,
                            duration_ms: started.elapsed().as_millis() as u64,
                            error: Some(msg.clone()),
                        },
                    );
                    SmtpProtoError::Connect(msg)
                })?;

                let mut plain_reader = BufReader::new(tcp);
                let greeting = read_smtp_reply(&mut plain_reader, timeout)
                    .await
                    .map_err(|e| SmtpProtoError::Connect(format!("SMTP greeting failed: {e}")))?;
                if greeting.code != 220 {
                    return Err(SmtpProtoError::Connect(format!(
                        "unexpected SMTP greeting before STARTTLS: {}",
                        greeting.summary()
                    )));
                }

                // EHLO before STARTTLS.
                let ehlo_cmd = "EHLO hearth.local\r\n";
                write_all_timeout(plain_reader.get_mut(), ehlo_cmd.as_bytes(), timeout)
                    .await
                    .map_err(|e| SmtpProtoError::Connect(format!("SMTP EHLO failed: {e}")))?;
                let ehlo_reply = read_smtp_reply(&mut plain_reader, timeout)
                    .await
                    .map_err(|e| SmtpProtoError::Connect(format!("SMTP EHLO reply failed: {e}")))?;
                if ehlo_reply.code != 250 {
                    return Err(SmtpProtoError::Connect(format!(
                        "SMTP EHLO rejected: {}",
                        ehlo_reply.summary()
                    )));
                }
                let advertises_starttls = ehlo_reply
                    .lines
                    .iter()
                    .any(|l| l.to_ascii_uppercase().contains("STARTTLS"));
                if !advertises_starttls {
                    let msg = format!(
                        "SMTP server {host}:{port} does not support mandatory STARTTLS; plaintext fallback is disabled"
                    );
                    record_command(
                        sink,
                        CommandLogRecord {
                            purpose,
                            protocol: "SMTP",
                            host,
                            command: "STARTTLS",
                            status_code: Some(500),
                            bytes_sent: ehlo_cmd.len() as u64,
                            bytes_received: greeting.bytes_received + ehlo_reply.bytes_received,
                            duration_ms: started.elapsed().as_millis() as u64,
                            error: Some(msg.clone()),
                        },
                    );
                    return Err(SmtpProtoError::Connect(msg));
                }

                let starttls_cmd = "STARTTLS\r\n";
                write_all_timeout(plain_reader.get_mut(), starttls_cmd.as_bytes(), timeout)
                    .await
                    .map_err(|e| SmtpProtoError::Connect(format!("SMTP STARTTLS write failed: {e}")))?;
                let st_reply = read_smtp_reply(&mut plain_reader, timeout)
                    .await
                    .map_err(|e| SmtpProtoError::Connect(format!("SMTP STARTTLS failed: {e}")))?;
                if st_reply.code != 220 {
                    let msg = format!(
                        "SMTP server {host}:{port} refused STARTTLS ({}): {}",
                        st_reply.code,
                        st_reply.summary()
                    );
                    record_command(
                        sink,
                        CommandLogRecord {
                            purpose,
                            protocol: "SMTP",
                            host,
                            command: "STARTTLS",
                            status_code: Some(st_reply.code),
                            bytes_sent: (ehlo_cmd.len() + starttls_cmd.len()) as u64,
                            bytes_received: greeting.bytes_received
                                + ehlo_reply.bytes_received
                                + st_reply.bytes_received,
                            duration_ms: started.elapsed().as_millis() as u64,
                            error: Some(msg.clone()),
                        },
                    );
                    return Err(SmtpProtoError::Connect(msg));
                }

                let tcp = plain_reader.into_inner();
                let upgraded = upgrade_to_tls(tcp, host, tls_config, timeout)
                    .await
                    .map_err(|e| SmtpProtoError::Connect(e.to_string()))?;

                record_command(
                    sink,
                    CommandLogRecord {
                        purpose,
                        protocol: "SMTP",
                        host,
                        command: "STARTTLS",
                        status_code: Some(220),
                        bytes_sent: (ehlo_cmd.len() + starttls_cmd.len()) as u64,
                        bytes_received: greeting.bytes_received
                            + ehlo_reply.bytes_received
                            + st_reply.bytes_received,
                        duration_ms: started.elapsed().as_millis() as u64,
                        error: None,
                    },
                );
                upgraded
            }
        };

        let mut session = Self {
            reader: BufReader::new(tls_stream),
            host: host.to_string(),
            timeout,
            auth_mechanisms: Vec::new(),
        };
        session.ehlo(sink, purpose).await?;
        Ok(session)
    }

    async fn ehlo(
        &mut self,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> SmtpResult<()> {
        let reply = self
            .run_command("EHLO", "EHLO hearth.local", sink, purpose, &[])
            .await
            .map_err(SmtpProtoError::Connect)?;
        if reply.code != 250 {
            return Err(SmtpProtoError::Connect(format!(
                "SMTP EHLO failed ({}): {}",
                reply.code,
                reply.summary()
            )));
        }
        self.auth_mechanisms.clear();
        for line in &reply.lines {
            let upper = line.to_ascii_uppercase();
            if let Some(rest) = upper
                .strip_prefix("AUTH ")
                .or_else(|| upper.strip_prefix("AUTH="))
            {
                for mech in rest.split_whitespace() {
                    self.auth_mechanisms.push(mech.to_string());
                }
            }
        }
        Ok(())
    }

    /// Authenticates using `AUTH PLAIN` (or `AUTH LOGIN` fallback), sanitizing all error text.
    pub async fn authenticate(
        &mut self,
        username: &str,
        password: &str,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> SmtpResult<()> {
        let prefer_login = !self.auth_mechanisms.is_empty()
            && !self.auth_mechanisms.iter().any(|m| m == "PLAIN")
            && self.auth_mechanisms.iter().any(|m| m == "LOGIN");

        if prefer_login {
            self.auth_login(username, password, sink, purpose).await
        } else {
            self.auth_plain(username, password, sink, purpose).await
        }
    }

    async fn auth_plain(
        &mut self,
        username: &str,
        password: &str,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> SmtpResult<()> {
        let mut raw = Vec::with_capacity(username.len() + password.len() + 2);
        raw.push(0);
        raw.extend_from_slice(username.as_bytes());
        raw.push(0);
        raw.extend_from_slice(password.as_bytes());
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw);
        let cmd = format!("AUTH PLAIN {encoded}");
        let reply = self
            .run_command("AUTH", &cmd, sink, purpose, &[password, &encoded])
            .await
            .map_err(SmtpProtoError::AuthFailed)?;

        if reply.code == 235 {
            return Ok(());
        }
        let clean = sanitize_secret_text(&sanitize_secret_text(&reply.summary(), password), &encoded);
        Err(SmtpProtoError::AuthFailed(format!(
            "SMTP authentication failed ({}): {}",
            reply.code,
            clean.trim()
        )))
    }

    async fn auth_login(
        &mut self,
        username: &str,
        password: &str,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
    ) -> SmtpResult<()> {
        let started = Instant::now();
        let mut bytes_sent = 0u64;
        let mut bytes_received = 0u64;

        let step1 = self
            .send_raw_and_read("AUTH LOGIN\r\n")
            .await
            .map_err(|e| SmtpProtoError::AuthFailed(sanitize_secret_text(&e, password)))?;
        bytes_sent += 12;
        bytes_received += step1.bytes_received;
        if step1.code != 334 {
            return Err(SmtpProtoError::AuthFailed(format!(
                "SMTP AUTH LOGIN rejected ({}): {}",
                step1.code,
                sanitize_secret_text(&step1.summary(), password)
            )));
        }

        let user_b64 = format!(
            "{}\r\n",
            base64::engine::general_purpose::STANDARD.encode(username.as_bytes())
        );
        let step2 = self
            .send_raw_and_read(&user_b64)
            .await
            .map_err(|e| SmtpProtoError::AuthFailed(sanitize_secret_text(&e, password)))?;
        bytes_sent += user_b64.len() as u64;
        bytes_received += step2.bytes_received;
        if step2.code != 334 {
            return Err(SmtpProtoError::AuthFailed(format!(
                "SMTP AUTH LOGIN username rejected ({})",
                step2.code
            )));
        }

        let pass_b64_raw = base64::engine::general_purpose::STANDARD.encode(password.as_bytes());
        let pass_b64 = format!("{pass_b64_raw}\r\n");
        let step3 = self.send_raw_and_read(&pass_b64).await.map_err(|e| {
            let clean = sanitize_secret_text(&sanitize_secret_text(&e, password), &pass_b64_raw);
            SmtpProtoError::AuthFailed(clean)
        })?;
        bytes_sent += pass_b64.len() as u64;
        bytes_received += step3.bytes_received;

        let ok = step3.code == 235;
        let err_text = if ok {
            None
        } else {
            let clean =
                sanitize_secret_text(&sanitize_secret_text(&step3.summary(), password), &pass_b64_raw);
            Some(clean)
        };
        record_command(
            sink,
            CommandLogRecord {
                purpose,
                protocol: "SMTP",
                host: &self.host,
                command: "AUTH",
                status_code: Some(step3.code),
                bytes_sent,
                bytes_received,
                duration_ms: started.elapsed().as_millis() as u64,
                error: err_text.clone(),
            },
        );
        if ok {
            Ok(())
        } else {
            Err(SmtpProtoError::AuthFailed(format!(
                "SMTP authentication failed ({}): {}",
                step3.code,
                err_text.unwrap_or_default()
            )))
        }
    }

    /// Submits an RFC 2822 message over an authenticated TLS SMTP session.
    pub async fn send_mail(
        &mut self,
        from: &str,
        recipients: &[String],
        raw_rfc822: &[u8],
        sink: &dyn NetworkLogSink,
    ) -> SmtpResult<()> {
        if recipients.is_empty() {
            return Err(SmtpProtoError::Submission(
                "SMTP submission requires at least one recipient".to_string(),
            ));
        }

        let mail_cmd = format!("MAIL FROM:<{}>", sanitize_smtp_addr(from));
        let mail_reply = self
            .run_command("MAIL FROM", &mail_cmd, sink, NetworkLogPurpose::MailSend, &[])
            .await
            .map_err(SmtpProtoError::Submission)?;
        if mail_reply.code != 250 {
            return Err(SmtpProtoError::Submission(format!(
                "SMTP MAIL FROM rejected ({}): {}",
                mail_reply.code,
                mail_reply.summary()
            )));
        }

        for rcpt in recipients {
            let rcpt_cmd = format!("RCPT TO:<{}>", sanitize_smtp_addr(rcpt));
            let rcpt_reply = self
                .run_command("RCPT TO", &rcpt_cmd, sink, NetworkLogPurpose::MailSend, &[])
                .await
                .map_err(SmtpProtoError::Submission)?;
            if rcpt_reply.code != 250 && rcpt_reply.code != 251 {
                return Err(SmtpProtoError::Submission(format!(
                    "SMTP RCPT TO rejected ({}): {}",
                    rcpt_reply.code,
                    rcpt_reply.summary()
                )));
            }
        }

        let started = Instant::now();
        let data_start = self
            .send_raw_and_read("DATA\r\n")
            .await
            .map_err(SmtpProtoError::Submission)?;
        if data_start.code != 354 {
            let msg = format!(
                "SMTP DATA rejected ({}): {}",
                data_start.code,
                data_start.summary()
            );
            record_command(
                sink,
                CommandLogRecord {
                    purpose: NetworkLogPurpose::MailSend,
                    protocol: "SMTP",
                    host: &self.host,
                    command: "DATA",
                    status_code: Some(data_start.code),
                    bytes_sent: 6,
                    bytes_received: data_start.bytes_received,
                    duration_ms: started.elapsed().as_millis() as u64,
                    error: Some(msg.clone()),
                },
            );
            return Err(SmtpProtoError::Submission(msg));
        }

        let stuffed = dot_stuff_rfc822(raw_rfc822);
        let data_timeout = smtp_data_timeout(self.timeout, stuffed.len());
        write_all_timeout(self.reader.get_mut(), &stuffed, data_timeout)
            .await
            .map_err(SmtpProtoError::Submission)?;

        let data_done = read_smtp_reply(&mut self.reader, data_timeout)
            .await
            .map_err(SmtpProtoError::Submission)?;

        let ok = data_done.code == 250;
        let err = if ok {
            None
        } else {
            Some(format!(
                "SMTP DATA failed ({}): {}",
                data_done.code,
                data_done.summary()
            ))
        };
        record_command(
            sink,
            CommandLogRecord {
                purpose: NetworkLogPurpose::MailSend,
                protocol: "SMTP",
                host: &self.host,
                command: "DATA",
                status_code: Some(data_done.code),
                bytes_sent: 6 + stuffed.len() as u64,
                bytes_received: data_start.bytes_received + data_done.bytes_received,
                duration_ms: started.elapsed().as_millis() as u64,
                error: err.clone(),
            },
        );

        if !ok {
            return Err(SmtpProtoError::Submission(err.unwrap_or_default()));
        }
        Ok(())
    }

    /// Gracefully sends `QUIT`.
    pub async fn quit(&mut self, sink: &dyn NetworkLogSink, purpose: NetworkLogPurpose) {
        let _ = self.run_command("QUIT", "QUIT", sink, purpose, &[]).await;
    }

    async fn send_raw_and_read(&mut self, raw: &str) -> std::result::Result<SmtpReply, String> {
        write_all_timeout(self.reader.get_mut(), raw.as_bytes(), self.timeout).await?;
        read_smtp_reply(&mut self.reader, self.timeout).await
    }

    async fn run_command(
        &mut self,
        log_verb: &str,
        cmd: &str,
        sink: &dyn NetworkLogSink,
        purpose: NetworkLogPurpose,
        secrets_to_redact: &[&str],
    ) -> std::result::Result<SmtpReply, String> {
        let started = Instant::now();
        let wire = format!("{cmd}\r\n");
        let bytes_sent = wire.len() as u64;

        let res = self.send_raw_and_read(&wire).await;
        match res {
            Ok(mut reply) => {
                for line in &mut reply.lines {
                    for secret in secrets_to_redact {
                        *line = sanitize_secret_text(line, secret);
                    }
                }
                let is_ok = (200..400).contains(&reply.code);
                record_command(
                    sink,
                    CommandLogRecord {
                        purpose,
                        protocol: "SMTP",
                        host: &self.host,
                        command: log_verb,
                        status_code: Some(reply.code),
                        bytes_sent,
                        bytes_received: reply.bytes_received,
                        duration_ms: started.elapsed().as_millis() as u64,
                        error: if is_ok { None } else { Some(reply.summary()) },
                    },
                );
                Ok(reply)
            }
            Err(mut err) => {
                for secret in secrets_to_redact {
                    err = sanitize_secret_text(&err, secret);
                }
                record_command(
                    sink,
                    CommandLogRecord {
                        purpose,
                        protocol: "SMTP",
                        host: &self.host,
                        command: log_verb,
                        status_code: None,
                        bytes_sent,
                        bytes_received: 0,
                        duration_ms: started.elapsed().as_millis() as u64,
                        error: Some(err.clone()),
                    },
                );
                Err(err)
            }
        }
    }
}

fn sanitize_smtp_addr(addr: &str) -> String {
    addr.trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .replace(['\r', '\n'], "")
}

/// Applies RFC 5321 §4.5.2 dot-stuffing and terminates the message with `\r\n.\r\n`.
pub(crate) fn dot_stuff_rfc822(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len() + 16);
    let mut at_line_start = true;
    for &b in raw {
        if at_line_start && b == b'.' {
            out.push(b'.');
        }
        out.push(b);
        at_line_start = b == b'\n';
    }
    if !out.ends_with(b"\r\n") {
        if out.ends_with(b"\n") {
            out.pop();
        }
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b".\r\n");
    out
}

async fn read_smtp_reply<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    timeout: Duration,
) -> std::result::Result<SmtpReply, String> {
    let mut lines = Vec::new();
    let mut bytes_received = 0u64;
    let mut final_code = 0u16;

    loop {
        let mut line = String::new();
        let n = tokio::time::timeout(timeout, reader.read_line(&mut line))
            .await
            .map_err(|_| "timed out waiting for SMTP reply".to_string())?
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("connection closed by SMTP server".to_string());
        }
        bytes_received += n as u64;
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.len() >= 3 {
            if let Ok(code) = trimmed[..3].parse::<u16>() {
                final_code = code;
            }
            let body = if trimmed.len() > 4 {
                trimmed[4..].to_string()
            } else {
                String::new()
            };
            lines.push(body);
            // Multi-line SMTP replies have `-` at index 3; final line has space or end-of-line.
            if trimmed.as_bytes().get(3) != Some(&b'-') {
                break;
            }
        } else {
            lines.push(trimmed.to_string());
            break;
        }
    }

    Ok(SmtpReply {
        code: final_code,
        lines,
        bytes_received,
    })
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
    .map_err(|_| "timed out writing SMTP command".to_string())?
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dot_stuffs_leading_periods_and_appends_terminator() {
        let input = b"Subject: Hi\r\n\r\n.Leading dot\r\nNormal line\r\n";
        let stuffed = dot_stuff_rfc822(input);
        assert_eq!(
            stuffed,
            b"Subject: Hi\r\n\r\n..Leading dot\r\nNormal line\r\n.\r\n"
        );
    }

    #[test]
    fn extends_smtp_data_timeout_to_120s_for_payloads_over_1mb() {
        let base = Duration::from_secs(30);
        assert_eq!(smtp_data_timeout(base, 512 * 1024), base);
        assert_eq!(smtp_data_timeout(base, 1024 * 1024), base);
        assert_eq!(
            smtp_data_timeout(base, 1024 * 1024 + 1),
            Duration::from_secs(120)
        );
        // Never shrinks an already-larger base timeout.
        assert_eq!(
            smtp_data_timeout(Duration::from_secs(180), 2 * 1024 * 1024),
            Duration::from_secs(180)
        );
    }
}
