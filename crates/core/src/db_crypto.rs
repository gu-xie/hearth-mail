//! SQLCipher encryption-at-rest key management, 4-state startup machine, and
//! crash-safe plaintext-to-encrypted database migration.
//!
//! # Security invariants
//! - Database encryption keys are 256-bit random values generated via the OS CSPRNG
//!   (`getrandom`) and wrapped in a zeroizing type ([`DbKey`]) whose `Debug` output is
//!   always redacted.
//! - Keys are persisted in the same OS credential store (`com.hearthmail.app`) already used
//!   for OAuth tokens and IMAP passwords via [`SecretStore`], and never touch disk, config,
//!   logs, or error messages.
//! - Every encrypted SQLite connection applies `PRAGMA key = "x'<64-hex>'"` as its very
//!   first statement, followed immediately by `PRAGMA temp_store = MEMORY;`.
//! - A credential-store failure (`KeyLookup::StoreError`) is NEVER treated as `NotFound`,
//!   and an existing encrypted database is NEVER modified or overwritten when its key is
//!   missing, inaccessible, or wrong.
//!
//! # Interaction with PR #184 (Windows Roaming -> LocalAppData migration)
//! On Windows, `migrate_roaming_to_local` runs BEFORE [`open_or_migrate_encrypted_db`].
//! Legacy Windows installs stored a plaintext `hearth.db` in `%APPDATA%\Hearth Mail`;
//! PR #184 copies that plaintext DB via `VACUUM INTO` into `%LOCALAPPDATA%\Hearth Mail`
//! and writes its completion marker, after which this module encrypts the Local DB in place.
//! Because no release ever wrote an encrypted DB to Roaming, PR #184's `VACUUM INTO` never
//! encounters an encrypted Roaming source. If a lingering Roaming DB ever remains after
//! Local has been encrypted (e.g. antivirus lock during cleanup), PR #184's post-marker
//! integrity probe fails harmlessly and preserves the Roaming copy without touching Local.

use std::collections::BTreeMap;
use std::fmt;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rusqlite::{Connection, ErrorCode, OpenFlags};
use thiserror::Error;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::db::Database;
use crate::error::{HearthError, Result};
use crate::traits::SecretStore;

/// Item key in the OS credential store (`com.hearthmail.app`) for the local DB encryption key.
pub const DB_ENCRYPTION_KEY_SECRET_KEY: &str = "hearth.db.encryption_key";

/// Standard 16-byte header at the start of every unencrypted SQLite 3 database file.
pub const SQLITE_PLAINTEXT_HEADER: &[u8; 16] = b"SQLite format 3\0";

const STAGING_SUFFIX: &str = ".enc";
const SWAP_MARKER_SUFFIX: &str = ".enc.swapping";
const SQLITE_SIDECAR_SUFFIXES: &[&str] = &["-wal", "-shm", "-journal"];
const KEY_LEN_BYTES: usize = 32;
const KEY_LEN_HEX: usize = KEY_LEN_BYTES * 2;

/// Zeroizing 256-bit database encryption key.
///
/// Never implements `Display`, `Serialize`, or `Deserialize`. Its `Debug` representation
/// is unconditionally redacted.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct DbKey([u8; KEY_LEN_BYTES]);

impl fmt::Debug for DbKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DbKey([REDACTED])")
    }
}

impl PartialEq for DbKey {
    fn eq(&self, other: &Self) -> bool {
        let mut diff = 0u8;
        for (a, b) in self.0.iter().zip(other.0.iter()) {
            diff |= a ^ b;
        }
        diff == 0
    }
}

impl Eq for DbKey {}

impl DbKey {
    /// Generates a new random 256-bit key from the OS CSPRNG.
    pub fn generate() -> Result<Self> {
        let mut bytes = [0u8; KEY_LEN_BYTES];
        getrandom::getrandom(&mut bytes).map_err(|e| {
            HearthError::SecretStore(format!("OS CSPRNG failed generating database key: {e}"))
        })?;
        Ok(Self(bytes))
    }

    /// Constructs a key from raw 32-byte material.
    pub fn from_bytes(bytes: [u8; KEY_LEN_BYTES]) -> Self {
        Self(bytes)
    }

    /// Parses a 64-character hexadecimal string into a 256-bit key.
    ///
    /// Error messages never echo the input string.
    pub fn from_hex(hex: &str) -> Result<Self> {
        let bytes = hex.as_bytes();
        if bytes.len() != KEY_LEN_HEX {
            return Err(HearthError::SecretStore(
                "database encryption key must be 64 hexadecimal characters".to_string(),
            ));
        }
        let mut out = [0u8; KEY_LEN_BYTES];
        for i in 0..KEY_LEN_BYTES {
            let hi = decode_hex_nibble(bytes[i * 2]).ok_or_else(|| {
                HearthError::SecretStore(
                    "database encryption key contains invalid hexadecimal characters".to_string(),
                )
            })?;
            let lo = decode_hex_nibble(bytes[i * 2 + 1]).ok_or_else(|| {
                HearthError::SecretStore(
                    "database encryption key contains invalid hexadecimal characters".to_string(),
                )
            })?;
            out[i] = (hi << 4) | lo;
        }
        Ok(Self(out))
    }

    pub(crate) fn to_zeroizing_hex(&self) -> Zeroizing<String> {
        const HEX_CHARS: &[u8; 16] = b"0123456789abcdef";
        let mut s = String::with_capacity(KEY_LEN_HEX);
        for &b in &self.0 {
            s.push(HEX_CHARS[(b >> 4) as usize] as char);
            s.push(HEX_CHARS[(b & 0x0f) as usize] as char);
        }
        Zeroizing::new(s)
    }

    pub(crate) fn to_sqlcipher_raw_key(&self) -> Zeroizing<String> {
        let hex = self.to_zeroizing_hex();
        Zeroizing::new(format!("x'{}'", hex.as_str()))
    }
}

fn decode_hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Result of looking up the database encryption key in the credential store.
///
/// Callers MUST distinguish `NotFound` from `StoreError` and never treat a store
/// error as a missing key.
#[derive(Clone, PartialEq, Eq)]
pub enum KeyLookup {
    Found(DbKey),
    NotFound,
    StoreError(String),
}

impl fmt::Debug for KeyLookup {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Found(key) => f.debug_tuple("Found").field(key).finish(),
            Self::NotFound => f.write_str("NotFound"),
            Self::StoreError(msg) => f.debug_tuple("StoreError").field(msg).finish(),
        }
    }
}

/// Injectable key-store abstraction for loading, storing, and deleting the DB encryption key.
pub trait DbKeyStore: Send + Sync {
    fn load_key(&self) -> KeyLookup;
    fn store_key(&self, key: &DbKey) -> std::result::Result<(), String>;
    fn delete_key(&self) -> std::result::Result<(), String>;
}

/// Production [`DbKeyStore`] backed by Hearth's existing [`SecretStore`]
/// (`KeychainSecretStore` on macOS/Windows under service `com.hearthmail.app`).
pub struct SecretStoreDbKeyStore {
    secrets: Arc<dyn SecretStore>,
    item_key: String,
}

impl SecretStoreDbKeyStore {
    pub fn new(secrets: Arc<dyn SecretStore>) -> Self {
        Self::with_item_key(secrets, DB_ENCRYPTION_KEY_SECRET_KEY)
    }

    pub fn with_item_key(secrets: Arc<dyn SecretStore>, item_key: impl Into<String>) -> Self {
        Self {
            secrets,
            item_key: item_key.into(),
        }
    }

    pub fn item_key(&self) -> &str {
        &self.item_key
    }
}

impl DbKeyStore for SecretStoreDbKeyStore {
    fn load_key(&self) -> KeyLookup {
        match self.secrets.get_secret(&self.item_key) {
            Ok(None) => KeyLookup::NotFound,
            Ok(Some(raw)) => {
                let raw = Zeroizing::new(raw);
                match DbKey::from_hex(raw.trim()) {
                    Ok(key) => KeyLookup::Found(key),
                    Err(_) => KeyLookup::StoreError(
                        "stored database encryption key is malformed".to_string(),
                    ),
                }
            }
            Err(err) => KeyLookup::StoreError(err.to_string()),
        }
    }

    fn store_key(&self, key: &DbKey) -> std::result::Result<(), String> {
        let hex = key.to_zeroizing_hex();
        self.secrets
            .set_secret(&self.item_key, hex.as_str())
            .map_err(|err| err.to_string())
    }

    fn delete_key(&self) -> std::result::Result<(), String> {
        self.secrets
            .delete_secret(&self.item_key)
            .map_err(|err| err.to_string())
    }
}

/// In-memory [`DbKeyStore`] for tests (never touches real OS Keychain / Credential Manager).
#[derive(Default)]
pub struct InMemoryDbKeyStore {
    state: Mutex<InMemoryKeyStoreState>,
}

#[derive(Default)]
struct InMemoryKeyStoreState {
    key: Option<DbKey>,
    load_error: Option<String>,
    store_error: Option<String>,
    delete_error: Option<String>,
}

impl InMemoryDbKeyStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_key(key: DbKey) -> Self {
        Self {
            state: Mutex::new(InMemoryKeyStoreState {
                key: Some(key),
                ..Default::default()
            }),
        }
    }

    pub fn set_load_error(&self, err: Option<String>) {
        if let Ok(mut guard) = self.state.lock() {
            guard.load_error = err;
        }
    }

    pub fn set_store_error(&self, err: Option<String>) {
        if let Ok(mut guard) = self.state.lock() {
            guard.store_error = err;
        }
    }

    pub fn set_delete_error(&self, err: Option<String>) {
        if let Ok(mut guard) = self.state.lock() {
            guard.delete_error = err;
        }
    }

    pub fn current_key(&self) -> Option<DbKey> {
        self.state.lock().ok().and_then(|g| g.key.clone())
    }
}

impl DbKeyStore for InMemoryDbKeyStore {
    fn load_key(&self) -> KeyLookup {
        let guard = match self.state.lock() {
            Ok(g) => g,
            Err(_) => return KeyLookup::StoreError("in-memory key store lock poisoned".to_string()),
        };
        if let Some(err) = &guard.load_error {
            return KeyLookup::StoreError(err.clone());
        }
        match &guard.key {
            Some(k) => KeyLookup::Found(k.clone()),
            None => KeyLookup::NotFound,
        }
    }

    fn store_key(&self, key: &DbKey) -> std::result::Result<(), String> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "in-memory key store lock poisoned".to_string())?;
        if let Some(err) = &guard.store_error {
            return Err(err.clone());
        }
        guard.key = Some(key.clone());
        Ok(())
    }

    fn delete_key(&self) -> std::result::Result<(), String> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "in-memory key store lock poisoned".to_string())?;
        if let Some(err) = &guard.delete_error {
            return Err(err.clone());
        }
        guard.key = None;
        Ok(())
    }
}

/// Format classification of a database file on disk based on its 16-byte header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DbFileState {
    /// File does not exist or is 0 bytes.
    Missing,
    /// File begins with the standard 16-byte SQLite 3 plaintext magic header.
    Plaintext,
    /// Non-empty file whose first 16 bytes do not match the plaintext SQLite header.
    Encrypted,
}

/// Inspects `path` to determine whether it is missing, plaintext SQLite, or encrypted.
pub fn inspect_db_file(path: &Path) -> std::io::Result<DbFileState> {
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DbFileState::Missing);
        }
        Err(err) => return Err(err),
    };
    if meta.len() == 0 {
        return Ok(DbFileState::Missing);
    }

    let mut file = File::open(path)?;
    let mut header = [0u8; 16];
    let mut read_total = 0usize;
    while read_total < header.len() {
        let n = file.read(&mut header[read_total..])?;
        if n == 0 {
            break;
        }
        read_total += n;
    }

    if read_total == SQLITE_PLAINTEXT_HEADER.len() && &header == SQLITE_PLAINTEXT_HEADER {
        Ok(DbFileState::Plaintext)
    } else {
        Ok(DbFileState::Encrypted)
    }
}

/// Fast synchronous check indicating whether opening `path` will perform a plaintext-to-encrypted
/// migration (allowing the Tauri shell to defer migration onto a background thread with a 1s
/// progress indicator while keeping normal encrypted/fresh/locked startups synchronous).
pub fn needs_encryption_migration(path: &Path) -> bool {
    matches!(inspect_db_file(path), Ok(DbFileState::Plaintext))
}

/// Typed errors returned when the local encrypted database cannot be unlocked.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum DbUnlockError {
    #[error("database encryption key is missing from the system credential store")]
    KeyMissing,

    #[error("system credential store is unavailable: {0}")]
    KeyStoreUnavailable(String),

    #[error("database encryption key did not unlock the local mail cache")]
    WrongKey,

    #[error("database open failed: {0}")]
    OpenFailed(String),

    #[error("database schema version {found} is newer than supported version {supported}")]
    NewerSchemaVersion { found: i64, supported: i64 },
}

impl DbUnlockError {
    pub fn reason_code(&self) -> &'static str {
        match self {
            Self::KeyMissing => "key_missing",
            Self::KeyStoreUnavailable(_) => "key_store_unavailable",
            Self::WrongKey => "wrong_key",
            Self::OpenFailed(_) => "open_failed",
            Self::NewerSchemaVersion { .. } => "newer_schema_version",
        }
    }
}

/// Migration progress phases reported to the caller's optional progress callback.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationPhase {
    Starting,
    Checkpointing,
    Exporting,
    Verifying,
    PersistingKey,
    Swapping,
    CleaningUp,
    Completed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MigrationProgress {
    pub phase: MigrationPhase,
    pub elapsed_ms: u64,
}

/// Outcome of [`open_or_migrate_encrypted_db`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DbOpenStatus {
    /// Fresh install (or newly wiped cache): generated/verified key and created encrypted DB.
    FreshInstall,
    /// Existing encrypted database unlocked cleanly.
    OpenedEncrypted,
    /// Existing plaintext database migrated cleanly to SQLCipher on this launch.
    MigratedToEncrypted,
    /// Plaintext migration failed before the atomic swap; intact plaintext DB was opened
    /// for this launch so mail remains usable and migration will retry next launch.
    PlaintextFallback { reason: String },
}

/// Result returned by [`open_or_migrate_encrypted_db`] and [`reset_encrypted_database`].
pub struct EncryptedDbOpenResult {
    pub db: Database,
    pub status: DbOpenStatus,
    pub key: Option<DbKey>,
}

impl fmt::Debug for EncryptedDbOpenResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EncryptedDbOpenResult")
            .field("status", &self.status)
            .field("key", &self.key)
            .finish()
    }
}

/// Fault-injection hook points covering every stage of plaintext-to-encrypted migration.
///
/// Exposed for integration and child-process crash tests; production callers pass `None`.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationFaultPoint {
    AfterStagingCreated,
    MidExport,
    AfterExportBeforeVerify,
    AfterVerifyBeforeKeyPersist,
    AfterKeyPersistBeforeSwap,
    AfterSwapBeforeSidecarDelete,
    AfterSidecarDelete,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DbSummary {
    user_version: i64,
    explicit_index_count: i64,
    table_counts: BTreeMap<String, i64>,
}

/// Applies the raw 256-bit SQLCipher key as the very first statement on `conn`,
/// followed immediately by `PRAGMA temp_store = MEMORY;`.
///
/// Error strings are deliberately sanitized so key material can never appear in
/// error messages or logs even if SQLite returns a statement error.
pub(crate) fn apply_sqlcipher_key(
    conn: &Connection,
    key: &DbKey,
) -> std::result::Result<(), String> {
    let raw_key = key.to_sqlcipher_raw_key();
    let pragma_sql = Zeroizing::new(format!("PRAGMA key = \"{}\";", raw_key.as_str()));
    if let Err(err) = conn.execute_batch(pragma_sql.as_str()) {
        let code = match err {
            rusqlite::Error::SqliteFailure(ffi_err, _) => format!("{:?}", ffi_err.code),
            _ => "sqlite_error".to_string(),
        };
        return Err(format!("failed applying SQLCipher key ({code})"));
    }
    conn.pragma_update(None, "temp_store", "MEMORY")
        .map_err(|e| format!("failed setting PRAGMA temp_store = MEMORY: {e}"))?;
    Ok(())
}

/// Verifies that `conn` can decrypt page 1 (or is a valid newly created empty DB)
/// without writing any bytes to disk.
pub(crate) fn verify_key_unlocks(conn: &Connection) -> std::result::Result<(), DbUnlockError> {
    match conn.query_row("SELECT count(*) FROM sqlite_master", [], |row| {
        row.get::<_, i64>(0)
    }) {
        Ok(_) => Ok(()),
        Err(err) if is_wrong_key_sqlite_error(&err) => Err(DbUnlockError::WrongKey),
        Err(err) => Err(DbUnlockError::OpenFailed(format!(
            "failed verifying encrypted database: {err}"
        ))),
    }
}

fn is_wrong_key_sqlite_error(err: &rusqlite::Error) -> bool {
    match err {
        rusqlite::Error::SqliteFailure(ffi_err, _) => matches!(
            ffi_err.code,
            ErrorCode::NotADatabase | ErrorCode::DatabaseCorrupt | ErrorCode::AuthorizationForStatementDenied
        ),
        _ => false,
    }
}

/// Returns the SQLCipher library version string reported by `PRAGMA cipher_version`.
pub fn sqlcipher_version() -> Result<String> {
    let conn = Connection::open_in_memory()?;
    let version: String = conn.pragma_query_value(None, "cipher_version", |row| row.get(0))?;
    Ok(version)
}

/// Primary startup entry point implementing the 4-state startup machine and crash-safe
/// plaintext-to-encrypted migration.
pub fn open_or_migrate_encrypted_db(
    db_path: &Path,
    key_store: &dyn DbKeyStore,
    progress: Option<&dyn Fn(MigrationProgress)>,
) -> std::result::Result<EncryptedDbOpenResult, DbUnlockError> {
    open_or_migrate_encrypted_db_with_fault_hook(db_path, key_store, progress, None)
}

/// Convenience wrapper for [`open_or_migrate_encrypted_db`] accepting a [`SecretStore`].
pub fn open_or_migrate_encrypted_db_with_secrets(
    db_path: &Path,
    secrets: Arc<dyn SecretStore>,
    progress: Option<&dyn Fn(MigrationProgress)>,
) -> std::result::Result<EncryptedDbOpenResult, DbUnlockError> {
    let key_store = SecretStoreDbKeyStore::new(secrets);
    open_or_migrate_encrypted_db(db_path, &key_store, progress)
}

/// Opens an existing SQLCipher-encrypted database for the headless `--background-send` helper.
///
/// Unlike [`open_or_migrate_encrypted_db`], the background helper enforces strict safety rules:
/// - [`DbFileState::Missing`] -> returns `Ok(None)` without creating a DB, generating a key, or touching Keychain.
/// - [`DbFileState::Plaintext`] -> returns `Err(DbUnlockError::OpenFailed("database not yet encrypted"))`
///   without running plaintext migration or writing plaintext files (AC 101).
/// - [`DbFileState::Encrypted`] -> unlocks with the existing key and refuses without modifying the file
///   if the DB schema version exceeds [`crate::db::LATEST_MIGRATION_VERSION`] (AC 107).
pub fn open_encrypted_db_for_background_helper(
    db_path: &Path,
    key_store: &dyn DbKeyStore,
) -> std::result::Result<Option<Database>, DbUnlockError> {
    let file_state = inspect_db_file(db_path).map_err(|e| {
        DbUnlockError::OpenFailed(format!("failed inspecting database header: {e}"))
    })?;

    match file_state {
        DbFileState::Missing => Ok(None),
        DbFileState::Plaintext => Err(DbUnlockError::OpenFailed(
            "database not yet encrypted".to_string(),
        )),
        DbFileState::Encrypted => match key_store.load_key() {
            KeyLookup::Found(key) => {
                recover_post_swap_artifacts(db_path)?;
                let db = Database::open_encrypted_with_key_no_newer_schema(
                    db_path,
                    &key,
                    crate::db::LATEST_MIGRATION_VERSION,
                )?;
                Ok(Some(db))
            }
            KeyLookup::NotFound => Err(DbUnlockError::KeyMissing),
            KeyLookup::StoreError(msg) => Err(DbUnlockError::KeyStoreUnavailable(msg)),
        },
    }
}

/// Convenience wrapper for [`open_encrypted_db_for_background_helper`] accepting a [`SecretStore`].
pub fn open_encrypted_db_for_background_helper_with_secrets(
    db_path: &Path,
    secrets: Arc<dyn SecretStore>,
) -> std::result::Result<Option<Database>, DbUnlockError> {
    let key_store = SecretStoreDbKeyStore::new(secrets);
    open_encrypted_db_for_background_helper(db_path, &key_store)
}

fn recover_post_swap_artifacts(db_path: &Path) -> std::result::Result<(), DbUnlockError> {
    let swap_marker = swap_marker_path(db_path);
    let staging = staging_path(db_path);
    if swap_marker.exists() {
        // Previous launch crashed AFTER atomic swap of the encrypted DB into place,
        // BEFORE deleting leftover plaintext sidecars (-wal/-shm/-journal) or the marker.
        // Deleting those plaintext sidecars BEFORE opening prevents SQLCipher from
        // attempting to replay plaintext WAL/journal frames onto the encrypted DB.
        // Only remove the swap marker once all sidecars are confirmed gone; if a sidecar
        // cannot be removed (e.g. transient AV lock), keep the marker and fail safely
        // rather than opening the encrypted DB alongside a stale plaintext WAL/journal.
        cleanup_sidecars_strict_with_retry(db_path).map_err(|e| {
            DbUnlockError::OpenFailed(format!(
                "could not remove leftover plaintext sidecar files after encryption swap: {e}"
            ))
        })?;
        let _ = std::fs::remove_file(&swap_marker);
    }
    if staging.exists() {
        cleanup_file_and_sidecars_best_effort(&staging);
    }
    Ok(())
}

/// Explicitly wipes ONLY the local database file (plus SQLite sidecars and migration staging
/// files), generates and verifies a fresh 256-bit key in `key_store`, and creates a brand-new
/// encrypted database.
///
/// Other entries in the credential store (OAuth tokens, IMAP passwords, AI keys) are untouched.
pub fn reset_encrypted_database(
    db_path: &Path,
    key_store: &dyn DbKeyStore,
) -> std::result::Result<EncryptedDbOpenResult, DbUnlockError> {
    // Generate and persist + verify the replacement key BEFORE deleting the existing DB file,
    // so if the OS credential store is still locked/unavailable we do not destroy local data.
    let key = DbKey::generate().map_err(|e| DbUnlockError::OpenFailed(e.to_string()))?;
    persist_and_verify_key(key_store, &key)?;

    cleanup_all_db_artifacts(db_path).map_err(|e| {
        DbUnlockError::OpenFailed(format!(
            "failed removing local database files during reset: {e}"
        ))
    })?;

    let db = Database::open_encrypted_with_key(db_path, &key)?;
    Ok(EncryptedDbOpenResult {
        db,
        status: DbOpenStatus::FreshInstall,
        key: Some(key),
    })
}

/// Convenience wrapper for [`reset_encrypted_database`] accepting a [`SecretStore`].
pub fn reset_encrypted_database_with_secrets(
    db_path: &Path,
    secrets: Arc<dyn SecretStore>,
) -> std::result::Result<EncryptedDbOpenResult, DbUnlockError> {
    let key_store = SecretStoreDbKeyStore::new(secrets);
    reset_encrypted_database(db_path, &key_store)
}

/// Startup and migration entry point with an optional deterministic fault-injection hook
/// used by integration and crash-recovery tests.
#[doc(hidden)]
pub fn open_or_migrate_encrypted_db_with_fault_hook(
    db_path: &Path,
    key_store: &dyn DbKeyStore,
    progress: Option<&dyn Fn(MigrationProgress)>,
    fault_hook: Option<&dyn Fn(MigrationFaultPoint) -> std::result::Result<(), String>>,
) -> std::result::Result<EncryptedDbOpenResult, DbUnlockError> {
    let file_state = inspect_db_file(db_path).map_err(|e| {
        DbUnlockError::OpenFailed(format!("failed inspecting database header: {e}"))
    })?;
    let key_lookup = key_store.load_key();

    match (file_state, key_lookup) {
        // State 1a: Fresh install (no DB, no key) -> generate, persist & verify key, create encrypted DB.
        (DbFileState::Missing, KeyLookup::NotFound) => {
            cleanup_migration_artifacts(db_path);
            cleanup_sidecars_best_effort(db_path);
            let key = DbKey::generate().map_err(|e| DbUnlockError::OpenFailed(e.to_string()))?;
            persist_and_verify_key(key_store, &key)?;
            let db = Database::open_encrypted_with_key(db_path, &key)?;
            Ok(EncryptedDbOpenResult {
                db,
                status: DbOpenStatus::FreshInstall,
                key: Some(key),
            })
        }

        // State 1b: No DB on disk, valid key already in store -> reuse key and create encrypted DB.
        (DbFileState::Missing, KeyLookup::Found(key)) => {
            cleanup_migration_artifacts(db_path);
            cleanup_sidecars_best_effort(db_path);
            let db = Database::open_encrypted_with_key(db_path, &key)?;
            Ok(EncryptedDbOpenResult {
                db,
                status: DbOpenStatus::FreshInstall,
                key: Some(key),
            })
        }

        // Fresh install with inaccessible key store -> never create an unencrypted DB silently.
        (DbFileState::Missing, KeyLookup::StoreError(msg)) => {
            Err(DbUnlockError::KeyStoreUnavailable(msg))
        }

        // State 2a/2b: Plaintext DB -> crash-safe migration (fresh key or resume with persisted key).
        (DbFileState::Plaintext, KeyLookup::NotFound) => {
            migrate_plaintext_with_fallback(db_path, key_store, None, progress, fault_hook)
        }
        (DbFileState::Plaintext, KeyLookup::Found(existing_key)) => {
            migrate_plaintext_with_fallback(
                db_path,
                key_store,
                Some(existing_key),
                progress,
                fault_hook,
            )
        }

        // Plaintext DB when credential store is temporarily unavailable -> fall back to intact
        // plaintext DB for this launch and retry migration next launch.
        (DbFileState::Plaintext, KeyLookup::StoreError(msg)) => {
            tracing::warn!(
                reason = %msg,
                "credential store unavailable during plaintext-to-encrypted migration; opening intact plaintext DB and retrying on next launch"
            );
            cleanup_migration_artifacts(db_path);
            let db = Database::open_file(db_path)
                .map_err(|e| DbUnlockError::OpenFailed(format!("plaintext fallback failed: {e}")))?;
            Ok(EncryptedDbOpenResult {
                db,
                status: DbOpenStatus::PlaintextFallback { reason: msg },
                key: None,
            })
        }

        // State 3: Key present + encrypted DB -> recover any post-swap crash leftovers, then unlock.
        (DbFileState::Encrypted, KeyLookup::Found(key)) => {
            recover_post_swap_artifacts(db_path)?;
            let db = Database::open_encrypted_with_key(db_path, &key)?;
            Ok(EncryptedDbOpenResult {
                db,
                status: DbOpenStatus::OpenedEncrypted,
                key: Some(key),
            })
        }

        // State 4a: Encrypted DB + missing key -> NEVER generate a key or touch the DB file.
        (DbFileState::Encrypted, KeyLookup::NotFound) => Err(DbUnlockError::KeyMissing),

        // State 4b: Encrypted DB + key store unavailable -> NEVER treat as NotFound or touch DB.
        (DbFileState::Encrypted, KeyLookup::StoreError(msg)) => {
            Err(DbUnlockError::KeyStoreUnavailable(msg))
        }
    }
}

enum MigrationStepError {
    /// Simulated crash injected by test hook: return immediately without cleanup/fallback.
    InjectedFault(String),
    /// Genuine pre-swap runtime failure: safe to clean up staging and open intact plaintext DB.
    PreSwapFailure(String),
    /// Fatal failure after atomic swap (DB is already encrypted on disk).
    PostSwapFailure(DbUnlockError),
}

fn migrate_plaintext_with_fallback(
    db_path: &Path,
    key_store: &dyn DbKeyStore,
    existing_key: Option<DbKey>,
    progress: Option<&dyn Fn(MigrationProgress)>,
    fault_hook: Option<&dyn Fn(MigrationFaultPoint) -> std::result::Result<(), String>>,
) -> std::result::Result<EncryptedDbOpenResult, DbUnlockError> {
    match run_plaintext_migration(db_path, key_store, existing_key, progress, fault_hook) {
        Ok(result) => Ok(result),
        Err(MigrationStepError::InjectedFault(msg)) => Err(DbUnlockError::OpenFailed(msg)),
        Err(MigrationStepError::PostSwapFailure(err)) => Err(err),
        Err(MigrationStepError::PreSwapFailure(reason)) => {
            tracing::warn!(
                reason = %reason,
                "plaintext-to-encrypted migration failed before swap; falling back to intact plaintext DB"
            );
            cleanup_migration_artifacts(db_path);
            let db = Database::open_file(db_path).map_err(|e| {
                DbUnlockError::OpenFailed(format!(
                    "migration failed ({reason}) and plaintext fallback open failed: {e}"
                ))
            })?;
            Ok(EncryptedDbOpenResult {
                db,
                status: DbOpenStatus::PlaintextFallback { reason },
                key: None,
            })
        }
    }
}

fn run_plaintext_migration(
    db_path: &Path,
    key_store: &dyn DbKeyStore,
    existing_key: Option<DbKey>,
    progress: Option<&dyn Fn(MigrationProgress)>,
    fault_hook: Option<&dyn Fn(MigrationFaultPoint) -> std::result::Result<(), String>>,
) -> std::result::Result<EncryptedDbOpenResult, MigrationStepError> {
    let started = Instant::now();
    let emit = |phase: MigrationPhase| {
        if let Some(cb) = progress {
            let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            cb(MigrationProgress { phase, elapsed_ms });
        }
    };
    let check_fault = |point: MigrationFaultPoint| -> std::result::Result<(), MigrationStepError> {
        if let Some(hook) = fault_hook {
            if let Err(msg) = hook(point) {
                return Err(MigrationStepError::InjectedFault(msg));
            }
        }
        Ok(())
    };

    emit(MigrationPhase::Starting);

    let staging = staging_path(db_path);
    let swap_marker = swap_marker_path(db_path);

    // Step A: Checkpoint plaintext WAL and capture exact source summary.
    emit(MigrationPhase::Checkpointing);
    let source_conn = open_plaintext_source(db_path).map_err(MigrationStepError::PreSwapFailure)?;
    checkpoint_plaintext_wal(&source_conn).map_err(MigrationStepError::PreSwapFailure)?;
    let source_summary =
        collect_db_summary(&source_conn).map_err(MigrationStepError::PreSwapFailure)?;

    // Step B: Resume fast-path if a previous launch already persisted the key and produced a
    // verified staging file right before crashing prior to atomic swap.
    if let Some(ref persisted_key) = existing_key {
        if staging.exists() {
            drop(source_conn);
            if verify_staging_db(&staging, persisted_key, &source_summary).is_ok() {
                fsync_file(&staging).map_err(|e| {
                    MigrationStepError::PreSwapFailure(format!("failed syncing staging file: {e}"))
                })?;
                return finalize_swap_and_open(
                    db_path,
                    &staging,
                    &swap_marker,
                    persisted_key.clone(),
                    &emit,
                    &check_fault,
                );
            }
            // Stale or corrupt staging file: clean up and re-export cleanly below.
            cleanup_file_and_sidecars_best_effort(&staging);
            let _ = std::fs::remove_file(&swap_marker);
            let source_conn =
                open_plaintext_source(db_path).map_err(MigrationStepError::PreSwapFailure)?;
            checkpoint_plaintext_wal(&source_conn).map_err(MigrationStepError::PreSwapFailure)?;
            return export_verify_persist_swap(
                db_path,
                source_conn,
                &source_summary,
                key_store,
                persisted_key.clone(),
                &staging,
                &swap_marker,
                &emit,
                &check_fault,
                fault_hook,
            );
        }
    }

    // No reusable verified staging file: clean any stale staging/marker artifacts first.
    cleanup_file_and_sidecars_best_effort(&staging);
    let _ = std::fs::remove_file(&swap_marker);

    let key = match existing_key {
        Some(k) => k,
        None => DbKey::generate()
            .map_err(|e| MigrationStepError::PreSwapFailure(e.to_string()))?,
    };

    export_verify_persist_swap(
        db_path,
        source_conn,
        &source_summary,
        key_store,
        key,
        &staging,
        &swap_marker,
        &emit,
        &check_fault,
        fault_hook,
    )
}

#[allow(clippy::too_many_arguments)]
fn export_verify_persist_swap(
    db_path: &Path,
    mut source_conn: Connection,
    source_summary: &DbSummary,
    key_store: &dyn DbKeyStore,
    key: DbKey,
    staging: &Path,
    swap_marker: &Path,
    emit: &dyn Fn(MigrationPhase),
    check_fault: &dyn Fn(MigrationFaultPoint) -> std::result::Result<(), MigrationStepError>,
    fault_hook: Option<&dyn Fn(MigrationFaultPoint) -> std::result::Result<(), String>>,
) -> std::result::Result<EncryptedDbOpenResult, MigrationStepError> {
    // Step C: Export plaintext DB into staging encrypted file via sqlcipher_export.
    emit(MigrationPhase::Exporting);
    let staging_str = staging.to_str().ok_or_else(|| {
        MigrationStepError::PreSwapFailure("staging database path is not valid UTF-8".to_string())
    })?;

    let raw_key = key.to_sqlcipher_raw_key();
    source_conn
        .execute(
            "ATTACH DATABASE ?1 AS encrypted KEY ?2",
            rusqlite::params![staging_str, raw_key.as_str()],
        )
        .map_err(|e| {
            MigrationStepError::PreSwapFailure(format!("failed attaching encrypted staging DB: {e}"))
        })?;
    drop(raw_key);

    // Ensure staging file exists on disk at AfterStagingCreated fault point.
    if !staging.exists() {
        let _ = OpenOptions::new().create_new(true).write(true).open(staging);
    }
    check_fault(MigrationFaultPoint::AfterStagingCreated)?;

    let export_result = run_sqlcipher_export_with_hook(&mut source_conn, fault_hook);
    match export_result {
        Ok(()) => {}
        Err(ExportOutcome::InjectedFault(msg)) => {
            return Err(MigrationStepError::InjectedFault(msg));
        }
        Err(ExportOutcome::SqliteError(msg)) => {
            let _ = source_conn.execute_batch("DETACH DATABASE encrypted;");
            return Err(MigrationStepError::PreSwapFailure(msg));
        }
    }

    // Preserve PRAGMA user_version explicitly (sqlcipher_export does not copy user_version).
    source_conn
        .execute_batch(&format!(
            "PRAGMA encrypted.user_version = {};",
            source_summary.user_version
        ))
        .map_err(|e| {
            MigrationStepError::PreSwapFailure(format!(
                "failed preserving user_version in encrypted staging DB: {e}"
            ))
        })?;

    source_conn
        .execute_batch("DETACH DATABASE encrypted;")
        .map_err(|e| {
            MigrationStepError::PreSwapFailure(format!(
                "failed detaching encrypted staging DB: {e}"
            ))
        })?;
    drop(source_conn);

    // Step D: fsync staging file to durable storage before verification/swap.
    fsync_file(staging).map_err(|e| {
        MigrationStepError::PreSwapFailure(format!("failed syncing encrypted staging file: {e}"))
    })?;
    cleanup_sidecars_best_effort(staging);

    check_fault(MigrationFaultPoint::AfterExportBeforeVerify)?;

    // Step E: Verify staging file on a fresh keyed connection.
    emit(MigrationPhase::Verifying);
    verify_staging_db(staging, &key, source_summary)
        .map_err(MigrationStepError::PreSwapFailure)?;

    check_fault(MigrationFaultPoint::AfterVerifyBeforeKeyPersist)?;

    // Step F: Persist key in OS credential store AND verify read-back matches BEFORE swap.
    emit(MigrationPhase::PersistingKey);
    persist_and_verify_key(key_store, &key)
        .map_err(|e| MigrationStepError::PreSwapFailure(e.to_string()))?;

    check_fault(MigrationFaultPoint::AfterKeyPersistBeforeSwap)?;

    // Steps G & H: Write swap marker, atomic swap, fsync parent dir, delete plaintext sidecars.
    finalize_swap_and_open(db_path, staging, swap_marker, key, emit, check_fault)
}

enum ExportOutcome {
    InjectedFault(String),
    SqliteError(String),
}

fn run_sqlcipher_export_with_hook(
    conn: &mut Connection,
    fault_hook: Option<&dyn Fn(MigrationFaultPoint) -> std::result::Result<(), String>>,
) -> std::result::Result<(), ExportOutcome> {
    if let Some(hook) = fault_hook {
        // Test-only path: use a progress handler to fire `MidExport` while SQLite is actively
        // executing `sqlcipher_export('encrypted')`.
        // Since `rusqlite::Connection::progress_handler` requires `'static` closure, we run a
        // short probe first: if `hook(MidExport)` would not fail, don't interrupt SQLite.
        // Wait: for child-process kill tests, `hook(MidExport)` itself aborts/kills the process
        // ONLY once SQLite has started writing encrypted pages! To support both in-process
        // errors AND mid-export process termination safely without `'static` lifetimes, we check
        // whether the staging DB has started receiving pages using a 2-step approach:
        // Execute `sqlcipher_export` via `query_row`, and use a small progress_handler counter
        // backed by a thread-local hook pointer scoped strictly to this function call with a
        // Drop guard that clears both the progress handler and the thread-local before returning.
        struct ScopedMidExportGuard<'a> {
            conn: &'a mut Connection,
        }
        impl Drop for ScopedMidExportGuard<'_> {
            fn drop(&mut self) {
                let _ = self.conn.progress_handler(0, None::<fn() -> bool>);
                MID_EXPORT_HOOK.with(|cell| {
                    cell.set(None);
                });
            }
        }

        // Store the trait-object pointer for the exact duration of this call only,
        // guaranteed to be cleared by `guard` on both normal return and unwind.
        let hook_ptr: *const dyn Fn(MigrationFaultPoint) -> std::result::Result<(), String> = hook;
        // Transmute only the lifetime of the raw pointer for thread-local storage;
        // `guard` unconditionally clears it before `hook` borrows end.
        #[allow(clippy::type_complexity)]
        let static_ptr: *const (dyn Fn(MigrationFaultPoint) -> std::result::Result<(), String>
                    + 'static) = unsafe { std::mem::transmute(hook_ptr) };

        MID_EXPORT_HOOK.with(|cell| {
            cell.set(Some(static_ptr));
        });
        let guard = ScopedMidExportGuard { conn };

        let fault_msg: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let fault_msg_cb = Arc::clone(&fault_msg);
        let fired = Arc::new(AtomicBool::new(false));
        let fired_cb = Arc::clone(&fired);

        guard
            .conn
            .progress_handler(
                200,
                Some(move || {
                    if fired_cb.swap(true, Ordering::SeqCst) {
                        return false;
                    }
                    let ptr_opt = MID_EXPORT_HOOK.with(|cell| cell.get());
                    if let Some(ptr) = ptr_opt {
                        // SAFETY: `guard` keeps `hook` alive for the entire duration that
                        // `MID_EXPORT_HOOK` holds `Some(ptr)` and clears both on drop.
                        let hook_ref = unsafe { &*ptr };
                        if let Err(msg) = hook_ref(MigrationFaultPoint::MidExport) {
                            if let Ok(mut slot) = fault_msg_cb.lock() {
                                *slot = Some(msg);
                            }
                            return true; // Interrupt SQLite mid-export!
                        }
                    }
                    false
                }),
            )
            .map_err(|e| {
                ExportOutcome::SqliteError(format!("failed installing progress handler: {e}"))
            })?;

        let res = guard
            .conn
            .query_row("SELECT sqlcipher_export('encrypted')", [], |_| Ok(()));
        drop(guard);

        if let Some(msg) = fault_msg.lock().ok().and_then(|mut g| g.take()) {
            return Err(ExportOutcome::InjectedFault(msg));
        }

        // If the DB was so tiny that fewer than 25 VM ops ran before completion, fire `MidExport`
        // once so deterministic fault tests on tiny DBs still exercise the fault point.
        if !fired.load(Ordering::SeqCst) {
            if let Err(msg) = hook(MigrationFaultPoint::MidExport) {
                return Err(ExportOutcome::InjectedFault(msg));
            }
        }

        res.map_err(|e| ExportOutcome::SqliteError(format!("sqlcipher_export failed: {e}")))
    } else {
        conn.query_row("SELECT sqlcipher_export('encrypted')", [], |_| Ok(()))
            .map_err(|e| ExportOutcome::SqliteError(format!("sqlcipher_export failed: {e}")))
    }
}

thread_local! {
    #[allow(clippy::type_complexity)]
    static MID_EXPORT_HOOK: std::cell::Cell<
        Option<*const (dyn Fn(MigrationFaultPoint) -> std::result::Result<(), String> + 'static)>
    > = const { std::cell::Cell::new(None) };
}

fn finalize_swap_and_open(
    db_path: &Path,
    staging: &Path,
    swap_marker: &Path,
    key: DbKey,
    emit: &dyn Fn(MigrationPhase),
    check_fault: &dyn Fn(MigrationFaultPoint) -> std::result::Result<(), MigrationStepError>,
) -> std::result::Result<EncryptedDbOpenResult, MigrationStepError> {
    // Step G: Write swap marker, atomically replace db_path with staging, fsync parent dir.
    emit(MigrationPhase::Swapping);
    write_and_fsync_file(swap_marker, b"swapping\n").map_err(|e| {
        MigrationStepError::PreSwapFailure(format!("failed writing swap marker: {e}"))
    })?;

    atomic_replace_file(staging, db_path).map_err(|e| {
        let _ = std::fs::remove_file(swap_marker);
        MigrationStepError::PreSwapFailure(format!(
            "failed atomically swapping encrypted database into place: {e}"
        ))
    })?;

    check_fault(MigrationFaultPoint::AfterSwapBeforeSidecarDelete)?;

    // Step H: Delete plaintext WAL/SHM/journal sidecars and remove swap marker only once
    // all leftover plaintext sidecars are confirmed removed.
    emit(MigrationPhase::CleaningUp);
    let sidecars_cleared = match cleanup_sidecars_strict_with_retry(db_path) {
        Ok(()) => true,
        Err(err) => {
            tracing::warn!(
                error = %err,
                "leftover plaintext sidecars could not be removed immediately after swap; retaining swap marker for retry"
            );
            false
        }
    };

    check_fault(MigrationFaultPoint::AfterSidecarDelete)?;

    if !sidecars_cleared {
        return Err(MigrationStepError::PostSwapFailure(
            DbUnlockError::OpenFailed(
                "could not remove leftover plaintext sidecar files after encryption swap"
                    .to_string(),
            ),
        ));
    }

    let _ = std::fs::remove_file(swap_marker);
    emit(MigrationPhase::Completed);

    let db = Database::open_encrypted_with_key(db_path, &key)
        .map_err(MigrationStepError::PostSwapFailure)?;
    Ok(EncryptedDbOpenResult {
        db,
        status: DbOpenStatus::MigratedToEncrypted,
        key: Some(key),
    })
}

fn persist_and_verify_key(
    key_store: &dyn DbKeyStore,
    key: &DbKey,
) -> std::result::Result<(), DbUnlockError> {
    key_store
        .store_key(key)
        .map_err(DbUnlockError::KeyStoreUnavailable)?;

    match key_store.load_key() {
        KeyLookup::Found(readback) if readback == *key => Ok(()),
        KeyLookup::Found(_) => Err(DbUnlockError::KeyStoreUnavailable(
            "database key read-back verification did not match stored key".to_string(),
        )),
        KeyLookup::NotFound => Err(DbUnlockError::KeyStoreUnavailable(
            "database key was not found on read-back verification".to_string(),
        )),
        KeyLookup::StoreError(msg) => Err(DbUnlockError::KeyStoreUnavailable(format!(
            "database key read-back verification failed: {msg}"
        ))),
    }
}

fn open_plaintext_source(path: &Path) -> std::result::Result<Connection, String> {
    // Include SQLITE_OPEN_CREATE so `ATTACH DATABASE ... AS encrypted` can create the
    // new staging file (SQLite inherits the main connection's create flag for ATTACH).
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
        | OpenFlags::SQLITE_OPEN_CREATE
        | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags)
        .map_err(|e| format!("failed opening plaintext database for migration: {e}"))?;
    let _ = conn.busy_timeout(Duration::from_secs(5));
    conn.pragma_update(None, "temp_store", "MEMORY")
        .map_err(|e| format!("failed setting temp_store=MEMORY on source DB: {e}"))?;
    Ok(conn)
}

fn checkpoint_plaintext_wal(conn: &Connection) -> std::result::Result<(), String> {
    for attempt in 0..5 {
        let (busy, _log, _checkpointed): (i64, i64, i64) = conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .map_err(|e| format!("PRAGMA wal_checkpoint(TRUNCATE) failed: {e}"))?;
        if busy == 0 {
            return Ok(());
        }
        if attempt < 4 {
            std::thread::sleep(Duration::from_millis(50 * (attempt + 1)));
        }
    }
    Err("PRAGMA wal_checkpoint(TRUNCATE) remained busy after retries".to_string())
}

fn quote_sqlite_ident(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

fn collect_db_summary(conn: &Connection) -> std::result::Result<DbSummary, String> {
    let user_version: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|e| format!("PRAGMA user_version failed: {e}"))?;

    let explicit_index_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .map_err(|e| format!("index count query failed: {e}"))?;

    let mut stmt = conn
        .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .map_err(|e| format!("table list query failed: {e}"))?;
    let table_names: Vec<String> = stmt
        .query_map([], |row| row.get(0))
        .map_err(|e| format!("table list iteration failed: {e}"))?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|e| format!("table name read failed: {e}"))?;
    drop(stmt);

    let mut table_counts = BTreeMap::new();
    for table in table_names {
        let sql = format!("SELECT COUNT(*) FROM {}", quote_sqlite_ident(&table));
        let count: i64 = conn
            .query_row(&sql, [], |row| row.get(0))
            .map_err(|e| format!("row count query for table '{table}' failed: {e}"))?;
        table_counts.insert(table, count);
    }

    Ok(DbSummary {
        user_version,
        explicit_index_count,
        table_counts,
    })
}

fn verify_staging_db(
    staging_path: &Path,
    key: &DbKey,
    expected: &DbSummary,
) -> std::result::Result<(), String> {
    match inspect_db_file(staging_path) {
        Ok(DbFileState::Encrypted) => {}
        Ok(DbFileState::Plaintext) => {
            return Err("staging database header is still plaintext SQLite".to_string());
        }
        Ok(DbFileState::Missing) => {
            return Err("staging database is missing or empty".to_string());
        }
        Err(e) => {
            return Err(format!("failed reading staging database header: {e}"));
        }
    }

    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(staging_path, flags)
        .map_err(|e| format!("failed opening encrypted staging DB for verification: {e}"))?;
    let _ = conn.busy_timeout(Duration::from_secs(5));
    apply_sqlcipher_key(&conn, key)?;

    // 1. SQLCipher page-level HMAC verification.
    {
        let mut stmt = conn
            .prepare("PRAGMA cipher_integrity_check")
            .map_err(|e| format!("PRAGMA cipher_integrity_check prepare failed: {e}"))?;
        let issues: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| format!("PRAGMA cipher_integrity_check query failed: {e}"))?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| format!("PRAGMA cipher_integrity_check read failed: {e}"))?;
        if !issues.is_empty() {
            return Err(format!("PRAGMA cipher_integrity_check reported {} issue(s)", issues.len()));
        }
    }

    // 2. SQLite B-tree structural integrity verification.
    {
        let mut stmt = conn
            .prepare("PRAGMA integrity_check")
            .map_err(|e| format!("PRAGMA integrity_check prepare failed: {e}"))?;
        let results: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| format!("PRAGMA integrity_check query failed: {e}"))?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| format!("PRAGMA integrity_check read failed: {e}"))?;
        if results.len() != 1 || results[0] != "ok" {
            return Err(format!("PRAGMA integrity_check failed: {results:?}"));
        }
    }

    // 3. Exact user_version, explicit index count, and per-table row count match.
    let actual = collect_db_summary(&conn)?;
    if actual != *expected {
        return Err(format!(
            "encrypted staging DB summary mismatch: expected user_version={} tables={} indexes={}, got user_version={} tables={} indexes={}",
            expected.user_version,
            expected.table_counts.len(),
            expected.explicit_index_count,
            actual.user_version,
            actual.table_counts.len(),
            actual.explicit_index_count,
        ));
    }

    Ok(())
}

/// Path of the migration staging file next to `db_path` (e.g. `hearth.db.enc`).
pub fn staging_path(db_path: &Path) -> PathBuf {
    append_suffix(db_path, STAGING_SUFFIX)
}

/// Path of the swap-in-progress marker file next to `db_path` (e.g. `hearth.db.enc.swapping`).
pub(crate) fn swap_marker_path(db_path: &Path) -> PathBuf {
    append_suffix(db_path, SWAP_MARKER_SUFFIX)
}

fn append_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

fn cleanup_sidecars_strict_with_retry(db_path: &Path) -> std::result::Result<(), String> {
    let mut last_err: Option<String> = None;
    for attempt in 0..5u64 {
        let mut all_gone = true;
        for suffix in SQLITE_SIDECAR_SUFFIXES {
            let p = append_suffix(db_path, suffix);
            if !p.exists() {
                continue;
            }
            match std::fs::remove_file(&p) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    all_gone = false;
                    last_err = Some(format!("'{}': {err}", p.display()));
                }
            }
        }
        if all_gone {
            return Ok(());
        }
        if attempt < 4 {
            std::thread::sleep(Duration::from_millis(25 * (1 << attempt)));
        }
    }
    Err(last_err.unwrap_or_else(|| "leftover sidecar file still exists".to_string()))
}

fn cleanup_sidecars_best_effort(db_path: &Path) {
    for suffix in SQLITE_SIDECAR_SUFFIXES {
        let p = append_suffix(db_path, suffix);
        if p.exists() {
            if let Err(err) = std::fs::remove_file(&p) {
                tracing::warn!(
                    path = %p.display(),
                    error = %err,
                    "could not remove SQLite sidecar file"
                );
            }
        }
    }
}

fn cleanup_file_and_sidecars_best_effort(path: &Path) {
    if path.exists() {
        if let Err(err) = std::fs::remove_file(path) {
            tracing::warn!(
                path = %path.display(),
                error = %err,
                "could not remove database file"
            );
        }
    }
    cleanup_sidecars_best_effort(path);
}

fn cleanup_migration_artifacts(db_path: &Path) {
    cleanup_file_and_sidecars_best_effort(&staging_path(db_path));
    let marker = swap_marker_path(db_path);
    if marker.exists() {
        let _ = std::fs::remove_file(&marker);
    }
}

fn cleanup_all_db_artifacts(db_path: &Path) -> std::io::Result<()> {
    cleanup_migration_artifacts(db_path);
    for suffix in SQLITE_SIDECAR_SUFFIXES {
        let p = append_suffix(db_path, suffix);
        if p.exists() {
            std::fs::remove_file(&p)?;
        }
    }
    match std::fs::remove_file(db_path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn fsync_file(path: &Path) -> std::io::Result<()> {
    // Open with write access so Windows `FlushFileBuffers` (`sync_all`) succeeds
    // (Win32 `FlushFileBuffers` fails with `ERROR_ACCESS_DENIED` on read-only handles).
    let file = OpenOptions::new().read(true).write(true).open(path)?;
    file.sync_all()
}

fn write_and_fsync_file(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(path)?;
    file.write_all(contents)?;
    file.sync_all()?;
    Ok(())
}

#[cfg(unix)]
fn atomic_replace_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::rename(src, dst)?;
    if let Some(parent) = dst.parent() {
        if !parent.as_os_str().is_empty() {
            if let Ok(dir) = File::open(parent) {
                let _ = dir.sync_all();
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
fn atomic_replace_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let src_wide: Vec<u16> = src
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let dst_wide: Vec<u16> = dst
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    const ERROR_ACCESS_DENIED: i32 = 5;
    const ERROR_SHARING_VIOLATION: i32 = 32;

    let mut last_err = None;
    for attempt in 0..5u64 {
        // SAFETY: Both pointers are valid NUL-terminated UTF-16 strings for the call duration.
        let ok = unsafe {
            MoveFileExW(
                src_wide.as_ptr(),
                dst_wide.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok != 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        let retryable = matches!(
            err.raw_os_error(),
            Some(ERROR_SHARING_VIOLATION) | Some(ERROR_ACCESS_DENIED)
        );
        last_err = Some(err);
        if retryable && attempt < 4 {
            std::thread::sleep(Duration::from_millis(25 * (1 << attempt)));
            continue;
        }
        break;
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("MoveFileExW failed")))
}

#[cfg(not(any(unix, windows)))]
fn atomic_replace_file(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::rename(src, dst)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn db_key_debug_is_redacted_and_roundtrips_hex() {
        let key = DbKey::generate().expect("generate key");
        let hex = key.to_zeroizing_hex();
        assert_eq!(hex.len(), 64);

        let dbg = format!("{key:?}");
        assert_eq!(dbg, "DbKey([REDACTED])");
        assert!(!dbg.contains(hex.as_str()));

        let lookup = KeyLookup::Found(key.clone());
        let lookup_dbg = format!("{lookup:?}");
        assert!(!lookup_dbg.contains(hex.as_str()));
        assert!(lookup_dbg.contains("REDACTED"));

        let parsed = DbKey::from_hex(hex.as_str()).expect("parse hex");
        assert_eq!(parsed, key);

        let bad_err = DbKey::from_hex("not-a-valid-secret-hex-value").unwrap_err();
        let err_str = bad_err.to_string();
        assert!(!err_str.contains("not-a-valid-secret-hex-value"));
    }

    #[test]
    fn sqlcipher_is_compiled_and_raw_hex_key_bypasses_pbkdf2() {
        let version = sqlcipher_version().expect("PRAGMA cipher_version");
        assert!(
            !version.trim().is_empty(),
            "expected non-empty SQLCipher version, got empty"
        );

        let dir = std::env::temp_dir().join(format!("hearth-rawkey-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.db");

        let key = DbKey::generate().unwrap();
        {
            let conn = Connection::open(&db_path).unwrap();
            apply_sqlcipher_key(&conn, &key).unwrap();
            conn.execute_batch("CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('hello');")
                .unwrap();
        }

        // Open again with a different kdf_iter; because raw x'<64-hex>' keys bypass KDF,
        // it must still unlock identically (whereas a passphrase would derive a different key).
        {
            let conn = Connection::open(&db_path).unwrap();
            apply_sqlcipher_key(&conn, &key).unwrap();
            conn.execute_batch("PRAGMA kdf_iter = 1;").unwrap();
            let val: String = conn
                .query_row("SELECT x FROM t", [], |r| r.get(0))
                .unwrap();
            assert_eq!(val, "hello");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn verify_staging_db_rejects_tampered_encrypted_page() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-tamper-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("hearth.db");

        {
            let plain = Database::open_file(&db_path).unwrap();
            plain.set_metadata("k", "v").unwrap();
        }

        let key = DbKey::generate().unwrap();
        let staging = staging_path(&db_path);
        let source_conn = open_plaintext_source(&db_path).unwrap();
        checkpoint_plaintext_wal(&source_conn).unwrap();
        let summary = collect_db_summary(&source_conn).unwrap();
        let raw_key = key.to_sqlcipher_raw_key();
        source_conn
            .execute(
                "ATTACH DATABASE ?1 AS encrypted KEY ?2",
                rusqlite::params![staging.to_str().unwrap(), raw_key.as_str()],
            )
            .unwrap();
        source_conn
            .query_row("SELECT sqlcipher_export('encrypted')", [], |_| Ok(()))
            .unwrap();
        source_conn
            .execute_batch("DETACH DATABASE encrypted;")
            .unwrap();
        drop(source_conn);

        // Clean staging passes verification.
        verify_staging_db(&staging, &key, &summary).expect("clean staging passes");

        // Flip 1 byte in page 2 (or page 1 payload) to break page HMAC.
        let mut bytes = std::fs::read(&staging).unwrap();
        assert!(bytes.len() >= 4096);
        bytes[100] ^= 0xff;
        std::fs::write(&staging, &bytes).unwrap();

        let err = verify_staging_db(&staging, &key, &summary)
            .expect_err("tampered staging page must be rejected");
        assert!(
            !err.is_empty(),
            "expected non-empty error for tampered staging page"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn post_swap_recovery_retains_marker_and_fails_safely_when_sidecar_cannot_be_removed() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-postswap-locked-wal-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("hearth.db");
        let key_store = InMemoryDbKeyStore::new();

        // Create a valid encrypted DB first.
        {
            let opened = open_or_migrate_encrypted_db(&db_path, &key_store, None).unwrap();
            opened.db.set_metadata("k", "v").unwrap();
        }

        // Simulate post-swap state with swap_marker present AND an unremovable -wal entry
        // (using a directory at `hearth.db-wal` makes `remove_file` fail deterministically).
        let marker = swap_marker_path(&db_path);
        write_and_fsync_file(&marker, b"swapping\n").unwrap();
        let blocked_wal = append_suffix(&db_path, "-wal");
        std::fs::create_dir_all(&blocked_wal).unwrap();

        let err = open_or_migrate_encrypted_db(&db_path, &key_store, None)
            .expect_err("must refuse to open encrypted DB while stale sidecar cannot be removed");
        assert!(matches!(err, DbUnlockError::OpenFailed(_)));
        assert!(
            marker.exists(),
            "swap marker must be retained until all leftover sidecars are actually deleted"
        );

        // Once the blocking entry is cleared, next launch deletes marker and unlocks cleanly!
        std::fs::remove_dir(&blocked_wal).unwrap();
        let reopened = open_or_migrate_encrypted_db(&db_path, &key_store, None)
            .expect("must recover and unlock once sidecar can be removed");
        assert_eq!(reopened.status, DbOpenStatus::OpenedEncrypted);
        assert!(!marker.exists());
        assert_eq!(reopened.db.get_metadata("k").unwrap().as_deref(), Some("v"));

        drop(reopened);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn background_helper_open_enforces_missing_plaintext_and_newer_schema_guards() {
        let dir =
            std::env::temp_dir().join(format!("hearth-bg-helper-open-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let missing_path = dir.join("missing.db");
        let plain_path = dir.join("plain.db");
        let enc_path = dir.join("encrypted.db");

        let key_store = InMemoryDbKeyStore::new();

        // 1. Missing DB -> Ok(None), never creates DB file or key.
        assert!(
            open_encrypted_db_for_background_helper(&missing_path, &key_store)
                .expect("missing DB returns Ok(None)")
                .is_none()
        );
        assert!(!missing_path.exists());
        assert!(key_store.current_key().is_none());

        // 2. Plaintext DB -> Err(OpenFailed), never migrates or modifies plaintext DB.
        {
            let plain = Database::open_file(&plain_path).unwrap();
            plain.set_metadata("k", "v").unwrap();
        }
        let plain_bytes = std::fs::read(&plain_path).unwrap();
        let plain_err = open_encrypted_db_for_background_helper(&plain_path, &key_store)
            .err()
            .expect("plaintext DB must be rejected by background helper");
        assert!(matches!(plain_err, DbUnlockError::OpenFailed(_)));
        assert_eq!(
            inspect_db_file(&plain_path).unwrap(),
            DbFileState::Plaintext
        );
        assert_eq!(std::fs::read(&plain_path).unwrap(), plain_bytes);
        assert!(key_store.current_key().is_none());

        // 3. Valid encrypted DB -> unlocks cleanly for background helper.
        {
            let opened = open_or_migrate_encrypted_db(&enc_path, &key_store, None).unwrap();
            opened.db.set_metadata("helper_ok", "1").unwrap();
        }
        {
            let helper_db = open_encrypted_db_for_background_helper(&enc_path, &key_store)
                .expect("encrypted DB opens for helper")
                .expect("expected Some(Database)");
            assert_eq!(
                helper_db.get_metadata("helper_ok").unwrap().as_deref(),
                Some("1")
            );
        }

        // 4. Encrypted DB with schema v99 -> Err(NewerSchemaVersion), file untouched!
        {
            let opened = open_or_migrate_encrypted_db(&enc_path, &key_store, None).unwrap();
            opened
                .db
                .with_connection(|conn| {
                    conn.execute(
                        "INSERT INTO schema_migrations (version, name, applied_at)
                         VALUES (99, '0099_future', '2030-01-01T00:00:00Z')",
                        [],
                    )?;
                    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
                    Ok(())
                })
                .unwrap();
        }
        let enc_v99_bytes = std::fs::read(&enc_path).unwrap();
        let v99_err = open_encrypted_db_for_background_helper(&enc_path, &key_store)
            .err()
            .expect("v99 encrypted DB must be refused by background helper");
        assert_eq!(
            v99_err,
            DbUnlockError::NewerSchemaVersion {
                found: 99,
                supported: crate::db::LATEST_MIGRATION_VERSION,
            }
        );
        assert_eq!(v99_err.reason_code(), "newer_schema_version");
        assert_eq!(
            std::fs::read(&enc_path).unwrap(),
            enc_v99_bytes,
            "encrypted v99 DB must remain byte-identical when refused"
        );

        // 5. Missing key & key store unavailable on encrypted DB.
        let empty_store = InMemoryDbKeyStore::new();
        assert_eq!(
            open_encrypted_db_for_background_helper(&enc_path, &empty_store).err(),
            Some(DbUnlockError::KeyMissing)
        );
        empty_store.set_load_error(Some("keychain locked".to_string()));
        assert_eq!(
            open_encrypted_db_for_background_helper(&enc_path, &empty_store).err(),
            Some(DbUnlockError::KeyStoreUnavailable(
                "keychain locked".to_string()
            ))
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
