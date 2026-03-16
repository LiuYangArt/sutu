use crate::bridge::errors::{
    BridgeRuntimeErrorInfo, E_FRAME_UNAVAILABLE, E_MSG_TOO_LARGE, E_PORT_INVALID, E_PORT_IN_USE,
    E_PROTO_MISMATCH, E_SHM_ATTACH_FAIL, E_SOCKET_IO, E_STOP_REQUESTED,
};
use crate::bridge::protocol::{
    BridgeTransport, HelloMessage, MAX_INFLIGHT_FRAMES, PROTOCOL_MAGIC, PROTOCOL_VERSION,
};
use crate::bridge::transport_shm;
use crate::file::layer_cache::cache_layer_rgba_raw;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::ErrorKind;
use std::net::TcpListener;
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

mod client_stream;
use client_stream::handle_client;

const LISTENER_POLL_INTERVAL: Duration = Duration::from_millis(40);
const READ_WAIT_INTERVAL: Duration = Duration::from_millis(10);
const MAX_STREAM_PAYLOAD_BYTES: usize = 128 * 1024 * 1024;
const BRIDGE_FRAME_READY_EVENT: &str = "bridge-frame-ready";
const SHM_FALLBACK_COOLDOWN_MS: u64 = 30_000;
static BRIDGE_APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();

#[derive(Debug, Clone)]
struct BridgeLatestFrame {
    frame_id: u64,
    width: u32,
    height: u32,
    timestamp_ms: u64,
    transport: BridgeTransport,
    rust_recv_timestamp_ms: u64,
    rust_decode_done_timestamp_ms: u64,
    rust_store_done_timestamp_ms: u64,
    rust_ack_timestamp_ms: u64,
    rust_emit_timestamp_ms: u64,
    rgba: Vec<u8>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeFrameReadyEventPayload {
    pub frame_id: u64,
    pub width: u32,
    pub height: u32,
    pub timestamp_ms: u64,
    pub transport: BridgeTransport,
    pub rust_recv_timestamp_ms: u64,
    pub rust_decode_done_timestamp_ms: u64,
    pub rust_store_done_timestamp_ms: u64,
    pub rust_ack_timestamp_ms: u64,
    pub rust_emit_timestamp_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeCachedFrameInfo {
    pub frame_id: u64,
    pub width: u32,
    pub height: u32,
    pub timestamp_ms: u64,
    pub cached_width: u32,
    pub cached_height: u32,
    pub transport: BridgeTransport,
    pub rust_recv_timestamp_ms: u64,
    pub rust_decode_done_timestamp_ms: u64,
    pub rust_store_done_timestamp_ms: u64,
    pub rust_ack_timestamp_ms: u64,
    pub rust_emit_timestamp_ms: u64,
    pub rust_cache_fetch_ms: f64,
    pub rust_cache_resize_ms: f64,
    pub rust_cache_store_ms: f64,
    pub rust_cache_total_ms: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BridgeConnectionState {
    Disabled,
    Listening,
    Handshaking,
    Streaming,
    Recovering,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BridgeConfig {
    pub port: u16,
    pub enable_connection: bool,
}

impl Default for BridgeConfig {
    fn default() -> Self {
        Self {
            port: 30121,
            enable_connection: false,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeConfigUpdate {
    pub port: Option<u16>,
    pub enable_connection: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStatus {
    pub state: BridgeConnectionState,
    pub enabled: bool,
    pub port: u16,
    pub transport: Option<BridgeTransport>,
    pub degraded: bool,
    pub session_id: Option<u64>,
    pub inflight_frames: usize,
    pub max_inflight_frames: usize,
    pub fallback_reason: Option<String>,
    pub shm_cooldown_until_ms: Option<u64>,
    pub last_error: Option<BridgeRuntimeErrorInfo>,
}

#[derive(Debug)]
struct BridgeRuntimeCore {
    config: BridgeConfig,
    state: BridgeConnectionState,
    transport: Option<BridgeTransport>,
    degraded: bool,
    session_counter: u64,
    active_session_id: Option<u64>,
    inflight_frame_ids: VecDeque<u64>,
    max_inflight_frames: usize,
    last_fallback_reason: Option<String>,
    shm_cooldown_until_ms: Option<u64>,
    last_error: Option<BridgeRuntimeErrorInfo>,
    latest_frame: Option<BridgeLatestFrame>,
    target_stream_width: Option<u32>,
    target_stream_height: Option<u32>,
}

impl BridgeRuntimeCore {
    fn new() -> Self {
        Self {
            config: BridgeConfig::default(),
            state: BridgeConnectionState::Disabled,
            transport: None,
            degraded: false,
            session_counter: 0,
            active_session_id: None,
            inflight_frame_ids: VecDeque::new(),
            max_inflight_frames: MAX_INFLIGHT_FRAMES,
            last_fallback_reason: None,
            shm_cooldown_until_ms: None,
            last_error: None,
            latest_frame: None,
            target_stream_width: None,
            target_stream_height: None,
        }
    }

    fn set_error(&mut self, code: impl Into<String>, message: impl Into<String>) {
        self.last_error = Some(BridgeRuntimeErrorInfo::new(code, message));
    }

    fn clear_error(&mut self) {
        self.last_error = None;
    }

    fn mark_disabled(&mut self) {
        self.state = BridgeConnectionState::Disabled;
        self.transport = None;
        self.degraded = false;
        self.active_session_id = None;
        self.inflight_frame_ids.clear();
    }

    fn mark_listening(&mut self) {
        self.state = BridgeConnectionState::Listening;
        self.transport = None;
        self.degraded = false;
        self.active_session_id = None;
        self.inflight_frame_ids.clear();
    }

    fn mark_handshaking(&mut self) {
        self.state = BridgeConnectionState::Handshaking;
    }

    fn mark_streaming(&mut self, transport: BridgeTransport, degraded: bool) {
        self.state = BridgeConnectionState::Streaming;
        self.transport = Some(transport);
        self.degraded = degraded;
        if !degraded {
            self.last_fallback_reason = None;
        }
        self.session_counter = self.session_counter.saturating_add(1);
        self.active_session_id = Some(self.session_counter);
        self.inflight_frame_ids.clear();
    }

    fn activate_shm_fallback(&mut self, reason: &str) {
        self.last_fallback_reason = Some(reason.to_string());
        self.shm_cooldown_until_ms = Some(now_millis().saturating_add(SHM_FALLBACK_COOLDOWN_MS));
    }

    fn is_shm_cooldown_active(&mut self) -> bool {
        let now_ms = now_millis();
        match self.shm_cooldown_until_ms {
            Some(until_ms) if until_ms > now_ms => true,
            Some(_) => {
                self.shm_cooldown_until_ms = None;
                false
            }
            None => false,
        }
    }

    fn mark_recovering(&mut self) {
        self.state = BridgeConnectionState::Recovering;
    }

    fn handle_disconnect(&mut self) {
        if self.config.enable_connection {
            self.mark_recovering();
            self.mark_listening();
        } else {
            self.mark_disabled();
        }
    }

    fn register_frame(&mut self, frame_id: u64) -> Option<u64> {
        if self.inflight_frame_ids.len() >= self.max_inflight_frames {
            let dropped = self.inflight_frame_ids.pop_front();
            self.inflight_frame_ids.push_back(frame_id);
            return dropped;
        }
        self.inflight_frame_ids.push_back(frame_id);
        None
    }

    fn ack_frame(&mut self, frame_id: u64) {
        if let Some(index) = self
            .inflight_frame_ids
            .iter()
            .position(|id| *id == frame_id)
        {
            let _ = self.inflight_frame_ids.remove(index);
        }
    }

    fn set_latest_frame(&mut self, frame: BridgeLatestFrame) {
        self.latest_frame = Some(frame);
    }

    fn status_snapshot(&self) -> BridgeStatus {
        BridgeStatus {
            state: self.state,
            enabled: self.config.enable_connection,
            port: self.config.port,
            transport: self.transport,
            degraded: self.degraded,
            session_id: self.active_session_id,
            inflight_frames: self.inflight_frame_ids.len(),
            max_inflight_frames: self.max_inflight_frames,
            fallback_reason: self.last_fallback_reason.clone(),
            shm_cooldown_until_ms: self.shm_cooldown_until_ms,
            last_error: self.last_error.clone(),
        }
    }
}

struct BridgeWorkerHandle {
    stop_tx: Sender<()>,
    join_handle: JoinHandle<()>,
}

pub struct BridgeRuntimeManager {
    core: Arc<Mutex<BridgeRuntimeCore>>,
    worker: Mutex<Option<BridgeWorkerHandle>>,
}

impl BridgeRuntimeManager {
    pub fn new() -> Self {
        Self {
            core: Arc::new(Mutex::new(BridgeRuntimeCore::new())),
            worker: Mutex::new(None),
        }
    }

    pub fn get_status(&self) -> BridgeStatus {
        lock_or_recover(&self.core).status_snapshot()
    }

    pub fn set_config(
        &self,
        update: BridgeConfigUpdate,
    ) -> Result<BridgeStatus, BridgeRuntimeErrorInfo> {
        let (enabled_after_update, should_stop) = {
            let mut core = lock_or_recover(&self.core);

            if let Some(port) = update.port {
                validate_port(port)?;
                core.config.port = port;
            }
            if let Some(enable_connection) = update.enable_connection {
                core.config.enable_connection = enable_connection;
            }
            if !core.config.enable_connection {
                core.mark_disabled();
            }
            (
                core.config.enable_connection,
                !core.config.enable_connection,
            )
        };

        if should_stop {
            self.stop_worker();
            return Ok(self.get_status());
        }

        if enabled_after_update {
            self.restart_worker();
        }
        Ok(self.get_status())
    }

    pub fn cache_latest_frame_for_layer(
        &self,
        layer_id: String,
        preferred_width: Option<u32>,
        preferred_height: Option<u32>,
    ) -> Result<BridgeCachedFrameInfo, BridgeRuntimeErrorInfo> {
        {
            let mut core = lock_or_recover(&self.core);
            core.target_stream_width = preferred_width;
            core.target_stream_height = preferred_height;
        }
        let command_start = Instant::now();
        let fetch_start = Instant::now();
        let frame = {
            let core = lock_or_recover(&self.core);
            core.latest_frame.clone().ok_or_else(|| {
                BridgeRuntimeErrorInfo::new(E_FRAME_UNAVAILABLE, "no bridge frame received yet")
            })?
        };
        let fetch_ms = elapsed_ms(fetch_start);

        let resize_start = Instant::now();
        let (cached_rgba, cached_width, cached_height) = prepare_cached_bridge_rgba(
            &frame.rgba,
            frame.width,
            frame.height,
            preferred_width,
            preferred_height,
        )?;
        let resize_ms = elapsed_ms(resize_start);

        let store_start = Instant::now();
        // Bridge stream path prioritizes latency: skip per-frame LZ4 compression.
        cache_layer_rgba_raw(layer_id, cached_rgba, cached_width, cached_height);
        let store_ms = elapsed_ms(store_start);
        let total_ms = elapsed_ms(command_start);

        Ok(BridgeCachedFrameInfo {
            frame_id: frame.frame_id,
            width: frame.width,
            height: frame.height,
            timestamp_ms: frame.timestamp_ms,
            cached_width,
            cached_height,
            transport: frame.transport,
            rust_recv_timestamp_ms: frame.rust_recv_timestamp_ms,
            rust_decode_done_timestamp_ms: frame.rust_decode_done_timestamp_ms,
            rust_store_done_timestamp_ms: frame.rust_store_done_timestamp_ms,
            rust_ack_timestamp_ms: frame.rust_ack_timestamp_ms,
            rust_emit_timestamp_ms: frame.rust_emit_timestamp_ms,
            rust_cache_fetch_ms: fetch_ms,
            rust_cache_resize_ms: resize_ms,
            rust_cache_store_ms: store_ms,
            rust_cache_total_ms: total_ms,
        })
    }

    pub fn set_stream_target_size(
        &self,
        target_width: Option<u32>,
        target_height: Option<u32>,
    ) -> BridgeStatus {
        let mut core = lock_or_recover(&self.core);
        core.target_stream_width = normalize_positive_u32(target_width);
        core.target_stream_height = normalize_positive_u32(target_height);
        core.status_snapshot()
    }

    fn restart_worker(&self) {
        self.stop_worker();
        self.start_worker();
    }

    fn start_worker(&self) {
        {
            let core = lock_or_recover(&self.core);
            if !core.config.enable_connection {
                return;
            }
        }

        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let core = Arc::clone(&self.core);
        let join_handle = thread::spawn(move || {
            worker_main(core, stop_rx);
        });
        let mut worker_guard = lock_or_recover(&self.worker);
        *worker_guard = Some(BridgeWorkerHandle {
            stop_tx,
            join_handle,
        });
    }

    fn stop_worker(&self) {
        let worker = {
            let mut worker_guard = lock_or_recover(&self.worker);
            worker_guard.take()
        };
        if let Some(handle) = worker {
            let _ = handle.stop_tx.send(());
            let _ = handle.join_handle.join();
        }
    }
}

impl Default for BridgeRuntimeManager {
    fn default() -> Self {
        Self::new()
    }
}

pub fn global_bridge_runtime() -> &'static BridgeRuntimeManager {
    static RUNTIME: OnceLock<BridgeRuntimeManager> = OnceLock::new();
    RUNTIME.get_or_init(BridgeRuntimeManager::new)
}

pub fn set_bridge_app_handle(app_handle: tauri::AppHandle) {
    let _ = BRIDGE_APP_HANDLE.set(app_handle);
}

fn bridge_app_handle() -> Option<tauri::AppHandle> {
    BRIDGE_APP_HANDLE.get().cloned()
}

fn lock_or_recover<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn validate_port(port: u16) -> Result<(), BridgeRuntimeErrorInfo> {
    if (1024..=65535).contains(&port) {
        Ok(())
    } else {
        Err(BridgeRuntimeErrorInfo::new(
            E_PORT_INVALID,
            format!("bridge port must be in range 1024-65535, got {port}"),
        ))
    }
}

fn worker_main(core: Arc<Mutex<BridgeRuntimeCore>>, stop_rx: Receiver<()>) {
    let mut backoff = ReconnectBackoff::new();

    loop {
        if is_stop_requested(&stop_rx) {
            break;
        }

        let config = {
            let core_guard = lock_or_recover(&core);
            if !core_guard.config.enable_connection {
                break;
            }
            core_guard.config.clone()
        };

        match TcpListener::bind(("127.0.0.1", config.port)) {
            Ok(listener) => {
                if let Err(error) = listener.set_nonblocking(true) {
                    let mut core_guard = lock_or_recover(&core);
                    core_guard.set_error(
                        E_SOCKET_IO,
                        format!("failed to set nonblocking listener: {error}"),
                    );
                    core_guard.mark_recovering();
                    drop(core_guard);
                    thread::sleep(backoff.next_delay());
                    continue;
                }

                {
                    let mut core_guard = lock_or_recover(&core);
                    core_guard.clear_error();
                    core_guard.mark_listening();
                }

                backoff.reset();
                let keep_rebinding = listen_loop(listener, &core, &stop_rx);
                if !keep_rebinding {
                    break;
                }
            }
            Err(error) => {
                let code = match error.kind() {
                    ErrorKind::AddrInUse => E_PORT_IN_USE,
                    _ => E_SOCKET_IO,
                };
                let mut core_guard = lock_or_recover(&core);
                core_guard.set_error(
                    code,
                    format!("failed to bind 127.0.0.1:{}: {error}", config.port),
                );
                core_guard.mark_recovering();
                drop(core_guard);
                thread::sleep(backoff.next_delay());
            }
        }
    }
}

fn listen_loop(
    listener: TcpListener,
    core: &Arc<Mutex<BridgeRuntimeCore>>,
    stop_rx: &Receiver<()>,
) -> bool {
    loop {
        if is_stop_requested(stop_rx) {
            return false;
        }

        match listener.accept() {
            Ok((stream, addr)) => {
                if !addr.ip().is_loopback() {
                    continue;
                }

                match handle_client(stream, core, stop_rx) {
                    Ok(()) => {
                        let mut core_guard = lock_or_recover(core);
                        core_guard.handle_disconnect();
                    }
                    Err(error) => {
                        if error.code == E_STOP_REQUESTED {
                            return false;
                        }

                        let is_shm_fallback = error.code == E_SHM_ATTACH_FAIL;
                        let mut core_guard = lock_or_recover(core);
                        let session_id = core_guard.active_session_id.unwrap_or_default();
                        core_guard.last_error = Some(error);
                        if is_shm_fallback {
                            core_guard.activate_shm_fallback(E_SHM_ATTACH_FAIL);
                            tracing::warn!(
                                target: "sutu::bridge",
                                session_id,
                                transport = "shm",
                                fallback_reason = E_SHM_ATTACH_FAIL,
                                cooldown_ms = SHM_FALLBACK_COOLDOWN_MS,
                                "bridge session marked for shm cooldown fallback"
                            );
                        }
                        core_guard.mark_recovering();
                        core_guard.handle_disconnect();
                    }
                }
            }
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                thread::sleep(LISTENER_POLL_INTERVAL);
            }
            Err(error) => {
                let mut core_guard = lock_or_recover(core);
                core_guard.set_error(E_SOCKET_IO, format!("listener accept failed: {error}"));
                core_guard.mark_recovering();
                return true;
            }
        }
    }
}

fn validate_hello(message: &HelloMessage) -> Result<(), BridgeRuntimeErrorInfo> {
    if message.magic != PROTOCOL_MAGIC {
        return Err(BridgeRuntimeErrorInfo::new(
            E_PROTO_MISMATCH,
            format!("protocol magic mismatch: {}", message.magic),
        ));
    }
    if message.protocol_version != PROTOCOL_VERSION {
        return Err(BridgeRuntimeErrorInfo::new(
            E_PROTO_MISMATCH,
            format!(
                "protocol version mismatch: expected {PROTOCOL_VERSION}, got {}",
                message.protocol_version
            ),
        ));
    }
    Ok(())
}

fn select_transport(
    capabilities: &[String],
    shm_cooldown_active: bool,
) -> Result<(BridgeTransport, bool), BridgeRuntimeErrorInfo> {
    let has_shm = capabilities
        .iter()
        .any(|capability| capability == "shm_ring");
    let has_tcp_lz4 = capabilities
        .iter()
        .any(|capability| capability == "tcp_lz4");

    if has_shm {
        if shm_cooldown_active {
            if has_tcp_lz4 {
                return Ok((BridgeTransport::TcpLz4, true));
            }
            return Err(BridgeRuntimeErrorInfo::new(
                E_SHM_ATTACH_FAIL,
                "shared memory fallback cooldown active but tcp_lz4 fallback missing",
            ));
        }
        if transport_shm::is_available() {
            return Ok((BridgeTransport::Shm, false));
        }
        if has_tcp_lz4 {
            return Ok((BridgeTransport::TcpLz4, false));
        }
        return Err(BridgeRuntimeErrorInfo::new(
            E_SHM_ATTACH_FAIL,
            "shared memory requested but unavailable and tcp_lz4 fallback missing",
        ));
    }

    if has_tcp_lz4 {
        return Ok((BridgeTransport::TcpLz4, false));
    }

    Err(BridgeRuntimeErrorInfo::new(
        E_PROTO_MISMATCH,
        "no compatible transport capability",
    ))
}

fn is_stop_requested(stop_rx: &Receiver<()>) -> bool {
    match stop_rx.try_recv() {
        Ok(_) | Err(TryRecvError::Disconnected) => true,
        Err(TryRecvError::Empty) => false,
    }
}

fn now_millis() -> u64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_millis() as u64,
        Err(_) => 0,
    }
}

fn elapsed_ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.0
}

fn normalize_positive_u32(value: Option<u32>) -> Option<u32> {
    match value {
        Some(0) => None,
        Some(v) => Some(v),
        None => None,
    }
}

fn prepare_cached_bridge_rgba(
    source_rgba: &[u8],
    source_width: u32,
    source_height: u32,
    preferred_width: Option<u32>,
    preferred_height: Option<u32>,
) -> Result<(Vec<u8>, u32, u32), BridgeRuntimeErrorInfo> {
    let Some(target_width) = preferred_width else {
        return Ok((source_rgba.to_vec(), source_width, source_height));
    };
    let Some(target_height) = preferred_height else {
        return Ok((source_rgba.to_vec(), source_width, source_height));
    };
    if target_width == 0 || target_height == 0 {
        return Ok((source_rgba.to_vec(), source_width, source_height));
    }
    if target_width >= source_width && target_height >= source_height {
        return Ok((source_rgba.to_vec(), source_width, source_height));
    }
    if target_width == source_width && target_height == source_height {
        return Ok((source_rgba.to_vec(), source_width, source_height));
    }
    let resized = downscale_rgba_nearest(
        source_rgba,
        source_width,
        source_height,
        target_width,
        target_height,
    )?;
    Ok((resized, target_width, target_height))
}

fn downscale_rgba_nearest(
    source_rgba: &[u8],
    source_width: u32,
    source_height: u32,
    target_width: u32,
    target_height: u32,
) -> Result<Vec<u8>, BridgeRuntimeErrorInfo> {
    let source_w = source_width as usize;
    let source_h = source_height as usize;
    let target_w = target_width as usize;
    let target_h = target_height as usize;

    let source_len = source_w
        .checked_mul(source_h)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| BridgeRuntimeErrorInfo::new(E_MSG_TOO_LARGE, "source rgba size overflow"))?;
    if source_rgba.len() < source_len {
        return Err(BridgeRuntimeErrorInfo::new(
            E_PROTO_MISMATCH,
            format!(
                "source rgba too small for resize: actual={}, expected={}",
                source_rgba.len(),
                source_len
            ),
        ));
    }
    let target_len = target_w
        .checked_mul(target_h)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| BridgeRuntimeErrorInfo::new(E_MSG_TOO_LARGE, "target rgba size overflow"))?;
    let mut out = vec![0u8; target_len];

    // Precompute x mapping to avoid per-pixel division in inner loop.
    let x_map: Vec<usize> = (0..target_w)
        .map(|x| (x.saturating_mul(source_w) / target_w).saturating_mul(4))
        .collect();
    let source_row_bytes = source_w.saturating_mul(4);
    let target_row_bytes = target_w.saturating_mul(4);

    for y in 0..target_h {
        let src_y = y.saturating_mul(source_h) / target_h;
        let src_row_start = src_y.saturating_mul(source_row_bytes);
        let dst_row_start = y.saturating_mul(target_row_bytes);
        for (x, src_x4) in x_map.iter().enumerate() {
            let src_idx = src_row_start + src_x4;
            let dst_idx = dst_row_start + x.saturating_mul(4);
            out[dst_idx..dst_idx + 4].copy_from_slice(&source_rgba[src_idx..src_idx + 4]);
        }
    }
    Ok(out)
}

struct ReconnectBackoff {
    schedule_ms: [u64; 4],
    index: usize,
}

impl ReconnectBackoff {
    fn new() -> Self {
        Self {
            schedule_ms: [500, 1000, 2000, 5000],
            index: 0,
        }
    }

    fn next_delay(&mut self) -> Duration {
        let index = self.index.min(self.schedule_ms.len() - 1);
        let delay_ms = self.schedule_ms[index];
        if self.index < self.schedule_ms.len() - 1 {
            self.index += 1;
        }
        Duration::from_millis(delay_ms)
    }

    fn reset(&mut self) {
        self.index = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_runtime_state_machine_enable_disconnect_reconnect() {
        let mut core = BridgeRuntimeCore::new();
        assert_eq!(core.state, BridgeConnectionState::Disabled);

        core.config.enable_connection = true;
        core.mark_listening();
        assert_eq!(core.state, BridgeConnectionState::Listening);

        core.mark_handshaking();
        assert_eq!(core.state, BridgeConnectionState::Handshaking);

        core.mark_streaming(BridgeTransport::TcpLz4, false);
        assert_eq!(core.state, BridgeConnectionState::Streaming);
        assert_eq!(core.transport, Some(BridgeTransport::TcpLz4));

        core.handle_disconnect();
        assert_eq!(core.state, BridgeConnectionState::Listening);

        core.config.enable_connection = false;
        core.handle_disconnect();
        assert_eq!(core.state, BridgeConnectionState::Disabled);
    }

    #[test]
    fn bridge_runtime_backpressure_drops_oldest_unacked_frame() {
        let mut core = BridgeRuntimeCore::new();
        core.config.enable_connection = true;
        core.mark_streaming(BridgeTransport::TcpLz4, false);

        assert_eq!(core.register_frame(1), None);
        assert_eq!(core.register_frame(2), None);
        assert_eq!(core.register_frame(3), None);
        assert_eq!(core.register_frame(4), Some(1));
        assert_eq!(
            core.inflight_frame_ids
                .iter()
                .copied()
                .collect::<Vec<u64>>(),
            vec![2, 3, 4]
        );

        core.ack_frame(3);
        assert_eq!(
            core.inflight_frame_ids
                .iter()
                .copied()
                .collect::<Vec<u64>>(),
            vec![2, 4]
        );
    }

    #[test]
    fn bridge_select_transport_uses_tcp_with_degraded_when_shm_cooldown_active() {
        let capabilities = vec!["shm_ring".to_string(), "tcp_lz4".to_string()];
        let (transport, degraded) =
            select_transport(&capabilities, true).expect("transport should be selected");
        assert_eq!(transport, BridgeTransport::TcpLz4);
        assert!(degraded);
    }

    #[test]
    fn bridge_select_transport_requires_tcp_when_shm_cooldown_active() {
        let capabilities = vec!["shm_ring".to_string()];
        let error = select_transport(&capabilities, true).expect_err("missing tcp fallback");
        assert_eq!(error.code, E_SHM_ATTACH_FAIL);
    }

    #[test]
    fn bridge_downscale_rgba_nearest_reduces_to_target_size() {
        let source = vec![
            255, 0, 0, 255, 0, 255, 0, 255, // row 0
            0, 0, 255, 255, 255, 255, 255, 255, // row 1
        ];
        let resized = downscale_rgba_nearest(&source, 2, 2, 1, 1).expect("resize should succeed");
        assert_eq!(resized.len(), 4);
        assert_eq!(resized, vec![255, 0, 0, 255]);
    }

    #[test]
    fn bridge_prepare_cached_rgba_keeps_source_when_preferred_larger() {
        let source = vec![1, 2, 3, 4, 5, 6, 7, 8];
        let (cached, w, h) =
            prepare_cached_bridge_rgba(&source, 1, 2, Some(2), Some(4)).expect("should fallback");
        assert_eq!(w, 1);
        assert_eq!(h, 2);
        assert_eq!(cached, source);
    }
}
