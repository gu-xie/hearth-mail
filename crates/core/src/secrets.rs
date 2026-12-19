use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};

use zeroize::Zeroizing;

use crate::error::{HearthError, Result};
use crate::traits::SecretStore;

type SecretCache = Arc<RwLock<HashMap<String, Option<Zeroizing<String>>>>>;

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn cache_get(cache: &SecretCache, item_key: &str) -> Option<Option<String>> {
    let guard = cache.read().ok()?;
    guard
        .get(item_key)
        .map(|entry| entry.as_ref().map(|z| z.as_str().to_string()))
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn cache_put(cache: &SecretCache, item_key: &str, value: Option<&str>) {
    if let Ok(mut guard) = cache.write() {
        guard.insert(
            item_key.to_string(),
            value.map(|v| Zeroizing::new(v.to_string())),
        );
    }
}

/// Read-through, write-through zeroizing in-memory cache around any [`SecretStore`].
///
/// Caches `Ok(Some(_))` and `Ok(None)` lookups so hot paths (e.g. per-request OAuth token
/// reads and 10s sync scheduler polls) avoid repeated OS Keychain / Credential Manager IPC.
/// Errors are never cached so transient locked-keychain states recover immediately.
#[derive(Clone)]
pub struct CachingSecretStore<S> {
    inner: S,
    cache: SecretCache,
}

impl<S> CachingSecretStore<S> {
    pub fn new(inner: S) -> Self {
        Self {
            inner,
            cache: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn invalidate(&self, item_key: &str) {
        if let Ok(mut guard) = self.cache.write() {
            guard.remove(item_key);
        }
    }

    pub fn clear_cache(&self) {
        if let Ok(mut guard) = self.cache.write() {
            guard.clear();
        }
    }
}

impl<S: SecretStore> SecretStore for CachingSecretStore<S> {
    fn get_secret(&self, item_key: &str) -> Result<Option<String>> {
        if let Ok(guard) = self.cache.read() {
            if let Some(entry) = guard.get(item_key) {
                return Ok(entry.as_ref().map(|z| z.as_str().to_string()));
            }
        }
        let fetched = self.inner.get_secret(item_key)?;
        if let Ok(mut guard) = self.cache.write() {
            guard.insert(
                item_key.to_string(),
                fetched.as_ref().map(|v| Zeroizing::new(v.clone())),
            );
        }
        Ok(fetched)
    }

    fn set_secret(&self, item_key: &str, value: &str) -> Result<()> {
        self.inner.set_secret(item_key, value)?;
        if let Ok(mut guard) = self.cache.write() {
            guard.insert(item_key.to_string(), Some(Zeroizing::new(value.to_string())));
        }
        Ok(())
    }

    fn delete_secret(&self, item_key: &str) -> Result<()> {
        self.inner.delete_secret(item_key)?;
        if let Ok(mut guard) = self.cache.write() {
            guard.insert(item_key.to_string(), None);
        }
        Ok(())
    }
}

pub const KEYCHAIN_SERVICE_NAME: &str = "com.hearthmail.app";

/// Returns the macOS Keychain / Windows Credential Manager item key for an IMAP account's app password.
///
/// Format: `hearth.imap.<account_id>.password`.
/// HARD RULE #2: App passwords are stored ONLY under this Keychain key and never in SQLite,
/// `config.toml`, logs, or error strings.
pub fn imap_password_secret_key(account_id: &str) -> String {
    format!("hearth.imap.{}.password", account_id.trim())
}

/// Returns the macOS Keychain / Windows Credential Manager item key for a CalDAV account's app password.
///
/// Format: `hearth.caldav.<account_id>.password`.
/// HARD RULE #2: CalDAV passwords are stored ONLY under this Keychain key and never in SQLite,
/// `config.toml`, logs, or error strings.
pub fn caldav_password_secret_key(account_id: &str) -> String {
    format!("hearth.caldav.{}.password", account_id.trim())
}

/// Strips whitespace (such as spaces in Google's 16-letter app-password format) from an app password.
pub fn normalize_app_password(raw: &str) -> String {
    raw.chars().filter(|c| !c.is_whitespace()).collect()
}

/// Replaces any occurrence of `secret` (raw or whitespace-normalized) in `text` with `[REDACTED]`.
pub fn redact_secret(text: &str, secret: &str) -> String {
    let mut out = text.to_string();
    let trimmed = secret.trim();
    if !trimmed.is_empty() {
        out = out.replace(trimmed, "[REDACTED]");
    }
    let normalized = normalize_app_password(secret);
    if !normalized.is_empty() && normalized != trimmed {
        out = out.replace(&normalized, "[REDACTED]");
    }
    if !secret.is_empty() && secret != trimmed && secret != normalized {
        out = out.replace(secret, "[REDACTED]");
    }
    out
}

/// Synthetic in-memory `SecretStore` for unit tests and offline development.
#[derive(Debug, Default)]
pub struct InMemorySecretStore {
    entries: Mutex<HashMap<String, String>>,
}

impl InMemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Item keys currently stored, sorted (tests use this to prove nothing was left behind).
    pub fn item_keys(&self) -> Vec<String> {
        let mut keys: Vec<String> = self
            .entries
            .lock()
            .map(|guard| guard.keys().cloned().collect())
            .unwrap_or_default();
        keys.sort();
        keys
    }
}

impl SecretStore for InMemorySecretStore {
    fn get_secret(&self, item_key: &str) -> Result<Option<String>> {
        let guard = self
            .entries
            .lock()
            .map_err(|_| HearthError::SecretStore("secret store lock poisoned".to_string()))?;
        Ok(guard.get(item_key).cloned())
    }

    fn set_secret(&self, item_key: &str, value: &str) -> Result<()> {
        if item_key.trim().is_empty() {
            return Err(HearthError::SecretStore(
                "secret item key cannot be empty".to_string(),
            ));
        }
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| HearthError::SecretStore("secret store lock poisoned".to_string()))?;
        guard.insert(item_key.to_string(), value.to_string());
        Ok(())
    }

    fn delete_secret(&self, item_key: &str) -> Result<()> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| HearthError::SecretStore("secret store lock poisoned".to_string()))?;
        guard.remove(item_key);
        Ok(())
    }
}

/// macOS Keychain implementation of `SecretStore` with a zeroizing read-through cache
/// so hot paths never repeatedly round-trip through `securityd`.
#[cfg(target_os = "macos")]
#[derive(Clone)]
pub struct KeychainSecretStore {
    service: String,
    cache: SecretCache,
}

#[cfg(target_os = "macos")]
impl std::fmt::Debug for KeychainSecretStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeychainSecretStore")
            .field("service", &self.service)
            .finish()
    }
}

#[cfg(target_os = "macos")]
impl KeychainSecretStore {
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
            cache: Arc::new(RwLock::new(HashMap::new())),
        }
    }
}

#[cfg(target_os = "macos")]
impl Default for KeychainSecretStore {
    fn default() -> Self {
        Self::new(KEYCHAIN_SERVICE_NAME)
    }
}

#[cfg(target_os = "macos")]
impl SecretStore for KeychainSecretStore {
    fn get_secret(&self, item_key: &str) -> Result<Option<String>> {
        use security_framework::passwords::get_generic_password;

        if let Some(hit) = cache_get(&self.cache, item_key) {
            return Ok(hit);
        }
        match get_generic_password(&self.service, item_key) {
            Ok(bytes) => {
                let s = String::from_utf8(bytes).map_err(|e| {
                    HearthError::SecretStore(format!("keychain entry is not UTF-8: {e}"))
                })?;
                cache_put(&self.cache, item_key, Some(s.as_str()));
                Ok(Some(s))
            }
            Err(err) if err.code() == -25300 => {
                cache_put(&self.cache, item_key, None);
                Ok(None)
            } // errSecItemNotFound
            Err(err) => Err(HearthError::SecretStore(format!(
                "keychain get failed for '{item_key}': {err}"
            ))),
        }
    }

    fn set_secret(&self, item_key: &str, value: &str) -> Result<()> {
        use security_framework::passwords::set_generic_password;

        if item_key.trim().is_empty() {
            return Err(HearthError::SecretStore(
                "secret item key cannot be empty".to_string(),
            ));
        }
        set_generic_password(&self.service, item_key, value.as_bytes()).map_err(|err| {
            HearthError::SecretStore(format!("keychain set failed for '{item_key}': {err}"))
        })?;
        cache_put(&self.cache, item_key, Some(value));
        Ok(())
    }

    fn delete_secret(&self, item_key: &str) -> Result<()> {
        use security_framework::passwords::delete_generic_password;

        match delete_generic_password(&self.service, item_key) {
            Ok(()) => {
                cache_put(&self.cache, item_key, None);
                Ok(())
            }
            Err(err) if err.code() == -25300 => {
                cache_put(&self.cache, item_key, None);
                Ok(())
            }
            Err(err) => Err(HearthError::SecretStore(format!(
                "keychain delete failed for '{item_key}': {err}"
            ))),
        }
    }
}

/// Cross-platform Windows Credential Manager chunking, reassembly, and cleanup logic.
///
/// Windows Credential Manager enforces a 2,560-byte limit per generic credential blob
/// (`CRED_MAX_CREDENTIAL_BLOB_SIZE`), whereas Gmail OAuth token JSON blobs can exceed 2,560 bytes.
/// Secrets larger than `WIN_CRED_MAX_CHUNK_BYTES` (2,000 bytes) — or secrets whose bytes start with
/// the manifest prefix — are split across deterministic `#chunk.<n>` entries and referenced by a
/// small manifest stored under `com.hearthmail.app/<item_key>`.
#[cfg(any(target_os = "windows", test))]
mod windows_cred {
    use std::sync::Mutex;

    use crate::error::{HearthError, Result};

    /// Win32 `CRED_MAX_CREDENTIAL_BLOB_SIZE` (2,560 bytes per credential entry).
    pub(super) const WIN_CRED_MAX_BLOB_BYTES: usize = 2560;
    /// Safe per-chunk byte limit kept comfortably below the 2,560-byte Win32 ceiling.
    pub(super) const WIN_CRED_MAX_CHUNK_BYTES: usize = 2000;
    /// Magic prefix identifying a chunked manifest stored in the base credential entry.
    pub(super) const WIN_CRED_CHUNK_MANIFEST_PREFIX: &[u8] = b"__hearth_chunked_v1__:";

    /// Deterministic Windows Credential Manager target name for the base entry.
    pub(super) fn target_name(service: &str, item_key: &str) -> String {
        format!("{service}/{item_key}")
    }

    /// Deterministic Windows Credential Manager target name for chunk `index`.
    pub(super) fn chunk_target_name(service: &str, item_key: &str, index: usize) -> String {
        format!("{service}/{item_key}#chunk.{index}")
    }

    /// Encodes a string as NUL-terminated UTF-16 for Win32 wide APIs (`Cred*W`),
    /// rejecting interior NUL characters and strings exceeding `max_len` UTF-16 code units.
    pub(super) fn to_wide_nul(label: &str, value: &str, max_len: usize) -> Result<Vec<u16>> {
        if value.contains('\0') {
            return Err(HearthError::SecretStore(format!(
                "Windows credential {label} cannot contain NUL characters"
            )));
        }
        let mut wide: Vec<u16> = value.encode_utf16().collect();
        if wide.len() >= max_len {
            return Err(HearthError::SecretStore(format!(
                "Windows credential {label} exceeds maximum length ({max_len} UTF-16 code units)"
            )));
        }
        wide.push(0);
        Ok(wide)
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(super) struct ChunkManifest {
        pub(super) count: usize,
        pub(super) total_len: usize,
    }

    pub(super) fn encode_manifest(count: usize, total_len: usize) -> Vec<u8> {
        format!(
            "{}count={count};len={total_len}",
            std::str::from_utf8(WIN_CRED_CHUNK_MANIFEST_PREFIX)
                .expect("manifest prefix is valid ASCII")
        )
        .into_bytes()
    }

    /// Parses a chunk manifest if `raw` begins with `WIN_CRED_CHUNK_MANIFEST_PREFIX`.
    /// Returns `Ok(None)` for ordinary unchunked blobs, `Ok(Some(manifest))` for valid manifests,
    /// and `Err(...)` if the entry starts with the manifest prefix but is malformed.
    pub(super) fn parse_manifest(raw: &[u8]) -> Result<Option<ChunkManifest>> {
        let Some(rest) = raw.strip_prefix(WIN_CRED_CHUNK_MANIFEST_PREFIX) else {
            return Ok(None);
        };
        let rest_str = std::str::from_utf8(rest).map_err(|e| {
            HearthError::SecretStore(format!("corrupted Windows credential chunk manifest: {e}"))
        })?;
        let mut count: Option<usize> = None;
        let mut total_len: Option<usize> = None;
        for part in rest_str.split(';') {
            let Some((k, v)) = part.split_once('=') else {
                return Err(HearthError::SecretStore(
                    "corrupted Windows credential chunk manifest format".to_string(),
                ));
            };
            match k {
                "count" => {
                    count = Some(v.parse::<usize>().map_err(|_| {
                        HearthError::SecretStore(
                            "invalid chunk count in Windows credential manifest".to_string(),
                        )
                    })?);
                }
                "len" => {
                    total_len = Some(v.parse::<usize>().map_err(|_| {
                        HearthError::SecretStore(
                            "invalid byte length in Windows credential manifest".to_string(),
                        )
                    })?);
                }
                _ => {
                    return Err(HearthError::SecretStore(
                        "unexpected field in Windows credential chunk manifest".to_string(),
                    ));
                }
            }
        }
        let (Some(count), Some(total_len)) = (count, total_len) else {
            return Err(HearthError::SecretStore(
                "incomplete Windows credential chunk manifest".to_string(),
            ));
        };
        let max_possible = count.saturating_mul(WIN_CRED_MAX_CHUNK_BYTES);
        if count == 0 || total_len > max_possible {
            return Err(HearthError::SecretStore(
                "out-of-range Windows credential chunk manifest".to_string(),
            ));
        }
        Ok(Some(ChunkManifest { count, total_len }))
    }

    /// Low-level key/value credential blob backend (Win32 Credential Manager at runtime,
    /// in-memory mock enforcing the 2,560-byte limit in cross-platform unit tests).
    pub(super) trait RawCredentialBackend {
        fn read_raw(&self, target: &str) -> Result<Option<Vec<u8>>>;
        fn write_raw(&self, target: &str, username: &str, blob: &[u8]) -> Result<()>;
        fn delete_raw(&self, target: &str) -> Result<()>;
    }

    fn delete_trailing_orphans<B: RawCredentialBackend>(
        backend: &B,
        service: &str,
        item_key: &str,
        start_index: usize,
    ) -> Result<()> {
        let mut idx = start_index;
        loop {
            let chunk_target = chunk_target_name(service, item_key, idx);
            if backend.read_raw(&chunk_target)?.is_none() {
                break;
            }
            backend.delete_raw(&chunk_target)?;
            idx += 1;
        }
        Ok(())
    }

    pub(super) fn get_chunked_secret<B: RawCredentialBackend>(
        backend: &B,
        lock: &Mutex<()>,
        service: &str,
        item_key: &str,
    ) -> Result<Option<String>> {
        let _guard = lock.lock().map_err(|_| {
            HearthError::SecretStore("Windows credential store lock poisoned".to_string())
        })?;

        let base_target = target_name(service, item_key);
        let Some(raw) = backend.read_raw(&base_target)? else {
            return Ok(None);
        };

        let bytes = match parse_manifest(&raw)? {
            None => raw,
            Some(manifest) => {
                let mut assembled = Vec::with_capacity(manifest.total_len);
                for idx in 0..manifest.count {
                    let chunk_target = chunk_target_name(service, item_key, idx);
                    let chunk = backend.read_raw(&chunk_target)?.ok_or_else(|| {
                        HearthError::SecretStore(format!(
                            "missing chunk {idx}/{} for Windows credential '{item_key}'",
                            manifest.count
                        ))
                    })?;
                    assembled.extend_from_slice(&chunk);
                }
                if assembled.len() != manifest.total_len {
                    return Err(HearthError::SecretStore(format!(
                        "Windows credential '{item_key}' length mismatch (expected {} bytes, got {})",
                        manifest.total_len,
                        assembled.len()
                    )));
                }
                assembled
            }
        };

        let value = String::from_utf8(bytes).map_err(|e| {
            HearthError::SecretStore(format!("Windows credential entry is not UTF-8: {e}"))
        })?;
        Ok(Some(value))
    }

    pub(super) fn set_chunked_secret<B: RawCredentialBackend>(
        backend: &B,
        lock: &Mutex<()>,
        service: &str,
        item_key: &str,
        value: &str,
    ) -> Result<()> {
        if item_key.trim().is_empty() {
            return Err(HearthError::SecretStore(
                "secret item key cannot be empty".to_string(),
            ));
        }

        let _guard = lock.lock().map_err(|_| {
            HearthError::SecretStore("Windows credential store lock poisoned".to_string())
        })?;

        let base_target = target_name(service, item_key);
        let prev_chunk_count = match backend.read_raw(&base_target)? {
            Some(existing) => match parse_manifest(&existing) {
                Ok(Some(manifest)) => manifest.count,
                Ok(None) => 0,
                Err(_) => 0,
            },
            None => 0,
        };

        let bytes = value.as_bytes();
        let needs_chunking = bytes.len() > WIN_CRED_MAX_CHUNK_BYTES
            || bytes.starts_with(WIN_CRED_CHUNK_MANIFEST_PREFIX);

        if !needs_chunking {
            backend.write_raw(&base_target, item_key, bytes)?;
            for idx in 0..prev_chunk_count {
                let chunk_target = chunk_target_name(service, item_key, idx);
                backend.delete_raw(&chunk_target)?;
            }
            delete_trailing_orphans(backend, service, item_key, prev_chunk_count)?;
            return Ok(());
        }

        let chunks: Vec<&[u8]> = bytes.chunks(WIN_CRED_MAX_CHUNK_BYTES).collect();
        let new_chunk_count = chunks.len();

        for (idx, chunk) in chunks.iter().enumerate() {
            let chunk_target = chunk_target_name(service, item_key, idx);
            if let Err(err) = backend.write_raw(&chunk_target, item_key, chunk) {
                // Best-effort cleanup of newly created chunks beyond the prior chunk count.
                for cleanup_idx in prev_chunk_count..idx {
                    let _ = backend.delete_raw(&chunk_target_name(service, item_key, cleanup_idx));
                }
                return Err(err);
            }
        }

        let manifest = encode_manifest(new_chunk_count, bytes.len());
        if let Err(err) = backend.write_raw(&base_target, item_key, &manifest) {
            for cleanup_idx in prev_chunk_count..new_chunk_count {
                let _ = backend.delete_raw(&chunk_target_name(service, item_key, cleanup_idx));
            }
            return Err(err);
        }

        for idx in new_chunk_count..prev_chunk_count {
            let chunk_target = chunk_target_name(service, item_key, idx);
            backend.delete_raw(&chunk_target)?;
        }
        delete_trailing_orphans(
            backend,
            service,
            item_key,
            new_chunk_count.max(prev_chunk_count),
        )?;

        Ok(())
    }

    pub(super) fn delete_chunked_secret<B: RawCredentialBackend>(
        backend: &B,
        lock: &Mutex<()>,
        service: &str,
        item_key: &str,
    ) -> Result<()> {
        let _guard = lock.lock().map_err(|_| {
            HearthError::SecretStore("Windows credential store lock poisoned".to_string())
        })?;

        let base_target = target_name(service, item_key);
        let known_chunk_count = match backend.read_raw(&base_target)? {
            Some(existing) => match parse_manifest(&existing) {
                Ok(Some(manifest)) => manifest.count,
                Ok(None) | Err(_) => 0,
            },
            None => 0,
        };

        backend.delete_raw(&base_target)?;
        for idx in 0..known_chunk_count {
            let chunk_target = chunk_target_name(service, item_key, idx);
            backend.delete_raw(&chunk_target)?;
        }
        delete_trailing_orphans(backend, service, item_key, known_chunk_count)?;
        Ok(())
    }
}

/// Win32 Credential Manager backend (`CredReadW` / `CredWriteW` / `CredDeleteW` / `CredFree`).
#[cfg(target_os = "windows")]
mod win32_backend {
    use std::ffi::c_void;
    use std::ptr;

    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_MAX_CREDENTIAL_BLOB_SIZE,
        CRED_MAX_GENERIC_TARGET_NAME_LENGTH, CRED_MAX_USERNAME_LENGTH, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    };

    use super::windows_cred::{to_wide_nul, RawCredentialBackend, WIN_CRED_MAX_BLOB_BYTES};
    use crate::error::{HearthError, Result};

    const _: () = assert!(WIN_CRED_MAX_BLOB_BYTES == CRED_MAX_CREDENTIAL_BLOB_SIZE as usize);

    pub(super) struct Win32CredentialBackend;

    struct CredGuard(*mut CREDENTIALW);

    impl Drop for CredGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: Pointer was allocated by `CredReadW` and has not yet been freed.
                unsafe {
                    CredFree(self.0.cast::<c_void>());
                }
            }
        }
    }

    impl RawCredentialBackend for Win32CredentialBackend {
        fn read_raw(&self, target: &str) -> Result<Option<Vec<u8>>> {
            let target_wide = to_wide_nul(
                "target name",
                target,
                CRED_MAX_GENERIC_TARGET_NAME_LENGTH as usize,
            )?;
            let mut cred_ptr: *mut CREDENTIALW = ptr::null_mut();

            // SAFETY: `target_wide` is NUL-terminated UTF-16 and `cred_ptr` is a valid out-pointer.
            let ok = unsafe {
                CredReadW(target_wide.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred_ptr)
            };
            if ok == 0 {
                // SAFETY: Calling `GetLastError` immediately after a failed Win32 API call on this thread.
                let err = unsafe { GetLastError() };
                if err == ERROR_NOT_FOUND {
                    return Ok(None);
                }
                return Err(HearthError::SecretStore(format!(
                    "Windows Credential Manager read failed for '{target}': Win32 error {err}"
                )));
            }

            let _guard = CredGuard(cred_ptr);
            if cred_ptr.is_null() {
                return Err(HearthError::SecretStore(format!(
                    "Windows Credential Manager read returned null credential for '{target}'"
                )));
            }

            // SAFETY: `cred_ptr` is non-null and stays valid until `_guard` drops and calls `CredFree`.
            let cred = unsafe { &*cred_ptr };
            let blob_len = cred.CredentialBlobSize as usize;
            if blob_len == 0 {
                return Ok(Some(Vec::new()));
            }
            if cred.CredentialBlob.is_null() {
                return Err(HearthError::SecretStore(format!(
                    "Windows Credential Manager read returned null blob for '{target}'"
                )));
            }

            // SAFETY: `CredentialBlob` is non-null and valid for `blob_len` bytes until `_guard` drops.
            let bytes = unsafe { std::slice::from_raw_parts(cred.CredentialBlob, blob_len) };
            Ok(Some(bytes.to_vec()))
        }

        fn write_raw(&self, target: &str, username: &str, blob: &[u8]) -> Result<()> {
            if blob.len() > CRED_MAX_CREDENTIAL_BLOB_SIZE as usize {
                return Err(HearthError::SecretStore(format!(
                    "Windows credential blob for '{target}' exceeds maximum size ({} > {} bytes)",
                    blob.len(),
                    CRED_MAX_CREDENTIAL_BLOB_SIZE
                )));
            }

            let mut target_wide = to_wide_nul(
                "target name",
                target,
                CRED_MAX_GENERIC_TARGET_NAME_LENGTH as usize,
            )?;
            let mut user_wide = if !username.is_empty()
                && !username.contains('\0')
                && username.encode_utf16().count() < CRED_MAX_USERNAME_LENGTH as usize
            {
                let mut w: Vec<u16> = username.encode_utf16().collect();
                w.push(0);
                Some(w)
            } else {
                None
            };

            let mut blob_buf = blob.to_vec();
            let blob_size = u32::try_from(blob_buf.len()).map_err(|_| {
                HearthError::SecretStore(format!(
                    "Windows credential blob size overflow for '{target}'"
                ))
            })?;
            let blob_ptr = if blob_buf.is_empty() {
                ptr::null_mut()
            } else {
                blob_buf.as_mut_ptr()
            };

            let cred = CREDENTIALW {
                Type: CRED_TYPE_GENERIC,
                TargetName: target_wide.as_mut_ptr(),
                CredentialBlobSize: blob_size,
                CredentialBlob: blob_ptr,
                Persist: CRED_PERSIST_LOCAL_MACHINE,
                UserName: user_wide
                    .as_mut()
                    .map_or(ptr::null_mut(), Vec::as_mut_ptr),
                ..CREDENTIALW::default()
            };

            // SAFETY: All pointers in `cred` stay valid for the full duration of `CredWriteW`.
            let ok = unsafe { CredWriteW(&cred, 0) };
            blob_buf.fill(0);
            if ok == 0 {
                // SAFETY: Calling `GetLastError` immediately after a failed Win32 API call on this thread.
                let err = unsafe { GetLastError() };
                return Err(HearthError::SecretStore(format!(
                    "Windows Credential Manager write failed for '{target}': Win32 error {err}"
                )));
            }
            Ok(())
        }

        fn delete_raw(&self, target: &str) -> Result<()> {
            let target_wide = to_wide_nul(
                "target name",
                target,
                CRED_MAX_GENERIC_TARGET_NAME_LENGTH as usize,
            )?;

            // SAFETY: `target_wide` is NUL-terminated UTF-16.
            let ok = unsafe { CredDeleteW(target_wide.as_ptr(), CRED_TYPE_GENERIC, 0) };
            if ok == 0 {
                // SAFETY: Calling `GetLastError` immediately after a failed Win32 API call on this thread.
                let err = unsafe { GetLastError() };
                if err == ERROR_NOT_FOUND {
                    return Ok(());
                }
                return Err(HearthError::SecretStore(format!(
                    "Windows Credential Manager delete failed for '{target}': Win32 error {err}"
                )));
            }
            Ok(())
        }
    }
}

/// Process-wide mutex serializing all Windows Credential Manager reads, chunked writes, and deletes.
#[cfg(target_os = "windows")]
static WIN_CRED_MUTEX: Mutex<()> = Mutex::new(());

/// Windows Credential Manager implementation of `SecretStore` with a zeroizing read-through cache.
#[cfg(target_os = "windows")]
#[derive(Clone)]
pub struct KeychainSecretStore {
    service: String,
    cache: SecretCache,
}

#[cfg(target_os = "windows")]
impl std::fmt::Debug for KeychainSecretStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeychainSecretStore")
            .field("service", &self.service)
            .finish()
    }
}

#[cfg(target_os = "windows")]
impl KeychainSecretStore {
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
            cache: Arc::new(RwLock::new(HashMap::new())),
        }
    }
}

#[cfg(target_os = "windows")]
impl Default for KeychainSecretStore {
    fn default() -> Self {
        Self::new(KEYCHAIN_SERVICE_NAME)
    }
}

#[cfg(target_os = "windows")]
impl SecretStore for KeychainSecretStore {
    fn get_secret(&self, item_key: &str) -> Result<Option<String>> {
        if let Some(hit) = cache_get(&self.cache, item_key) {
            return Ok(hit);
        }
        let fetched = windows_cred::get_chunked_secret(
            &win32_backend::Win32CredentialBackend,
            &WIN_CRED_MUTEX,
            &self.service,
            item_key,
        )?;
        cache_put(&self.cache, item_key, fetched.as_deref());
        Ok(fetched)
    }

    fn set_secret(&self, item_key: &str, value: &str) -> Result<()> {
        windows_cred::set_chunked_secret(
            &win32_backend::Win32CredentialBackend,
            &WIN_CRED_MUTEX,
            &self.service,
            item_key,
            value,
        )?;
        cache_put(&self.cache, item_key, Some(value));
        Ok(())
    }

    fn delete_secret(&self, item_key: &str) -> Result<()> {
        windows_cred::delete_chunked_secret(
            &win32_backend::Win32CredentialBackend,
            &WIN_CRED_MUTEX,
            &self.service,
            item_key,
        )?;
        cache_put(&self.cache, item_key, None);
        Ok(())
    }
}

/// Non-macOS, non-Windows placeholder when no OS credential store is implemented.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
#[derive(Debug, Default, Clone)]
pub struct KeychainSecretStore {
    _private: (),
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
impl KeychainSecretStore {
    pub fn new(_service: impl Into<String>) -> Self {
        Self { _private: () }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
impl SecretStore for KeychainSecretStore {
    fn get_secret(&self, _item_key: &str) -> Result<Option<String>> {
        Err(HearthError::Unsupported(
            "OS credential store not yet implemented on this platform".to_string(),
        ))
    }

    fn set_secret(&self, _item_key: &str, _value: &str) -> Result<()> {
        Err(HearthError::Unsupported(
            "OS credential store not yet implemented on this platform".to_string(),
        ))
    }

    fn delete_secret(&self, _item_key: &str) -> Result<()> {
        Err(HearthError::Unsupported(
            "OS credential store not yet implemented on this platform".to_string(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::windows_cred::{
        chunk_target_name, delete_chunked_secret, get_chunked_secret, parse_manifest,
        set_chunked_secret, target_name, to_wide_nul, RawCredentialBackend,
        WIN_CRED_CHUNK_MANIFEST_PREFIX, WIN_CRED_MAX_BLOB_BYTES, WIN_CRED_MAX_CHUNK_BYTES,
    };
    use super::*;
    use std::sync::Arc;

    #[derive(Debug, Default)]
    struct MockWinCredBackend {
        entries: Mutex<HashMap<String, Vec<u8>>>,
        fail_write_target: Mutex<Option<String>>,
        fail_read_target: Mutex<Option<String>>,
        fail_delete_target: Mutex<Option<String>>,
    }

    impl MockWinCredBackend {
        fn keys(&self) -> Vec<String> {
            let mut keys: Vec<String> = self
                .entries
                .lock()
                .unwrap()
                .keys()
                .cloned()
                .collect();
            keys.sort();
            keys
        }

        fn max_stored_blob_len(&self) -> usize {
            self.entries
                .lock()
                .unwrap()
                .values()
                .map(Vec::len)
                .max()
                .unwrap_or(0)
        }

        fn remove_raw(&self, target: &str) {
            self.entries.lock().unwrap().remove(target);
        }

        fn insert_raw(&self, target: &str, blob: Vec<u8>) {
            self.entries
                .lock()
                .unwrap()
                .insert(target.to_string(), blob);
        }
    }

    impl RawCredentialBackend for MockWinCredBackend {
        fn read_raw(&self, target: &str) -> Result<Option<Vec<u8>>> {
            if self.fail_read_target.lock().unwrap().as_deref() == Some(target) {
                return Err(HearthError::SecretStore(format!(
                    "injected read error for '{target}'"
                )));
            }
            Ok(self.entries.lock().unwrap().get(target).cloned())
        }

        fn write_raw(&self, target: &str, _username: &str, blob: &[u8]) -> Result<()> {
            if self.fail_write_target.lock().unwrap().as_deref() == Some(target) {
                return Err(HearthError::SecretStore(format!(
                    "injected write error for '{target}'"
                )));
            }
            if blob.len() > WIN_CRED_MAX_BLOB_BYTES {
                return Err(HearthError::SecretStore(format!(
                    "blob exceeds Windows 2560-byte limit: {} bytes",
                    blob.len()
                )));
            }
            self.entries
                .lock()
                .unwrap()
                .insert(target.to_string(), blob.to_vec());
            Ok(())
        }

        fn delete_raw(&self, target: &str) -> Result<()> {
            if self.fail_delete_target.lock().unwrap().as_deref() == Some(target) {
                return Err(HearthError::SecretStore(format!(
                    "injected delete error for '{target}'"
                )));
            }
            self.entries.lock().unwrap().remove(target);
            Ok(())
        }
    }

    struct MockChunkedStore {
        service: String,
        backend: MockWinCredBackend,
        lock: Mutex<()>,
    }

    impl MockChunkedStore {
        fn new() -> Self {
            Self {
                service: KEYCHAIN_SERVICE_NAME.to_string(),
                backend: MockWinCredBackend::default(),
                lock: Mutex::new(()),
            }
        }
    }

    impl SecretStore for MockChunkedStore {
        fn get_secret(&self, item_key: &str) -> Result<Option<String>> {
            get_chunked_secret(&self.backend, &self.lock, &self.service, item_key)
        }

        fn set_secret(&self, item_key: &str, value: &str) -> Result<()> {
            set_chunked_secret(&self.backend, &self.lock, &self.service, item_key, value)
        }

        fn delete_secret(&self, item_key: &str) -> Result<()> {
            delete_chunked_secret(&self.backend, &self.lock, &self.service, item_key)
        }
    }

    fn synthetic_large_gmail_token_json(target_bytes: usize) -> String {
        let padding_len = target_bytes.saturating_sub(256);
        let access_token = "ya29.synthetic_".to_string() + &"A".repeat(padding_len / 2);
        let refresh_token = "1//synthetic_".to_string() + &"B".repeat(padding_len - padding_len / 2);
        format!(
            r#"{{"account":"alice@example.com","access_token":"{access_token}","refresh_token":"{refresh_token}","token_type":"Bearer","scope":"https://mail.google.com/","expires_at":"2026-12-31T23:59:59Z"}}"#
        )
    }

    #[test]
    fn in_memory_secret_store_crud_works() {
        let store = InMemorySecretStore::new();
        assert!(!store.has_secret("hearth.jev").unwrap());
        assert_eq!(store.get_secret("hearth.jev").unwrap(), None);

        store.set_secret("hearth.jev", "synthetic-test-token").unwrap();
        assert!(store.has_secret("hearth.jev").unwrap());
        assert_eq!(
            store.get_secret("hearth.jev").unwrap().as_deref(),
            Some("synthetic-test-token")
        );

        store.delete_secret("hearth.jev").unwrap();
        assert!(!store.has_secret("hearth.jev").unwrap());
    }

    #[test]
    fn in_memory_secret_store_round_trips_gmail_imap_and_jev_secrets() {
        let store = InMemorySecretStore::new();
        let gmail_key = "hearth.gmail.acc-gmail-1.tokens";
        let gmail_json = synthetic_large_gmail_token_json(10_240);
        let imap_key = imap_password_secret_key("acc-imap-1");
        let imap_pass = normalize_app_password("abcd efgh ijkl mnop");
        let jev_key = "hearth.jev";
        let jev_api_key = "jev_synthetic_api_key_example_com_12345";

        store.set_secret(gmail_key, &gmail_json).unwrap();
        store.set_secret(&imap_key, &imap_pass).unwrap();
        store.set_secret(jev_key, jev_api_key).unwrap();

        assert_eq!(
            store.get_secret(gmail_key).unwrap().as_deref(),
            Some(gmail_json.as_str())
        );
        assert_eq!(
            store.get_secret(&imap_key).unwrap().as_deref(),
            Some("abcdefghijklmnop")
        );
        assert_eq!(
            store.get_secret(jev_key).unwrap().as_deref(),
            Some(jev_api_key)
        );
        assert_eq!(
            store.item_keys(),
            vec![
                gmail_key.to_string(),
                imap_key.clone(),
                jev_key.to_string()
            ]
        );

        store.delete_secret(gmail_key).unwrap();
        store.delete_secret(&imap_key).unwrap();
        store.delete_secret(jev_key).unwrap();
        assert!(store.item_keys().is_empty());
    }

    #[test]
    fn imap_secret_key_normalization_and_redaction_work() {
        assert_eq!(
            imap_password_secret_key("acc-imap-123"),
            "hearth.imap.acc-imap-123.password"
        );
        assert_eq!(
            normalize_app_password("abcd efgh ijkl mnop\n"),
            "abcdefghijklmnop"
        );
        let leaked = "AUTH failed with abcd efgh ijkl mnop and abcdefghijklmnop";
        let sanitized = redact_secret(leaked, "abcd efgh ijkl mnop");
        assert!(!sanitized.contains("abcd"));
        assert!(!sanitized.contains("abcdefghijklmnop"));
        assert!(sanitized.contains("[REDACTED]"));
    }

    #[test]
    fn win_cred_target_names_format_deterministically() {
        assert_eq!(
            target_name(KEYCHAIN_SERVICE_NAME, "hearth.jev"),
            "com.hearthmail.app/hearth.jev"
        );
        assert_eq!(
            target_name(KEYCHAIN_SERVICE_NAME, "hearth.gmail.acc-1.tokens"),
            "com.hearthmail.app/hearth.gmail.acc-1.tokens"
        );
        assert_eq!(
            chunk_target_name(KEYCHAIN_SERVICE_NAME, "hearth.gmail.acc-1.tokens", 0),
            "com.hearthmail.app/hearth.gmail.acc-1.tokens#chunk.0"
        );
        assert_eq!(
            chunk_target_name(KEYCHAIN_SERVICE_NAME, "hearth.gmail.acc-1.tokens", 5),
            "com.hearthmail.app/hearth.gmail.acc-1.tokens#chunk.5"
        );

        let wide = to_wide_nul("target name", "com.hearthmail.app/hearth.jev", 128).unwrap();
        assert_eq!(wide.last(), Some(&0));
        assert_eq!(
            String::from_utf16(&wide[..wide.len() - 1]).unwrap(),
            "com.hearthmail.app/hearth.jev"
        );
        assert!(to_wide_nul("target name", "bad\0name", 128).is_err());
        assert!(to_wide_nul("target name", "abcd", 4).is_err());
    }

    #[test]
    fn win_cred_chunking_handles_all_boundary_sizes_under_win32_limit() {
        let store = MockChunkedStore::new();
        let key = "hearth.gmail.acc-boundary.tokens";

        let gmail_10k = synthetic_large_gmail_token_json(10_240);
        assert!(gmail_10k.len() > 10_000);

        let cases: Vec<(String, usize)> = vec![
            (String::new(), 1),                                  // 0 bytes (single entry)
            ("x".to_string(), 1),                                // 1 byte (single entry)
            ("a".repeat(WIN_CRED_MAX_CHUNK_BYTES - 1), 1),       // 1999 bytes (single entry)
            ("b".repeat(WIN_CRED_MAX_CHUNK_BYTES), 1),           // 2000 bytes (single entry)
            ("c".repeat(WIN_CRED_MAX_CHUNK_BYTES + 1), 3),       // 2001 bytes (manifest + 2 chunks)
            ("d".repeat(WIN_CRED_MAX_CHUNK_BYTES * 2), 3),       // 4000 bytes (manifest + 2 chunks)
            ("e".repeat(WIN_CRED_MAX_CHUNK_BYTES * 2 + 1), 4),   // 4001 bytes (manifest + 3 chunks)
            (
                gmail_10k.clone(),
                1 + gmail_10k.len().div_ceil(WIN_CRED_MAX_CHUNK_BYTES),
            ),
        ];

        for (payload, expected_entries) in cases {
            store.set_secret(key, &payload).unwrap();
            assert_eq!(
                store.get_secret(key).unwrap().as_deref(),
                Some(payload.as_str()),
                "round-trip failed for len={}",
                payload.len()
            );
            assert_eq!(
                store.backend.keys().len(),
                expected_entries,
                "unexpected credential entry count for len={}",
                payload.len()
            );
            assert!(
                store.backend.max_stored_blob_len() <= WIN_CRED_MAX_BLOB_BYTES,
                "stored blob exceeded Win32 2560-byte ceiling"
            );
        }

        store.delete_secret(key).unwrap();
        assert_eq!(store.get_secret(key).unwrap(), None);
        assert!(store.backend.keys().is_empty());
    }

    #[test]
    fn win_cred_chunking_preserves_multibyte_utf8_across_chunk_boundaries() {
        let store = MockChunkedStore::new();
        let key = "hearth.utf8.boundary";
        // Place a 4-byte emoji right across byte offset 2000 (bytes 1998..2002).
        let payload = format!("{}🔥{}", "a".repeat(WIN_CRED_MAX_CHUNK_BYTES - 2), "z".repeat(50));
        assert!(payload.len() > WIN_CRED_MAX_CHUNK_BYTES);

        store.set_secret(key, &payload).unwrap();
        assert_eq!(
            store.get_secret(key).unwrap().as_deref(),
            Some(payload.as_str())
        );
        assert!(store.backend.max_stored_blob_len() <= WIN_CRED_MAX_BLOB_BYTES);
    }

    #[test]
    fn win_cred_chunking_round_trips_value_matching_manifest_prefix() {
        let store = MockChunkedStore::new();
        let key = "hearth.prefix.collision";
        let tricky = format!(
            "{}count=99;len=12345",
            std::str::from_utf8(WIN_CRED_CHUNK_MANIFEST_PREFIX).unwrap()
        );

        store.set_secret(key, &tricky).unwrap();
        assert_eq!(
            store.get_secret(key).unwrap().as_deref(),
            Some(tricky.as_str())
        );
        // Stored as manifest + 1 chunk so there is zero ambiguity.
        assert_eq!(store.backend.keys().len(), 2);

        store.delete_secret(key).unwrap();
        assert!(store.backend.keys().is_empty());
    }

    #[test]
    fn win_cred_cleans_up_stale_chunks_when_shrinking_or_deleting() {
        let store = MockChunkedStore::new();
        let key = "hearth.gmail.acc-shrink.tokens";

        // Start with a 10KB Gmail JSON (6 chunks + manifest = 7 entries).
        let large = synthetic_large_gmail_token_json(10_240);
        store.set_secret(key, &large).unwrap();
        assert_eq!(store.get_secret(key).unwrap().as_deref(), Some(large.as_str()));
        assert_eq!(
            store.backend.keys(),
            vec![
                "com.hearthmail.app/hearth.gmail.acc-shrink.tokens",
                "com.hearthmail.app/hearth.gmail.acc-shrink.tokens#chunk.0",
                "com.hearthmail.app/hearth.gmail.acc-shrink.tokens#chunk.1",
                "com.hearthmail.app/hearth.gmail.acc-shrink.tokens#chunk.2",
                "com.hearthmail.app/hearth.gmail.acc-shrink.tokens#chunk.3",
                "com.hearthmail.app/hearth.gmail.acc-shrink.tokens#chunk.4",
                "com.hearthmail.app/hearth.gmail.acc-shrink.tokens#chunk.5",
            ]
        );

        // Shrink to a 3KB secret (2 chunks + manifest = 3 entries); chunks 2..=5 must be removed.
        let medium = synthetic_large_gmail_token_json(3_000);
        store.set_secret(key, &medium).unwrap();
        assert_eq!(store.get_secret(key).unwrap().as_deref(), Some(medium.as_str()));
        assert_eq!(
            store.backend.keys(),
            vec![
                "com.hearthmail.app/hearth.gmail.acc-shrink.tokens",
                "com.hearthmail.app/hearth.gmail.acc-shrink.tokens#chunk.0",
                "com.hearthmail.app/hearth.gmail.acc-shrink.tokens#chunk.1",
            ]
        );

        // Shrink to a small single-entry secret (<= 2000 bytes); all chunks must be removed.
        let small = "short-synthetic-token";
        store.set_secret(key, small).unwrap();
        assert_eq!(store.get_secret(key).unwrap().as_deref(), Some(small));
        assert_eq!(
            store.backend.keys(),
            vec!["com.hearthmail.app/hearth.gmail.acc-shrink.tokens"]
        );

        // Grow back to chunked, then delete; everything must be removed.
        store.set_secret(key, &large).unwrap();
        store.delete_secret(key).unwrap();
        assert_eq!(store.get_secret(key).unwrap(), None);
        assert!(store.backend.keys().is_empty());

        // Deleting an already-absent key is idempotent.
        store.delete_secret(key).unwrap();

        // Simulate orphaned chunks left after an external deletion of the base manifest.
        store.backend.insert_raw(
            "com.hearthmail.app/hearth.gmail.acc-shrink.tokens#chunk.0",
            b"orphan0".to_vec(),
        );
        store.backend.insert_raw(
            "com.hearthmail.app/hearth.gmail.acc-shrink.tokens#chunk.1",
            b"orphan1".to_vec(),
        );
        store.delete_secret(key).unwrap();
        assert!(store.backend.keys().is_empty());
    }

    #[test]
    fn win_cred_round_trips_gmail_imap_jev_and_handles_concurrent_updates() {
        let store = Arc::new(MockChunkedStore::new());
        let gmail_key = "hearth.gmail.acc-win-1.tokens";
        let gmail_json = synthetic_large_gmail_token_json(9_500);
        let imap_key = imap_password_secret_key("acc-win-imap");
        let imap_pass = normalize_app_password("wxyz 1234 mnop 5678");
        let jev_key = "hearth.jev";
        let jev_val = "jev_synthetic_win_key_example_com";

        store.set_secret(gmail_key, &gmail_json).unwrap();
        store.set_secret(&imap_key, &imap_pass).unwrap();
        store.set_secret(jev_key, jev_val).unwrap();

        assert_eq!(
            store.get_secret(gmail_key).unwrap().as_deref(),
            Some(gmail_json.as_str())
        );
        assert_eq!(
            store.get_secret(&imap_key).unwrap().as_deref(),
            Some("wxyz1234mnop5678")
        );
        assert_eq!(store.get_secret(jev_key).unwrap().as_deref(), Some(jev_val));

        // Concurrent threads alternating large/small overwrites on the same key must never observe
        // a torn manifest/chunk state because operations are serialized by the mutex.
        let mut handles = Vec::new();
        for t in 0..4 {
            let s = Arc::clone(&store);
            handles.push(std::thread::spawn(move || {
                for iter in 0..20 {
                    let payload = if (t + iter) % 2 == 0 {
                        synthetic_large_gmail_token_json(6_500 + iter * 50)
                    } else {
                        format!("small-token-t{t}-i{iter}")
                    };
                    s.set_secret(gmail_key, &payload).unwrap();
                    let read_back = s.get_secret(gmail_key).unwrap();
                    assert!(read_back.is_some());
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
    }

    #[test]
    fn win_cred_surfaces_errors_cleanly_without_silent_fallback() {
        let store = MockChunkedStore::new();

        // Empty key rejected.
        let err = store.set_secret("   ", "val").unwrap_err();
        assert!(matches!(err, HearthError::SecretStore(_)));

        // Missing chunk surfaces error rather than returning truncated data.
        let key = "hearth.gmail.acc-corrupt.tokens";
        let large = synthetic_large_gmail_token_json(5_000);
        store.set_secret(key, &large).unwrap();
        store
            .backend
            .remove_raw("com.hearthmail.app/hearth.gmail.acc-corrupt.tokens#chunk.1");
        let missing_err = store.get_secret(key).unwrap_err();
        assert!(matches!(missing_err, HearthError::SecretStore(_)));
        assert!(missing_err.to_string().contains("missing chunk 1/"));

        // Length mismatch surfaces error cleanly.
        store.set_secret(key, &large).unwrap();
        store.backend.insert_raw(
            "com.hearthmail.app/hearth.gmail.acc-corrupt.tokens#chunk.0",
            b"shortened".to_vec(),
        );
        let len_err = store.get_secret(key).unwrap_err();
        assert!(matches!(len_err, HearthError::SecretStore(_)));
        assert!(len_err.to_string().contains("length mismatch"));

        // Corrupt manifest surfaces error cleanly.
        assert!(parse_manifest(b"__hearth_chunked_v1__:count=0;len=0").is_err());
        assert!(parse_manifest(b"__hearth_chunked_v1__:broken").is_err());
        store.backend.insert_raw(
            "com.hearthmail.app/hearth.gmail.acc-corrupt.tokens",
            b"__hearth_chunked_v1__:count=abc;len=10".to_vec(),
        );
        assert!(matches!(
            store.get_secret(key).unwrap_err(),
            HearthError::SecretStore(_)
        ));

        // Write failure mid-way rolls back newly created chunks and surfaces error.
        let fresh_key = "hearth.gmail.acc-write-fail.tokens";
        *store.backend.fail_write_target.lock().unwrap() =
            Some("com.hearthmail.app/hearth.gmail.acc-write-fail.tokens#chunk.2".to_string());
        let write_err = store.set_secret(fresh_key, &large).unwrap_err();
        assert!(matches!(write_err, HearthError::SecretStore(_)));
        *store.backend.fail_write_target.lock().unwrap() = None;
        assert_eq!(store.get_secret(fresh_key).unwrap(), None);
        assert!(
            !store
                .backend
                .keys()
                .iter()
                .any(|k| k.contains("acc-write-fail")),
            "failed chunked write must not leave orphaned chunks"
        );

        // Read & delete backend errors surface cleanly.
        *store.backend.fail_read_target.lock().unwrap() =
            Some("com.hearthmail.app/hearth.jev".to_string());
        assert!(matches!(
            store.get_secret("hearth.jev").unwrap_err(),
            HearthError::SecretStore(_)
        ));
        *store.backend.fail_read_target.lock().unwrap() = None;

        *store.backend.fail_delete_target.lock().unwrap() =
            Some("com.hearthmail.app/hearth.jev".to_string());
        assert!(matches!(
            store.delete_secret("hearth.jev").unwrap_err(),
            HearthError::SecretStore(_)
        ));
        *store.backend.fail_delete_target.lock().unwrap() = None;
    }

    #[test]
    fn caching_secret_store_caches_hits_misses_and_never_caches_errors() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        struct CountingStore {
            inner: InMemorySecretStore,
            gets: AtomicUsize,
            fail_next_get: AtomicBool,
        }

        impl SecretStore for CountingStore {
            fn get_secret(&self, item_key: &str) -> Result<Option<String>> {
                self.gets.fetch_add(1, Ordering::SeqCst);
                if self.fail_next_get.swap(false, Ordering::SeqCst) {
                    return Err(HearthError::SecretStore("transient lock".to_string()));
                }
                self.inner.get_secret(item_key)
            }
            fn set_secret(&self, item_key: &str, value: &str) -> Result<()> {
                self.inner.set_secret(item_key, value)
            }
            fn delete_secret(&self, item_key: &str) -> Result<()> {
                self.inner.delete_secret(item_key)
            }
        }

        let inner = CountingStore {
            inner: InMemorySecretStore::new(),
            gets: AtomicUsize::new(0),
            fail_next_get: AtomicBool::new(true),
        };
        let cached = CachingSecretStore::new(inner);

        // Error must not be cached.
        assert!(cached.get_secret("tok").is_err());
        assert_eq!(cached.inner.gets.load(Ordering::SeqCst), 1);

        // Miss is cached.
        assert_eq!(cached.get_secret("tok").unwrap(), None);
        assert_eq!(cached.get_secret("tok").unwrap(), None);
        assert_eq!(cached.inner.gets.load(Ordering::SeqCst), 2);

        // Write-through populates cache so subsequent reads hit memory.
        cached.set_secret("tok", "secret-v1").unwrap();
        assert_eq!(cached.get_secret("tok").unwrap().as_deref(), Some("secret-v1"));
        assert_eq!(cached.get_secret("tok").unwrap().as_deref(), Some("secret-v1"));
        assert_eq!(cached.inner.gets.load(Ordering::SeqCst), 2);

        // Delete updates cache to None.
        cached.delete_secret("tok").unwrap();
        assert_eq!(cached.get_secret("tok").unwrap(), None);
        assert_eq!(cached.inner.gets.load(Ordering::SeqCst), 2);

        // Explicit invalidate forces re-fetch from backing store.
        cached.invalidate("tok");
        assert_eq!(cached.get_secret("tok").unwrap(), None);
        assert_eq!(cached.inner.gets.load(Ordering::SeqCst), 3);
    }
}
