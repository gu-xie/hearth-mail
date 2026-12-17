use std::time::Duration;

use tauri::{AppHandle, State};

use hearth_core::{
    Calendar, CalendarEvent, CreateCalendarEventRequest, CreateCalendarRequest, ImportIcsRequest,
    ImportIcsResult, ListCalendarEventsRequest, PrivateEventNote, UpdateCalendarEventRequest,
    UpdateCalendarRequest,
};

use crate::caldav::{
    connect_caldav_account_with_state, list_caldav_accounts_with_state,
    remove_caldav_account_with_state, sync_caldav_calendars_with_state,
    test_caldav_connection_with_state, CalDavAccountSummary, CalDavSyncResult, CalDavTestResult,
    ConnectCalDavRequest, TestCalDavRequest,
};
use crate::google_calendar::{
    connect_google_calendar_with_deps, disconnect_google_calendar_with_state,
    list_google_calendar_accounts_with_state, push_create_google_event, push_delete_google_event,
    push_update_google_event, sync_google_calendars_with_state, GoogleCalendarAccountStatus,
    GoogleCalendarSyncResult,
};
use crate::state::AppState;

use super::{err_str, TauriEventSink};

pub fn list_calendars_with_state(state: &AppState) -> Result<Vec<Calendar>, String> {
    state.db.list_calendars().map_err(err_str)
}

pub fn create_calendar_with_state(
    state: &AppState,
    req: CreateCalendarRequest,
) -> Result<Calendar, String> {
    state.db.create_calendar(&req).map_err(err_str)
}

pub fn update_calendar_with_state(
    state: &AppState,
    req: UpdateCalendarRequest,
) -> Result<Calendar, String> {
    state.db.update_calendar(&req).map_err(err_str)
}

pub fn delete_calendar_with_state(state: &AppState, calendar_id: String) -> Result<(), String> {
    state.db.delete_calendar(&calendar_id).map_err(err_str)
}

pub fn list_calendar_events_with_state(
    state: &AppState,
    req: Option<ListCalendarEventsRequest>,
) -> Result<Vec<CalendarEvent>, String> {
    state
        .db
        .list_calendar_events(&req.unwrap_or_default())
        .map_err(err_str)
}

pub fn create_calendar_event_with_state(
    state: &AppState,
    req: CreateCalendarEventRequest,
) -> Result<CalendarEvent, String> {
    state.db.create_calendar_event(&req).map_err(err_str)
}

pub fn update_calendar_event_with_state(
    state: &AppState,
    req: UpdateCalendarEventRequest,
) -> Result<CalendarEvent, String> {
    state.db.update_calendar_event(&req).map_err(err_str)
}

pub fn delete_calendar_event_with_state(state: &AppState, event_id: String) -> Result<(), String> {
    state.db.delete_calendar_event(&event_id).map_err(err_str)
}

pub fn get_private_event_note_with_state(
    state: &AppState,
    event_id: String,
) -> Result<Option<PrivateEventNote>, String> {
    state.db.get_private_event_note(&event_id).map_err(err_str)
}

pub fn set_private_event_note_with_state(
    state: &AppState,
    event_id: String,
    markdown: String,
) -> Result<PrivateEventNote, String> {
    state
        .db
        .set_private_event_note(&event_id, &markdown)
        .map_err(err_str)
}

pub fn import_ics_events_with_state(
    state: &AppState,
    req: ImportIcsRequest,
) -> Result<ImportIcsResult, String> {
    state.db.import_ics_events(&req).map_err(err_str)
}

pub fn export_calendar_ics_with_state(
    state: &AppState,
    calendar_id: String,
) -> Result<String, String> {
    state.db.export_calendar_ics(&calendar_id).map_err(err_str)
}

#[tauri::command]
pub async fn list_calendars(state: State<'_, AppState>) -> Result<Vec<Calendar>, String> {
    state.ensure_storage_ready()?;
    list_calendars_with_state(&state)
}

#[tauri::command]
pub async fn create_calendar(
    state: State<'_, AppState>,
    req: CreateCalendarRequest,
) -> Result<Calendar, String> {
    state.ensure_storage_ready()?;
    create_calendar_with_state(&state, req)
}

#[tauri::command]
pub async fn update_calendar(
    state: State<'_, AppState>,
    req: UpdateCalendarRequest,
) -> Result<Calendar, String> {
    state.ensure_storage_ready()?;
    update_calendar_with_state(&state, req)
}

#[tauri::command]
pub async fn delete_calendar(
    state: State<'_, AppState>,
    calendar_id: String,
) -> Result<(), String> {
    state.ensure_storage_ready()?;
    delete_calendar_with_state(&state, calendar_id)
}

#[tauri::command]
pub async fn list_calendar_events(
    state: State<'_, AppState>,
    req: Option<ListCalendarEventsRequest>,
) -> Result<Vec<CalendarEvent>, String> {
    state.ensure_storage_ready()?;
    list_calendar_events_with_state(&state, req)
}

#[tauri::command]
pub async fn create_calendar_event(
    app: AppHandle,
    state: State<'_, AppState>,
    req: CreateCalendarEventRequest,
) -> Result<CalendarEvent, String> {
    state.ensure_storage_ready()?;
    let created = create_calendar_event_with_state(&state, req)?;
    let sink = TauriEventSink::new(app);
    if let Err(err) = push_create_google_event(&state, &sink, &created).await {
        tracing::warn!("Google Calendar push create failed (kept locally): {err}");
    }
    Ok(state
        .db
        .get_calendar_event(&created.id)
        .ok()
        .flatten()
        .unwrap_or(created))
}

#[tauri::command]
pub async fn update_calendar_event(
    app: AppHandle,
    state: State<'_, AppState>,
    req: UpdateCalendarEventRequest,
) -> Result<CalendarEvent, String> {
    state.ensure_storage_ready()?;
    let updated = update_calendar_event_with_state(&state, req)?;
    let sink = TauriEventSink::new(app);
    if let Err(err) = push_update_google_event(&state, &sink, &updated).await {
        tracing::warn!("Google Calendar push update failed (kept locally): {err}");
    }
    Ok(state
        .db
        .get_calendar_event(&updated.id)
        .ok()
        .flatten()
        .unwrap_or(updated))
}

#[tauri::command]
pub async fn delete_calendar_event(
    app: AppHandle,
    state: State<'_, AppState>,
    event_id: String,
) -> Result<(), String> {
    state.ensure_storage_ready()?;
    let existing = state.db.get_calendar_event(&event_id).ok().flatten();
    let calendar = existing
        .as_ref()
        .and_then(|ev| state.db.get_calendar(&ev.calendar_id).ok().flatten());
    delete_calendar_event_with_state(&state, event_id)?;
    if let (Some(ev), Some(cal)) = (existing, calendar) {
        if let Some(remote_id) = ev.provider_event_id.as_deref() {
            let sink = TauriEventSink::new(app);
            if let Err(err) = push_delete_google_event(&state, &sink, &cal, remote_id).await {
                tracing::warn!("Google Calendar push delete failed (deleted locally): {err}");
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn get_private_event_note(
    state: State<'_, AppState>,
    event_id: String,
) -> Result<Option<PrivateEventNote>, String> {
    state.ensure_storage_ready()?;
    get_private_event_note_with_state(&state, event_id)
}

#[tauri::command]
pub async fn set_private_event_note(
    state: State<'_, AppState>,
    event_id: String,
    markdown: String,
) -> Result<PrivateEventNote, String> {
    state.ensure_storage_ready()?;
    set_private_event_note_with_state(&state, event_id, markdown)
}

#[tauri::command]
pub async fn import_ics_events(
    state: State<'_, AppState>,
    req: ImportIcsRequest,
) -> Result<ImportIcsResult, String> {
    state.ensure_storage_ready()?;
    import_ics_events_with_state(&state, req)
}

#[tauri::command]
pub async fn export_calendar_ics(
    state: State<'_, AppState>,
    calendar_id: String,
) -> Result<String, String> {
    state.ensure_storage_ready()?;
    export_calendar_ics_with_state(&state, calendar_id)
}

#[tauri::command]
pub async fn test_caldav_connection(
    app: AppHandle,
    state: State<'_, AppState>,
    req: TestCalDavRequest,
) -> Result<CalDavTestResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    test_caldav_connection_with_state(&state, &sink, req).await
}

#[tauri::command]
pub async fn connect_caldav_account(
    app: AppHandle,
    state: State<'_, AppState>,
    req: ConnectCalDavRequest,
) -> Result<CalDavAccountSummary, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    connect_caldav_account_with_state(&state, &sink, req).await
}

#[tauri::command]
pub async fn list_caldav_accounts(
    state: State<'_, AppState>,
) -> Result<Vec<CalDavAccountSummary>, String> {
    list_caldav_accounts_with_state(&state)
}

#[tauri::command]
pub async fn remove_caldav_account(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    delete_local_calendars: Option<bool>,
) -> Result<(), String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    remove_caldav_account_with_state(&state, &sink, account_id, delete_local_calendars.unwrap_or(false))
}

#[tauri::command]
pub async fn sync_caldav_calendars(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<CalDavSyncResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    sync_caldav_calendars_with_state(&state, &sink, account_id).await
}

#[tauri::command]
pub async fn list_google_calendar_accounts(
    state: State<'_, AppState>,
) -> Result<Vec<GoogleCalendarAccountStatus>, String> {
    state.ensure_storage_ready()?;
    list_google_calendar_accounts_with_state(&state)
}

#[tauri::command]
pub async fn connect_google_calendar(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<GoogleCalendarAccountStatus, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    connect_google_calendar_with_deps(
        &state,
        &sink,
        account_id,
        crate::onboarding::open_in_browser,
        Duration::from_secs(300),
    )
    .await
}

#[tauri::command]
pub async fn disconnect_google_calendar(
    state: State<'_, AppState>,
    account_id: String,
    delete_local_calendars: Option<bool>,
) -> Result<(), String> {
    state.ensure_storage_ready()?;
    disconnect_google_calendar_with_state(
        &state,
        account_id,
        delete_local_calendars.unwrap_or(false),
    )
}

#[tauri::command]
pub async fn sync_google_calendars(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> Result<GoogleCalendarSyncResult, String> {
    state.ensure_storage_ready()?;
    let sink = TauriEventSink::new(app);
    sync_google_calendars_with_state(&state, &sink, account_id).await
}
