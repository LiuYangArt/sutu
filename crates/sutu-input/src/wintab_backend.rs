//! WinTab backend implementation
//!
//! Provides low-latency tablet input on Windows via the WinTab API.
//! This is the preferred backend for Wacom tablets.

use super::backend::{
    default_event_queue_capacity, InputEventQueue, InputQueueMetrics, TabletBackend, TabletConfig,
    TabletEventV3, TabletInfo, TabletStatus,
};
#[cfg(target_os = "windows")]
use crate::{
    types::NativeTabletDebugCoordsV3,
    wintab_adapter::{PacketPositionMapper, WinTabAdapter},
};
#[cfg(target_os = "windows")]
use std::collections::HashMap;
#[cfg(target_os = "windows")]
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
#[cfg(target_os = "windows")]
use std::thread;
use std::thread::JoinHandle;
#[cfg(target_os = "windows")]
use std::time::Duration;

#[cfg(windows)]
use crate::packet_stream::PacketStream;
#[cfg(target_os = "windows")]
use windows::Win32::Foundation::{HWND, RECT};
#[cfg(target_os = "windows")]
use windows::Win32::UI::HiDpi::GetDpiForWindow;
#[cfg(target_os = "windows")]
use windows::Win32::UI::WindowsAndMessaging::{
    GetClientRect, GetForegroundWindow, GetWindowThreadProcessId,
};

#[cfg(windows)]
fn owner(hwnd: HWND) -> Option<u32> {
    let mut pid = 0;
    let tid = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    (tid != 0 && pid == std::process::id()).then_some(tid)
}
#[cfg(target_os = "windows")]
use wintab_lite::{cast_void, Packet, CXO, LOGCONTEXT, WTI, WTPKT};

#[cfg(windows)]
mod driver;
#[cfg(windows)]
use driver::{load_wintab_functions, query_device_info};

#[cfg(target_os = "windows")]
const CONTEXT_REENABLE_INTERVAL_LOOPS: u64 = 100;
#[cfg(target_os = "windows")]
static WINTAB_TRACE_ENABLED: AtomicBool = AtomicBool::new(false);

#[cfg(any(target_os = "windows", test))]
fn should_drop_unfocused_contact_sample(
    window_focused: bool,
    contact_bit: bool,
    has_pressure: bool,
) -> bool {
    !window_focused && (contact_bit || has_pressure)
}

#[cfg(any(windows, test))]
mod coordinates;
#[cfg(any(windows, test))]
use coordinates::normalize_wintab_client_px_to_css_client_px;
#[cfg(windows)]
use coordinates::{map_wintab_screen_to_client_px, resolve_client_origin_screen_px};

#[cfg(target_os = "windows")]
pub fn set_wintab_trace_enabled(enabled: bool) {
    WINTAB_TRACE_ENABLED.store(enabled, Ordering::Relaxed);
    tracing::info!(
        "[WinTabTrace] backend trace {}",
        if enabled { "enabled" } else { "disabled" }
    );
}

#[cfg(not(target_os = "windows"))]
pub fn set_wintab_trace_enabled(_enabled: bool) {}

#[cfg(target_os = "windows")]
pub fn is_wintab_trace_enabled() -> bool {
    WINTAB_TRACE_ENABLED.load(Ordering::Relaxed)
}

#[cfg(not(target_os = "windows"))]
pub fn is_wintab_trace_enabled() -> bool {
    false
}

#[cfg(target_os = "windows")]
fn is_wintab_target_window_focused(hwnd: HWND) -> bool {
    let foreground = unsafe { GetForegroundWindow() };
    foreground.0 != 0 && foreground == hwnd
}

#[cfg(windows)]
mod native_gate;
#[cfg(windows)]
use native_gate::{NativePacketDecision, NativePacketGate};

/// WinTab backend for Windows tablet input
pub struct WinTabBackend {
    status: TabletStatus,
    info: Option<TabletInfo>,
    #[cfg(target_os = "windows")]
    config: TabletConfig,
    running: Arc<AtomicBool>,
    events: Arc<InputEventQueue>,
    poll_thread: Option<JoinHandle<()>>,
    #[cfg(target_os = "windows")]
    pressure_max: f32,
    #[cfg(target_os = "windows")]
    stream: Option<Arc<PacketStream>>,
    #[cfg(windows)]
    native_screen: bool,
    #[cfg(windows)]
    hwnd: Option<isize>, // Window handle for WinTab context
}

impl WinTabBackend {
    /// Create a new WinTab backend
    pub fn new() -> Self {
        Self {
            status: TabletStatus::Disconnected,
            info: None,
            #[cfg(target_os = "windows")]
            config: TabletConfig::default(),
            running: Arc::new(AtomicBool::new(false)),
            events: Arc::new(InputEventQueue::new(default_event_queue_capacity())),
            poll_thread: None,
            #[cfg(target_os = "windows")]
            pressure_max: 32767.0,
            #[cfg(target_os = "windows")]
            stream: None,
            #[cfg(windows)]
            native_screen: false,
            #[cfg(windows)]
            hwnd: None,
        }
    }

    #[cfg(windows)]
    pub fn bind_stream(&mut self, hwnd: isize, stream: Arc<PacketStream>) -> Result<(), String> {
        if hwnd == 0 || owner(HWND(hwnd)).is_none() || self.poll_thread.is_some() {
            return Err("Invalid WinTab window owner".into());
        }
        self.set_hwnd(hwnd);
        self.stream = Some(stream);
        self.native_screen = false;
        Ok(())
    }

    /// Native HWNDs consume physical screen coordinates, not legacy CSS px.
    /// Only activate this system context while the native owner admits input
    /// and its own window is foreground.
    #[cfg(windows)]
    pub fn bind_native_stream(
        &mut self,
        hwnd: isize,
        stream: Arc<PacketStream>,
    ) -> Result<(), String> {
        if !stream.is_fenced() {
            return Err("Native WinTab requires a fenced packet stream".into());
        }
        self.bind_stream(hwnd, stream)?;
        self.native_screen = true;
        Ok(())
    }

    /// Set the window handle for the WinTab context
    #[cfg(target_os = "windows")]
    pub fn set_hwnd(&mut self, hwnd: isize) {
        self.hwnd = Some(hwnd);
    }
}

impl Default for WinTabBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl TabletBackend for WinTabBackend {
    #[cfg(target_os = "windows")]
    fn init(&mut self, config: &TabletConfig) -> Result<(), String> {
        self.config = config.clone();
        self.events = Arc::new(InputEventQueue::new(default_event_queue_capacity()));

        let (lib, wt_info, _wt_open, _wt_close, _wt_packets_get, _wt_enable, _wt_overlap) =
            load_wintab_functions()?;

        // Query device info
        let (name, pressure_range, supports_tilt) = query_device_info(wt_info, self.native_screen)
            .ok_or_else(|| {
                if self.native_screen {
                    "No WinTab device with a declared pressure axis"
                } else {
                    "No tablet device found"
                }
                .to_string()
            })?;

        if self.native_screen && (pressure_range.0 != 0 || pressure_range.1 <= 0) {
            return Err("Native WinTab unsupported pressure axis".into());
        }
        self.pressure_max = pressure_range.1 as f32;

        self.info = Some(TabletInfo {
            name,
            backend: "WinTab".to_string(),
            supports_pressure: true,
            supports_tilt,
            pressure_range,
        });

        self.status = TabletStatus::Connected;

        // Keep library loaded
        if self.native_screen {
            drop(lib);
        } else {
            std::mem::forget(lib);
        }

        tracing::info!("[WinTab] Initialized: {:?}", self.info);
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    fn init(&mut self, _config: &TabletConfig) -> Result<(), String> {
        Err("WinTab is only available on Windows".to_string())
    }

    #[cfg(target_os = "windows")]
    fn start(&mut self) -> Result<(), String> {
        if self.status != TabletStatus::Connected {
            return Err("Backend not initialized".to_string());
        }

        if self.running.load(Ordering::SeqCst) {
            return Ok(()); // Already running
        }

        if self.native_screen && !(1..=1000).contains(&self.config.polling_rate_hz) {
            return Err("Native WinTab invalid polling rate".into());
        }
        self.events.reopen();
        self.running.store(true, Ordering::SeqCst);

        let running = self.running.clone();
        let events = self.events.clone();
        let polling_interval_ms = 1000 / self.config.polling_rate_hz as u64;
        let pressure_max = self.pressure_max;
        // Pressure curve shaping is handled by shared runtime config paths.
        let hwnd_value = self.hwnd; // Copy the stored HWND

        let stream = self.stream.clone();
        let native_screen = self.native_screen;
        let owner_tid = hwnd_value.and_then(|h| owner(HWND(h)));
        if stream.is_some() && owner_tid.is_none() {
            self.running.store(false, Ordering::SeqCst);
            return Err("Lost WinTab window".into());
        }
        let (ready, started) = std::sync::mpsc::sync_channel(1);
        let handle = thread::spawn(move || {
            // Load WinTab functions in this thread
            let Ok((_lib, wt_info, wt_open, wt_close, wt_packets_get, wt_enable, wt_overlap)) =
                load_wintab_functions()
            else {
                tracing::error!("[WinTab] Failed to load functions in poll thread");
                return;
            };

            // Get default system context so packet XY follows Wacom's system-pixel contract.
            let mut log_context = LOGCONTEXT::default();
            let ctx_result = unsafe { wt_info(WTI::DEFSYSCTX, 0, cast_void!(log_context)) };
            if ctx_result == 0 {
                tracing::error!("[WinTab] Failed to get default system context");
                return;
            }

            // Configure context for our needs
            // Keep system-context semantics explicit and request the full packet payload.
            log_context.lcOptions |= CXO::SYSTEM;
            if native_screen {
                // Polling owns packet delivery. Do not also ask the system
                // context to flood its HWND with redundant WT_PACKET messages.
                log_context.lcOptions.remove(CXO::MESSAGES | CXO::CSRMESSAGES);
            }
            // CRITICAL: lcPktData MUST be WTPKT::all() to match Packet struct layout
            log_context.lcPktData = WTPKT::all();
            log_context.lcPktMode = WTPKT::empty(); // All fields in absolute mode
            log_context.lcMoveMask =
                WTPKT::X | WTPKT::Y | WTPKT::NORMAL_PRESSURE | WTPKT::ORIENTATION | WTPKT::ROTATION;

            // Use provided HWND or get foreground window as fallback
            let hwnd_val = if let Some(h) = hwnd_value {
                HWND(h)
            } else {
                let hwnd = unsafe { GetForegroundWindow() };
                HWND(hwnd.0)
            };
            if hwnd_val.0 == 0 || (stream.is_some() && owner(hwnd_val) != owner_tid) {
                tracing::error!(
                    "[WinTab] Failed to resolve a target HWND for system-context mapping"
                );
                return;
            }
            tracing::info!("[WinTab] Using window handle: {:?}", hwnd_val);

            let context_ptr = unsafe {
                wt_open(
                    hwnd_val,
                    &mut log_context as *mut LOGCONTEXT,
                    i32::from(!native_screen),
                )
            };
            if context_ptr.is_null() {
                tracing::error!("[WinTab] Failed to open context");
                return;
            }

            // Enable the context and bring it to the top of the overlap order
            // This ensures the context receives tablet data even when window loses focus
            if !native_screen {
                unsafe {
                    let enabled = wt_enable(context_ptr, 1);
                    let top = wt_overlap(context_ptr, 1);
                    if stream.is_some() && (enabled == 0 || top == 0) {
                        wt_close(context_ptr);
                        return;
                    }
                }
            }
            tracing::info!("[WinTab] Context opened (native foreground gate: {native_screen})");

            tracing::info!(
                "[WinTab] Polling thread started at {}Hz, context opened successfully",
                1000 / polling_interval_ms
            );

            let mut client_rect = RECT::default();
            let (window_width, window_height) =
                if unsafe { GetClientRect(hwnd_val, &mut client_rect) }.is_ok() {
                    let width = (client_rect.right - client_rect.left).max(1) as f32;
                    let height = (client_rect.bottom - client_rect.top).max(1) as f32;
                    (width, height)
                } else {
                    let fallback_width = log_context.lcSysExtXY.x.abs().max(1) as f32;
                    let fallback_height = log_context.lcSysExtXY.y.abs().max(1) as f32;
                    tracing::warn!(
                        "[WinTab] GetClientRect failed, fallback to system extents {}x{}",
                        fallback_width,
                        fallback_height
                    );
                    (fallback_width, fallback_height)
                };
            tracing::info!(
                "[WinTab] Client extents: {}x{}",
                window_width,
                window_height
            );
            let mut dpi = unsafe { GetDpiForWindow(hwnd_val) };
            if dpi == 0 {
                dpi = 96;
            }
            tracing::info!("[WinTab] Window DPI: {}", dpi);
            let position_mapper = PacketPositionMapper::system_context_screen(
                log_context.lcSysOrgXY.x,
                log_context.lcSysOrgXY.y,
                log_context.lcSysExtXY.x,
                log_context.lcSysExtXY.y,
            );
            tracing::info!(
                "[WinTab] System context in_org=({}, {}), in_ext=({}, {}), out_org=({}, {}), out_ext=({}, {}), sys_org=({}, {}), sys_ext=({}, {})",
                log_context.lcInOrgXYZ.x,
                log_context.lcInOrgXYZ.y,
                log_context.lcInExtXYZ.x,
                log_context.lcInExtXYZ.y,
                log_context.lcOutOrgXYZ.x,
                log_context.lcOutOrgXYZ.y,
                log_context.lcOutExtXYZ.x,
                log_context.lcOutExtXYZ.y,
                log_context.lcSysOrgXY.x,
                log_context.lcSysOrgXY.y,
                log_context.lcSysExtXY.x,
                log_context.lcSysExtXY.y
            );
            tracing::info!(
                "[WinTab] Position contract: context=WTI_DEFSYSCTX, packet_xy=system_pixels_dpi_adjusted"
            );
            let mut adapters: HashMap<u32, WinTabAdapter> = HashMap::new();

            if stream.is_some() && ready.send(()).is_err() {
                unsafe {
                    wt_close(context_ptr);
                }
                return;
            }
            let mut generation = 0;
            let mut suspended = native_screen;
            let mut native_enabled = false;
            let mut native_gate = NativePacketGate::default();
            let mut was_in_proximity = false;
            let mut loop_count: u64 = 0;

            let mut mapping = None;
            'poll: while running.load(Ordering::SeqCst) {
                if let Some(s) = &stream {
                    if owner(hwnd_val) != owner_tid {
                        s.fail("WinTab HWND no longer belongs to the captured thread");
                        break;
                    }
                    let current = s.generation();
                    let Ok(origin) = resolve_client_origin_screen_px(hwnd_val) else {
                        s.fail("WinTab client origin unavailable");
                        break;
                    };
                    let scale = unsafe { GetDpiForWindow(hwnd_val) };
                    if scale == 0 {
                        s.fail("WinTab DPI unavailable");
                        break;
                    }
                    if mapping
                        .replace((origin, scale))
                        .is_some_and(|old| old != (origin, scale))
                        && generation == current
                    {
                        s.cancel(generation);
                    }
                    if current != generation {
                        generation = current;
                        adapters.clear();
                        native_gate.retire();
                        was_in_proximity = false;
                        suspended = true;
                        dpi = unsafe { GetDpiForWindow(hwnd_val) }.max(1);
                    }
                }
                if native_screen {
                    let s = stream.as_ref().expect("native stream binding");
                    let should_enable =
                        s.capture_enabled() && is_wintab_target_window_focused(hwnd_val);
                    if should_enable != native_enabled {
                        if unsafe { wt_enable(context_ptr, i32::from(should_enable)) } == 0 {
                            s.fail("Native WinTab activation transition failed");
                            break;
                        }
                        if should_enable && unsafe { wt_overlap(context_ptr, 1) } == 0 {
                            s.fail("Native WinTab foreground overlap failed");
                            break;
                        }
                        native_enabled = should_enable;
                        native_gate.retire();
                        adapters.clear();
                        if !should_enable {
                            s.cancel(generation);
                        }
                    }
                    if !native_enabled {
                        thread::sleep(Duration::from_millis(polling_interval_ms));
                        continue;
                    }
                }
                loop_count += 1;
                if loop_count.is_multiple_of(20) {
                    let current_dpi = unsafe { GetDpiForWindow(hwnd_val) };
                    if current_dpi != 0 {
                        dpi = current_dpi;
                    }
                }

                // Periodically re-enable context to prevent it from being disabled
                // This is a workaround for WinTab context being disabled by other apps
                if !native_screen && loop_count.is_multiple_of(CONTEXT_REENABLE_INTERVAL_LOOPS) {
                    let enabled = unsafe { wt_enable(context_ptr, 1) };
                    let top = unsafe { wt_overlap(context_ptr, 1) };
                    if let Some(s) = &stream {
                        if enabled == 0 || top == 0 {
                            s.fail("WinTab context reactivation failed");
                            break;
                        }
                    }
                }

                // Get packets from queue using WTPacketsGet
                const MAX_PACKETS: i32 = 64;
                let mut packets: [Packet; MAX_PACKETS as usize] =
                    core::array::from_fn(|_| Packet::default());

                let count = unsafe {
                    wt_packets_get(
                        context_ptr,
                        MAX_PACKETS,
                        packets.as_mut_ptr() as *mut c_void,
                    )
                };

                if let Some(s) = &stream {
                    if !(0..=MAX_PACKETS).contains(&count) {
                        s.fail("WinTab packet read failed");
                        break;
                    }
                    if !is_wintab_target_window_focused(hwnd_val) {
                        if native_screen || was_in_proximity {
                            s.cancel(generation);
                        }
                        was_in_proximity = false;
                        adapters.clear();
                        suspended = true;
                        thread::sleep(Duration::from_millis(polling_interval_ms));
                        continue;
                    }
                }
                if count > 0 {
                    let window_focused = is_wintab_target_window_focused(hwnd_val);
                    if !window_focused && was_in_proximity {
                        let _ = events.enqueue_event(TabletEventV3::ProximityLeave);
                        was_in_proximity = false;
                    }

                    for packet in packets.iter().take(count as usize) {
                        // Check proximity from pkStatus (TPS::PROXIMITY = 0x01)
                        let proximity_bit = packet.pkStatus.bits() & 0x01 != 0;
                        let contact_bit = packet.pkButtons.0 & 0x01 != 0;
                        if native_screen {
                            match native_gate.check(
                                packet.pkSerialNumber,
                                packet.pkCursor,
                                packet.pkStatus.bits(),
                                contact_bit || packet.pkNormalPressure > 0,
                            ) {
                                NativePacketDecision::Accept => {}
                                NativePacketDecision::Skip => continue,
                                NativePacketDecision::Fence => {
                                    stream
                                        .as_ref()
                                        .expect("native stream binding")
                                        .cancel(generation);
                                    break;
                                }
                            }
                        }
                        if !native_screen && stream.is_some() && suspended {
                            if contact_bit || packet.pkNormalPressure > 0 {
                                continue;
                            }
                            suspended = false;
                        }
                        if should_drop_unfocused_contact_sample(
                            window_focused,
                            contact_bit,
                            packet.pkNormalPressure > 0,
                        ) {
                            if is_wintab_trace_enabled() {
                                tracing::info!(
                                    "[WinTabTrace][Rust][drop_unfocused_contact] pointer_id={} status_bits=0x{:x} buttons=0x{:x} raw_pressure={} window_focused={}",
                                    packet.pkCursor,
                                    packet.pkStatus.bits(),
                                    packet.pkButtons.0,
                                    packet.pkNormalPressure,
                                    window_focused
                                );
                            }
                            continue;
                        }
                        let in_proximity =
                            proximity_bit || contact_bit || packet.pkNormalPressure > 0;

                        if stream.is_none() && in_proximity && !was_in_proximity {
                            let _ = events.enqueue_event(TabletEventV3::ProximityEnter);
                        } else if stream.is_none() && !in_proximity && was_in_proximity {
                            let _ = events.enqueue_event(TabletEventV3::ProximityLeave);
                        }
                        was_in_proximity = in_proximity;
                        let pointer_id = packet.pkCursor;
                        let adapter = adapters.entry(pointer_id).or_insert_with(|| {
                            let create = if native_screen {
                                WinTabAdapter::new_native
                            } else {
                                WinTabAdapter::new
                            };
                            create(
                                pointer_id,
                                format!("wintab_cursor_{}", pointer_id),
                                pressure_max,
                                position_mapper,
                            )
                        });
                        let host_time = if native_screen {
                            crate::clock::monotonic_us()
                        } else {
                            super::current_time_us()
                        };
                        if native_screen && host_time == 0 {
                            stream
                                .as_ref()
                                .expect("native stream binding")
                                .fail("Native WinTab host clock unavailable");
                            break 'poll;
                        }
                        if let Some(mut sample) = adapter.convert_packet(packet, host_time) {
                            if native_screen {
                                // The same physical desktop domain as WM_POINTER and
                                // CanvasGeometry. Never roundtrip through CSS or DPI.
                                stream
                                    .as_ref()
                                    .expect("native stream binding")
                                    .push(generation, sample);
                                continue;
                            }
                            let screen_x = sample.x_px;
                            let screen_y = sample.y_px;
                            let (client_x_physical, client_y_physical) =
                                match map_wintab_screen_to_client_px(hwnd_val, screen_x, screen_y) {
                                    Ok(mapped) => mapped,
                                    Err(error) => {
                                        if let Some(s) = &stream {
                                            s.fail("WinTab coordinate mapping failed");
                                            break 'poll;
                                        }
                                        tracing::warn!(
                                        "[WinTab] Failed to map screen->client for hwnd={} raw_x={} raw_y={} screen_x_px={:.2} screen_y_px={:.2}: {}",
                                        hwnd_val.0,
                                        packet.pkXYZ.x,
                                        packet.pkXYZ.y,
                                        screen_x,
                                        screen_y,
                                        error
                                    );
                                        continue;
                                    }
                                };
                            let (client_x_css, client_y_css) =
                                normalize_wintab_client_px_to_css_client_px(
                                    client_x_physical,
                                    client_y_physical,
                                    dpi,
                                );
                            sample.x_px = client_x_css;
                            sample.y_px = client_y_css;

                            let trace_enabled = is_wintab_trace_enabled();
                            let client_origin = if trace_enabled {
                                resolve_client_origin_screen_px(hwnd_val).ok()
                            } else {
                                None
                            };
                            sample.debug_coords = if trace_enabled {
                                Some(NativeTabletDebugCoordsV3 {
                                    raw_x: packet.pkXYZ.x,
                                    raw_y: packet.pkXYZ.y,
                                    screen_x_px: screen_x,
                                    screen_y_px: screen_y,
                                    client_x_physical_px: client_x_physical,
                                    client_y_physical_px: client_y_physical,
                                    client_x_css_px: client_x_css,
                                    client_y_css_px: client_y_css,
                                    client_origin_screen_x_px: client_origin.map(|(x, _)| x as f32),
                                    client_origin_screen_y_px: client_origin.map(|(_, y)| y as f32),
                                    client_width_physical_px: window_width,
                                    client_height_physical_px: window_height,
                                    dpi,
                                    sys_org_x: log_context.lcSysOrgXY.x,
                                    sys_org_y: log_context.lcSysOrgXY.y,
                                    sys_ext_x: log_context.lcSysExtXY.x,
                                    sys_ext_y: log_context.lcSysExtXY.y,
                                })
                            } else {
                                None
                            };

                            if trace_enabled {
                                let client_origin_text = client_origin
                                    .map(|(x, y)| format!("{},{}", x, y))
                                    .unwrap_or_else(|| "none".to_string());
                                tracing::info!(
                                    "[WinTabTrace][Rust][packet] host_time_us={} device_time_us={} pointer_id={} stroke_id={} phase={:?} raw_x={} raw_y={} screen_x_px={:.2} screen_y_px={:.2} client_x_physical_px={:.2} client_y_physical_px={:.2} client_x_css_px={:.2} client_y_css_px={:.2} client_origin_screen={} client_width_physical_px={:.2} client_height_physical_px={:.2} dpi={} dpi_scale={:.4} raw_pressure={} pressure_0_1={:.4} buttons=0x{:x} status_bits=0x{:x}",
                                    sample.host_time_us,
                                    sample.device_time_us.unwrap_or(sample.host_time_us),
                                    sample.pointer_id,
                                    sample.stroke_id,
                                    sample.phase,
                                    packet.pkXYZ.x,
                                    packet.pkXYZ.y,
                                    screen_x,
                                    screen_y,
                                    client_x_physical,
                                    client_y_physical,
                                    client_x_css,
                                    client_y_css,
                                    client_origin_text,
                                    window_width,
                                    window_height,
                                    dpi,
                                    (dpi.max(1) as f32) / 96.0,
                                    packet.pkNormalPressure,
                                    sample.pressure_0_1,
                                    packet.pkButtons.0,
                                    packet.pkStatus.bits()
                                );
                            }
                            if let Some(s) = &stream {
                                s.push(generation, sample);
                            } else {
                                let _ = events.enqueue_sample(sample);
                            }
                        }
                    }
                }

                thread::sleep(Duration::from_millis(polling_interval_ms));
            }

            // Cleanup
            unsafe {
                wt_close(context_ptr);
            }
            tracing::info!("[WinTab] Polling thread stopped");
        });

        self.poll_thread = Some(handle);
        if self.stream.is_some() && started.recv_timeout(Duration::from_secs(3)).is_err() {
            self.stop();
            return Err("WinTab context did not open on the polling thread".into());
        }
        tracing::info!("[WinTab] Started");
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    fn start(&mut self) -> Result<(), String> {
        Err("WinTab is only available on Windows".to_string())
    }

    fn stop(&mut self) {
        self.running.store(false, Ordering::SeqCst);
        self.events.close();

        if let Some(handle) = self.poll_thread.take() {
            let _ = handle.join();
        }
        self.events.clear();

        #[cfg(windows)]
        tracing::info!("[WinTab] Stopped");
    }

    fn status(&self) -> TabletStatus {
        self.status
    }

    fn info(&self) -> Option<&TabletInfo> {
        self.info.as_ref()
    }

    fn poll(&mut self, events: &mut Vec<TabletEventV3>) -> usize {
        self.events.drain_into(events, super::current_time_us)
    }

    fn queue_metrics(&self) -> InputQueueMetrics {
        self.events.metrics_snapshot()
    }

    #[cfg(target_os = "windows")]
    fn is_available() -> bool {
        unsafe { libloading::Library::new("Wintab32.dll") }.is_ok()
    }

    #[cfg(not(target_os = "windows"))]
    fn is_available() -> bool {
        false
    }

    fn name(&self) -> &'static str {
        "WinTab"
    }
}

impl Drop for WinTabBackend {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_wintab_backend_creation() {
        let backend = WinTabBackend::new();
        assert_eq!(backend.status(), TabletStatus::Disconnected);
        assert!(backend.info().is_none());
    }

    #[test]
    fn test_should_drop_unfocused_contact_sample() {
        assert!(should_drop_unfocused_contact_sample(false, true, false));
        assert!(should_drop_unfocused_contact_sample(false, false, true));
        assert!(!should_drop_unfocused_contact_sample(true, true, true));
        assert!(!should_drop_unfocused_contact_sample(false, false, false));
    }

    #[test]
    fn normalizes_wintab_physical_client_px_to_css_client_px() {
        let (x, y) = normalize_wintab_client_px_to_css_client_px(703.0, 955.0, 144);
        assert!((x - 468.6667).abs() < 0.01);
        assert!((y - 636.6667).abs() < 0.01);
    }

    #[test]
    fn preserves_top_down_y_when_normalizing_client_px_to_css() {
        let (x, y) = normalize_wintab_client_px_to_css_client_px(703.0, 336.0, 144);
        assert!((x - 468.6667).abs() < 0.01);
        assert!((y - 224.0).abs() < 0.01);
    }
}
