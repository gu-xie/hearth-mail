//! macOS bundle identity, in-place updates, post-exit relaunch, and Move-to-Applications.
//!
//! Keeps macOS Dock pins stable across releases:
//! - Enforces the permanent `CFBundleIdentifier` (`com.hearthmail.app`) and bundle name
//!   (`Hearth Mail.app`) before applying any update or move.
//! - Replaces an existing `.app` bundle by atomically swapping `Contents/` inside the
//!   existing `.app` directory (`renamex_np(..., RENAME_SWAP)` on APFS), preserving the
//!   `.app` directory's inode so macOS Dock's `NSURL` bookmark never goes stale.
//! - Refreshes LaunchServices (`lsregister -f`) and clears `com.apple.quarantine` on the
//!   installed bundle so macOS never applies App Translocation on relaunch.
//! - Relaunches through a detached waiter that waits for the current PID to exit before
//!   running `/usr/bin/open <bundle>` (without `-n` or `-g`), so LaunchServices attaches
//!   the new version directly to the existing pinned Dock tile instead of spawning a
//!   second unpinned tile.
//! - Detects launches from outside `/Applications` (including mounted DMGs and macOS
//!   App Translocation paths) so the app can offer to move itself to `/Applications`.

use std::ffi::OsStr;
use std::io::Cursor;
use std::path::{Component, Path, PathBuf};

use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use tar::Archive;

/// Permanent macOS `CFBundleIdentifier` for Hearth Mail. Never change this across releases.
pub const BUNDLE_IDENTIFIER: &str = "com.hearthmail.app";
/// Permanent macOS `.app` bundle directory name.
pub const APP_BUNDLE_NAME: &str = "Hearth Mail.app";
/// Permanent macOS product name (`CFBundleName`).
pub const PRODUCT_NAME: &str = "Hearth Mail";
/// Canonical install path on macOS.
pub const APPLICATIONS_APP_PATH: &str = "/Applications/Hearth Mail.app";

#[cfg(target_os = "macos")]
const LSREGISTER_PATH: &str =
    "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

/// Classifies where the currently running Hearth Mail process lives.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallLocationKind {
    /// Installed at `/Applications/Hearth Mail.app`.
    Applications,
    /// Installed at `~/Applications/Hearth Mail.app`.
    UserApplications,
    /// Running from a macOS Gatekeeper App Translocation ephemeral read-only mount.
    AppTranslocation,
    /// Running directly from a mounted disk image or external volume (`/Volumes/...`).
    DiskImageVolume,
    /// Running from a `.app` bundle outside `/Applications` and `~/Applications`
    /// (for example `~/Downloads/Hearth Mail.app` or `/Applications/Hearth Mail 2.app`).
    OutsideApplications,
    /// Not running from a macOS `.app` bundle (for example `cargo run`, tests, or non-macOS).
    Development,
}

/// Snapshot of the app's install location exposed to the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallLocationStatus {
    pub kind: InstallLocationKind,
    pub current_path: Option<String>,
    pub target_path: String,
    /// True when the app should offer to move itself into `/Applications/Hearth Mail.app`.
    pub should_offer_move: bool,
    /// True when the current bundle sits on a read-only mount (DMG or App Translocation).
    pub read_only_location: bool,
}

/// Returns the `.app` bundle root when `executable_path` lives inside `<name>.app/Contents/MacOS/<bin>`.
pub fn bundle_path_from_executable(executable_path: &Path) -> Option<PathBuf> {
    let macos_dir = executable_path.parent()?;
    if macos_dir.file_name() != Some(OsStr::new("MacOS")) {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name() != Some(OsStr::new("Contents")) {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    let ext = bundle_dir.extension()?;
    if ext.eq_ignore_ascii_case("app") {
        Some(bundle_dir.to_path_buf())
    } else {
        None
    }
}

fn is_app_translocation_path(path: &Path) -> bool {
    path.components().any(|component| {
        matches!(
            component,
            Component::Normal(part) if part == OsStr::new("AppTranslocation")
        )
    })
}

fn is_disk_image_volume_path(path: &Path) -> bool {
    let mut comps = path.components();
    matches!(
        (comps.next(), comps.next()),
        (Some(Component::RootDir), Some(Component::Normal(part))) if part == OsStr::new("Volumes")
    )
}

/// Classifies the install location for `executable_path` and decides whether to offer moving
/// the app to `/Applications/Hearth Mail.app`.
pub fn classify_install_location(
    executable_path: &Path,
    home_dir: Option<&Path>,
    dismissed: bool,
) -> InstallLocationStatus {
    let Some(bundle_path) = bundle_path_from_executable(executable_path) else {
        return InstallLocationStatus {
            kind: InstallLocationKind::Development,
            current_path: None,
            target_path: APPLICATIONS_APP_PATH.to_string(),
            should_offer_move: false,
            read_only_location: false,
        };
    };

    let canonical_apps = Path::new(APPLICATIONS_APP_PATH);
    let user_apps = home_dir.map(|h| h.join("Applications").join(APP_BUNDLE_NAME));

    let kind = if is_app_translocation_path(&bundle_path) {
        InstallLocationKind::AppTranslocation
    } else if bundle_path == canonical_apps {
        InstallLocationKind::Applications
    } else if user_apps.as_deref() == Some(bundle_path.as_path()) {
        InstallLocationKind::UserApplications
    } else if is_disk_image_volume_path(&bundle_path) {
        InstallLocationKind::DiskImageVolume
    } else {
        InstallLocationKind::OutsideApplications
    };

    let read_only_location = matches!(
        kind,
        InstallLocationKind::AppTranslocation | InstallLocationKind::DiskImageVolume
    );
    let outside_standard_apps = matches!(
        kind,
        InstallLocationKind::AppTranslocation
            | InstallLocationKind::DiskImageVolume
            | InstallLocationKind::OutsideApplications
    );

    InstallLocationStatus {
        kind,
        current_path: Some(bundle_path.to_string_lossy().into_owned()),
        target_path: APPLICATIONS_APP_PATH.to_string(),
        should_offer_move: cfg!(target_os = "macos") && outside_standard_apps && !dismissed,
        read_only_location,
    }
}

/// Chooses the bundle path an in-app macOS update should replace in place.
///
/// - When running from `/Applications/Hearth Mail.app` or `~/Applications/Hearth Mail.app`,
///   updates that exact bundle in place (preserving its `.app` directory inode).
/// - When running from a DMG, App Translocation mount, `~/Downloads`, or a renamed duplicate
///   like `Hearth Mail 2.app`, installs into `/Applications/Hearth Mail.app` so updates never
///   fail on read-only mounts or leave stale side-by-side copies.
/// - Returns `None` for non-bundle development binaries.
pub fn resolve_update_target_bundle(
    executable_path: &Path,
    home_dir: Option<&Path>,
) -> Option<PathBuf> {
    let status = classify_install_location(executable_path, home_dir, false);
    match status.kind {
        InstallLocationKind::Applications | InstallLocationKind::UserApplications => {
            status.current_path.map(PathBuf::from)
        }
        InstallLocationKind::AppTranslocation
        | InstallLocationKind::DiskImageVolume
        | InstallLocationKind::OutsideApplications => Some(PathBuf::from(APPLICATIONS_APP_PATH)),
        InstallLocationKind::Development => None,
    }
}

/// Validates that `bundle_dir` is a well-formed Hearth Mail `.app` bundle with the fixed
/// `CFBundleIdentifier` (`com.hearthmail.app`) and an executable inside `Contents/MacOS/`.
pub fn validate_staged_bundle(bundle_dir: &Path) -> Result<(), String> {
    let info_plist_path = bundle_dir.join("Contents").join("Info.plist");
    if !info_plist_path.is_file() {
        return Err(format!(
            "Staged app bundle is missing Contents/Info.plist: {}",
            bundle_dir.display()
        ));
    }

    let plist_value = plist::Value::from_file(&info_plist_path)
        .map_err(|err| format!("Failed to parse staged Info.plist: {err}"))?;
    let dict = plist_value
        .as_dictionary()
        .ok_or_else(|| "Staged Info.plist is not a dictionary".to_string())?;

    let bundle_id = dict
        .get("CFBundleIdentifier")
        .and_then(|v| v.as_string())
        .unwrap_or_default();
    if bundle_id != BUNDLE_IDENTIFIER {
        return Err(format!(
            "Refusing to install bundle with unexpected CFBundleIdentifier '{bundle_id}' (expected '{BUNDLE_IDENTIFIER}')"
        ));
    }

    let executable = dict
        .get("CFBundleExecutable")
        .and_then(|v| v.as_string())
        .filter(|s| !s.is_empty() && !s.contains('/') && !s.contains('\\'))
        .ok_or_else(|| "Staged Info.plist is missing a valid CFBundleExecutable".to_string())?;
    let executable_path = bundle_dir.join("Contents").join("MacOS").join(executable);
    if !executable_path.is_file() {
        return Err(format!(
            "Staged app bundle is missing executable Contents/MacOS/{executable}"
        ));
    }

    Ok(())
}

/// Validates a relative path inside a tar archive after stripping the outer `<App>.app/` prefix.
fn sanitize_relative_tar_path(raw: &Path) -> Result<Option<PathBuf>, String> {
    let mut parts = raw.components();
    // Skip leading `./` if present, then require and skip the outer `<App>.app` directory.
    let first = loop {
        match parts.next() {
            Some(Component::CurDir) => continue,
            other => break other,
        }
    };
    match first {
        Some(Component::Normal(_)) => {}
        None => return Ok(None),
        _ => {
            return Err(format!(
                "Update archive contains unsafe root path: {}",
                raw.display()
            ))
        }
    }

    let mut clean = PathBuf::new();
    for component in parts {
        match component {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!(
                    "Update archive contains unsafe path traversal entry: {}",
                    raw.display()
                ));
            }
        }
    }

    if clean.as_os_str().is_empty() {
        Ok(None)
    } else {
        Ok(Some(clean))
    }
}

/// Extracts a verified `.app.tar.gz` archive into `stage_app_dir` and validates its bundle
/// identity (`CFBundleIdentifier == com.hearthmail.app`) before any live files are touched.
pub fn extract_verified_app_tarball(bytes: &[u8], stage_app_dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(stage_app_dir)
        .map_err(|err| format!("Failed to create update staging directory: {err}"))?;

    let decoder = GzDecoder::new(Cursor::new(bytes));
    let mut archive = Archive::new(decoder);

    let entries = archive
        .entries()
        .map_err(|err| format!("Failed to read update archive: {err}"))?;
    for entry in entries {
        let mut entry = entry.map_err(|err| format!("Corrupt entry in update archive: {err}"))?;
        let raw_path = entry
            .path()
            .map_err(|err| format!("Invalid path in update archive: {err}"))?
            .into_owned();
        let Some(rel_path) = sanitize_relative_tar_path(&raw_path)? else {
            continue;
        };

        let entry_type = entry.header().entry_type();
        if entry_type.is_symlink() || entry_type.is_hard_link() {
            if let Ok(Some(link_target)) = entry.link_name() {
                if link_target.is_absolute()
                    || link_target
                        .components()
                        .any(|c| matches!(c, Component::ParentDir))
                {
                    return Err(format!(
                        "Update archive contains unsafe link target: {}",
                        link_target.display()
                    ));
                }
            }
        } else if !entry_type.is_file() && !entry_type.is_dir() {
            return Err(format!(
                "Update archive contains unsupported entry type at {}",
                rel_path.display()
            ));
        }

        let dest = stage_app_dir.join(&rel_path);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|err| format!("Failed to prepare staging parent directory: {err}"))?;
        }
        entry
            .unpack(&dest)
            .map_err(|err| format!("Failed to unpack {}: {err}", rel_path.display()))?;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(stage_app_dir, std::fs::Permissions::from_mode(0o755))
            .map_err(|err| format!("Failed to set staged bundle permissions: {err}"))?;
        let contents = stage_app_dir.join("Contents");
        if contents.is_dir() {
            std::fs::set_permissions(&contents, std::fs::Permissions::from_mode(0o755))
                .map_err(|err| format!("Failed to set staged Contents permissions: {err}"))?;
        }
    }

    validate_staged_bundle(stage_app_dir)
}

#[cfg(target_os = "macos")]
fn choose_same_volume_temp_root(target_app: &Path) -> Result<PathBuf, String> {
    use std::os::unix::fs::MetadataExt;

    let probe = if target_app.exists() {
        target_app
    } else {
        target_app
            .parent()
            .ok_or_else(|| "Target app path has no parent directory".to_string())?
    };
    let target_dev = std::fs::symlink_metadata(probe)
        .map_err(|err| format!("Cannot inspect {}: {err}", probe.display()))?
        .dev();

    [
        Some(std::env::temp_dir()),
        target_app.parent().map(Path::to_path_buf),
    ]
    .into_iter()
    .flatten()
    .find(|dir| dir.metadata().is_ok_and(|meta| meta.dev() == target_dev))
    .ok_or_else(|| {
        format!(
            "No staging directory available on the same volume as {}",
            target_app.display()
        )
    })
}

#[cfg(target_os = "macos")]
fn swap_paths_atomic(staged: &Path, target: &Path) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let from = CString::new(staged.as_os_str().as_bytes())
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidInput, err))?;
    let to = CString::new(target.as_os_str().as_bytes())
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidInput, err))?;

    // SAFETY: Both CString pointers are NUL-terminated and live through the syscall.
    let rc = unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_SWAP) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(target_os = "macos")]
fn replace_path_with_backup(target: &Path, staged: &Path, backup: &Path) -> std::io::Result<()> {
    std::fs::rename(target, backup)?;
    if let Err(err) = std::fs::rename(staged, target) {
        let _ = std::fs::rename(backup, target);
        return Err(err);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn sh_quote(path: &Path) -> String {
    format!("'{}'", path.to_string_lossy().replace('\'', r"'\''"))
}

#[cfg(target_os = "macos")]
fn applescript_string(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', r"\\").replace('"', "\\\""))
}

#[cfg(target_os = "macos")]
const SWAP_JXA: &str = r#"function run(argv) {
  ObjC.import("stdio");
  return $.renamex_np(argv[0], argv[1], 2) === 0 ? "swapped" : "failed";
}"#;

#[cfg(target_os = "macos")]
fn run_privileged_shell(shell_cmd: &str) -> Result<(), String> {
    let script = format!(
        "do shell script {} with administrator privileges",
        applescript_string(shell_cmd)
    );
    let output = std::process::Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(&script)
        .output()
        .map_err(|err| format!("Failed to request administrator permission: {err}"))?;
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if stderr.is_empty() {
            "Administrator permission was denied".to_string()
        } else {
            format!("Administrator install failed: {stderr}")
        })
    }
}

#[cfg(target_os = "macos")]
fn post_install_macos_refresh(target_app: &Path) {
    // Strip quarantine so Gatekeeper never translocates the updated/moved bundle.
    let _ = std::process::Command::new("/usr/bin/xattr")
        .args(["-dr", "com.apple.quarantine"])
        .arg(target_app)
        .output();

    // Update mtime so Finder and Spotlight re-read bundle metadata.
    let _ = std::process::Command::new("/usr/bin/touch")
        .arg(target_app)
        .status();

    // Refresh LaunchServices so the Dock and Finder see the new version & signature immediately.
    if Path::new(LSREGISTER_PATH).is_file() {
        let _ = std::process::Command::new(LSREGISTER_PATH)
            .args(["-f"])
            .arg(target_app)
            .output();
    }
}

/// Replaces `target_app` (for example `/Applications/Hearth Mail.app`) in place from a validated
/// `staged_app` directory on the same volume.
///
/// When `target_app/Contents` already exists, swaps `Contents/` atomically inside `target_app`
/// so `target_app`'s root directory inode never changes and macOS Dock bookmarks remain valid
/// (`bookmarkDataIsStale == false`). When `target_app` does not exist yet, moves `staged_app`
/// into `target_app`.
#[cfg(target_os = "macos")]
pub fn replace_app_bundle_in_place(
    staged_app: &Path,
    target_app: &Path,
    backup_root: &Path,
) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;

    validate_staged_bundle(staged_app)?;

    let target_meta = std::fs::symlink_metadata(target_app).ok();
    let target_contents = target_app.join("Contents");
    let staged_contents = staged_app.join("Contents");

    if target_meta.as_ref().is_some_and(|m| m.is_dir()) && target_contents.is_dir() {
        let backup_contents = backup_root.join("Contents.backup");
        let swapped = match swap_paths_atomic(&staged_contents, &target_contents) {
            Err(err) if err.kind() != std::io::ErrorKind::PermissionDenied => {
                replace_path_with_backup(&target_contents, &staged_contents, &backup_contents)
            }
            other => other,
        };

        match swapped {
            Ok(()) => {
                let _ = std::fs::set_permissions(target_app, std::fs::Permissions::from_mode(0o755));
            }
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                let swap_q = sh_quote(Path::new(SWAP_JXA));
                let staged_q = sh_quote(&staged_contents);
                let target_q = sh_quote(&target_contents);
                let backup_q = sh_quote(&backup_contents);
                let app_q = sh_quote(target_app);
                let cmd = format!(
                    "case \"$(/usr/bin/osascript -l JavaScript -e {swap_q} {staged_q} {target_q} 2>/dev/null)\" in \
                     swapped) rm -rf {staged_q};; \
                     failed) mv -f {target_q} {backup_q} && {{ mv -f {staged_q} {target_q} || {{ mv -f {backup_q} {target_q}; exit 1; }}; }} && rm -rf {backup_q};; \
                     *) exit 1;; \
                     esac && chmod 755 {app_q}"
                );
                run_privileged_shell(&cmd)?;
            }
            Err(err) => {
                return Err(format!(
                    "Failed to replace {} in place: {err}",
                    target_app.display()
                ));
            }
        }
    } else if target_meta.is_some() {
        // Target exists (e.g., broken symlink or non-standard directory without Contents).
        let backup_app = backup_root.join("Hearth Mail.app.backup");
        let swapped = match swap_paths_atomic(staged_app, target_app) {
            Err(err) if err.kind() != std::io::ErrorKind::PermissionDenied => {
                replace_path_with_backup(target_app, staged_app, &backup_app)
            }
            other => other,
        };
        if let Err(err) = swapped {
            if err.kind() == std::io::ErrorKind::PermissionDenied {
                let staged_q = sh_quote(staged_app);
                let target_q = sh_quote(target_app);
                let backup_q = sh_quote(&backup_app);
                let cmd = format!(
                    "mv -f {target_q} {backup_q} && {{ mv -f {staged_q} {target_q} || {{ mv -f {backup_q} {target_q}; exit 1; }}; }} && rm -rf {backup_q}"
                );
                run_privileged_shell(&cmd)?;
            } else {
                return Err(format!(
                    "Failed to replace {}: {err}",
                    target_app.display()
                ));
            }
        }
    } else {
        if let Some(parent) = target_app.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        match std::fs::rename(staged_app, target_app) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                let staged_q = sh_quote(staged_app);
                let target_q = sh_quote(target_app);
                let cmd = format!("mv -f {staged_q} {target_q}");
                run_privileged_shell(&cmd)?;
            }
            Err(err) => {
                return Err(format!(
                    "Failed to install app to {}: {err}",
                    target_app.display()
                ));
            }
        }
    }

    post_install_macos_refresh(target_app);
    Ok(())
}

/// Installs an Ed25519-verified `.app.tar.gz` update into `target_app` in place, preserving
/// `target_app`'s root directory inode and refreshing LaunchServices.
#[cfg(target_os = "macos")]
pub fn install_verified_tarball_in_place(bytes: &[u8], target_app: &Path) -> Result<(), String> {
    let tmp_root = choose_same_volume_temp_root(target_app)?;
    let stage_parent = tempfile::Builder::new()
        .prefix("hearth-update-stage-")
        .tempdir_in(&tmp_root)
        .map_err(|err| format!("Failed to create staging dir: {err}"))?;
    let backup_parent = tempfile::Builder::new()
        .prefix("hearth-update-backup-")
        .tempdir_in(&tmp_root)
        .map_err(|err| format!("Failed to create backup dir: {err}"))?;

    let staged_app = stage_parent.path().join(APP_BUNDLE_NAME);
    extract_verified_app_tarball(bytes, &staged_app)?;
    replace_app_bundle_in_place(&staged_app, target_app, backup_parent.path())
}

/// Copies the currently running `.app` bundle into `target_app` (typically
/// `/Applications/Hearth Mail.app`), preserving `target_app`'s inode if an older copy already
/// exists, stripping quarantine, and refreshing LaunchServices.
#[cfg(target_os = "macos")]
pub fn move_bundle_to_applications(current_bundle: &Path, target_app: &Path) -> Result<(), String> {
    if current_bundle == target_app {
        return Ok(());
    }
    validate_staged_bundle(current_bundle)?;

    let tmp_root = choose_same_volume_temp_root(target_app)?;
    let stage_parent = tempfile::Builder::new()
        .prefix("hearth-move-stage-")
        .tempdir_in(&tmp_root)
        .map_err(|err| format!("Failed to create move staging dir: {err}"))?;
    let backup_parent = tempfile::Builder::new()
        .prefix("hearth-move-backup-")
        .tempdir_in(&tmp_root)
        .map_err(|err| format!("Failed to create move backup dir: {err}"))?;

    let staged_app = stage_parent.path().join(APP_BUNDLE_NAME);
    let status = std::process::Command::new("/usr/bin/ditto")
        .arg(current_bundle)
        .arg(&staged_app)
        .status()
        .map_err(|err| format!("Failed to copy app bundle with ditto: {err}"))?;
    if !status.success() {
        return Err(format!(
            "Failed to stage Hearth Mail.app for Applications install (ditto exited with {status})"
        ));
    }

    replace_app_bundle_in_place(&staged_app, target_app, backup_parent.path())?;

    // Best-effort cleanup of the old copy when it lives in a writable local directory (e.g.
    // ~/Downloads or /Applications/Hearth Mail 2.app). Never fail on read-only DMG/translocation.
    if !is_app_translocation_path(current_bundle) && !is_disk_image_volume_path(current_bundle) {
        let _ = std::fs::remove_dir_all(current_bundle);
    }

    Ok(())
}

/// Spawns a detached helper process that waits for `current_pid` to exit cleanly and then
/// opens `target_bundle` through LaunchServices (`/usr/bin/open <bundle>`, without `-n` or `-g`).
///
/// Waiting for exit before calling `open` avoids macOS Dock spawning a second unpinned tile for
/// concurrent instances of the same `CFBundleIdentifier`.
#[cfg(target_os = "macos")]
pub fn spawn_post_exit_relaunch(target_bundle: &Path, current_pid: u32) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    let helper = concat!(
        "pid=\"$1\"; app=\"$2\"; i=0; ",
        "while kill -0 \"$pid\" 2>/dev/null && [ \"$i\" -lt 200 ]; do ",
        "sleep 0.05; i=$((i + 1)); ",
        "done; ",
        "exec /usr/bin/open \"$app\""
    );

    Command::new("/bin/sh")
        .arg("-c")
        .arg(helper)
        .arg("_")
        .arg(current_pid.to_string())
        .arg(target_bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|err| format!("Failed to schedule relaunch of {}: {err}", target_bundle.display()))?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;

    #[cfg(target_os = "macos")]
    fn make_fake_app_bundle(root: &Path, bundle_id: &str, version: &str) {
        let contents = root.join("Contents");
        let macos = contents.join("MacOS");
        std::fs::create_dir_all(&macos).unwrap();
        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>{bundle_id}</string>
  <key>CFBundleName</key>
  <string>Hearth Mail</string>
  <key>CFBundleExecutable</key>
  <string>hearth-mail</string>
  <key>CFBundleShortVersionString</key>
  <string>{version}</string>
</dict>
</plist>
"#
        );
        std::fs::write(contents.join("Info.plist"), plist).unwrap();
        std::fs::write(macos.join("hearth-mail"), format!("#!/bin/sh\necho {version}\n")).unwrap();
    }

    fn make_tar_gz_from_entries(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let encoder = GzEncoder::new(Vec::new(), Compression::default());
        let mut builder = tar::Builder::new(encoder);
        for (path, data) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder.append_data(&mut header, path, *data).unwrap();
        }
        let encoder = builder.into_inner().unwrap();
        encoder.finish().unwrap()
    }

    fn sample_plist_bytes(bundle_id: &str, version: &str) -> Vec<u8> {
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>{bundle_id}</string>
  <key>CFBundleName</key>
  <string>Hearth Mail</string>
  <key>CFBundleExecutable</key>
  <string>hearth-mail</string>
  <key>CFBundleShortVersionString</key>
  <string>{version}</string>
</dict>
</plist>
"#
        )
        .into_bytes()
    }

    #[test]
    fn tauri_conf_locks_bundle_identifier_and_product_name() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        assert_eq!(conf["identifier"], BUNDLE_IDENTIFIER);
        assert_eq!(conf["productName"], PRODUCT_NAME);
        assert_eq!(conf["bundle"]["createUpdaterArtifacts"], true);
    }

    #[test]
    fn classifies_install_locations_and_update_targets() {
        let home = Path::new("/Users/tester");

        let apps_exe = Path::new("/Applications/Hearth Mail.app/Contents/MacOS/hearth-mail");
        let apps = classify_install_location(apps_exe, Some(home), false);
        assert_eq!(apps.kind, InstallLocationKind::Applications);
        assert!(!apps.should_offer_move);
        assert!(!apps.read_only_location);
        assert_eq!(
            resolve_update_target_bundle(apps_exe, Some(home)),
            Some(PathBuf::from("/Applications/Hearth Mail.app"))
        );

        let user_apps_exe =
            Path::new("/Users/tester/Applications/Hearth Mail.app/Contents/MacOS/hearth-mail");
        let user_apps = classify_install_location(user_apps_exe, Some(home), false);
        assert_eq!(user_apps.kind, InstallLocationKind::UserApplications);
        assert!(!user_apps.should_offer_move);
        assert_eq!(
            resolve_update_target_bundle(user_apps_exe, Some(home)),
            Some(PathBuf::from("/Users/tester/Applications/Hearth Mail.app"))
        );

        let translocated_exe = Path::new(
            "/private/var/folders/xx/yy/T/AppTranslocation/1234-ABCD/d/Hearth Mail.app/Contents/MacOS/hearth-mail",
        );
        let translocated = classify_install_location(translocated_exe, Some(home), false);
        assert_eq!(translocated.kind, InstallLocationKind::AppTranslocation);
        assert_eq!(translocated.should_offer_move, cfg!(target_os = "macos"));
        assert!(translocated.read_only_location);
        assert_eq!(
            resolve_update_target_bundle(translocated_exe, Some(home)),
            Some(PathBuf::from("/Applications/Hearth Mail.app"))
        );

        let dmg_exe =
            Path::new("/Volumes/Hearth Mail/Hearth Mail.app/Contents/MacOS/hearth-mail");
        let dmg = classify_install_location(dmg_exe, Some(home), false);
        assert_eq!(dmg.kind, InstallLocationKind::DiskImageVolume);
        assert_eq!(dmg.should_offer_move, cfg!(target_os = "macos"));
        assert!(dmg.read_only_location);
        assert_eq!(
            resolve_update_target_bundle(dmg_exe, Some(home)),
            Some(PathBuf::from("/Applications/Hearth Mail.app"))
        );

        let dup_exe = Path::new("/Applications/Hearth Mail 2.app/Contents/MacOS/hearth-mail");
        let dup = classify_install_location(dup_exe, Some(home), false);
        assert_eq!(dup.kind, InstallLocationKind::OutsideApplications);
        assert_eq!(dup.should_offer_move, cfg!(target_os = "macos"));
        assert!(!dup.read_only_location);
        assert_eq!(
            resolve_update_target_bundle(dup_exe, Some(home)),
            Some(PathBuf::from("/Applications/Hearth Mail.app"))
        );

        let dismissed = classify_install_location(dup_exe, Some(home), true);
        assert!(!dismissed.should_offer_move);

        let dev_exe = Path::new("/Users/tester/src/hearth-mail/target/debug/hearth-mail");
        let dev = classify_install_location(dev_exe, Some(home), false);
        assert_eq!(dev.kind, InstallLocationKind::Development);
        assert!(!dev.should_offer_move);
        assert_eq!(resolve_update_target_bundle(dev_exe, Some(home)), None);
    }

    #[test]
    fn extract_verified_tarball_validates_bundle_id_and_blocks_traversal() {
        let dir = tempfile::tempdir().unwrap();

        let good_plist = sample_plist_bytes(BUNDLE_IDENTIFIER, "0.12.0");
        let good_tgz = make_tar_gz_from_entries(&[
            ("Hearth Mail.app/Contents/Info.plist", &good_plist),
            ("Hearth Mail.app/Contents/MacOS/hearth-mail", b"binary"),
        ]);
        let good_stage = dir.path().join("good.app");
        extract_verified_app_tarball(&good_tgz, &good_stage).expect("valid bundle extracts");
        assert!(good_stage.join("Contents/MacOS/hearth-mail").is_file());

        let bad_plist = sample_plist_bytes("com.evil.other", "0.12.0");
        let bad_id_tgz = make_tar_gz_from_entries(&[
            ("Hearth Mail.app/Contents/Info.plist", &bad_plist),
            ("Hearth Mail.app/Contents/MacOS/hearth-mail", b"binary"),
        ]);
        let err = extract_verified_app_tarball(&bad_id_tgz, &dir.path().join("bad-id.app"))
            .expect_err("wrong CFBundleIdentifier must be rejected");
        assert!(err.contains("CFBundleIdentifier"));

        // Craft a raw tar containing a `..` traversal path.
        let mut raw_tar = Vec::new();
        {
            let mut enc = GzEncoder::new(&mut raw_tar, Compression::default());
            let mut header = [0u8; 512];
            let name = b"Hearth Mail.app/Contents/../../escape.txt";
            header[..name.len()].copy_from_slice(name);
            header[100..108].copy_from_slice(b"0000644\0");
            header[108..116].copy_from_slice(b"0000000\0");
            header[116..124].copy_from_slice(b"0000000\0");
            header[124..136].copy_from_slice(b"00000000000\0");
            header[136..148].copy_from_slice(b"00000000000\0");
            header[148..156].copy_from_slice(b"        ");
            header[156] = b'0';
            let cksum: u32 = header.iter().map(|b| u32::from(*b)).sum();
            let cksum_str = format!("{cksum:06o}\0 ");
            header[148..156].copy_from_slice(cksum_str.as_bytes());
            enc.write_all(&header).unwrap();
            enc.write_all(&[0u8; 1024]).unwrap();
            enc.finish().unwrap();
        }
        let err = extract_verified_app_tarball(&raw_tar, &dir.path().join("traversal.app"))
            .expect_err("path traversal must be rejected");
        assert!(err.contains("traversal"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn in_place_update_preserves_app_root_inode_for_dock_bookmarks() {
        use std::os::unix::fs::MetadataExt;

        let dir = tempfile::tempdir().unwrap();
        let target_app = dir.path().join(APP_BUNDLE_NAME);
        make_fake_app_bundle(&target_app, BUNDLE_IDENTIFIER, "0.11.1");

        let inode_before = std::fs::symlink_metadata(&target_app).unwrap().ino();

        let v2_plist = sample_plist_bytes(BUNDLE_IDENTIFIER, "0.11.2");
        let v2_tgz = make_tar_gz_from_entries(&[
            ("Hearth Mail.app/Contents/Info.plist", &v2_plist),
            ("Hearth Mail.app/Contents/MacOS/hearth-mail", b"v0.11.2"),
        ]);

        install_verified_tarball_in_place(&v2_tgz, &target_app)
            .expect("in-place update should succeed");

        let inode_after = std::fs::symlink_metadata(&target_app).unwrap().ino();
        assert_eq!(
            inode_before, inode_after,
            "Hearth Mail.app root directory inode must stay identical so macOS Dock bookmarks do not go stale"
        );

        let plist = plist::Value::from_file(target_app.join("Contents/Info.plist")).unwrap();
        assert_eq!(
            plist
                .as_dictionary()
                .and_then(|d| d.get("CFBundleShortVersionString"))
                .and_then(|v| v.as_string()),
            Some("0.11.2")
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn move_bundle_to_applications_installs_and_replaces_in_place() {
        use std::os::unix::fs::MetadataExt;

        let dir = tempfile::tempdir().unwrap();
        let downloads_app = dir.path().join("Downloads").join(APP_BUNDLE_NAME);
        let target_app = dir.path().join("Applications").join(APP_BUNDLE_NAME);
        std::fs::create_dir_all(target_app.parent().unwrap()).unwrap();

        // First move: fresh install into Applications.
        make_fake_app_bundle(&downloads_app, BUNDLE_IDENTIFIER, "0.11.1");
        move_bundle_to_applications(&downloads_app, &target_app)
            .expect("fresh move to Applications succeeds");
        assert!(target_app.join("Contents/Info.plist").is_file());
        assert!(!downloads_app.exists(), "writable source copy is cleaned up");
        let inode_v1 = std::fs::symlink_metadata(&target_app).unwrap().ino();

        // Second move: replacing an existing Applications copy preserves its inode.
        make_fake_app_bundle(&downloads_app, BUNDLE_IDENTIFIER, "0.11.2");
        move_bundle_to_applications(&downloads_app, &target_app)
            .expect("replacement move to Applications succeeds");
        let inode_v2 = std::fs::symlink_metadata(&target_app).unwrap().ino();
        assert_eq!(inode_v1, inode_v2);
        let plist = plist::Value::from_file(target_app.join("Contents/Info.plist")).unwrap();
        assert_eq!(
            plist
                .as_dictionary()
                .and_then(|d| d.get("CFBundleShortVersionString"))
                .and_then(|v| v.as_string()),
            Some("0.11.2")
        );
    }
}
