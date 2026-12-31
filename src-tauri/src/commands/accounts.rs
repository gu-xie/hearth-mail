use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use tauri::{AppHandle, Emitter, Manager, State};

use hearth_core::{
    imap_password_secret_key, imap_preset_defaults, normalize_app_password, redact_secret, Account,
    HearthError, ImapAccountConfig, ImapConnectionParams, ImapConnectionTestResult, ImapPreset,
    ImapTlsMode, MailProviderKind,
};
use hearth_mail_gmail::token_secret_key;
use hearth_ops::OpEventSink;

use crate::events::{AccountAuthChangedEvent, OAuthCompleteEvent, EVENT_OAUTH_COMPLETE};
use crate::state::AppState;
use crate::storage;
use crate::sync_scheduler::{SyncScheduler, SyncTrigger};

use super::{
    emit_new_network_logs, err_str, AccountTabSourceInfo, AccountView, ConnectImapAccountResult,
    DisconnectAccountResult, HearthEventSink, OAuthLoginStart, ReconnectImapAccountRequest,
    ReconnectImapAccountResult, SwitchAccountToAppPasswordRequest,
    SwitchAccountToAppPasswordResult, TauriEventSink,
};

pub fn list_accounts_with_state(state: &AppState) -> Result<Vec<AccountView>, String> {
    let accounts = state.db.list_accounts().map_err(err_str)?;
    let account_spaces = state.db.list_account_space_ids().map_err(err_str)?;
    if state.demo_mode {
        return Ok(accounts
            .into_iter()
            .map(|account| {
                let space_id = account_spaces.get(&account.id).cloned().flatten();
                AccountView {
                    account,
                    reconnect_required: false,
                    reconnect_reason: None,
                    space_id,
                }
            })
            .collect());
    }
    let account_reconnects: std::collections::HashMap<String, (bool, Option<String>)> = state
        .db
        .list_account_reconnect_states()
        .map_err(err_str)?
        .into_iter()
        .collect();
    let imap_configs: std::collections::HashMap<String, ImapAccountConfig> = state
        .db
        .list_imap_account_configs()
        .map_err(err_str)?
        .into_iter()
        .map(|cfg| (cfg.account_id.clone(), cfg))
        .collect();
    Ok(accounts
        .into_iter()
        .map(|account| {
            let (reconnect_required, reconnect_reason) = match account.provider {
                MailProviderKind::Gmail => account_reconnects
                    .get(&account.id)
                    .cloned()
                    .unwrap_or((false, None)),
                MailProviderKind::Imap => imap_configs
                    .get(&account.id)
                    .map(|c| (c.reconnect_required, c.reconnect_reason.clone()))
                    .unwrap_or((false, None)),
                MailProviderKind::Outlook => (false, None),
            };
            let space_id = account_spaces.get(&account.id).cloned().flatten();
            AccountView {
                account,
                reconnect_required,
                reconnect_reason: if reconnect_required {
                    reconnect_reason
                } else {
                    None
                },
                space_id,
            }
        })
        .collect())
}

#[tauri::command]
pub async fn list_accounts(state: State<'_, AppState>) -> Result<Vec<AccountView>, String> {
    state.ensure_storage_ready()?;
    list_accounts_with_state(&state)
}

pub(crate) fn resolve_gmail_oauth_reconnect_hint(
    state: &AppState,
    account_id: Option<&str>,
) -> Result<Option<String>, String> {
    if let Some(acc_id) = account_id.map(str::trim).filter(|s| !s.is_empty()) {
        let account = storage::get_account(&state.db, acc_id).map_err(err_str)?;
        if account.provider != MailProviderKind::Gmail {
            return Err("In-place Google reconnect is only available for Gmail accounts.".to_string());
        }
        let trimmed = account.email.trim();
        if trimmed.is_empty() || trimmed == crate::connections_health::LEGACY_PLACEHOLDER_EMAIL {
            return Ok(None);
        }
        return Ok(Some(trimmed.to_string()));
    }
    Ok(None)
}

/// Post-reconnect cleanup for a Gmail account after OAuth sign-in succeeds: clears rate-limit
/// cooldown, resumes any ops paused while the token was dead, and emits `account-auth-changed`.
pub fn finalize_gmail_reconnect_with_sink(
    state: &AppState,
    sink: Arc<dyn HearthEventSink>,
    account: &Account,
) {
    let now = Utc::now();
    let _ = state.db.clear_account_reconnect_required(&account.id, now);
    state.clear_account_rate_limit(&account.id);
    if let Ok(mut guard) = state.sync_retry.lock() {
        guard.clear_account(&account.id);
    }
    let engine = state.op_engine(Some(Arc::clone(&sink) as Arc<dyn OpEventSink>));
    let _ = engine.resume_paused_ops_for_account(&account.id, now);
    sink.emit_account_auth_changed(AccountAuthChangedEvent {
        account_id: account.id.clone(),
        provider: MailProviderKind::Gmail,
        reconnect_required: false,
        reason: None,
        updated_at: now,
    });
    let health = state.build_account_sync_health(account, now);
    sink.emit_sync_health_changed(health);
}

pub fn list_account_tab_sources_with_state(
    state: &AppState,
) -> Result<Vec<AccountTabSourceInfo>, String> {
    let accounts = state.db.list_accounts().map_err(err_str)?;
    let map = state.db.list_account_tab_sources().map_err(err_str)?;
    Ok(accounts
        .into_iter()
        .map(|acc| {
            let tab_source = map.get(&acc.id).copied().unwrap_or_default();
            AccountTabSourceInfo {
                account_id: acc.id,
                tab_source,
            }
        })
        .collect())
}

#[tauri::command]
pub async fn list_account_tab_sources(
    state: State<'_, AppState>,
) -> Result<Vec<AccountTabSourceInfo>, String> {
    state.ensure_storage_ready()?;
    list_account_tab_sources_with_state(&state)
}

#[tauri::command]
pub async fn start_oauth_login(
    app: AppHandle,
    state: State<'_, AppState>,
    provider: MailProviderKind,
    account_id: Option<String>,
) -> Result<OAuthLoginStart, String> {
    state.ensure_storage_ready()?;
    match provider {
        MailProviderKind::Outlook => Err(HearthError::Unsupported(
            "Outlook OAuth login is scheduled for Phase 2".to_string(),
        )
        .to_string()),
        MailProviderKind::Imap => Err(HearthError::Unsupported(
            "IMAP accounts connect with an app password instead of OAuth".to_string(),
        )
        .to_string()),
        MailProviderKind::Gmail => {
            if state.demo_mode {
                return Err(HearthError::Unsupported(
                    "Running in HEARTH_DEMO_MODE with synthetic accounts; unset HEARTH_DEMO_MODE to connect a real Gmail account"
                        .to_string(),
                )
                .to_string());
            }
            let login_hint =
                resolve_gmail_oauth_reconnect_hint(&state, account_id.as_deref())?;
            let session = state
                .gmail_provider
                .start_oauth_flow_with_hint(login_hint.as_deref())
                .await
                .map_err(err_str)?;
            let start = OAuthLoginStart {
                provider: MailProviderKind::Gmail,
                authorize_url: session.authorize_url.clone(),
                loopback_redirect_uri: session.loopback_redirect_uri.clone(),
                state: session.state.clone(),
            };
            let bg_state = state.inner().clone();
            let verifier = session.code_verifier.clone();
            let expected_email = login_hint;
            let started_at = Utc::now();
            tokio::spawn(async move {
                let outcome = match session.wait_for_callback(Duration::from_secs(300)).await {
                    Ok(cb) => {
                        crate::onboarding::finish_gmail_login_for_account(
                            &bg_state.gmail_provider,
                            &bg_state.db,
                            bg_state.secrets.as_ref(),
                            &cb.code,
                            &verifier,
                            &cb.redirect_uri,
                            expected_email.as_deref(),
                        )
                        .await
                    }
                    Err(e) => Err(e),
                };
                let sink: Arc<dyn HearthEventSink> = Arc::new(TauriEventSink::new(app.clone()));
                if let Ok(ref account) = outcome {
                    bg_state.sync_account_recovery_manifest();
                    finalize_gmail_reconnect_with_sink(&bg_state, Arc::clone(&sink), account);
                    if let Some(scheduler) = app.try_state::<SyncScheduler>() {
                        scheduler.try_send(SyncTrigger::DrainOps(account.id.clone()));
                        scheduler.try_send(SyncTrigger::Account(account.id.clone()));
                    }
                }
                let _ = complete_gmail_oauth_and_emit(
                    bg_state,
                    sink,
                    outcome,
                    started_at,
                    |event| {
                        let _ = app.emit(EVENT_OAUTH_COMPLETE, event);
                    },
                );
            });
            Ok(start)
        }
    }
}

/// Finalizes a Gmail OAuth sign-in callback outcome: emits network logs, prepares per-account
/// Google contacts preference synchronously (zero network calls), immediately emits the
/// `EVENT_OAUTH_COMPLETE` event without delaying sign-in, and spawns the background Google
/// contacts import task when contacts scopes were granted and the user has not turned contacts off.
pub fn complete_gmail_oauth_and_emit<F>(
    state: AppState,
    sink: Arc<dyn HearthEventSink>,
    outcome: hearth_core::Result<Account>,
    started_at: DateTime<Utc>,
    emit_oauth_complete: F,
) -> Option<tokio::task::JoinHandle<()>>
where
    F: FnOnce(OAuthCompleteEvent),
{
    let connected_account = outcome.as_ref().ok().cloned();
    let event = match outcome {
        Ok(account) => OAuthCompleteEvent {
            provider: MailProviderKind::Gmail,
            status: "connected".to_string(),
            account: Some(account),
            error: None,
        },
        Err(e) => OAuthCompleteEvent {
            provider: MailProviderKind::Gmail,
            status: "failed".to_string(),
            account: None,
            error: Some(e.to_string()),
        },
    };
    emit_new_network_logs(&state, sink.as_ref(), started_at);
    if connected_account.is_some() {
        if let Ok(ds_state) = hearth_core::get_draft_sync_state(&state.db) {
            sink.emit_draft_sync_state_changed(ds_state);
        }
    }
    let should_auto_import = connected_account
        .as_ref()
        .is_some_and(|acct| crate::contact_sources::prepare_google_people_after_signin(&state, &acct.id));
    let should_auto_sync_calendar = connected_account
        .as_ref()
        .is_some_and(|acct| crate::google_calendar::prepare_google_calendar_after_signin(&state, &acct.id));
    emit_oauth_complete(event);
    if should_auto_import || should_auto_sync_calendar {
        if let Some(account) = connected_account {
            return Some(tokio::spawn(async move {
                if should_auto_import {
                    crate::contact_sources::run_google_people_background_import(
                        &state,
                        Some(sink.as_ref()),
                        &account,
                    )
                    .await;
                }
                if should_auto_sync_calendar {
                    let _ = crate::google_calendar::sync_google_calendars_with_state(
                        &state,
                        sink.as_ref(),
                        Some(account.id.clone()),
                    )
                    .await;
                }
            }));
        }
    }
    None
}

pub async fn disconnect_account_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    account_id: String,
    preview_cache_dir: &std::path::Path,
) -> Result<DisconnectAccountResult, String> {
    let account = storage::get_account(&state.db, &account_id).map_err(err_str)?;

    // Attempt Google OAuth revocation before deleting Keychain tokens.
    // Revocation failures never block local Keychain, SQLite, or preview cache cleanup.
    let (revoked, revoke_error) =
        if !state.demo_mode && account.provider == MailProviderKind::Gmail {
            let started_at = Utc::now();
            let outcome = match state.gmail_provider.revoke_tokens(&account_id).await {
                Ok(did_revoke) => (did_revoke, None),
                Err(err) => (false, Some(err.to_string())),
            };
            emit_new_network_logs(state, sink, started_at);
            outcome
        } else {
            (false, None)
        };

    let _ = state.secrets.delete_secret(&token_secret_key(&account_id));
    let _ = state
        .secrets
        .delete_secret(&imap_password_secret_key(&account_id));
    crate::contact_sources::cleanup_account_contact_sources(state, &account_id);
    crate::google_calendar::cleanup_account_google_calendar(state, &account_id);
    storage::delete_account(&state.db, &account_id).map_err(err_str)?;
    if let Ok(mut guard) = state.sync_retry.lock() {
        guard.clear_account(&account_id);
    }
    crate::onboarding::cleanup_legacy_oauth_client_if_unused(&state.db, state.secrets.as_ref());
    state.sync_account_recovery_manifest();
    let _ = crate::attachments::clear_preview_cache_at(preview_cache_dir);

    Ok(DisconnectAccountResult {
        account_id,
        revoked,
        revoke_error,
    })
}

#[tauri::command]
pub async fn remove_account(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<DisconnectAccountResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app.clone());
    let preview_dir = crate::attachments::preview_cache_root();
    let result =
        disconnect_account_with_sink(&state, &sink, account_id.clone(), &preview_dir).await?;
    if let Some(scheduler) = app.try_state::<SyncScheduler>() {
        scheduler.try_send(SyncTrigger::StopImapWatcher(account_id));
    }
    Ok(result)
}

pub(super) fn sanitize_imap_connection_params(
    req: &ImapConnectionParams,
) -> Result<ImapConnectionParams, String> {
    let email = req.email.trim().to_string();
    if email.is_empty() || !email.contains('@') {
        return Err("Enter a valid email address.".to_string());
    }
    let normalized_pw = normalize_app_password(&req.app_password);
    if normalized_pw.is_empty() {
        return Err("Enter your app password.".to_string());
    }
    let username = req
        .username
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| Some(email.clone()));
    let display_name = req
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let preset_defaults = imap_preset_defaults(req.preset);
    let imap_host = req
        .imap_host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| preset_defaults.as_ref().map(|d| d.imap_host.clone()))
        .ok_or_else(|| "Enter an IMAP server host.".to_string())?;
    let smtp_host = req
        .smtp_host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| preset_defaults.as_ref().map(|d| d.smtp_host.clone()))
        .ok_or_else(|| "Enter an SMTP server host.".to_string())?;
    if imap_host.chars().any(char::is_whitespace) || smtp_host.chars().any(char::is_whitespace) {
        return Err("Server host names cannot contain spaces.".to_string());
    }
    let imap_port = req
        .imap_port
        .or_else(|| preset_defaults.as_ref().map(|d| d.imap_port))
        .unwrap_or(993);
    let smtp_port = req
        .smtp_port
        .or_else(|| preset_defaults.as_ref().map(|d| d.smtp_port))
        .unwrap_or(465);
    if imap_port == 0 || smtp_port == 0 {
        return Err("Server ports must be between 1 and 65535.".to_string());
    }
    let imap_tls_mode = req
        .imap_tls_mode
        .or_else(|| preset_defaults.as_ref().map(|d| d.imap_tls_mode))
        .unwrap_or(ImapTlsMode::Tls);
    let smtp_tls_mode = req
        .smtp_tls_mode
        .or_else(|| preset_defaults.as_ref().map(|d| d.smtp_tls_mode))
        .unwrap_or(ImapTlsMode::Tls);

    Ok(ImapConnectionParams {
        preset: req.preset,
        email,
        username,
        display_name,
        app_password: normalized_pw,
        imap_host: Some(imap_host),
        imap_port: Some(imap_port),
        imap_tls_mode: Some(imap_tls_mode),
        smtp_host: Some(smtp_host),
        smtp_port: Some(smtp_port),
        smtp_tls_mode: Some(smtp_tls_mode),
    })
}

fn redact_test_result(
    mut res: ImapConnectionTestResult,
    raw_secret: &str,
) -> ImapConnectionTestResult {
    if let Some(ref err) = res.error {
        res.error = Some(redact_secret(err, raw_secret));
    }
    for step in &mut res.steps {
        if let Some(ref err) = step.error {
            step.error = Some(redact_secret(err, raw_secret));
        }
    }
    res
}

pub async fn test_imap_connection_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: ImapConnectionParams,
) -> Result<ImapConnectionTestResult, String> {
    let raw_pw = req.app_password.clone();
    let sanitized = sanitize_imap_connection_params(&req)?;
    let started_at = Utc::now();
    let res = state.imap_provider.test_connection(&sanitized).await;
    emit_new_network_logs(state, sink, started_at);
    Ok(redact_test_result(res, &raw_pw))
}

pub async fn connect_imap_account_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: ImapConnectionParams,
) -> Result<ConnectImapAccountResult, String> {
    if state.demo_mode {
        return Err(HearthError::Unsupported(
            "Running in HEARTH_DEMO_MODE with synthetic accounts; unset HEARTH_DEMO_MODE to connect a real IMAP account"
                .to_string(),
        )
        .to_string());
    }
    let raw_pw = req.app_password.clone();
    let sanitized = sanitize_imap_connection_params(&req)?;
    let started_at = Utc::now();
    let test_result = redact_test_result(
        state.imap_provider.test_connection(&sanitized).await,
        &raw_pw,
    );
    emit_new_network_logs(state, sink, started_at);
    if !test_result.ok {
        let msg = test_result
            .error
            .unwrap_or_else(|| "IMAP/SMTP connection test failed.".to_string());
        return Err(redact_secret(&msg, &raw_pw));
    }

    let existing_accounts = state.db.list_accounts().map_err(err_str)?;
    let existing_same_email = existing_accounts
        .into_iter()
        .find(|a| a.email.eq_ignore_ascii_case(&sanitized.email));
    let now = Utc::now();
    let account = match existing_same_email {
        Some(mut existing) if existing.provider == MailProviderKind::Imap => {
            existing.display_name = sanitized
                .display_name
                .clone()
                .or(existing.display_name)
                .or_else(|| Some(existing.email.clone()));
            existing.updated_at = now;
            existing
        }
        Some(existing) if existing.provider == MailProviderKind::Gmail => {
            return Err(format!(
                "{} is already connected via Google sign-in. Use \"Switch to app password\" in Settings to keep your existing threads.",
                existing.email
            ));
        }
        Some(existing) => {
            return Err(format!(
                "{} is already connected as a {} account.",
                existing.email,
                existing.provider.as_str()
            ));
        }
        None => Account {
            id: format!("acc-imap-{}", uuid::Uuid::new_v4()),
            provider: MailProviderKind::Imap,
            email: sanitized.email.clone(),
            display_name: sanitized
                .display_name
                .clone()
                .or_else(|| Some(sanitized.email.clone())),
            avatar_url: None,
            sync_cursor: None,
            last_sync_at: None,
            created_at: now,
            updated_at: now,
        },
    };

    let secret_key = imap_password_secret_key(&account.id);
    state
        .secrets
        .set_secret(&secret_key, &sanitized.app_password)
        .map_err(|e| redact_secret(&e.to_string(), &raw_pw))?;

    let imap_config = ImapAccountConfig {
        account_id: account.id.clone(),
        preset: sanitized.preset,
        imap_host: test_result.resolved_imap_host.clone(),
        imap_port: test_result.resolved_imap_port,
        imap_tls_mode: test_result.resolved_imap_tls_mode,
        smtp_host: test_result.resolved_smtp_host.clone(),
        smtp_port: test_result.resolved_smtp_port,
        smtp_tls_mode: test_result.resolved_smtp_tls_mode,
        username: sanitized
            .username
            .clone()
            .unwrap_or_else(|| sanitized.email.clone()),
        reconnect_required: false,
        reconnect_reason: None,
        failed_auth_timestamps: Vec::new(),
        updated_at: now,
    };

    if let Err(err) = storage::upsert_account(&state.db, &account)
        .and_then(|()| state.db.upsert_imap_account_config(&imap_config))
    {
        let _ = state.secrets.delete_secret(&secret_key);
        return Err(redact_secret(&err.to_string(), &raw_pw));
    }
    let _ = hearth_core::ensure_account_draft_sync_row(
        &state.db,
        &account.id,
        MailProviderKind::Imap,
    );
    if let Ok(ds_state) = hearth_core::get_draft_sync_state(&state.db) {
        sink.emit_draft_sync_state_changed(ds_state);
    }
    state.sync_account_recovery_manifest();

    state.imap_provider.reset_auth_circuit_breaker(&account.id);
    sink.emit_account_auth_changed(AccountAuthChangedEvent {
        account_id: account.id.clone(),
        provider: MailProviderKind::Imap,
        reconnect_required: false,
        reason: None,
        updated_at: now,
    });

    Ok(ConnectImapAccountResult {
        account,
        imap_config,
        test_result,
    })
}

pub async fn reconnect_imap_account_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: ReconnectImapAccountRequest,
) -> Result<ReconnectImapAccountResult, String> {
    let raw_pw = req.app_password.clone();
    let account = storage::get_account(&state.db, &req.account_id).map_err(err_str)?;
    if account.provider != MailProviderKind::Imap {
        return Err("Reconnect with an app password is only available for IMAP accounts.".to_string());
    }
    let existing_cfg = state
        .db
        .get_imap_account_config(&account.id)
        .map_err(err_str)?
        .ok_or_else(|| format!("IMAP settings not found for account '{}'", account.id))?;
    let normalized_pw = normalize_app_password(&req.app_password);
    if normalized_pw.is_empty() {
        return Err("Enter your new app password.".to_string());
    }

    let params = ImapConnectionParams {
        preset: existing_cfg.preset,
        email: account.email.clone(),
        username: Some(existing_cfg.username.clone()),
        display_name: account.display_name.clone(),
        app_password: normalized_pw.clone(),
        imap_host: Some(existing_cfg.imap_host.clone()),
        imap_port: Some(existing_cfg.imap_port),
        imap_tls_mode: Some(existing_cfg.imap_tls_mode),
        smtp_host: Some(existing_cfg.smtp_host.clone()),
        smtp_port: Some(existing_cfg.smtp_port),
        smtp_tls_mode: Some(existing_cfg.smtp_tls_mode),
    };

    let started_at = Utc::now();
    let test_result = redact_test_result(state.imap_provider.test_connection(&params).await, &raw_pw);
    emit_new_network_logs(state, sink, started_at);
    if !test_result.ok {
        return Ok(ReconnectImapAccountResult {
            ok: false,
            account,
            imap_config: existing_cfg,
            test_result,
        });
    }

    state
        .secrets
        .set_secret(&imap_password_secret_key(&account.id), &normalized_pw)
        .map_err(|e| redact_secret(&e.to_string(), &raw_pw))?;

    let now = Utc::now();
    let updated_cfg = ImapAccountConfig {
        account_id: account.id.clone(),
        preset: existing_cfg.preset,
        imap_host: test_result.resolved_imap_host.clone(),
        imap_port: test_result.resolved_imap_port,
        imap_tls_mode: test_result.resolved_imap_tls_mode,
        smtp_host: test_result.resolved_smtp_host.clone(),
        smtp_port: test_result.resolved_smtp_port,
        smtp_tls_mode: test_result.resolved_smtp_tls_mode,
        username: existing_cfg.username,
        reconnect_required: false,
        reconnect_reason: None,
        failed_auth_timestamps: Vec::new(),
        updated_at: now,
    };
    state
        .db
        .upsert_imap_account_config(&updated_cfg)
        .map_err(err_str)?;
    state.sync_account_recovery_manifest();
    if let Ok(ds_state) = hearth_core::get_draft_sync_state(&state.db) {
        sink.emit_draft_sync_state_changed(ds_state);
    }
    state.imap_provider.reset_auth_circuit_breaker(&account.id);
    state.clear_account_rate_limit(&account.id);
    if let Ok(mut guard) = state.sync_retry.lock() {
        guard.clear_account(&account.id);
    }
    let _ = state
        .op_engine(None)
        .resume_paused_ops_for_account(&account.id, now);
    sink.emit_account_auth_changed(AccountAuthChangedEvent {
        account_id: account.id.clone(),
        provider: MailProviderKind::Imap,
        reconnect_required: false,
        reason: None,
        updated_at: now,
    });
    let health = state.build_account_sync_health(&account, now);
    sink.emit_sync_health_changed(health);

    Ok(ReconnectImapAccountResult {
        ok: true,
        account,
        imap_config: updated_cfg,
        test_result,
    })
}

pub async fn switch_account_to_app_password_with_sink(
    state: &AppState,
    sink: &dyn HearthEventSink,
    req: SwitchAccountToAppPasswordRequest,
) -> Result<SwitchAccountToAppPasswordResult, String> {
    if state.demo_mode {
        return Err(HearthError::Unsupported(
            "Cannot switch demo accounts to an app password.".to_string(),
        )
        .to_string());
    }
    let raw_pw = req.app_password.clone();
    let account = storage::get_account(&state.db, &req.account_id).map_err(err_str)?;
    if account.provider != MailProviderKind::Gmail {
        return Err(
            "Only existing Gmail Google sign-in accounts can be switched to an app password."
                .to_string(),
        );
    }
    let preset = req.preset.unwrap_or(ImapPreset::Gmail);
    if !preset.is_google() {
        return Err(
            "Switching a Gmail account requires the Gmail or Google Workspace preset.".to_string(),
        );
    }
    let normalized_pw = normalize_app_password(&req.app_password);
    if normalized_pw.is_empty() {
        return Err("Enter your Google app password.".to_string());
    }

    let params = sanitize_imap_connection_params(&ImapConnectionParams {
        preset,
        email: account.email.clone(),
        username: Some(account.email.clone()),
        display_name: account.display_name.clone(),
        app_password: normalized_pw.clone(),
        imap_host: req.imap_host,
        imap_port: req.imap_port,
        imap_tls_mode: req.imap_tls_mode,
        smtp_host: req.smtp_host,
        smtp_port: req.smtp_port,
        smtp_tls_mode: req.smtp_tls_mode,
    })?;

    let started_at = Utc::now();
    let test_result = redact_test_result(state.imap_provider.test_connection(&params).await, &raw_pw);
    emit_new_network_logs(state, sink, started_at);
    if !test_result.ok {
        return Ok(SwitchAccountToAppPasswordResult {
            ok: false,
            account,
            imap_config: None,
            test_result,
        });
    }

    let secret_key = imap_password_secret_key(&account.id);
    state
        .secrets
        .set_secret(&secret_key, &normalized_pw)
        .map_err(|e| redact_secret(&e.to_string(), &raw_pw))?;

    let now = Utc::now();
    let imap_cfg = ImapAccountConfig {
        account_id: account.id.clone(),
        preset,
        imap_host: test_result.resolved_imap_host.clone(),
        imap_port: test_result.resolved_imap_port,
        imap_tls_mode: test_result.resolved_imap_tls_mode,
        smtp_host: test_result.resolved_smtp_host.clone(),
        smtp_port: test_result.resolved_smtp_port,
        smtp_tls_mode: test_result.resolved_smtp_tls_mode,
        username: account.email.clone(),
        reconnect_required: false,
        reconnect_reason: None,
        failed_auth_timestamps: Vec::new(),
        updated_at: now,
    };

    let updated_account = match storage::switch_account_provider_to_imap(
        &state.db,
        &account.id,
        &imap_cfg,
        now,
    ) {
        Ok(acc) => acc,
        Err(err) => {
            let _ = state.secrets.delete_secret(&secret_key);
            return Err(redact_secret(&err.to_string(), &raw_pw));
        }
    };

    // Clean up OAuth tokens for the switched account (and obsolete legacy client if unused).
    let _ = state.secrets.delete_secret(&token_secret_key(&account.id));
    state
        .gmail_provider
        .delete_legacy_byo_isolated_tokens(&account.id);
    crate::onboarding::cleanup_legacy_oauth_client_if_unused(&state.db, state.secrets.as_ref());
    state.sync_account_recovery_manifest();
    if let Ok(ds_state) = hearth_core::get_draft_sync_state(&state.db) {
        sink.emit_draft_sync_state_changed(ds_state);
    }
    state.imap_provider.reset_auth_circuit_breaker(&account.id);
    sink.emit_account_auth_changed(AccountAuthChangedEvent {
        account_id: account.id.clone(),
        provider: MailProviderKind::Imap,
        reconnect_required: false,
        reason: None,
        updated_at: now,
    });

    Ok(SwitchAccountToAppPasswordResult {
        ok: true,
        account: updated_account,
        imap_config: Some(imap_cfg),
        test_result,
    })
}

#[tauri::command]
pub async fn test_imap_connection(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ImapConnectionParams,
) -> Result<ImapConnectionTestResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    test_imap_connection_with_sink(&state, &sink, req).await
}

#[tauri::command]
pub async fn connect_imap_account(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ImapConnectionParams,
) -> Result<ConnectImapAccountResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app.clone());
    let res = connect_imap_account_with_sink(&state, &sink, req).await?;
    if let Some(scheduler) = app.try_state::<SyncScheduler>() {
        scheduler.try_send(SyncTrigger::RefreshImapWatchers);
        scheduler.try_send(SyncTrigger::Account(res.account.id.clone()));
    }
    Ok(res)
}

#[tauri::command]
pub async fn reconnect_imap_account(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ReconnectImapAccountRequest,
) -> Result<ReconnectImapAccountResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app.clone());
    let res = reconnect_imap_account_with_sink(&state, &sink, req).await?;
    if res.ok {
        if let Some(scheduler) = app.try_state::<SyncScheduler>() {
            scheduler.try_send(SyncTrigger::RefreshImapWatchers);
            scheduler.try_send(SyncTrigger::DrainOps(res.account.id.clone()));
            scheduler.try_send(SyncTrigger::Account(res.account.id.clone()));
        }
    }
    Ok(res)
}

#[tauri::command]
pub async fn switch_account_to_app_password(
    app: AppHandle,
    state: State<'_, AppState>,
    req: SwitchAccountToAppPasswordRequest,
) -> Result<SwitchAccountToAppPasswordResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app.clone());
    let res = switch_account_to_app_password_with_sink(&state, &sink, req).await?;
    if res.ok {
        if let Some(scheduler) = app.try_state::<SyncScheduler>() {
            scheduler.try_send(SyncTrigger::RefreshImapWatchers);
            scheduler.try_send(SyncTrigger::DrainOps(res.account.id.clone()));
            scheduler.try_send(SyncTrigger::Account(res.account.id.clone()));
        }
    }
    Ok(res)
}

#[tauri::command]
pub async fn list_imap_account_configs(
    state: State<'_, AppState>,
) -> Result<Vec<ImapAccountConfig>, String> {
    state.ensure_storage_ready()?;
    state.db.list_imap_account_configs().map_err(err_str)
}

