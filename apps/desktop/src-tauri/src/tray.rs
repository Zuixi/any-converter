//! Lightweight system tray menu: live gateway status & port, start/stop/restart,
//! copy gateway URL, and open circuit-breaker alerts with one-click reset.

use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use tauri::{
    AppHandle, LogicalSize, Manager,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_window_state::AppHandleExt;
use tokio::sync::Notify;

use crate::WINDOW_STATE_FLAGS;

use crate::server_manager::{ServerRunState, ServerStatus};
use crate::server_proxy;
use crate::state::AppState;

pub const TRAY_ID: &str = "any-converter-gateway";
const REFRESH_INTERVAL: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq)]
struct TraySnapshot {
    status_label: String,
    url: String,
    can_start: bool,
    can_stop: bool,
    can_restart: bool,
    circuit_summary: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ResilienceReply {
    #[serde(default)]
    circuits: Vec<CircuitItem>,
}

#[derive(Debug, Deserialize)]
struct CircuitItem {
    provider: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    remaining_secs: u64,
}

pub fn setup_tray(app: &tauri::App, min_width: f64, min_height: f64) -> tauri::Result<()> {
    let initial = TraySnapshot {
        status_label: "Gateway: Starting…".to_string(),
        url: format!(
            "http://127.0.0.1:{}",
            any_converter_server::config::DEFAULT_PORT
        ),
        can_start: false,
        can_stop: false,
        can_restart: false,
        circuit_summary: None,
    };
    let menu = build_menu(app.handle(), &initial)?;
    let icon = app
        .default_window_icon()
        .ok_or_else(|| {
            tauri::Error::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "desktop icon is missing",
            ))
        })?
        .clone();

    let refresh = Arc::new(Notify::new());
    let menu_refresh = Arc::clone(&refresh);
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("AnyConverter")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| {
            handle_menu_event(app, event.id.as_ref(), min_width, min_height, &menu_refresh);
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    // Single writer for tray menu updates: sleeps up to REFRESH_INTERVAL or
    // wakes immediately when a menu action finishes.
    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        let mut last: Option<TraySnapshot> = None;
        loop {
            let next = collect_snapshot(&handle).await;
            if last.as_ref() != Some(&next) {
                if let Err(err) = apply_snapshot(&handle, &next) {
                    log::debug!("tray refresh failed: {err}");
                }
                last = Some(next);
            }
            tokio::select! {
                () = tokio::time::sleep(REFRESH_INTERVAL) => {}
                () = refresh.notified() => {}
            }
        }
    });

    Ok(())
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn handle_menu_event(
    app: &AppHandle,
    id: &str,
    min_width: f64,
    min_height: f64,
    refresh: &Arc<Notify>,
) {
    match id {
        "show" => show_main_window(app),
        "reset-window" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unmaximize();
                let _ = window.set_size(LogicalSize::new(min_width, min_height));
                let _ = window.center();
                let _ = window.show();
                let _ = window.set_focus();
                let _ = app.save_window_state(WINDOW_STATE_FLAGS);
            }
        }
        "copy-url" => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let state = app.state::<AppState>();
                let status = state.server_manager().status().await;
                let url = gateway_url(&status);
                if let Err(err) = copy_to_clipboard(&url) {
                    log::warn!("failed to copy gateway URL to clipboard: {err}");
                }
            });
        }
        "start-gateway" => {
            let app = app.clone();
            let refresh = Arc::clone(refresh);
            tauri::async_runtime::spawn(async move {
                let state = app.state::<AppState>();
                if let Err(err) = state.server_manager().start(state.home()).await {
                    log::warn!("tray start gateway failed: {err}");
                }
                refresh.notify_one();
            });
        }
        "stop-gateway" => {
            let app = app.clone();
            let refresh = Arc::clone(refresh);
            tauri::async_runtime::spawn(async move {
                let state = app.state::<AppState>();
                if let Err(err) = state.server_manager().stop().await {
                    log::warn!("tray stop gateway failed: {err}");
                }
                refresh.notify_one();
            });
        }
        "restart-gateway" => {
            let app = app.clone();
            let refresh = Arc::clone(refresh);
            tauri::async_runtime::spawn(async move {
                let state = app.state::<AppState>();
                if let Err(err) = state.server_manager().restart(state.home()).await {
                    log::warn!("tray restart gateway failed: {err}");
                }
                refresh.notify_one();
            });
        }
        "reset-circuits" => {
            let app = app.clone();
            let refresh = Arc::clone(refresh);
            tauri::async_runtime::spawn(async move {
                let state = app.state::<AppState>();
                let _ = server_proxy::forward(
                    state.server_manager(),
                    &state.home(),
                    "POST",
                    "/v1/admin/resilience/reset",
                    Some("{}"),
                    None,
                )
                .await;
                refresh.notify_one();
            });
        }
        "quit" => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                // Only snapshot window geometry while visible; if already hidden to
                // tray, CloseRequested already flushed the pre-hide size & position.
                if app
                    .get_webview_window("main")
                    .and_then(|w| w.is_visible().ok())
                    .unwrap_or(false)
                {
                    let _ = app.save_window_state(WINDOW_STATE_FLAGS);
                }
                let state = app.state::<AppState>();
                let _ = state.server_manager().stop().await;
                app.exit(0);
            });
        }
        _ => {}
    }
}

fn gateway_url(status: &ServerStatus) -> String {
    format!(
        "http://{}:{}",
        server_proxy::dial_host(&status.host),
        status.port
    )
}

async fn collect_snapshot(app: &AppHandle) -> TraySnapshot {
    let state = app.state::<AppState>();
    let status = state.server_manager().status().await;
    let url = gateway_url(&status);
    let addr = format!("{}:{}", status.host, status.port);
    let (status_label, can_start, can_stop, can_restart) = match status.state {
        ServerRunState::Running => (format!("Gateway: Running ({addr})"), false, true, true),
        ServerRunState::Attached => (format!("Gateway: Attached ({addr})"), false, false, false),
        ServerRunState::Starting => ("Gateway: Starting…".to_string(), false, false, false),
        ServerRunState::Stopping => ("Gateway: Stopping…".to_string(), false, false, false),
        ServerRunState::Stopped => ("Gateway: Stopped".to_string(), true, false, false),
        ServerRunState::Failed => ("Gateway: Failed".to_string(), true, false, false),
    };

    let circuit_summary = if matches!(
        status.state,
        ServerRunState::Running | ServerRunState::Attached
    ) {
        fetch_circuit_summary(&state).await
    } else {
        None
    };

    TraySnapshot {
        status_label,
        url,
        can_start,
        can_stop,
        can_restart,
        circuit_summary,
    }
}

async fn fetch_circuit_summary(state: &AppState) -> Option<String> {
    let body = server_proxy::forward(
        state.server_manager(),
        &state.home(),
        "GET",
        "/v1/admin/resilience",
        None,
        None,
    )
    .await
    .ok()?;
    let parsed: ResilienceReply = serde_json::from_value(body).ok()?;
    if parsed.circuits.is_empty() {
        return None;
    }
    let parts: Vec<String> = parsed
        .circuits
        .iter()
        .take(3)
        .map(|item| {
            if item.remaining_secs > 0 {
                format!("{} ({}s)", item.provider, item.remaining_secs)
            } else {
                format!("{} ({})", item.provider, item.state)
            }
        })
        .collect();
    let suffix = if parsed.circuits.len() > 3 {
        format!(" +{}", parsed.circuits.len() - 3)
    } else {
        String::new()
    };
    Some(format!("Circuits open: {}{suffix}", parts.join(", ")))
}

fn apply_snapshot(app: &AppHandle, snap: &TraySnapshot) -> tauri::Result<()> {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return Ok(());
    };
    let menu = build_menu(app, snap)?;
    tray.set_menu(Some(menu))?;
    let tooltip = match &snap.circuit_summary {
        Some(alert) => format!("AnyConverter — {}\n{alert}", snap.status_label),
        None => format!("AnyConverter — {}", snap.status_label),
    };
    let _ = tray.set_tooltip(Some(&tooltip));
    Ok(())
}

fn build_menu(app: &AppHandle, snap: &TraySnapshot) -> tauri::Result<Menu<tauri::Wry>> {
    let status_item = MenuItem::with_id(app, "status", &snap.status_label, false, None::<&str>)?;
    let copy_url = MenuItem::with_id(
        app,
        "copy-url",
        format!("Copy Gateway URL ({})", snap.url),
        true,
        None::<&str>,
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let start = MenuItem::with_id(
        app,
        "start-gateway",
        "Start Gateway",
        snap.can_start,
        None::<&str>,
    )?;
    let stop = MenuItem::with_id(
        app,
        "stop-gateway",
        "Stop Gateway",
        snap.can_stop,
        None::<&str>,
    )?;
    let restart = MenuItem::with_id(
        app,
        "restart-gateway",
        "Restart Gateway",
        snap.can_restart,
        None::<&str>,
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let show = MenuItem::with_id(app, "show", "Show AnyConverter", true, None::<&str>)?;
    let reset = MenuItem::with_id(app, "reset-window", "Reset Window Size", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    if let Some(alert) = &snap.circuit_summary {
        let alert_item = MenuItem::with_id(app, "circuit-alert", alert, false, None::<&str>)?;
        let reset_circuits = MenuItem::with_id(
            app,
            "reset-circuits",
            "Reset Open Circuits",
            true,
            None::<&str>,
        )?;
        let sep_alert = PredefinedMenuItem::separator(app)?;
        return Menu::with_items(
            app,
            &[
                &status_item,
                &copy_url,
                &sep_alert,
                &alert_item,
                &reset_circuits,
                &sep1,
                &start,
                &stop,
                &restart,
                &sep2,
                &show,
                &reset,
                &quit,
            ],
        );
    }

    Menu::with_items(
        app,
        &[
            &status_item,
            &copy_url,
            &sep1,
            &start,
            &stop,
            &restart,
            &sep2,
            &show,
            &reset,
            &quit,
        ],
    )
}

fn copy_to_clipboard(text: &str) -> std::io::Result<()> {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut c = Command::new("clip");
        c.creation_flags(CREATE_NO_WINDOW);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("pbcopy");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        if std::env::var_os("WAYLAND_DISPLAY").is_some() {
            Command::new("wl-copy")
        } else {
            let mut c = Command::new("xclip");
            c.args(["-selection", "clipboard"]);
            c
        }
    };

    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(text.as_bytes())?;
    }
    let _ = child.wait();
    Ok(())
}
