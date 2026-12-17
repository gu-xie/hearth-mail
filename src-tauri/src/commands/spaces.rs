use tauri::State;

use hearth_core::{CreateSpaceRequest, Space, UpdateSpaceRequest};

use crate::state::AppState;

use super::err_str;

pub fn list_spaces_with_state(state: &AppState) -> Result<Vec<Space>, String> {
    state.db.list_spaces().map_err(err_str)
}

pub fn create_space_with_state(
    state: &AppState,
    req: CreateSpaceRequest,
) -> Result<Space, String> {
    state
        .db
        .create_space(&req.name, req.color_preset, &req.account_ids)
        .map_err(err_str)
}

pub fn update_space_with_state(
    state: &AppState,
    req: UpdateSpaceRequest,
) -> Result<Space, String> {
    state
        .db
        .update_space(
            &req.id,
            &req.name,
            req.color_preset,
            req.account_ids.as_deref(),
        )
        .map_err(err_str)
}

pub fn delete_space_with_state(state: &AppState, space_id: String) -> Result<(), String> {
    state.db.delete_space(&space_id).map_err(err_str)
}

pub fn assign_account_space_with_state(
    state: &AppState,
    account_id: String,
    space_id: Option<String>,
) -> Result<(), String> {
    state
        .db
        .assign_account_space(&account_id, space_id.as_deref())
        .map_err(err_str)
}

pub fn get_active_space_with_state(state: &AppState) -> Result<Option<String>, String> {
    state.db.get_active_space_id().map_err(err_str)
}

pub fn set_active_space_with_state(
    state: &AppState,
    space_id: Option<String>,
) -> Result<Option<String>, String> {
    state
        .db
        .set_active_space_id(space_id.as_deref())
        .map_err(err_str)
}

#[tauri::command]
pub async fn list_spaces(state: State<'_, AppState>) -> Result<Vec<Space>, String> {
    state.ensure_storage_ready()?;
    list_spaces_with_state(&state)
}

#[tauri::command]
pub async fn create_space(
    state: State<'_, AppState>,
    req: CreateSpaceRequest,
) -> Result<Space, String> {
    state.ensure_storage_ready()?;
    create_space_with_state(&state, req)
}

#[tauri::command]
pub async fn update_space(
    state: State<'_, AppState>,
    req: UpdateSpaceRequest,
) -> Result<Space, String> {
    state.ensure_storage_ready()?;
    update_space_with_state(&state, req)
}

#[tauri::command]
pub async fn delete_space(state: State<'_, AppState>, space_id: String) -> Result<(), String> {
    state.ensure_storage_ready()?;
    delete_space_with_state(&state, space_id)
}

#[tauri::command]
pub async fn assign_account_space(
    state: State<'_, AppState>,
    account_id: String,
    space_id: Option<String>,
) -> Result<(), String> {
    state.ensure_storage_ready()?;
    assign_account_space_with_state(&state, account_id, space_id)
}

#[tauri::command]
pub async fn get_active_space(state: State<'_, AppState>) -> Result<Option<String>, String> {
    state.ensure_storage_ready()?;
    get_active_space_with_state(&state)
}

#[tauri::command]
pub async fn set_active_space(
    state: State<'_, AppState>,
    space_id: Option<String>,
) -> Result<Option<String>, String> {
    state.ensure_storage_ready()?;
    set_active_space_with_state(&state, space_id)
}
