use serde::Deserialize;
use tauri::{Manager, PhysicalPosition, PhysicalSize};

#[derive(Deserialize)]
struct WindowPlacement {
    x: Option<i32>,
    y: Option<i32>,
    width: Option<u32>,
    height: Option<u32>,
    #[serde(default)]
    maximized: bool,
}

#[derive(Deserialize)]
struct PersistedWindow {
    window: Option<WindowPlacement>,
}

fn grabbable(monitors: &[tauri::Monitor], x: i32, y: i32, width: i32) -> bool {
    monitors.iter().any(|monitor| {
        let area = monitor.work_area();
        let top = area.position.y;
        let bottom = top + area.size.height as i32;
        let overlap = (x + width).min(area.position.x + area.size.width as i32) - x.max(area.position.x);
        overlap >= width.min(160) && y >= top && y + 48 <= bottom
    })
}

pub fn restore(app: &tauri::App) {
    let Ok(directory) = app.path().app_data_dir() else { return };
    let Ok(text) = std::fs::read_to_string(directory.join("config.json")) else { return };
    let Ok(PersistedWindow { window: Some(placement) }) = serde_json::from_str(&text) else { return };
    let Some(window) = app.get_webview_window("main") else { return };
    if let (Some(width), Some(height)) = (placement.width, placement.height) {
        let _ = window.set_size(PhysicalSize::new(width, height));
    }
    if let (Some(x), Some(y)) = (placement.x, placement.y) {
        let width = placement.width.unwrap_or(0) as i32;
        let reachable = window
            .available_monitors()
            .map(|monitors| grabbable(&monitors, x, y, width))
            .unwrap_or(false);
        if reachable {
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
    }
    if placement.maximized {
        let _ = window.maximize();
    }
}
