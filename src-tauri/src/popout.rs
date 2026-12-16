use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
struct Geometry {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn geometry_file_in_dir(dir: &std::path::Path, kind: &str) -> std::path::PathBuf {
    dir.join(format!("{kind}-window.json"))
}

fn geometry_path(app: &AppHandle, kind: &str) -> Option<std::path::PathBuf> {
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        crate::state::resolve_local_data_dir().map(|dir| geometry_file_in_dir(&dir, kind))
    }
    #[cfg(not(target_os = "windows"))]
    {
        app.path()
            .app_config_dir()
            .ok()
            .map(|dir| geometry_file_in_dir(&dir, kind))
    }
}

fn is_valid_geometry(g: Geometry) -> bool {
    g.width.is_finite()
        && g.height.is_finite()
        && (480.0..=10000.0).contains(&g.width)
        && (400.0..=10000.0).contains(&g.height)
        && g.x.is_finite()
        && g.y.is_finite()
}

fn save_geometry(path: &std::path::Path, geometry: Geometry) -> bool {
    if let Some(parent) = path.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return false;
        }
    }
    let Ok(json) = serde_json::to_vec(&geometry) else {
        return false;
    };
    std::fs::write(path, json).is_ok()
}

fn load_clamped_geometry(path: &std::path::Path, areas: &[Geometry]) -> Option<Geometry> {
    let bytes = std::fs::read(path).ok()?;
    let saved = serde_json::from_slice::<Geometry>(&bytes).ok()?;
    if !is_valid_geometry(saved) {
        return None;
    }
    clamp_geometry(saved, areas)
}

fn build_popout_route(kind: &str, id: &str, account_id: Option<&str>) -> Result<String, String> {
    if !matches!(kind, "thread" | "compose" | "reply") || id.is_empty() || id.len() > 1024 {
        return Err("Invalid pop-out request".into());
    }
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair("popout", kind).append_pair("id", id);
    if let Some(account) = account_id {
        query.append_pair("account", account);
    }
    Ok(format!("index.html?{}", query.finish()))
}

fn popout_window_label(kind: &str) -> String {
    format!("{kind}-{}", uuid::Uuid::new_v4())
}

pub fn remember_geometry(window: &tauri::Window) {
    let kind = window.label().split('-').next().unwrap_or("");
    if !matches!(kind, "thread" | "compose" | "reply") { return; }
    let (Ok(position), Ok(size), Ok(scale), Some(path)) = (window.outer_position(), window.inner_size(), window.scale_factor(), geometry_path(window.app_handle(), kind)) else { return; };
    if !scale.is_finite() || scale <= 0.0 { return; }
    let geometry = Geometry { x: position.x as f64 / scale, y: position.y as f64 / scale, width: size.width as f64 / scale, height: size.height as f64 / scale };
    let _ = save_geometry(&path, geometry);
}

// Pick the work area requiring the smallest move, including when a display was removed.
// Keep the entire window visible where possible; tiny work areas retain the minimum size.
fn clamp_geometry(saved: Geometry, areas: &[Geometry]) -> Option<Geometry> {
    areas.iter().filter(|a| a.width > 0.0 && a.height > 0.0).map(|area| {
        let width = saved.width.min(area.width.max(480.0));
        let height = saved.height.min(area.height.max(400.0));
        let x = saved.x.clamp(area.x, (area.x + area.width - width).max(area.x));
        let y = saved.y.clamp(area.y, (area.y + area.height - height).max(area.y));
        let distance = (x - saved.x).powi(2) + (y - saved.y).powi(2);
        (distance, Geometry { x, y, width, height })
    }).min_by(|a, b| a.0.total_cmp(&b.0)).map(|(_, geometry)| geometry)
}

/// Only app-owned routes are constructed here; callers cannot provide a URL.
#[tauri::command]
pub async fn open_popout(app: AppHandle, kind: String, id: String, account_id: Option<String>) -> Result<(), String> {
    let route = build_popout_route(&kind, &id, account_id.as_deref())?;
    let label = popout_window_label(&kind);
    let title = match kind.as_str() { "thread" => "Thread", "reply" => "Reply", _ => "New Message" };
    let geometry = geometry_path(&app, &kind).and_then(|path| {
        let areas: Vec<_> = app.available_monitors().ok()?.iter().filter_map(|monitor| {
            let scale = monitor.scale_factor();
            if !scale.is_finite() || scale <= 0.0 { return None; }
            let area = monitor.work_area();
            Some(Geometry { x: area.position.x as f64 / scale, y: area.position.y as f64 / scale, width: area.size.width as f64 / scale, height: area.size.height as f64 / scale })
        }).collect();
        load_clamped_geometry(&path, &areas)
    });
    let theme_mode = app
        .try_state::<crate::state::AppState>()
        .and_then(|state| state.read_config().ok())
        .map(|cfg| cfg.layout.theme)
        .unwrap_or_default();
    let mut builder = WebviewWindowBuilder::new(&app, label, WebviewUrl::App(route.into()))
        .title(title).inner_size(800.0, 700.0).min_inner_size(480.0, 400.0);
    if let Some(g) = geometry { builder = builder.inner_size(g.width, g.height).position(g.x, g.y); }
    let builder = crate::window_craft::configure_popout_builder(builder, theme_mode);
    let window = builder.build().map_err(|e| e.to_string())?;
    crate::window_craft::apply_popout_window_post_build_craft(&window, theme_mode);
    Ok(())
}

/// Brings the main window forward and emits `hearth://menu` `"settings"`, deduped against
/// any native menu accelerator event for the same keypress.
#[tauri::command]
pub fn open_main_settings(
    app: AppHandle,
    dedupe: tauri::State<'_, crate::SettingsMenuDedupe>,
) -> Result<(), String> {
    crate::focus_main_and_open_settings_from_popout(&app, dedupe.inner());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restored_geometry_stays_on_the_nearest_available_work_area() {
        let areas = [Geometry { x: 0.0, y: 25.0, width: 1440.0, height: 850.0 }, Geometry { x: -1200.0, y: 0.0, width: 1200.0, height: 800.0 }];
        let saved = Geometry { x: -1100.0, y: 100.0, width: 800.0, height: 700.0 };
        assert_eq!(clamp_geometry(saved, &areas), Some(saved));
        assert_eq!(clamp_geometry(saved, &areas[..1]), Some(Geometry { x: 0.0, y: 100.0, ..saved }));
        let oversized = Geometry { x: 1200.0, y: 800.0, width: 3000.0, height: 2000.0 };
        assert_eq!(clamp_geometry(oversized, &areas[..1]), Some(areas[0]));
        assert_eq!(clamp_geometry(saved, &[]), None);
    }

    #[test]
    fn saved_geometry_round_trips_and_recovers_after_monitor_removal() {
        let dir = std::env::temp_dir().join(format!("hearth-popout-test-{}", uuid::Uuid::new_v4()));
        let path = dir.join("thread-window.json");
        let saved = Geometry { x: 1500.0, y: 120.0, width: 920.0, height: 740.0 };
        assert!(save_geometry(&path, saved));

        let two_monitors = [
            Geometry { x: 0.0, y: 25.0, width: 1440.0, height: 875.0 },
            Geometry { x: 1440.0, y: 0.0, width: 1920.0, height: 1080.0 },
        ];
        assert_eq!(load_clamped_geometry(&path, &two_monitors), Some(saved));

        // Secondary monitor unplugged: clamps horizontally onto primary monitor while keeping height/width.
        assert_eq!(
            load_clamped_geometry(&path, &two_monitors[..1]),
            Some(Geometry { x: 520.0, y: 120.0, width: 920.0, height: 740.0 })
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_or_out_of_bounds_geometry_is_ignored() {
        let dir = std::env::temp_dir().join(format!("hearth-popout-invalid-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("compose-window.json");
        let areas = [Geometry { x: 0.0, y: 0.0, width: 1440.0, height: 900.0 }];

        std::fs::write(&path, b"{not valid json").unwrap();
        assert_eq!(load_clamped_geometry(&path, &areas), None);

        save_geometry(&path, Geometry { x: 100.0, y: 100.0, width: 200.0, height: 150.0 });
        assert_eq!(load_clamped_geometry(&path, &areas), None);

        save_geometry(&path, Geometry { x: 100.0, y: 100.0, width: 12000.0, height: 700.0 });
        assert_eq!(load_clamped_geometry(&path, &areas), None);

        assert!(!is_valid_geometry(Geometry { x: f64::NAN, y: 0.0, width: 800.0, height: 700.0 }));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validates_routes_and_generates_unique_labels_for_multiple_windows() {
        assert_eq!(
            build_popout_route("thread", "t/123", Some("acc 1")).unwrap(),
            "index.html?popout=thread&id=t%2F123&account=acc+1"
        );
        assert!(build_popout_route("https://evil.example", "1", None).is_err());
        assert!(build_popout_route("compose", "", None).is_err());
        assert!(build_popout_route("reply", &"a".repeat(1025), None).is_err());

        let l1 = popout_window_label("thread");
        let l2 = popout_window_label("thread");
        assert!(l1.starts_with("thread-"));
        assert!(l2.starts_with("thread-"));
        assert_ne!(l1, l2);
    }

    #[test]
    fn geometry_file_lives_directly_in_local_data_dir_on_windows() {
        let win_dir = std::path::PathBuf::from(r"C:\Users\alex\AppData\Local").join("Hearth Mail");
        assert_eq!(
            geometry_file_in_dir(&win_dir, "thread"),
            win_dir.join("thread-window.json")
        );
        assert_eq!(
            geometry_file_in_dir(&win_dir, "compose"),
            win_dir.join("compose-window.json")
        );
    }
}
