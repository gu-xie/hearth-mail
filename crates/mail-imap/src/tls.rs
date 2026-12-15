//! Mandatory TLS / STARTTLS transport built on `rustls` + `tokio-rustls` (`ring` crypto).
//!
//! No plaintext fallback is permitted anywhere in this module.

use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use hearth_core::{HearthError, Result};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

/// Shared `rustls` client configuration used by IMAP and SMTP transports.
#[derive(Clone)]
pub struct TlsClientConfig {
    config: Arc<ClientConfig>,
}

impl std::fmt::Debug for TlsClientConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TlsClientConfig").finish_non_exhaustive()
    }
}

impl Default for TlsClientConfig {
    fn default() -> Self {
        Self::production()
    }
}

impl TlsClientConfig {
    /// Production TLS configuration using Mozilla WebPKI root certificates (`webpki-roots`).
    pub fn production() -> Self {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        Self::from_root_store(roots)
    }

    /// Builds a `TlsClientConfig` trusting only the supplied `RootCertStore`
    /// (used in tests against a loopback TLS fake IMAP/SMTP server).
    pub fn from_root_store(roots: RootCertStore) -> Self {
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let config = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("rustls default TLS protocol versions must be valid")
            .with_root_certificates(roots)
            .with_no_client_auth();
        Self {
            config: Arc::new(config),
        }
    }

    pub fn connector(&self) -> TlsConnector {
        TlsConnector::from(self.config.clone())
    }
}

/// Parses `host` into a `rustls` `ServerName` (supporting both DNS names and IP addresses).
pub(crate) fn parse_server_name(host: &str) -> Result<ServerName<'static>> {
    let trimmed = host.trim().trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        return Ok(ServerName::IpAddress(ip.into()));
    }
    ServerName::try_from(trimmed.to_string())
        .map_err(|e| HearthError::InvalidUrl(format!("invalid TLS server name '{trimmed}': {e}")))
}

/// Opens a TCP connection with `timeout`.
pub(crate) async fn connect_tcp(host: &str, port: u16, timeout: Duration) -> Result<TcpStream> {
    let addr = format!("{host}:{port}");
    let stream = tokio::time::timeout(timeout, TcpStream::connect(&addr))
        .await
        .map_err(|_| HearthError::Provider {
            provider: "imap".to_string(),
            message: format!("connection to {host}:{port} timed out"),
        })?
        .map_err(|e| HearthError::Provider {
            provider: "imap".to_string(),
            message: format!("failed to connect to {host}:{port}: {e}"),
        })?;
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

/// Connects to `host:port` over implicit TLS (`rustls`).
pub(crate) async fn connect_implicit_tls(
    host: &str,
    port: u16,
    tls: &TlsClientConfig,
    timeout: Duration,
) -> Result<TlsStream<TcpStream>> {
    let tcp = connect_tcp(host, port, timeout).await?;
    upgrade_to_tls(tcp, host, tls, timeout).await
}

/// Upgrades an already-connected `TcpStream` to TLS (`STARTTLS`).
pub(crate) async fn upgrade_to_tls(
    tcp: TcpStream,
    host: &str,
    tls: &TlsClientConfig,
    timeout: Duration,
) -> Result<TlsStream<TcpStream>> {
    let server_name = parse_server_name(host)?;
    let connector = tls.connector();
    tokio::time::timeout(timeout, connector.connect(server_name, tcp))
        .await
        .map_err(|_| HearthError::Provider {
            provider: "imap".to_string(),
            message: format!("TLS handshake with {host} timed out"),
        })?
        .map_err(|e| HearthError::Provider {
            provider: "imap".to_string(),
            message: format!("TLS handshake with {host} failed: {e}"),
        })
}
