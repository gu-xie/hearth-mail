//! Local loopback TLS (`tokio-rustls`) fake IMAP + fake SMTP server for integration tests.
//!
//! Uses a synthetic, test-only self-signed ECDSA P-256 certificate valid 2020-2099 for
//! `127.0.0.1` / `localhost`, so every test exercises real TLS 1.3 encryption and verification
//! with zero external network traffic and zero real mail content.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use hearth_core::ImapTlsMode;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::{RootCertStore, ServerConfig};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use tokio_rustls::TlsAcceptor;

use crate::tls::TlsClientConfig;

// Synthetic test-only CA + localhost/127.0.0.1 leaf certificate (valid 2020-01-01 .. 2099-12-31).
const TEST_CA_DER_B64: &str = "MIIBWDCB/6ADAgECAhR4c1dazvCkvE28xIXrYa7hYz3HVTAKBggqhkjOPQQDAjAZMRcwFQYDVQQDDA5IZWFydGggVGVzdCBDQTAgFw0yMDAxMDEwMDAwMDBaGA8yMDk5MTIzMTIzNTk1OVowGTEXMBUGA1UEAwwOSGVhcnRoIFRlc3QgQ0EwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAT2jD59ziiqQrY4pzBTVDSFhcV3r4rI1xKy/QRfD+YX6dDcy/DgS4npqINQex5lmsbhFRkwFig9M0U7HdkttShboyMwITAPBgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIBBjAKBggqhkjOPQQDAgNIADBFAiBx0g7g4gLoWJjif67FFSNPZ5Mr1K00DgZi2IZjPeLk2gIhANbMjepudz+wNLxwUbBAwUIJczUWqQci/7Dn8WYdG/PZ";
const TEST_LEAF_DER_B64: &str = "MIIBcDCCARagAwIBAgICEAAwCgYIKoZIzj0EAwIwGTEXMBUGA1UEAwwOSGVhcnRoIFRlc3QgQ0EwIBcNMjAwMTAxMDAwMDAwWhgPMjA5OTEyMzEyMzU5NTlaMBQxEjAQBgNVBAMMCWxvY2FsaG9zdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABJmOW/I2xy4+TRexMhZGmBgnKFdPV7RzzpMsxDuhicJ94TP1SL8a84ONYOks/RJ7Roed8OhdJQe4pyP1Zc3brAajUTBPMAwGA1UdEwEB/wQCMAAwDgYDVR0PAQH/BAQDAgWgMBMGA1UdJQQMMAoGCCsGAQUFBwMBMBoGA1UdEQQTMBGCCWxvY2FsaG9zdIcEfwAAATAKBggqhkjOPQQDAgNIADBFAiA/k/tJPCjhlkje7vCrK2kNQ99U5Y0WCexh+RNqtwqCygIhAL+/von2XO5Us+7T29q2SbY+5Sb1wPFEoryAJzgRNoEC";
const TEST_LEAF_KEY_PK8_DER_B64: &str = "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg00u01UQM7Qa+8rJdz1SfcjObgC0UyR/8cUMgJJfvHVGhRANCAASZjlvyNscuPk0XsTIWRpgYJyhXT1e0c86TLMQ7oYnCfeEz9Ui/GvODjWDpLP0Se0aHnfDoXSUHuKcj9WXN26wG";

pub fn test_tls_configs() -> (TlsClientConfig, TlsAcceptor) {
    let ca_der = base64::engine::general_purpose::STANDARD
        .decode(TEST_CA_DER_B64)
        .expect("valid test CA cert base64");
    let leaf_der = base64::engine::general_purpose::STANDARD
        .decode(TEST_LEAF_DER_B64)
        .expect("valid test leaf cert base64");
    let key_der = base64::engine::general_purpose::STANDARD
        .decode(TEST_LEAF_KEY_PK8_DER_B64)
        .expect("valid test key base64");

    let mut roots = RootCertStore::empty();
    roots
        .add(CertificateDer::from(ca_der))
        .expect("test CA cert must load");
    let client = TlsClientConfig::from_root_store(roots);

    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let server_cfg = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("valid TLS versions")
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(leaf_der)],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key_der)),
        )
        .expect("valid server cert/key");

    (client, TlsAcceptor::from(Arc::new(server_cfg)))
}

#[derive(Debug, Clone)]
pub struct FakeMessage {
    pub uid: u32,
    pub flags: HashSet<String>,
    pub internal_date: String,
    pub x_gm_thrid: Option<u64>,
    pub x_gm_msgid: Option<u64>,
    pub x_gm_labels: HashSet<String>,
    /// Optional Gmail category returned ONLY via `UID SEARCH X-GM-RAW "category:<name>"`
    /// (e.g. `"primary"`, `"social"`, `"promotions"`, `"updates"`, `"forums"`).
    pub gmail_raw_category: Option<String>,
    pub raw_rfc822: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct FakeFolder {
    pub name: String,
    pub attributes: Vec<String>,
    pub uid_validity: u32,
    pub next_uid: u32,
    pub messages: BTreeMap<u32, FakeMessage>,
}

impl FakeFolder {
    pub fn new(name: &str, attrs: &[&str], uid_validity: u32) -> Self {
        Self {
            name: name.to_string(),
            attributes: attrs.iter().map(|s| (*s).to_string()).collect(),
            uid_validity,
            next_uid: 1,
            messages: BTreeMap::new(),
        }
    }

    pub fn push_message(&mut self, mut msg: FakeMessage) -> u32 {
        let uid = self.next_uid;
        self.next_uid += 1;
        msg.uid = uid;
        self.messages.insert(uid, msg);
        uid
    }
}

#[derive(Debug, Clone)]
pub struct FakeServerOptions {
    pub gmail_mode: bool,
    pub reject_x_gm_raw_with_no: bool,
    pub supports_move: bool,
    pub supports_idle: bool,
    pub imap_tls_mode: ImapTlsMode,
    pub smtp_tls_mode: ImapTlsMode,
    pub refuse_starttls: bool,
    pub smtp_auto_saves_sent: bool,
    pub username: String,
    pub password: String,
}

impl FakeServerOptions {
    pub fn gmail(username: &str, password: &str) -> Self {
        Self {
            gmail_mode: true,
            reject_x_gm_raw_with_no: false,
            supports_move: true,
            supports_idle: true,
            imap_tls_mode: ImapTlsMode::Tls,
            smtp_tls_mode: ImapTlsMode::Tls,
            refuse_starttls: false,
            smtp_auto_saves_sent: true,
            username: username.to_string(),
            password: password.to_string(),
        }
    }

    pub fn generic(username: &str, password: &str) -> Self {
        Self {
            gmail_mode: false,
            reject_x_gm_raw_with_no: false,
            supports_move: true,
            supports_idle: true,
            imap_tls_mode: ImapTlsMode::Tls,
            smtp_tls_mode: ImapTlsMode::StartTls,
            refuse_starttls: false,
            smtp_auto_saves_sent: false,
            username: username.to_string(),
            password: password.to_string(),
        }
    }
}

pub struct FakeMailState {
    pub opts: Mutex<FakeServerOptions>,
    pub folders: Mutex<HashMap<String, FakeFolder>>,
    pub imap_commands: Mutex<Vec<String>>,
    pub imap_login_attempts: AtomicUsize,
    pub smtp_login_attempts: AtomicUsize,
    pub smtp_mail_from_count: AtomicUsize,
    pub smtp_sent_messages: Mutex<Vec<Vec<u8>>>,
    pub append_count: AtomicUsize,
    pub idle_sessions_started: AtomicUsize,
    pub drop_first_idle: AtomicBool,
    pub idle_notify: Notify,
}

impl FakeMailState {
    pub fn new(opts: FakeServerOptions) -> Arc<Self> {
        let mut folders = HashMap::new();
        if opts.gmail_mode {
            folders.insert("INBOX".into(), FakeFolder::new("INBOX", &["\\HasNoChildren"], 101));
            folders.insert(
                "[Gmail]/All Mail".into(),
                FakeFolder::new("[Gmail]/All Mail", &["\\All", "\\HasNoChildren"], 102),
            );
            folders.insert(
                "[Gmail]/Sent Mail".into(),
                FakeFolder::new("[Gmail]/Sent Mail", &["\\Sent", "\\HasNoChildren"], 103),
            );
            folders.insert(
                "[Gmail]/Trash".into(),
                FakeFolder::new("[Gmail]/Trash", &["\\Trash", "\\HasNoChildren"], 104),
            );
            folders.insert(
                "[Gmail]/Spam".into(),
                FakeFolder::new("[Gmail]/Spam", &["\\Junk", "\\HasNoChildren"], 105),
            );
            folders.insert(
                "[Gmail]/Drafts".into(),
                FakeFolder::new("[Gmail]/Drafts", &["\\Drafts", "\\HasNoChildren"], 106),
            );
        } else {
            folders.insert("INBOX".into(), FakeFolder::new("INBOX", &["\\HasNoChildren"], 201));
            folders.insert(
                "Archive".into(),
                FakeFolder::new("Archive", &["\\Archive", "\\HasNoChildren"], 202),
            );
            folders.insert(
                "Sent".into(),
                FakeFolder::new("Sent", &["\\Sent", "\\HasNoChildren"], 203),
            );
            folders.insert(
                "Trash".into(),
                FakeFolder::new("Trash", &["\\Trash", "\\HasNoChildren"], 204),
            );
            folders.insert(
                "Junk".into(),
                FakeFolder::new("Junk", &["\\Junk", "\\HasNoChildren"], 205),
            );
            folders.insert(
                "Drafts".into(),
                FakeFolder::new("Drafts", &["\\Drafts", "\\HasNoChildren"], 206),
            );
        }

        Arc::new(Self {
            opts: Mutex::new(opts),
            folders: Mutex::new(folders),
            imap_commands: Mutex::new(Vec::new()),
            imap_login_attempts: AtomicUsize::new(0),
            smtp_login_attempts: AtomicUsize::new(0),
            smtp_mail_from_count: AtomicUsize::new(0),
            smtp_sent_messages: Mutex::new(Vec::new()),
            append_count: AtomicUsize::new(0),
            idle_sessions_started: AtomicUsize::new(0),
            drop_first_idle: AtomicBool::new(false),
            idle_notify: Notify::new(),
        })
    }

    pub fn add_gmail_message(
        &self,
        thrid: u64,
        msgid: u64,
        labels: &[&str],
        flags: &[&str],
        raw_rfc822: &[u8],
    ) {
        self.add_gmail_message_with_raw_category(thrid, msgid, labels, flags, None, raw_rfc822);
    }

    pub fn add_gmail_message_with_raw_category(
        &self,
        thrid: u64,
        msgid: u64,
        labels: &[&str],
        flags: &[&str],
        raw_category: Option<&str>,
        raw_rfc822: &[u8],
    ) {
        let mut folders = self.folders.lock().unwrap();
        let label_set: HashSet<String> = labels.iter().map(|s| (*s).to_string()).collect();
        let flag_set: HashSet<String> = flags.iter().map(|s| (*s).to_string()).collect();
        let msg = FakeMessage {
            uid: 0,
            flags: flag_set,
            internal_date: "15-Dec-2026 10:00:00 +0000".to_string(),
            x_gm_thrid: Some(thrid),
            x_gm_msgid: Some(msgid),
            x_gm_labels: label_set.clone(),
            gmail_raw_category: raw_category.map(ToString::to_string),
            raw_rfc822: raw_rfc822.to_vec(),
        };

        // Mirror Gmail's virtual folder views:
        // All Mail gets non-Trash, non-Spam messages; INBOX gets \Inbox; Spam gets \Spam; Trash gets \Trash; Sent gets \Sent.
        let is_trash = label_set.contains("\\Trash");
        let is_spam = label_set.contains("\\Spam");
        if !is_trash && !is_spam {
            if let Some(f) = folders.get_mut("[Gmail]/All Mail") {
                f.push_message(msg.clone());
            }
        }
        if label_set.contains("\\Inbox") {
            if let Some(f) = folders.get_mut("INBOX") {
                f.push_message(msg.clone());
            }
        }
        if is_spam {
            if let Some(f) = folders.get_mut("[Gmail]/Spam") {
                f.push_message(msg.clone());
            }
        }
        if is_trash {
            if let Some(f) = folders.get_mut("[Gmail]/Trash") {
                f.push_message(msg.clone());
            }
        }
        if label_set.contains("\\Sent") {
            if let Some(f) = folders.get_mut("[Gmail]/Sent Mail") {
                f.push_message(msg);
            }
        }
    }

    pub fn add_generic_message(&self, folder: &str, flags: &[&str], raw_rfc822: &[u8]) -> u32 {
        self.add_generic_message_with_internal_date(
            folder,
            flags,
            "15-Dec-2026 10:00:00 +0000",
            raw_rfc822,
        )
    }

    pub fn add_generic_message_with_internal_date(
        &self,
        folder: &str,
        flags: &[&str],
        internal_date: &str,
        raw_rfc822: &[u8],
    ) -> u32 {
        let mut folders = self.folders.lock().unwrap();
        let f = folders
            .get_mut(folder)
            .unwrap_or_else(|| panic!("unknown fake folder '{folder}'"));
        f.push_message(FakeMessage {
            uid: 0,
            flags: flags.iter().map(|s| (*s).to_string()).collect(),
            internal_date: internal_date.to_string(),
            x_gm_thrid: None,
            x_gm_msgid: None,
            x_gm_labels: HashSet::new(),
            gmail_raw_category: None,
            raw_rfc822: raw_rfc822.to_vec(),
        })
    }

    pub fn add_gmail_message_with_internal_date(
        &self,
        thrid: u64,
        msgid: u64,
        labels: &[&str],
        flags: &[&str],
        internal_date: &str,
        raw_rfc822: &[u8],
    ) {
        let mut folders = self.folders.lock().unwrap();
        let label_set: HashSet<String> = labels.iter().map(|s| (*s).to_string()).collect();
        let flag_set: HashSet<String> = flags.iter().map(|s| (*s).to_string()).collect();
        let msg = FakeMessage {
            uid: 0,
            flags: flag_set,
            internal_date: internal_date.to_string(),
            x_gm_thrid: Some(thrid),
            x_gm_msgid: Some(msgid),
            x_gm_labels: label_set.clone(),
            gmail_raw_category: None,
            raw_rfc822: raw_rfc822.to_vec(),
        };

        let is_trash = label_set.contains("\\Trash");
        let is_spam = label_set.contains("\\Spam");
        if !is_trash && !is_spam {
            if let Some(f) = folders.get_mut("[Gmail]/All Mail") {
                f.push_message(msg.clone());
            }
        }
        if label_set.contains("\\Inbox") {
            if let Some(f) = folders.get_mut("INBOX") {
                f.push_message(msg.clone());
            }
        }
        if is_spam {
            if let Some(f) = folders.get_mut("[Gmail]/Spam") {
                f.push_message(msg.clone());
            }
        }
        if is_trash {
            if let Some(f) = folders.get_mut("[Gmail]/Trash") {
                f.push_message(msg.clone());
            }
        }
        if label_set.contains("\\Sent") {
            if let Some(f) = folders.get_mut("[Gmail]/Sent Mail") {
                f.push_message(msg);
            }
        }
    }

    pub fn recorded_imap_commands(&self) -> Vec<String> {
        self.imap_commands.lock().unwrap().clone()
    }

    pub fn set_password(&self, new_password: &str) {
        self.opts.lock().unwrap().password = new_password.to_string();
    }

    pub fn folder_messages(&self, folder: &str) -> Vec<FakeMessage> {
        self.folders
            .lock()
            .unwrap()
            .get(folder)
            .map(|f| f.messages.values().cloned().collect())
            .unwrap_or_default()
    }
}

pub struct FakeMailServerHandle {
    pub imap_port: u16,
    pub smtp_port: u16,
    pub tls_client: TlsClientConfig,
    pub state: Arc<FakeMailState>,
}

pub async fn spawn_fake_mail_server(opts: FakeServerOptions) -> FakeMailServerHandle {
    let (tls_client, acceptor) = test_tls_configs();
    let state = FakeMailState::new(opts);

    let imap_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let imap_port = imap_listener.local_addr().unwrap().port();
    let smtp_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let smtp_port = smtp_listener.local_addr().unwrap().port();

    let imap_state = state.clone();
    let imap_acceptor = acceptor.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = imap_listener.accept().await {
            let st = imap_state.clone();
            let acc = imap_acceptor.clone();
            tokio::spawn(async move {
                let tls_mode = st.opts.lock().unwrap().imap_tls_mode;
                match tls_mode {
                    ImapTlsMode::Tls => {
                        if let Ok(tls) = acc.accept(stream).await {
                            let _ = handle_imap_conn(tls, st, false).await;
                        }
                    }
                    ImapTlsMode::StartTls => {
                        let _ = handle_imap_starttls(stream, acc, st).await;
                    }
                }
            });
        }
    });

    let smtp_state = state.clone();
    let smtp_acceptor = acceptor;
    tokio::spawn(async move {
        while let Ok((stream, _)) = smtp_listener.accept().await {
            let st = smtp_state.clone();
            let acc = smtp_acceptor.clone();
            tokio::spawn(async move {
                let tls_mode = st.opts.lock().unwrap().smtp_tls_mode;
                match tls_mode {
                    ImapTlsMode::Tls => {
                        if let Ok(tls) = acc.accept(stream).await {
                            let _ = handle_smtp_conn(tls, st).await;
                        }
                    }
                    ImapTlsMode::StartTls => {
                        let _ = handle_smtp_starttls(stream, acc, st).await;
                    }
                }
            });
        }
    });

    FakeMailServerHandle {
        imap_port,
        smtp_port,
        tls_client,
        state,
    }
}

async fn handle_imap_starttls(
    stream: tokio::net::TcpStream,
    acceptor: TlsAcceptor,
    state: Arc<FakeMailState>,
) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream);
    reader
        .get_mut()
        .write_all(b"* OK [CAPABILITY IMAP4rev1 STARTTLS] Fake IMAP ready\r\n")
        .await?;
    reader.get_mut().flush().await?;

    let mut line = String::new();
    let n = reader.read_line(&mut line).await?;
    if n == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() >= 2 && parts[1].eq_ignore_ascii_case("STARTTLS") {
        let refuse = state.opts.lock().unwrap().refuse_starttls;
        if refuse {
            reader
                .get_mut()
                .write_all(format!("{} NO STARTTLS disabled\r\n", parts[0]).as_bytes())
                .await?;
            reader.get_mut().flush().await?;
            return Ok(());
        }
        reader
            .get_mut()
            .write_all(format!("{} OK Begin TLS negotiation\r\n", parts[0]).as_bytes())
            .await?;
        reader.get_mut().flush().await?;
        let tcp = reader.into_inner();
        if let Ok(tls) = acceptor.accept(tcp).await {
            let _ = handle_imap_conn(tls, state, true).await;
        }
    }
    Ok(())
}

async fn handle_imap_conn<S: AsyncRead + AsyncWrite + Unpin>(
    stream: S,
    state: Arc<FakeMailState>,
    skip_greeting: bool,
) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream);
    if !skip_greeting {
        reader
            .get_mut()
            .write_all(b"* OK Fake TLS IMAP server ready\r\n")
            .await?;
        reader.get_mut().flush().await?;
    }

    let mut authed = false;
    let mut selected_folder: Option<String> = None;

    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            continue;
        }
        let Some((tag, rest)) = trimmed.split_once(' ') else {
            continue;
        };
        let rest = rest.trim();
        let upper = rest.to_ascii_uppercase();
        if !upper.starts_with("LOGIN ") {
            state.imap_commands.lock().unwrap().push(rest.to_string());
        }

        if upper == "CAPABILITY" {
            let cap = build_capabilities(&state);
            let resp = format!("* CAPABILITY {cap}\r\n{tag} OK CAPABILITY completed\r\n");
            reader.get_mut().write_all(resp.as_bytes()).await?;
            reader.get_mut().flush().await?;
        } else if upper.starts_with("LOGIN ") {
            state.imap_login_attempts.fetch_add(1, Ordering::SeqCst);
            let args = parse_imap_args(&rest[6..]);
            let (expected_user, expected_pass) = {
                let o = state.opts.lock().unwrap();
                (o.username.clone(), o.password.clone())
            };
            if args.len() >= 2 && args[0] == expected_user && args[1] == expected_pass {
                authed = true;
                let cap = build_capabilities(&state);
                let resp = format!("{tag} OK [CAPABILITY {cap}] Logged in\r\n");
                reader.get_mut().write_all(resp.as_bytes()).await?;
            } else {
                // Intentionally echo part of a bogus error (never real password, or even test sanitization!)
                let resp = format!("{tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n");
                reader.get_mut().write_all(resp.as_bytes()).await?;
            }
            reader.get_mut().flush().await?;
        } else if upper == "LOGOUT" {
            let resp = format!("* BYE Fake IMAP logging out\r\n{tag} OK LOGOUT completed\r\n");
            reader.get_mut().write_all(resp.as_bytes()).await?;
            reader.get_mut().flush().await?;
            break;
        } else if !authed {
            let resp = format!("{tag} NO Authenticate first\r\n");
            reader.get_mut().write_all(resp.as_bytes()).await?;
            reader.get_mut().flush().await?;
        } else if upper.starts_with("LIST ") {
            let mut out = String::new();
            {
                let folders = state.folders.lock().unwrap();
                let mut names: Vec<&String> = folders.keys().collect();
                names.sort();
                for name in names {
                    let f = &folders[name];
                    let attrs = f.attributes.join(" ");
                    out.push_str(&format!("* LIST ({attrs}) \"/\" \"{}\"\r\n", f.name));
                }
            }
            out.push_str(&format!("{tag} OK LIST completed\r\n"));
            reader.get_mut().write_all(out.as_bytes()).await?;
            reader.get_mut().flush().await?;
        } else if upper.starts_with("SELECT ") {
            let args = parse_imap_args(&rest[7..]);
            let folder_name = args.first().cloned().unwrap_or_default();
            let resp = {
                let folders = state.folders.lock().unwrap();
                if let Some(f) = folders.get(&folder_name) {
                    selected_folder = Some(f.name.clone());
                    format!(
                        "* {} EXISTS\r\n* OK [UIDVALIDITY {}] UIDs valid\r\n* OK [UIDNEXT {}] Next UID\r\n{tag} OK [READ-WRITE] SELECT completed\r\n",
                        f.messages.len(),
                        f.uid_validity,
                        f.next_uid
                    )
                } else {
                    format!("{tag} NO Mailbox '{folder_name}' does not exist\r\n")
                }
            };
            reader.get_mut().write_all(resp.as_bytes()).await?;
            reader.get_mut().flush().await?;
        } else if upper.starts_with("UID SEARCH ") {
            let criteria = rest[11..].trim();
            let resp = match run_fake_search(&state, selected_folder.as_deref(), criteria) {
                Ok(uids) => {
                    let joined = uids
                        .iter()
                        .map(u32::to_string)
                        .collect::<Vec<_>>()
                        .join(" ");
                    if joined.is_empty() {
                        format!("* SEARCH\r\n{tag} OK UID SEARCH completed\r\n")
                    } else {
                        format!("* SEARCH {joined}\r\n{tag} OK UID SEARCH completed\r\n")
                    }
                }
                Err(reason) => format!("{tag} NO {reason}\r\n"),
            };
            reader.get_mut().write_all(resp.as_bytes()).await?;
            reader.get_mut().flush().await?;
        } else if upper.starts_with("UID FETCH ") {
            let tail = rest[10..].trim();
            let (uid_set_str, items_str) = tail.split_once(' ').unwrap_or((tail, ""));
            let want_uids = expand_uid_set(uid_set_str);
            let items_upper = items_str.to_ascii_uppercase();
            let want_gm = items_upper.contains("X-GM-");
            let want_body = items_upper.contains("BODY") || items_upper.contains("RFC822");
            let msgs: Vec<FakeMessage> = {
                let folders = state.folders.lock().unwrap();
                selected_folder
                    .as_deref()
                    .and_then(|f| folders.get(f))
                    .map(|f| {
                        f.messages
                            .values()
                            .filter(|m| want_uids.contains(&m.uid))
                            .cloned()
                            .collect()
                    })
                    .unwrap_or_default()
            };
            for (i, msg) in msgs.iter().enumerate() {
                let mut flags: Vec<&str> = msg.flags.iter().map(String::as_str).collect();
                flags.sort_unstable();
                let mut header = format!(
                    "* {} FETCH (UID {} FLAGS ({}) INTERNALDATE \"{}\"",
                    i + 1,
                    msg.uid,
                    flags.join(" "),
                    msg.internal_date
                );
                if want_gm {
                    if let Some(thrid) = msg.x_gm_thrid {
                        header.push_str(&format!(" X-GM-THRID {thrid}"));
                    }
                    if let Some(msgid) = msg.x_gm_msgid {
                        header.push_str(&format!(" X-GM-MSGID {msgid}"));
                    }
                    let mut lbls: Vec<String> = msg
                        .x_gm_labels
                        .iter()
                        .map(|l| {
                            if l.starts_with('\\') {
                                l.clone()
                            } else {
                                format!("\"{l}\"")
                            }
                        })
                        .collect();
                    lbls.sort();
                    header.push_str(&format!(" X-GM-LABELS ({})", lbls.join(" ")));
                }
                if want_body {
                    header.push_str(&format!(" BODY[] {{{}}}\r\n", msg.raw_rfc822.len()));
                    reader.get_mut().write_all(header.as_bytes()).await?;
                    reader.get_mut().write_all(&msg.raw_rfc822).await?;
                    reader.get_mut().write_all(b")\r\n").await?;
                } else {
                    header.push_str(")\r\n");
                    reader.get_mut().write_all(header.as_bytes()).await?;
                }
            }
            reader
                .get_mut()
                .write_all(format!("{tag} OK UID FETCH completed\r\n").as_bytes())
                .await?;
            reader.get_mut().flush().await?;
        } else if upper.starts_with("UID STORE ") {
            run_fake_store(&state, selected_folder.as_deref(), rest[10..].trim());
            reader
                .get_mut()
                .write_all(format!("{tag} OK UID STORE completed\r\n").as_bytes())
                .await?;
            reader.get_mut().flush().await?;
        } else if upper.starts_with("UID MOVE ") {
            let tail = rest[9..].trim();
            let (uid_set_str, dest_raw) = tail.split_once(' ').unwrap_or((tail, ""));
            let dest = parse_imap_args(dest_raw).first().cloned().unwrap_or_default();
            let ok = run_fake_move(&state, selected_folder.as_deref(), uid_set_str, &dest, true);
            let resp = if ok {
                format!("{tag} OK UID MOVE completed\r\n")
            } else {
                format!("{tag} NO UID MOVE failed\r\n")
            };
            reader.get_mut().write_all(resp.as_bytes()).await?;
            reader.get_mut().flush().await?;
        } else if upper.starts_with("UID COPY ") {
            let tail = rest[9..].trim();
            let (uid_set_str, dest_raw) = tail.split_once(' ').unwrap_or((tail, ""));
            let dest = parse_imap_args(dest_raw).first().cloned().unwrap_or_default();
            let ok = run_fake_move(&state, selected_folder.as_deref(), uid_set_str, &dest, false);
            let resp = if ok {
                format!("{tag} OK UID COPY completed\r\n")
            } else {
                format!("{tag} NO UID COPY failed\r\n")
            };
            reader.get_mut().write_all(resp.as_bytes()).await?;
            reader.get_mut().flush().await?;
        } else if upper == "EXPUNGE" || upper.starts_with("UID EXPUNGE ") {
            run_fake_expunge(&state, selected_folder.as_deref());
            reader
                .get_mut()
                .write_all(format!("{tag} OK EXPUNGE completed\r\n").as_bytes())
                .await?;
            reader.get_mut().flush().await?;
        } else if upper.starts_with("APPEND ") {
            // Format: APPEND "Sent" (\Seen) {123}
            let args = parse_imap_args(&rest[7..]);
            let folder_name = args.first().cloned().unwrap_or_else(|| "Sent".to_string());
            let lit_len = extract_literal_len(rest).unwrap_or(0);
            reader.get_mut().write_all(b"+ Ready for literal\r\n").await?;
            reader.get_mut().flush().await?;
            let mut buf = vec![0u8; lit_len];
            reader.read_exact(&mut buf).await?;
            let mut trailing = String::new();
            let _ = reader.read_line(&mut trailing).await?;
            state.append_count.fetch_add(1, Ordering::SeqCst);
            {
                let mut folders = state.folders.lock().unwrap();
                if let Some(f) = folders.get_mut(&folder_name) {
                    f.push_message(FakeMessage {
                        uid: 0,
                        flags: HashSet::from(["\\Seen".to_string()]),
                        internal_date: "15-Dec-2026 10:05:00 +0000".to_string(),
                        x_gm_thrid: None,
                        x_gm_msgid: None,
                        x_gm_labels: HashSet::new(),
                        gmail_raw_category: None,
                        raw_rfc822: buf,
                    });
                }
            }
            reader
                .get_mut()
                .write_all(format!("{tag} OK APPEND completed\r\n").as_bytes())
                .await?;
            reader.get_mut().flush().await?;
        } else if upper == "IDLE" {
            let idle_num = state.idle_sessions_started.fetch_add(1, Ordering::SeqCst) + 1;
            reader.get_mut().write_all(b"+ idling\r\n").await?;
            reader.get_mut().flush().await?;

            if idle_num == 1 && state.drop_first_idle.load(Ordering::SeqCst) {
                reader
                    .get_mut()
                    .write_all(b"* BYE Server closing IDLE session\r\n")
                    .await?;
                reader.get_mut().flush().await?;
                break;
            }

            let mut done_line = String::new();
            tokio::select! {
                () = state.idle_notify.notified() => {
                    reader.get_mut().write_all(b"* 99 EXISTS\r\n").await?;
                    reader.get_mut().flush().await?;
                    let _ = reader.read_line(&mut done_line).await;
                    reader.get_mut().write_all(format!("{tag} OK IDLE terminated\r\n").as_bytes()).await?;
                    reader.get_mut().flush().await?;
                }
                res = reader.read_line(&mut done_line) => {
                    if res.unwrap_or(0) == 0 {
                        break;
                    }
                    reader.get_mut().write_all(format!("{tag} OK IDLE terminated\r\n").as_bytes()).await?;
                    reader.get_mut().flush().await?;
                }
            }
        } else {
            reader
                .get_mut()
                .write_all(format!("{tag} BAD Unsupported command\r\n").as_bytes())
                .await?;
            reader.get_mut().flush().await?;
        }
    }
    Ok(())
}

fn build_capabilities(state: &FakeMailState) -> String {
    let o = state.opts.lock().unwrap();
    let mut caps = vec!["IMAP4rev1", "UIDPLUS"];
    if o.supports_idle {
        caps.push("IDLE");
    }
    if o.supports_move {
        caps.push("MOVE");
    }
    if o.gmail_mode {
        caps.push("X-GM-EXT-1");
    }
    caps.join(" ")
}

fn run_fake_search(
    state: &FakeMailState,
    folder: Option<&str>,
    criteria: &str,
) -> std::result::Result<Vec<u32>, &'static str> {
    let Some(folder_name) = folder else {
        return Ok(Vec::new());
    };
    let upper = criteria.to_ascii_uppercase();
    if upper.starts_with("X-GM-RAW ") {
        let (gmail_mode, reject_raw) = {
            let o = state.opts.lock().unwrap();
            (o.gmail_mode, o.reject_x_gm_raw_with_no)
        };
        if !gmail_mode || reject_raw {
            return Err("X-GM-RAW not supported");
        }
        let args = parse_imap_args(&criteria[9..]);
        let query = args
            .first()
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let wanted_cat = query.strip_prefix("category:").map(str::trim);
        let folders = state.folders.lock().unwrap();
        let Some(f) = folders.get(folder_name) else {
            return Ok(Vec::new());
        };
        let Some(cat) = wanted_cat else {
            return Ok(Vec::new());
        };
        return Ok(f
            .messages
            .values()
            .filter(|m| {
                m.gmail_raw_category
                    .as_deref()
                    .is_some_and(|c| c.eq_ignore_ascii_case(cat))
            })
            .map(|m| m.uid)
            .collect());
    }
    let folders = state.folders.lock().unwrap();
    let Some(f) = folders.get(folder_name) else {
        return Ok(Vec::new());
    };
    if upper == "ALL" {
        return Ok(f.messages.keys().copied().collect());
    }
    if let Some(rest) = upper.strip_prefix("SINCE ") {
        let date_token = rest.trim().trim_matches('"');
        let Some(since_date) = parse_imap_date_token(date_token) else {
            return Err("invalid SINCE date");
        };
        return Ok(f
            .messages
            .values()
            .filter(|m| {
                m.internal_date
                    .split_whitespace()
                    .next()
                    .and_then(parse_imap_date_token)
                    .is_some_and(|msg_date| msg_date >= since_date)
            })
            .map(|m| m.uid)
            .collect());
    }
    if let Some(rest) = upper.strip_prefix("UID ") {
        let start = rest
            .split(':')
            .next()
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(1);
        return Ok(f
            .messages
            .keys()
            .copied()
            .filter(|&u| u >= start)
            .collect());
    }
    if let Some(rest) = upper.strip_prefix("X-GM-THRID ") {
        let target = rest.trim().parse::<u64>().ok();
        return Ok(f
            .messages
            .values()
            .filter(|m| m.x_gm_thrid == target)
            .map(|m| m.uid)
            .collect());
    }
    if let Some(rest) = upper.strip_prefix("X-GM-MSGID ") {
        let target = rest.trim().parse::<u64>().ok();
        return Ok(f
            .messages
            .values()
            .filter(|m| m.x_gm_msgid == target)
            .map(|m| m.uid)
            .collect());
    }
    if upper.starts_with("HEADER MESSAGE-ID ") {
        let args = parse_imap_args(&criteria[18..]);
        let needle = args
            .first()
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        return Ok(f
            .messages
            .values()
            .filter(|m| {
                let raw = String::from_utf8_lossy(&m.raw_rfc822).to_ascii_lowercase();
                raw.contains(&needle)
            })
            .map(|m| m.uid)
            .collect());
    }
    Ok(Vec::new())
}

fn run_fake_store(state: &FakeMailState, folder: Option<&str>, tail: &str) {
    let Some(folder_name) = folder else {
        return;
    };
    let parts: Vec<&str> = tail.splitn(3, ' ').collect();
    if parts.len() < 3 {
        return;
    }
    let uids = expand_uid_set(parts[0]);
    let action = parts[1].to_ascii_uppercase();
    let list_raw = parts[2].trim().trim_start_matches('(').trim_end_matches(')');
    let items = parse_imap_args(list_raw);

    let gmail_mode = state.opts.lock().unwrap().gmail_mode;
    // Model real Gmail IMAP quirk: removing \Inbox via -X-GM-LABELS while INBOX is selected
    // is a silent no-op (clients must use UID MOVE "[Gmail]/All Mail" or \Deleted + EXPUNGE).
    if gmail_mode
        && folder_name.eq_ignore_ascii_case("INBOX")
        && action.starts_with("-X-GM-LABELS")
        && items.iter().any(|it| it.eq_ignore_ascii_case("\\Inbox"))
    {
        return;
    }

    let mut folders = state.folders.lock().unwrap();

    // Collect affected Gmail msgids so label/flag mutations propagate across virtual Gmail folders.
    let mut affected_msgids: HashSet<u64> = HashSet::new();
    let mut template_msgs: Vec<FakeMessage> = Vec::new();
    if let Some(f) = folders.get_mut(folder_name) {
        for uid in &uids {
            if let Some(msg) = f.messages.get_mut(uid) {
                apply_store_to_message(msg, &action, &items);
                if let Some(mid) = msg.x_gm_msgid {
                    affected_msgids.insert(mid);
                    template_msgs.push(msg.clone());
                }
            }
        }
    }

    if gmail_mode && !affected_msgids.is_empty() {
        // Propagate flags & X-GM-LABELS to all folder views and maintain INBOX/Trash/Spam membership.
        for f in folders.values_mut() {
            for msg in f.messages.values_mut() {
                if let Some(mid) = msg.x_gm_msgid {
                    if affected_msgids.contains(&mid) {
                        apply_store_to_message(msg, &action, &items);
                    }
                }
            }
        }

        // Sync folder membership for INBOX, [Gmail]/Trash, [Gmail]/Spam.
        for tmpl in template_msgs {
            let Some(mid) = tmpl.x_gm_msgid else { continue };
            for (fname, required_label) in [
                ("INBOX", "\\Inbox"),
                ("[Gmail]/Trash", "\\Trash"),
                ("[Gmail]/Spam", "\\Spam"),
            ] {
                if let Some(f) = folders.get_mut(fname) {
                    let should_exist = tmpl.x_gm_labels.contains(required_label);
                    let already_exists = f.messages.values().any(|m| m.x_gm_msgid == Some(mid));
                    if should_exist && !already_exists {
                        f.push_message(tmpl.clone());
                    } else if !should_exist && already_exists {
                        f.messages.retain(|_, m| m.x_gm_msgid != Some(mid));
                    }
                }
            }
        }
    }
}

fn apply_store_to_message(msg: &mut FakeMessage, action: &str, items: &[String]) {
    if action.starts_with("+FLAGS") {
        for item in items {
            msg.flags.insert(item.clone());
        }
    } else if action.starts_with("-FLAGS") {
        for item in items {
            msg.flags.retain(|f| !f.eq_ignore_ascii_case(item));
        }
    } else if action.starts_with("+X-GM-LABELS") {
        for item in items {
            msg.x_gm_labels.insert(item.clone());
        }
    } else if action.starts_with("-X-GM-LABELS") {
        for item in items {
            msg.x_gm_labels.retain(|l| !l.eq_ignore_ascii_case(item));
        }
    }
}

fn run_fake_move(
    state: &FakeMailState,
    src_folder: Option<&str>,
    uid_set_str: &str,
    dest_folder: &str,
    remove_source: bool,
) -> bool {
    let Some(src_name) = src_folder else {
        return false;
    };
    let uids = expand_uid_set(uid_set_str);
    let gmail_mode = state.opts.lock().unwrap().gmail_mode;
    let mut folders = state.folders.lock().unwrap();
    if !folders.contains_key(dest_folder) {
        return false;
    }

    if gmail_mode {
        let mut templates: Vec<FakeMessage> = Vec::new();
        if let Some(src) = folders.get_mut(src_name) {
            for uid in &uids {
                let msg = if remove_source {
                    src.messages.remove(uid)
                } else {
                    src.messages.get(uid).cloned()
                };
                if let Some(mut m) = msg {
                    if remove_source {
                        if src_name.eq_ignore_ascii_case("INBOX") {
                            m.x_gm_labels.remove("\\Inbox");
                        } else if src_name.eq_ignore_ascii_case("[Gmail]/Trash") {
                            m.x_gm_labels.remove("\\Trash");
                        } else if src_name.eq_ignore_ascii_case("[Gmail]/Spam") {
                            m.x_gm_labels.remove("\\Spam");
                        }
                    }
                    if dest_folder.eq_ignore_ascii_case("INBOX") {
                        m.x_gm_labels.insert("\\Inbox".to_string());
                        m.x_gm_labels.remove("\\Trash");
                        m.x_gm_labels.remove("\\Spam");
                    } else if dest_folder.eq_ignore_ascii_case("[Gmail]/All Mail") {
                        m.x_gm_labels.remove("\\Inbox");
                        m.x_gm_labels.remove("\\Trash");
                        m.x_gm_labels.remove("\\Spam");
                    } else if dest_folder.eq_ignore_ascii_case("[Gmail]/Trash") {
                        m.x_gm_labels.insert("\\Trash".to_string());
                        m.x_gm_labels.remove("\\Inbox");
                        m.x_gm_labels.remove("\\Spam");
                    } else if dest_folder.eq_ignore_ascii_case("[Gmail]/Spam") {
                        m.x_gm_labels.insert("\\Spam".to_string());
                        m.x_gm_labels.remove("\\Inbox");
                        m.x_gm_labels.remove("\\Trash");
                    }
                    templates.push(m);
                }
            }
        }
        sync_gmail_virtual_views(&mut folders, &templates);
        return true;
    }

    let mut moved = Vec::new();
    if let Some(src) = folders.get_mut(src_name) {
        for uid in uids {
            let msg = if remove_source {
                src.messages.remove(&uid)
            } else {
                src.messages.get(&uid).cloned()
            };
            if let Some(m) = msg {
                moved.push(m);
            }
        }
    }
    if let Some(dest) = folders.get_mut(dest_folder) {
        for m in moved {
            dest.push_message(m);
        }
    }
    true
}

fn run_fake_expunge(state: &FakeMailState, folder: Option<&str>) {
    let Some(folder_name) = folder else {
        return;
    };
    let gmail_mode = state.opts.lock().unwrap().gmail_mode;
    let mut folders = state.folders.lock().unwrap();
    let mut expunged_gmail: Vec<FakeMessage> = Vec::new();
    if let Some(f) = folders.get_mut(folder_name) {
        if gmail_mode && folder_name.eq_ignore_ascii_case("INBOX") {
            for msg in f.messages.values() {
                if msg.flags.contains("\\Deleted") {
                    let mut m = msg.clone();
                    m.flags.remove("\\Deleted");
                    m.x_gm_labels.remove("\\Inbox");
                    expunged_gmail.push(m);
                }
            }
        }
        f.messages.retain(|_, m| !m.flags.contains("\\Deleted"));
    }
    if !expunged_gmail.is_empty() {
        sync_gmail_virtual_views(&mut folders, &expunged_gmail);
    }
}

fn sync_gmail_virtual_views(folders: &mut HashMap<String, FakeFolder>, templates: &[FakeMessage]) {
    for tmpl in templates {
        let Some(mid) = tmpl.x_gm_msgid else { continue };
        let is_trash = tmpl.x_gm_labels.contains("\\Trash");
        let is_spam = tmpl.x_gm_labels.contains("\\Spam");
        for (fname, should_exist) in [
            ("INBOX", tmpl.x_gm_labels.contains("\\Inbox") && !is_trash && !is_spam),
            ("[Gmail]/All Mail", !is_trash && !is_spam),
            ("[Gmail]/Trash", is_trash),
            ("[Gmail]/Spam", is_spam),
        ] {
            if let Some(f) = folders.get_mut(fname) {
                let existing_uid = f
                    .messages
                    .iter()
                    .find(|(_, m)| m.x_gm_msgid == Some(mid))
                    .map(|(&u, _)| u);
                if should_exist {
                    if let Some(u) = existing_uid {
                        if let Some(existing) = f.messages.get_mut(&u) {
                            existing.x_gm_labels = tmpl.x_gm_labels.clone();
                            existing.flags = tmpl.flags.clone();
                        }
                    } else {
                        f.push_message(tmpl.clone());
                    }
                } else if existing_uid.is_some() {
                    f.messages.retain(|_, m| m.x_gm_msgid != Some(mid));
                }
            }
        }
    }
}

async fn handle_smtp_starttls(
    stream: tokio::net::TcpStream,
    acceptor: TlsAcceptor,
    state: Arc<FakeMailState>,
) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream);
    reader
        .get_mut()
        .write_all(b"220 fake-smtp.local ESMTP ready\r\n")
        .await?;
    reader.get_mut().flush().await?;

    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            return Ok(());
        }
        let upper = line.trim().to_ascii_uppercase();
        if upper.starts_with("EHLO") || upper.starts_with("HELO") {
            let refuse = state.opts.lock().unwrap().refuse_starttls;
            if refuse {
                reader
                    .get_mut()
                    .write_all(b"250-fake-smtp.local\r\n250 AUTH PLAIN\r\n")
                    .await?;
            } else {
                reader
                    .get_mut()
                    .write_all(b"250-fake-smtp.local\r\n250-STARTTLS\r\n250 AUTH PLAIN LOGIN\r\n")
                    .await?;
            }
            reader.get_mut().flush().await?;
        } else if upper == "STARTTLS" {
            let refuse = state.opts.lock().unwrap().refuse_starttls;
            if refuse {
                reader
                    .get_mut()
                    .write_all(b"454 TLS not available\r\n")
                    .await?;
                reader.get_mut().flush().await?;
                return Ok(());
            }
            reader
                .get_mut()
                .write_all(b"220 Ready to start TLS\r\n")
                .await?;
            reader.get_mut().flush().await?;
            let tcp = reader.into_inner();
            if let Ok(tls) = acceptor.accept(tcp).await {
                let _ = handle_smtp_conn_after_greeting(tls, state).await;
            }
            return Ok(());
        } else if upper == "QUIT" {
            reader.get_mut().write_all(b"221 Bye\r\n").await?;
            reader.get_mut().flush().await?;
            return Ok(());
        } else {
            reader
                .get_mut()
                .write_all(b"530 Must issue STARTTLS first\r\n")
                .await?;
            reader.get_mut().flush().await?;
        }
    }
}

async fn handle_smtp_conn<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    state: Arc<FakeMailState>,
) -> std::io::Result<()> {
    stream
        .write_all(b"220 fake-smtp.local ESMTP TLS ready\r\n")
        .await?;
    stream.flush().await?;
    handle_smtp_conn_after_greeting(stream, state).await
}

async fn handle_smtp_conn_after_greeting<S: AsyncRead + AsyncWrite + Unpin>(
    stream: S,
    state: Arc<FakeMailState>,
) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream);
    let mut authed = false;

    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        let upper = trimmed.to_ascii_uppercase();

        if upper.starts_with("EHLO") || upper.starts_with("HELO") {
            reader
                .get_mut()
                .write_all(b"250-fake-smtp.local\r\n250-SIZE 35882577\r\n250 AUTH PLAIN LOGIN\r\n")
                .await?;
            reader.get_mut().flush().await?;
        } else if upper.starts_with("AUTH PLAIN ") {
            state.smtp_login_attempts.fetch_add(1, Ordering::SeqCst);
            let encoded = trimmed[11..].trim();
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .unwrap_or_default();
            let parts: Vec<&[u8]> = decoded.split(|&b| b == 0).collect();
            let (expected_user, expected_pass) = {
                let o = state.opts.lock().unwrap();
                (o.username.clone(), o.password.clone())
            };
            let ok = parts.len() >= 3
                && parts[1] == expected_user.as_bytes()
                && parts[2] == expected_pass.as_bytes();
            if ok {
                authed = true;
                reader
                    .get_mut()
                    .write_all(b"235 2.7.0 Authentication successful\r\n")
                    .await?;
            } else {
                reader
                    .get_mut()
                    .write_all(b"535 5.7.8 Username and Password not accepted\r\n")
                    .await?;
            }
            reader.get_mut().flush().await?;
        } else if upper.starts_with("MAIL FROM:") {
            if !authed {
                reader
                    .get_mut()
                    .write_all(b"530 Authentication required\r\n")
                    .await?;
            } else {
                state.smtp_mail_from_count.fetch_add(1, Ordering::SeqCst);
                reader.get_mut().write_all(b"250 OK\r\n").await?;
            }
            reader.get_mut().flush().await?;
        } else if upper.starts_with("RCPT TO:") {
            reader.get_mut().write_all(b"250 OK\r\n").await?;
            reader.get_mut().flush().await?;
        } else if upper == "DATA" {
            reader
                .get_mut()
                .write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                .await?;
            reader.get_mut().flush().await?;
            let mut body = Vec::new();
            loop {
                let mut data_line = String::new();
                let m = reader.read_line(&mut data_line).await?;
                if m == 0 || data_line == ".\r\n" || data_line == ".\n" {
                    break;
                }
                let unstuffed = data_line.strip_prefix("..").unwrap_or(&data_line);
                body.extend_from_slice(unstuffed.as_bytes());
            }
            state.smtp_sent_messages.lock().unwrap().push(body.clone());

            let (auto_save, gmail_mode) = {
                let o = state.opts.lock().unwrap();
                (o.smtp_auto_saves_sent, o.gmail_mode)
            };
            if auto_save {
                let sent_name = if gmail_mode {
                    "[Gmail]/Sent Mail"
                } else {
                    "Sent"
                };
                let mut folders = state.folders.lock().unwrap();
                if let Some(f) = folders.get_mut(sent_name) {
                    f.push_message(FakeMessage {
                        uid: 0,
                        flags: HashSet::from(["\\Seen".to_string()]),
                        internal_date: "15-Dec-2026 10:05:00 +0000".to_string(),
                        x_gm_thrid: gmail_mode.then_some(999_001),
                        x_gm_msgid: gmail_mode.then_some(999_002),
                        x_gm_labels: if gmail_mode {
                            HashSet::from(["\\Sent".to_string()])
                        } else {
                            HashSet::new()
                        },
                        gmail_raw_category: None,
                        raw_rfc822: body,
                    });
                }
            }
            reader.get_mut().write_all(b"250 OK queued\r\n").await?;
            reader.get_mut().flush().await?;
        } else if upper == "QUIT" {
            reader.get_mut().write_all(b"221 Bye\r\n").await?;
            reader.get_mut().flush().await?;
            break;
        } else {
            reader
                .get_mut()
                .write_all(b"500 Unknown command\r\n")
                .await?;
            reader.get_mut().flush().await?;
        }
    }
    Ok(())
}

fn parse_imap_args(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && chars[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        if chars[i] == '"' {
            i += 1;
            let mut s = String::new();
            while i < chars.len() {
                if chars[i] == '\\' && i + 1 < chars.len() {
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
            out.push(s);
        } else {
            let mut s = String::new();
            while i < chars.len() && !chars[i].is_ascii_whitespace() {
                s.push(chars[i]);
                i += 1;
            }
            out.push(s);
        }
    }
    out
}

fn expand_uid_set(set: &str) -> HashSet<u32> {
    let mut out = HashSet::new();
    for part in set.split(',') {
        if let Some((a, b)) = part.split_once(':') {
            if let (Ok(start), Ok(end)) = (a.parse::<u32>(), b.parse::<u32>()) {
                for u in start..=end {
                    out.insert(u);
                }
            }
        } else if let Ok(u) = part.parse::<u32>() {
            out.insert(u);
        }
    }
    out
}

fn extract_literal_len(line: &str) -> Option<usize> {
    let open = line.rfind('{')?;
    let close = line.rfind('}')?;
    if open >= close {
        return None;
    }
    line[open + 1..close].trim_end_matches('+').parse().ok()
}

/// Parses an RFC 3501 IMAP date token (`DD-Mon-YYYY`, case-insensitive month) into `(year, month, day)`.
fn parse_imap_date_token(token: &str) -> Option<(i32, u32, u32)> {
    let mut parts = token.trim().split('-');
    let day: u32 = parts.next()?.parse().ok()?;
    let mon_str = parts.next()?;
    let year: i32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let month = match mon_str.to_ascii_lowercase().as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };
    Some((year, month, day))
}
