//! Cross-platform single-sender OS lock files and non-secret wake hint (ACs 66, 100, 101).
//!
//! Two-lock handoff protocol in the app data directory (`db_path.parent()`):
//! - `send-dispatcher-app.lock`: held exclusively by the full Hearth Mail app from startup until quit.
//! - `send-dispatcher.lock`: held exclusively by whichever process is currently the active sender
//!   (either the full app's `SendDispatcher` or a headless `--background-send` helper run).
//!
//! Because both locks use OS kernel advisory/mandatory file locks (`flock` on Unix, `LockFileEx`
//! on Windows), the OS kernel automatically releases them on normal exit OR sudden crash
//! (`SIGKILL` / `TerminateProcess`), eliminating stale-lock leaks.
//!
//! Non-secret wake hint (`scheduled-send-hint.json`):
//! - Stores ONLY `{ "has_scheduled": bool, "earliest_due_utc": Option<RFC3339> }`.
//! - Never contains subjects, recipients, bodies, tokens, keys, or account identifiers.

use std::fs::{File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};

/// Exclusive lock file held by the full Hearth Mail app while running.
pub const APP_RUNNING_LOCK_FILE_NAME: &str = "send-dispatcher-app.lock";
/// Exclusive lock file held by the active send dispatcher (full app OR background helper).
pub const DISPATCHER_LOCK_FILE_NAME: &str = "send-dispatcher.lock";
/// Non-secret wake hint written alongside the database so idle helper launches fast-exit
/// without touching the OS credential store or SQLite.
pub const SCHEDULED_SEND_HINT_FILE_NAME: &str = "scheduled-send-hint.json";

/// Non-secret summary of upcoming scheduled sends used only to avoid unnecessary helper work.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScheduledSendHint {
    pub has_scheduled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub earliest_due_utc: Option<DateTime<Utc>>,
}

/// RAII handle to an OS-level exclusive non-blocking file lock.
///
/// Dropping this handle releases the lock immediately (and the OS kernel also releases it if the
/// process terminates unexpectedly).
#[derive(Debug)]
pub struct OsFileLock {
    file: File,
    path: PathBuf,
}

impl OsFileLock {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

#[cfg(unix)]
mod platform_lock {
    use std::fs::File;
    use std::io;
    use std::os::unix::io::AsRawFd;

    pub fn try_lock_exclusive(file: &File) -> io::Result<bool> {
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            Ok(true)
        } else {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::WouldBlock
                || err.raw_os_error() == Some(libc::EWOULDBLOCK)
                || err.raw_os_error() == Some(libc::EAGAIN)
            {
                Ok(false)
            } else {
                Err(err)
            }
        }
    }

    pub fn unlock(file: &File) {
        let _ = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_UN) };
    }
}

#[cfg(windows)]
mod platform_lock {
    use std::fs::File;
    use std::io;
    use std::os::windows::io::AsRawHandle;

    use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION, HANDLE};
    use windows_sys::Win32::Storage::FileSystem::{
        LockFileEx, UnlockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
    };
    use windows_sys::Win32::System::IO::OVERLAPPED;

    pub fn try_lock_exclusive(file: &File) -> io::Result<bool> {
        let handle: HANDLE = file.as_raw_handle();
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            LockFileEx(
                handle,
                LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                0,
                1,
                0,
                &mut overlapped,
            )
        };
        if ok != 0 {
            Ok(true)
        } else {
            let err = io::Error::last_os_error();
            let raw = err.raw_os_error().map(|code| code as u32);
            if raw == Some(ERROR_LOCK_VIOLATION) || raw == Some(ERROR_SHARING_VIOLATION) {
                Ok(false)
            } else {
                Err(err)
            }
        }
    }

    pub fn unlock(file: &File) {
        let handle: HANDLE = file.as_raw_handle();
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        let _ = unsafe { UnlockFileEx(handle, 0, 1, 0, &mut overlapped) };
    }
}

#[cfg(not(any(unix, windows)))]
mod platform_lock {
    use std::fs::File;
    use std::io;

    pub fn try_lock_exclusive(_file: &File) -> io::Result<bool> {
        Ok(true)
    }

    pub fn unlock(_file: &File) {}
}

impl Drop for OsFileLock {
    fn drop(&mut self) {
        platform_lock::unlock(&self.file);
    }
}

/// Attempts to acquire an exclusive, non-blocking OS file lock at `path`.
///
/// Returns `Ok(Some(lock))` on acquisition, `Ok(None)` if another handle/process holds the lock,
/// or `Err(err)` on I/O failure.
pub fn try_acquire_exclusive_lock(path: &Path) -> io::Result<Option<OsFileLock>> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;

    if platform_lock::try_lock_exclusive(&file)? {
        Ok(Some(OsFileLock {
            file,
            path: path.to_path_buf(),
        }))
    } else {
        Ok(None)
    }
}

/// Probes whether an OS exclusive lock at `path` is currently held by another handle/process.
pub fn is_lock_held(path: &Path) -> bool {
    if !path.exists() {
        return false;
    }
    match try_acquire_exclusive_lock(path) {
        Ok(Some(lock)) => {
            drop(lock);
            false
        }
        Ok(None) => true,
        Err(_) => false,
    }
}

/// Acquires `send-dispatcher-app.lock` for the full Hearth Mail application.
pub fn acquire_full_app_running_lock(lock_dir: &Path) -> io::Result<Option<OsFileLock>> {
    try_acquire_exclusive_lock(&lock_dir.join(APP_RUNNING_LOCK_FILE_NAME))
}

/// Returns `true` when a full Hearth Mail instance currently holds `send-dispatcher-app.lock`.
pub fn is_full_app_running(lock_dir: &Path) -> bool {
    is_lock_held(&lock_dir.join(APP_RUNNING_LOCK_FILE_NAME))
}

/// Attempts to acquire `send-dispatcher.lock` without blocking.
pub fn try_acquire_dispatcher_lock(lock_dir: &Path) -> io::Result<Option<OsFileLock>> {
    try_acquire_exclusive_lock(&lock_dir.join(DISPATCHER_LOCK_FILE_NAME))
}

/// Attempts to acquire `send-dispatcher.lock` for the headless `--background-send` helper,
/// immediately yielding (`Ok(None)`) if the full app is running or starts concurrently.
pub fn try_acquire_helper_dispatcher_lock(lock_dir: &Path) -> io::Result<Option<OsFileLock>> {
    if is_full_app_running(lock_dir) {
        return Ok(None);
    }
    let Some(lock) = try_acquire_dispatcher_lock(lock_dir)? else {
        return Ok(None);
    };
    // Re-check after lock acquisition so a full app that started concurrently always wins.
    if is_full_app_running(lock_dir) {
        drop(lock);
        return Ok(None);
    }
    Ok(Some(lock))
}

/// Returns the path of the non-secret scheduled-send wake hint file inside `lock_dir`.
pub fn scheduled_send_hint_path(lock_dir: &Path) -> PathBuf {
    lock_dir.join(SCHEDULED_SEND_HINT_FILE_NAME)
}

/// Reads the non-secret `scheduled-send-hint.json` file if present and valid JSON.
pub fn read_scheduled_send_hint(lock_dir: &Path) -> Option<ScheduledSendHint> {
    let raw = std::fs::read_to_string(scheduled_send_hint_path(lock_dir)).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Writes the non-secret `scheduled-send-hint.json` atomically inside `lock_dir`.
pub fn write_scheduled_send_hint(lock_dir: &Path, hint: &ScheduledSendHint) -> io::Result<()> {
    std::fs::create_dir_all(lock_dir)?;
    let bytes = serde_json::to_vec(hint)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    let target = scheduled_send_hint_path(lock_dir);
    let tmp = lock_dir.join(format!(
        ".{SCHEDULED_SEND_HINT_FILE_NAME}.{}.tmp",
        uuid::Uuid::new_v4()
    ));
    std::fs::write(&tmp, &bytes)?;
    if std::fs::rename(&tmp, &target).is_err() {
        let _ = std::fs::remove_file(&tmp);
        std::fs::write(&target, &bytes)?;
    }
    Ok(())
}

/// Decides whether a headless `--background-send` invocation can fast-exit without opening
/// the OS credential store or SQLCipher database.
///
/// - Missing hint (`None`): returns `false` so the helper checks the DB normally.
/// - `has_scheduled == false`: returns `true` (nothing scheduled).
/// - `earliest_due_utc > now + dwell_window`: returns `true` (nothing due during this wake).
/// - Otherwise: returns `false` (open DB and inspect/dispatch).
pub fn should_helper_fast_exit_from_hint(
    hint: Option<&ScheduledSendHint>,
    now: DateTime<Utc>,
    dwell_window: Duration,
) -> bool {
    let Some(hint) = hint else {
        return false;
    };
    if !hint.has_scheduled {
        return true;
    }
    match hint.earliest_due_utc {
        Some(due) => due > now + dwell_window,
        // `has_scheduled == true` with no earliest queued timestamp (e.g. only missed/failed rows)
        // means nothing is due to send automatically.
        None => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_lock_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp lock dir");
        dir
    }

    #[test]
    fn exclusive_lock_blocks_second_acquirer_and_releases_on_drop() {
        let dir = temp_lock_dir("hearth-lock-basic");
        let path = dir.join(DISPATCHER_LOCK_FILE_NAME);

        assert!(!is_lock_held(&path));
        let first = try_acquire_exclusive_lock(&path)
            .expect("first acquire ok")
            .expect("first lock acquired");
        assert!(is_lock_held(&path));
        assert!(
            try_acquire_exclusive_lock(&path)
                .expect("second probe ok")
                .is_none(),
            "second lock attempt must fail while first lock is held"
        );

        drop(first);
        assert!(!is_lock_held(&path));
        let reacquired = try_acquire_exclusive_lock(&path)
            .expect("reacquire ok")
            .expect("lock must be acquirable after drop");
        assert_eq!(reacquired.path(), path.as_path());
        drop(reacquired);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn two_lock_handoff_prevents_overlap_and_hands_control_to_full_app() {
        let dir = temp_lock_dir("hearth-lock-handoff");

        // Case 1: Full app is running -> helper immediately yields and never acquires dispatcher lock.
        let app_lock = acquire_full_app_running_lock(&dir)
            .expect("app lock ok")
            .expect("app lock acquired");
        assert!(is_full_app_running(&dir));
        assert!(try_acquire_helper_dispatcher_lock(&dir)
            .expect("helper probe ok")
            .is_none());
        drop(app_lock);
        assert!(!is_full_app_running(&dir));

        // Case 2: Helper starts first and acquires dispatcher lock while full app is closed.
        let helper_lock = try_acquire_helper_dispatcher_lock(&dir)
            .expect("helper acquire ok")
            .expect("helper acquired dispatcher lock");

        // User opens full app while helper is sending:
        // Full app acquires app-running lock immediately, and cannot take dispatcher lock yet.
        let app_lock = acquire_full_app_running_lock(&dir)
            .expect("app lock ok")
            .expect("app lock acquired while helper sending");
        assert!(is_full_app_running(&dir));
        assert!(try_acquire_dispatcher_lock(&dir)
            .expect("app dispatcher probe ok")
            .is_none());

        // Helper sees `is_full_app_running(&dir) == true`, finishes in-progress send, drops lock.
        drop(helper_lock);

        // Full app now acquires dispatcher lock cleanly.
        let app_dispatcher_lock = try_acquire_dispatcher_lock(&dir)
            .expect("app dispatcher acquire ok")
            .expect("full app takes over dispatcher lock once helper exits");
        drop(app_dispatcher_lock);
        drop(app_lock);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wake_hint_round_trip_fast_exit_rules_and_non_secret_schema() {
        let dir = temp_lock_dir("hearth-lock-hint");
        let now = Utc::now();
        let dwell = Duration::seconds(65);

        // Missing hint -> do not fast-exit (helper must inspect DB).
        assert!(read_scheduled_send_hint(&dir).is_none());
        assert!(!should_helper_fast_exit_from_hint(None, now, dwell));

        // No scheduled rows -> fast-exit.
        let empty = ScheduledSendHint {
            has_scheduled: false,
            earliest_due_utc: None,
        };
        write_scheduled_send_hint(&dir, &empty).expect("write empty hint");
        let loaded = read_scheduled_send_hint(&dir).expect("read empty hint");
        assert_eq!(loaded, empty);
        assert!(should_helper_fast_exit_from_hint(Some(&loaded), now, dwell));

        // Scheduled row far in the future -> fast-exit.
        let future = ScheduledSendHint {
            has_scheduled: true,
            earliest_due_utc: Some(now + Duration::minutes(30)),
        };
        write_scheduled_send_hint(&dir, &future).expect("write future hint");
        let loaded_future = read_scheduled_send_hint(&dir).expect("read future hint");
        assert!(should_helper_fast_exit_from_hint(
            Some(&loaded_future),
            now,
            dwell
        ));

        // Scheduled row due within dwell window -> do NOT fast-exit.
        let soon = ScheduledSendHint {
            has_scheduled: true,
            earliest_due_utc: Some(now + Duration::seconds(45)),
        };
        write_scheduled_send_hint(&dir, &soon).expect("write soon hint");
        let loaded_soon = read_scheduled_send_hint(&dir).expect("read soon hint");
        assert!(!should_helper_fast_exit_from_hint(
            Some(&loaded_soon),
            now,
            dwell
        ));

        // Verify JSON contains strictly the two non-secret fields.
        let raw_json = std::fs::read_to_string(scheduled_send_hint_path(&dir)).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&raw_json).unwrap();
        let obj = parsed.as_object().expect("hint must be json object");
        assert_eq!(obj.len(), 2);
        assert!(obj.contains_key("has_scheduled"));
        assert!(obj.contains_key("earliest_due_utc"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
