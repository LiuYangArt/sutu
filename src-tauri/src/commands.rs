//! Tauri commands - IPC interface between frontend and backend

use crate::input::{
    InputQueueMetrics, PressureCurve, TabletBackend, TabletConfig, TabletEventV3, TabletInfo,
    TabletStatus, TabletV3Diagnostics,
};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use tauri::{AppHandle, Emitter};

mod commands_brush_and_io;
mod commands_save_raw;
mod commands_workspace;
mod commands_workspace_raw;
pub use commands_brush_and_io::*;
pub use commands_save_raw::*;
pub use commands_workspace::*;
pub use commands_workspace_raw::*;

#[cfg(test)]
use crate::abr::import_shared::build_preset_with_id;
#[cfg(test)]
use crate::abr::CursorLodPathLenLimits;
#[cfg(test)]
use crate::file::FileFormat;

#[cfg(target_os = "windows")]
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
#[cfg(target_os = "windows")]
use tauri::Manager;

// ============================================================================
// Tablet Input System
// ============================================================================

/// Global tablet manager state
static TABLET_STATE: OnceLock<Arc<Mutex<TabletState>>> = OnceLock::new();

/// Backend type enum for serialization
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BackendType {
    WinTab,
    MacNative,
    PointerEvent,
}

/// Tablet state holding the active backend
struct TabletState {
    requested_backend: BackendType,
    backend_type: BackendType,
    wintab: Option<crate::input::WinTabBackend>,
    macnative: Option<crate::input::MacNativeBackend>,
    pointer: Option<crate::input::PointerEventBackend>,
    config: TabletConfig,
    app_handle: Option<AppHandle>,
    emitter_running: bool,
    emitter_thread: Option<JoinHandle<()>>,
}

impl TabletState {
    fn new() -> Self {
        let default_backend = default_backend_for_platform();
        Self {
            requested_backend: default_backend,
            backend_type: default_backend,
            wintab: None,
            macnative: None,
            pointer: None,
            config: TabletConfig::default(),
            app_handle: None,
            emitter_running: false,
            emitter_thread: None,
        }
    }

    fn active_backend(&mut self) -> Option<&mut dyn TabletBackend> {
        match self.backend_type {
            BackendType::WinTab => self.wintab.as_mut().map(|b| b as &mut dyn TabletBackend),
            BackendType::MacNative => self.macnative.as_mut().map(|b| b as &mut dyn TabletBackend),
            BackendType::PointerEvent => self.pointer.as_mut().map(|b| b as &mut dyn TabletBackend),
        }
    }
}

fn get_tablet_state() -> Arc<Mutex<TabletState>> {
    TABLET_STATE
        .get_or_init(|| Arc::new(Mutex::new(TabletState::new())))
        .clone()
}

fn parse_pressure_curve(curve: Option<&str>) -> PressureCurve {
    match curve {
        Some("soft") => PressureCurve::Soft,
        Some("hard") => PressureCurve::Hard,
        Some("scurve") => PressureCurve::SCurve,
        _ => PressureCurve::Linear,
    }
}

fn backend_type_name(backend: BackendType) -> &'static str {
    match backend {
        BackendType::WinTab => "wintab",
        BackendType::MacNative => "macnative",
        BackendType::PointerEvent => "pointerevent",
    }
}

fn input_source_name(source: crate::input::InputSource) -> &'static str {
    match source {
        crate::input::InputSource::WinTab => "wintab",
        crate::input::InputSource::MacNative => "macnative",
        crate::input::InputSource::PointerEvent => "pointerevent",
    }
}

fn default_backend_for_platform() -> BackendType {
    #[cfg(target_os = "windows")]
    {
        BackendType::WinTab
    }
    #[cfg(target_os = "macos")]
    {
        BackendType::MacNative
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        BackendType::PointerEvent
    }
}

fn normalize_requested_backend_for_platform(requested_backend: BackendType) -> BackendType {
    #[cfg(target_os = "windows")]
    {
        match requested_backend {
            BackendType::MacNative => BackendType::WinTab,
            other => other,
        }
    }
    #[cfg(target_os = "macos")]
    {
        match requested_backend {
            BackendType::WinTab => BackendType::MacNative,
            other => other,
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = requested_backend;
        BackendType::PointerEvent
    }
}

fn apply_tablet_runtime_config(
    state: &mut TabletState,
    polling_rate: Option<u32>,
    pressure_curve: Option<&str>,
) {
    if let Some(rate) = polling_rate {
        state.config.polling_rate_hz = rate;
    }
    state.config.pressure_curve = parse_pressure_curve(pressure_curve);
}

fn current_tablet_status_response(state: &mut TabletState) -> TabletStatusResponse {
    let requested_backend = backend_type_name(state.requested_backend).to_string();

    if let Some(backend) = state.active_backend() {
        let backend_name = backend.name().to_string();
        let status = backend.status();
        let info = backend.info().cloned();
        let queue_metrics = backend.queue_metrics();
        let v3_diagnostics = backend.v3_diagnostics();
        TabletStatusResponse {
            status,
            backend: backend_name,
            requested_backend,
            active_backend: backend_type_name(state.backend_type).to_string(),
            queue_metrics,
            v3_diagnostics,
            info,
        }
    } else {
        TabletStatusResponse {
            status: TabletStatus::Disconnected,
            backend: "none".to_string(),
            requested_backend,
            active_backend: "none".to_string(),
            queue_metrics: InputQueueMetrics::default(),
            v3_diagnostics: TabletV3Diagnostics::default(),
            info: None,
        }
    }
}

#[cfg(target_os = "windows")]
fn resolve_main_hwnd(app: &AppHandle) -> Option<isize> {
    if let Some(window) = app.get_webview_window("main") {
        match window.window_handle() {
            Ok(handle) => match handle.as_raw() {
                RawWindowHandle::Win32(win32_handle) => {
                    let hwnd = win32_handle.hwnd.get();
                    tracing::info!("[Tablet] Got main window HWND: {}", hwnd);
                    Some(hwnd)
                }
                _ => {
                    tracing::warn!("[Tablet] Not a Win32 window handle");
                    None
                }
            },
            Err(e) => {
                tracing::warn!("[Tablet] Failed to get window handle: {:?}", e);
                None
            }
        }
    } else {
        tracing::warn!("[Tablet] Main window not found");
        None
    }
}

#[cfg(not(target_os = "windows"))]
fn resolve_main_hwnd(_app: &AppHandle) -> Option<isize> {
    None
}

fn build_wintab_backend(
    config: &TabletConfig,
    main_hwnd: Option<isize>,
) -> Result<crate::input::WinTabBackend, String> {
    #[cfg(not(target_os = "windows"))]
    let _ = main_hwnd;

    let mut wintab = crate::input::WinTabBackend::new();
    #[cfg(target_os = "windows")]
    if let Some(hwnd) = main_hwnd {
        wintab.set_hwnd(hwnd);
    }
    wintab.init(config)?;
    Ok(wintab)
}

fn build_pointer_backend(
    config: &TabletConfig,
) -> Result<crate::input::PointerEventBackend, String> {
    let mut pointer = crate::input::PointerEventBackend::new();
    pointer.init(config)?;
    Ok(pointer)
}

fn build_mac_native_backend(
    config: &TabletConfig,
    app_handle: &AppHandle,
) -> Result<crate::input::MacNativeBackend, String> {
    let mut macnative = crate::input::MacNativeBackend::new(app_handle.clone());
    macnative.init(config)?;
    Ok(macnative)
}

fn start_backend(state: &mut TabletState, backend: BackendType) -> Result<(), String> {
    match backend {
        BackendType::WinTab => state
            .wintab
            .as_mut()
            .ok_or_else(|| "WinTab backend is not initialized".to_string())?
            .start(),
        BackendType::MacNative => state
            .macnative
            .as_mut()
            .ok_or_else(|| "MacNative backend is not initialized".to_string())?
            .start(),
        BackendType::PointerEvent => state
            .pointer
            .as_mut()
            .ok_or_else(|| "PointerEvent backend is not initialized".to_string())?
            .start(),
    }
}

fn select_backend(
    state: &mut TabletState,
    requested_backend: BackendType,
    main_hwnd: Option<isize>,
    app_handle: &AppHandle,
) -> Result<(), String> {
    #[cfg(not(target_os = "windows"))]
    let _ = main_hwnd;

    let normalized_backend = normalize_requested_backend_for_platform(requested_backend);
    if normalized_backend != requested_backend {
        tracing::info!(
            "[Tablet] Requested backend '{}' is not supported on this platform, using '{}'",
            backend_type_name(requested_backend),
            backend_type_name(normalized_backend)
        );
    }

    state.requested_backend = normalized_backend;
    state.backend_type = normalized_backend;
    state.wintab = None;
    state.macnative = None;
    state.pointer = None;

    match normalized_backend {
        BackendType::WinTab => {
            state.wintab = Some(build_wintab_backend(&state.config, main_hwnd)?);
        }
        BackendType::MacNative => {
            state.macnative = Some(build_mac_native_backend(&state.config, app_handle)?);
        }
        BackendType::PointerEvent => {
            state.pointer = Some(build_pointer_backend(&state.config)?);
        }
    }

    Ok(())
}

/// Tablet status response for frontend
#[derive(Debug, Clone, Serialize)]
pub struct TabletStatusResponse {
    pub status: TabletStatus,
    pub backend: String,
    pub requested_backend: String,
    pub active_backend: String,
    pub queue_metrics: InputQueueMetrics,
    pub v3_diagnostics: TabletV3Diagnostics,
    pub info: Option<TabletInfo>,
}

#[derive(Debug, Clone, Serialize)]
struct TabletEmitterBatchMetricsV1 {
    pub backend: String,
    pub emit_poll_time_us: u64,
    pub emit_completed_time_us: u64,
    pub emitted_event_count: usize,
    pub input_event_count: usize,
    pub first_source: Option<String>,
    pub last_source: Option<String>,
    pub min_seq: Option<u64>,
    pub max_seq: Option<u64>,
    pub first_stroke_id: Option<u64>,
    pub last_stroke_id: Option<u64>,
    pub first_pointer_id: Option<u32>,
    pub last_pointer_id: Option<u32>,
    pub min_host_time_us: Option<u64>,
    pub max_host_time_us: Option<u64>,
    pub oldest_input_latency_us: Option<u64>,
    pub newest_input_latency_us: Option<u64>,
}

fn collect_emitter_batch_metrics(
    events: &[TabletEventV3],
    backend: &str,
    emit_poll_time_us: u64,
    emit_completed_time_us: u64,
) -> TabletEmitterBatchMetricsV1 {
    let mut input_event_count = 0usize;
    let mut min_seq = None::<u64>;
    let mut max_seq = None::<u64>;
    let mut first_stroke_id = None::<u64>;
    let mut last_stroke_id = None::<u64>;
    let mut first_pointer_id = None::<u32>;
    let mut last_pointer_id = None::<u32>;
    let mut min_host_time_us = None::<u64>;
    let mut max_host_time_us = None::<u64>;
    let mut first_source = None::<String>;
    let mut last_source = None::<String>;

    for event in events {
        let TabletEventV3::Input(sample) = event else {
            continue;
        };
        input_event_count += 1;
        min_seq = Some(min_seq.map_or(sample.seq, |v| v.min(sample.seq)));
        max_seq = Some(max_seq.map_or(sample.seq, |v| v.max(sample.seq)));

        if first_stroke_id.is_none() {
            first_stroke_id = Some(sample.stroke_id);
        }
        last_stroke_id = Some(sample.stroke_id);

        if first_pointer_id.is_none() {
            first_pointer_id = Some(sample.pointer_id);
        }
        last_pointer_id = Some(sample.pointer_id);
        if first_source.is_none() {
            first_source = Some(input_source_name(sample.source).to_string());
        }
        last_source = Some(input_source_name(sample.source).to_string());

        min_host_time_us =
            Some(min_host_time_us.map_or(sample.host_time_us, |v| v.min(sample.host_time_us)));
        max_host_time_us =
            Some(max_host_time_us.map_or(sample.host_time_us, |v| v.max(sample.host_time_us)));
    }

    TabletEmitterBatchMetricsV1 {
        backend: backend.to_string(),
        emit_poll_time_us,
        emit_completed_time_us,
        emitted_event_count: events.len(),
        input_event_count,
        first_source,
        last_source,
        min_seq,
        max_seq,
        first_stroke_id,
        last_stroke_id,
        first_pointer_id,
        last_pointer_id,
        min_host_time_us,
        max_host_time_us,
        oldest_input_latency_us: min_host_time_us.map(|t| emit_poll_time_us.saturating_sub(t)),
        newest_input_latency_us: max_host_time_us.map(|t| emit_poll_time_us.saturating_sub(t)),
    }
}

/// Initialize tablet input system
#[tauri::command]
pub fn init_tablet(
    app: AppHandle,
    backend: Option<BackendType>,
    polling_rate: Option<u32>,
    pressure_curve: Option<String>,
) -> Result<TabletStatusResponse, String> {
    let state = get_tablet_state();
    let mut state = state.lock().map_err(|e| format!("Lock error: {}", e))?;

    state.app_handle = Some(app.clone());

    if state.wintab.is_some() || state.macnative.is_some() || state.pointer.is_some() {
        tracing::info!("[Tablet] Already initialized, returning current status");
        return Ok(current_tablet_status_response(&mut state));
    }

    let main_hwnd = resolve_main_hwnd(&app);
    state.config.polling_rate_hz = polling_rate.unwrap_or(200);
    apply_tablet_runtime_config(&mut state, None, pressure_curve.as_deref());

    let requested_backend = backend.unwrap_or(default_backend_for_platform());
    select_backend(&mut state, requested_backend, main_hwnd, &app)?;
    Ok(current_tablet_status_response(&mut state))
}

/// Switch active tablet backend at runtime without restarting the app.
#[tauri::command]
pub fn switch_tablet_backend(
    app: AppHandle,
    backend: BackendType,
    polling_rate: Option<u32>,
    pressure_curve: Option<String>,
) -> Result<TabletStatusResponse, String> {
    let state = get_tablet_state();
    let mut state = state.lock().map_err(|e| format!("Lock error: {}", e))?;

    state.app_handle = Some(app.clone());

    apply_tablet_runtime_config(&mut state, polling_rate, pressure_curve.as_deref());

    let was_streaming = state.emitter_running;
    if let Some(active) = state.active_backend() {
        active.stop();
    }

    let main_hwnd = resolve_main_hwnd(&app);
    select_backend(&mut state, backend, main_hwnd, &app)?;

    if was_streaming {
        let backend_to_start = state.backend_type;
        start_backend(&mut state, backend_to_start)?;
    }

    Ok(current_tablet_status_response(&mut state))
}

/// Start tablet input streaming
#[tauri::command]
pub fn start_tablet() -> Result<(), String> {
    let state = get_tablet_state();
    let mut state = state.lock().map_err(|e| format!("Lock error: {}", e))?;

    let backend_to_start = state.backend_type;
    start_backend(&mut state, backend_to_start)?;

    if !state.emitter_running {
        if let Some(app) = state.app_handle.clone() {
            state.emitter_running = true;
            let state_clone = get_tablet_state();

            let emitter_thread = std::thread::spawn(move || {
                tracing::info!("[Tablet] Event emitter thread started");
                let mut events = Vec::with_capacity(64);
                let mut active_backend_name = "none".to_string();

                loop {
                    let should_continue = {
                        let Ok(mut state) = state_clone.try_lock() else {
                            std::thread::sleep(std::time::Duration::from_millis(1));
                            continue;
                        };

                        if !state.emitter_running {
                            false
                        } else {
                            active_backend_name = backend_type_name(state.backend_type).to_string();
                            if let Some(backend) = state.active_backend() {
                                backend.poll(&mut events);
                            }
                            true
                        }
                    };

                    if !should_continue {
                        break;
                    }

                    if !events.is_empty() {
                        let emit_poll_time_us = crate::input::current_time_us();
                        let metrics_before_emit = collect_emitter_batch_metrics(
                            &events,
                            &active_backend_name,
                            emit_poll_time_us,
                            emit_poll_time_us,
                        );
                        for event in events.drain(..) {
                            if let Err(e) = app.emit("tablet-event-v3", &event) {
                                tracing::error!("[Tablet] Failed to emit V3 event: {}", e);
                            }
                        }
                        let emit_completed_time_us = crate::input::current_time_us();
                        let batch_metrics = TabletEmitterBatchMetricsV1 {
                            emit_completed_time_us,
                            ..metrics_before_emit
                        };
                        if let Err(e) = app.emit("tablet-emitter-metrics-v1", &batch_metrics) {
                            tracing::error!("[Tablet] Failed to emit emitter metrics: {}", e);
                        }
                    }

                    std::thread::sleep(std::time::Duration::from_millis(2));
                }

                tracing::info!("[Tablet] Event emitter thread stopped");
            });
            state.emitter_thread = Some(emitter_thread);
        }
    }

    Ok(())
}

/// Stop tablet input streaming
#[tauri::command]
pub fn stop_tablet() -> Result<(), String> {
    let state = get_tablet_state();
    let emitter_thread = {
        let mut state = state.lock().map_err(|e| format!("Lock error: {}", e))?;

        state.emitter_running = false;

        if let Some(backend) = state.active_backend() {
            backend.stop();
        }

        state.emitter_thread.take()
    };

    if let Some(emitter_thread) = emitter_thread {
        emitter_thread
            .join()
            .map_err(|_| "Tablet emitter thread panicked while stopping".to_string())?;
    }

    Ok(())
}

/// Get current tablet status
#[tauri::command]
pub fn get_tablet_status() -> Result<TabletStatusResponse, String> {
    let state = get_tablet_state();
    let mut state = state.lock().map_err(|e| format!("Lock error: {}", e))?;

    Ok(current_tablet_status_response(&mut state))
}

/// Toggle WinTab backend trace logs in Rust terminal output.
#[tauri::command]
pub fn set_wintab_trace_enabled(enabled: bool) -> Result<bool, String> {
    crate::input::wintab_backend::set_wintab_trace_enabled(enabled);
    Ok(crate::input::wintab_backend::is_wintab_trace_enabled())
}

// Dedicated, bundled fixture only. The parent owns stdin and applies the tool allowlist.
#[tauri::command]
pub async fn fixture_exchange(app: tauri::AppHandle, response: String) -> Result<String, String> {
    use std::io::{BufRead, Read, Write};
    const LIMIT: usize = 2 * 1024 * 1024;
    if !cfg!(all(feature = "phase0-probe", feature = "custom-protocol"))
        || !app
            .config()
            .identifier
            .starts_with("com.sutu.phase0.patch.")
        || std::env::var_os("SUTU_TEST_DATA_DIR").is_none()
        || response.len() > LIMIT
        || response.contains(['\n', '\r'])
    {
        return Err("Fixture transport unavailable".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut output = std::io::stdout().lock();
        writeln!(output, "\nSUTU_PATCH {response}").map_err(|e| e.to_string())?;
        output.flush().map_err(|e| e.to_string())?;
        drop(output);
        let mut line = String::new();
        std::io::stdin()
            .lock()
            .take(LIMIT as u64 + 1)
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
        if line.len() > LIMIT || !line.ends_with('\n') {
            app.exit(0);
            return Err("Fixture closed".into());
        }
        Ok(line)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn v2_monotonic_us(app: tauri::AppHandle) -> Result<[u64; 3], String> {
    if !cfg!(feature = "phase0-probe") || !app.config().identifier.starts_with("com.sutu.phase0") {
        return Err("Phase 0 probe unavailable".into());
    }
    Ok(sutu_input::clock::calibration_sample())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use image::{ImageBuffer, ImageFormat, Rgba};

    #[test]
    fn test_build_preset_preserves_texture_settings() {
        use crate::abr::{AbrBrush, TextureSettings};

        let texture_settings = TextureSettings {
            enabled: true,
            pattern_id: Some("test-pattern-id".to_string()),
            ..Default::default()
        };

        let brush = AbrBrush {
            name: "Test Brush".to_string(),
            uuid: Some("test-uuid".to_string()),
            tip_image: None,
            diameter: 100.0,
            spacing: 0.25,
            angle: 0.0,
            roundness: 1.0,
            hardness: None,
            dynamics: None,
            is_computed: false,
            is_tip_only: false,
            texture_settings: Some(texture_settings),
            dual_brush_settings: None,
            shape_dynamics_enabled: None,
            shape_dynamics: None,
            scatter_enabled: None,
            scatter: None,
            color_dynamics_enabled: None,
            color_dynamics: None,
            transfer_enabled: None,
            transfer: None,
            wet_edge_enabled: None,
            buildup_enabled: None,
            noise_enabled: None,
            base_opacity: None,
            base_flow: None,
        };

        let preset = build_preset_with_id(
            brush,
            "preset-id".to_string(),
            CursorLodPathLenLimits::default(),
        );

        assert!(preset.texture_settings.is_some());
        assert_eq!(
            preset.texture_settings.unwrap().pattern_id,
            Some("test-pattern-id".to_string())
        );
    }

    #[test]
    fn test_planar_decoding() {
        // R: [10, 20], G: [30, 40], B: [50, 60]
        // Flattened Planar: 10, 20, 30, 40, 50, 60
        // Expected RGBA: (10,30,50,255), (20,40,60,255)

        let decoded: &[u8] = &[10, 20, 30, 40, 50, 60];
        let pixel_count = 2;
        let area = pixel_count;
        let mut rgba_data = Vec::new();

        if decoded.len() >= area * 3 {
            let (r_plane, rest) = decoded.split_at(area);
            let (g_plane, b_rest) = rest.split_at(area);
            let b_plane = &b_rest[..area];

            for i in 0..area {
                rgba_data.extend_from_slice(&[r_plane[i], g_plane[i], b_plane[i], 255]);
            }
        }

        assert_eq!(rgba_data.len(), 8);
        assert_eq!(rgba_data, vec![10, 30, 50, 255, 20, 40, 60, 255]);
    }

    #[test]
    fn test_backend_type_name_includes_macnative() {
        assert_eq!(backend_type_name(BackendType::MacNative), "macnative");
    }

    #[test]
    fn test_default_backend_for_platform() {
        #[cfg(target_os = "windows")]
        assert_eq!(default_backend_for_platform(), BackendType::WinTab);

        #[cfg(target_os = "macos")]
        assert_eq!(default_backend_for_platform(), BackendType::MacNative);

        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        assert_eq!(default_backend_for_platform(), BackendType::PointerEvent);
    }

    #[test]
    fn test_normalize_requested_backend_for_platform() {
        #[cfg(target_os = "windows")]
        {
            assert_eq!(
                normalize_requested_backend_for_platform(BackendType::MacNative),
                BackendType::WinTab
            );
            assert_eq!(
                normalize_requested_backend_for_platform(BackendType::PointerEvent),
                BackendType::PointerEvent
            );
        }

        #[cfg(target_os = "macos")]
        {
            assert_eq!(
                normalize_requested_backend_for_platform(BackendType::WinTab),
                BackendType::MacNative
            );
            assert_eq!(
                normalize_requested_backend_for_platform(BackendType::PointerEvent),
                BackendType::PointerEvent
            );
        }

        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        {
            assert_eq!(
                normalize_requested_backend_for_platform(BackendType::WinTab),
                BackendType::PointerEvent
            );
            assert_eq!(
                normalize_requested_backend_for_platform(BackendType::MacNative),
                BackendType::PointerEvent
            );
            assert_eq!(
                normalize_requested_backend_for_platform(BackendType::PointerEvent),
                BackendType::PointerEvent
            );
        }
    }

    fn encode_png_data_url(r: u8, g: u8, b: u8, a: u8) -> String {
        use base64::{engine::general_purpose::STANDARD as BASE64, Engine};

        let img = ImageBuffer::from_pixel(1, 1, Rgba([r, g, b, a]));
        let mut cursor = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut cursor, ImageFormat::Png)
            .expect("png encode should succeed");
        format!(
            "data:image/png;base64,{}",
            BASE64.encode(cursor.into_inner())
        )
    }

    fn sample_core_project() -> crate::core::contracts::ProjectDataCore {
        use base64::{engine::general_purpose::STANDARD as BASE64, Engine};

        let data_url = encode_png_data_url(0, 255, 0, 255);
        let png_bytes = BASE64
            .decode(data_url.trim_start_matches("data:image/png;base64,"))
            .expect("decode should succeed");

        crate::core::contracts::ProjectDataCore {
            metadata: None,
            width: 1,
            height: 1,
            dpi: 72,
            layers: vec![crate::core::contracts::LayerDataCore {
                id: "layer_core".to_string(),
                name: "Core Layer".to_string(),
                layer_type: "raster".to_string(),
                visible: true,
                locked: false,
                opacity: 1.0,
                blend_mode: "normal".to_string(),
                is_background: Some(true),
                offset_x: 0,
                offset_y: 0,
                raster_payload: None,
                layer_png_bytes: Some(png_bytes.clone()),
                legacy_image_data_base64: None,
            }],
            flattened_raster_payload: None,
            flattened_png_bytes: Some(png_bytes.clone()),
            thumbnail_png_bytes: Some(png_bytes),
            legacy_flattened_image_base64: None,
            legacy_thumbnail_base64: None,
            benchmark: None,
        }
    }

    fn temp_file_path(ext: &str) -> String {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        std::env::temp_dir()
            .join(format!("sutu_cmd_compat_{}.{}", ts, ext))
            .to_string_lossy()
            .to_string()
    }

    #[tokio::test]
    async fn test_save_project_v2_and_load_project_v2() {
        let path = temp_file_path("ora");
        let result = save_project_v2(path.clone(), FileFormat::Ora, sample_core_project(), None)
            .await
            .expect("save v2 should return result");
        assert!(result.success);

        let loaded = load_project_v2(path.clone())
            .await
            .expect("load v2 should succeed");
        assert_eq!(loaded.width, 1);
        assert_eq!(loaded.height, 1);
        assert_eq!(loaded.layers.len(), 1);

        let _ = std::fs::remove_file(path);
    }
}
