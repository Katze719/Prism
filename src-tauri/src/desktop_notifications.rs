use serde_json::Value;
use tauri::{App, AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

/// Connects native notification clicks to the main Prism window.
///
/// # Errors
/// Returns an error if the notification plugin cannot register its listener.
pub fn setup(app: &App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    app.notification().on_action(move |action| {
        let target = action
            .notification()
            .and_then(|notification| notification.extra().get("prismTarget"));
        if let (Some(window), Some(target)) = (handle.get_webview_window("main"), target) {
            if window.is_minimized().unwrap_or(false) {
                let _ = window.unminimize();
            }
            let _ = window.show();
            let _ = window.set_focus();
            let _ = window.emit("prism-notification-open", target);
        }
    })?;
    Ok(())
}

fn plain_text(value: &str, limit: usize) -> String {
    let clean: String = value.split_whitespace().collect::<Vec<_>>().join(" ");
    let bounded: String = clean
        .chars()
        .filter(|character| !character.is_control())
        .take(limit)
        .collect();
    // Linux notification servers may render XML markup in the body.
    if cfg!(target_os = "linux") {
        bounded
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    } else {
        bounded
    }
}

/// Queues a native notification. Its target is returned to the Prism window when clicked.
///
/// # Errors
/// Returns an error if the platform notification cannot be prepared.
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri owns command arguments"
)]
#[tauri::command]
pub fn prism_send_notification(
    app: AppHandle,
    title: String,
    body: String,
    target: Value,
) -> Result<(), String> {
    app.notification()
        .builder()
        .title(plain_text(&title, 100))
        .body(plain_text(&body, 240))
        .extra("prismTarget", target)
        .show()
        .map_err(|_| "Could not send the desktop notification.".to_owned())
}
