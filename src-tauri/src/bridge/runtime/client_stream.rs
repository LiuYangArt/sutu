use super::{
    bridge_app_handle, is_stop_requested, lock_or_recover, now_millis, select_transport,
    validate_hello, BridgeFrameReadyEventPayload, BridgeLatestFrame, BridgeRuntimeCore,
    BRIDGE_FRAME_READY_EVENT, MAX_STREAM_PAYLOAD_BYTES, READ_WAIT_INTERVAL,
};
use crate::bridge::errors::{
    BridgeRuntimeErrorInfo, E_HEARTBEAT_TIMEOUT, E_MSG_TOO_LARGE, E_PROTO_MISMATCH,
    E_SHM_ATTACH_FAIL, E_SOCKET_IO, E_STOP_REQUESTED,
};
use crate::bridge::framing::{encode_frame, FrameDecoder};
use crate::bridge::protocol::{
    decode_control_message, encode_control_message, AckMessage, BridgeControlMessage,
    BridgeTransport, ErrorMessage, FrameMetaMessage, HelloAckMessage, HEARTBEAT_INTERVAL_MS,
    HEARTBEAT_TIMEOUT_MS, MAX_CONTROL_MESSAGE_BYTES,
};
use crate::bridge::transport_shm;
use crate::bridge::transport_tcp_lz4;
use std::collections::VecDeque;
use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::Emitter;

struct FramedPayloadReader {
    decoder: FrameDecoder,
    pending_payloads: VecDeque<Vec<u8>>,
}

impl FramedPayloadReader {
    fn new(max_payload_len: usize) -> Self {
        Self {
            decoder: FrameDecoder::new(max_payload_len),
            pending_payloads: VecDeque::new(),
        }
    }

    fn read_next_payload(
        &mut self,
        stream: &mut TcpStream,
        stop_rx: &Receiver<()>,
        deadline: Option<Instant>,
    ) -> Result<Option<Vec<u8>>, BridgeRuntimeErrorInfo> {
        loop {
            if let Some(payload) = self.pending_payloads.pop_front() {
                return Ok(Some(payload));
            }
            if is_stop_requested(stop_rx) {
                return Err(BridgeRuntimeErrorInfo::new(
                    E_STOP_REQUESTED,
                    "bridge worker stop requested",
                ));
            }
            if let Some(end_at) = deadline {
                if Instant::now() >= end_at {
                    return Ok(None);
                }
            }

            let mut buffer = [0u8; 4096];
            match stream.read(&mut buffer) {
                Ok(0) => {
                    return Err(BridgeRuntimeErrorInfo::new(
                        E_SOCKET_IO,
                        "socket closed by peer",
                    ))
                }
                Ok(read_bytes) => {
                    let frames = self.decoder.push_bytes(&buffer[..read_bytes])?;
                    if frames.is_empty() {
                        continue;
                    }
                    for payload in frames {
                        self.pending_payloads.push_back(payload);
                    }
                }
                Err(error)
                    if error.kind() == ErrorKind::WouldBlock
                        || error.kind() == ErrorKind::TimedOut
                        || error.kind() == ErrorKind::Interrupted =>
                {
                    thread::sleep(READ_WAIT_INTERVAL);
                    continue;
                }
                Err(error) => {
                    return Err(BridgeRuntimeErrorInfo::new(
                        E_SOCKET_IO,
                        format!("failed to read socket: {error}"),
                    ))
                }
            }
        }
    }
}

pub(super) fn handle_client(
    mut stream: TcpStream,
    core: &Arc<Mutex<BridgeRuntimeCore>>,
    stop_rx: &Receiver<()>,
) -> Result<(), BridgeRuntimeErrorInfo> {
    stream
        .set_read_timeout(Some(Duration::from_millis(200)))
        .map_err(|error| {
            BridgeRuntimeErrorInfo::new(E_SOCKET_IO, format!("failed to set read timeout: {error}"))
        })?;
    stream
        .set_write_timeout(Some(Duration::from_millis(200)))
        .map_err(|error| {
            BridgeRuntimeErrorInfo::new(
                E_SOCKET_IO,
                format!("failed to set write timeout: {error}"),
            )
        })?;

    {
        let mut core_guard = lock_or_recover(core);
        core_guard.mark_handshaking();
    }

    let mut payload_reader = FramedPayloadReader::new(MAX_STREAM_PAYLOAD_BYTES);
    let handshake_deadline = Instant::now() + Duration::from_millis(HEARTBEAT_TIMEOUT_MS);
    let hello = match read_next_control_message(
        &mut stream,
        &mut payload_reader,
        stop_rx,
        Some(handshake_deadline),
    )? {
        Some(BridgeControlMessage::Hello(message)) => message,
        Some(_) => {
            send_reject_hello_ack(&mut stream, "first message must be hello");
            return Err(BridgeRuntimeErrorInfo::new(
                E_PROTO_MISMATCH,
                "first message must be hello",
            ));
        }
        None => {
            return Err(BridgeRuntimeErrorInfo::new(
                E_PROTO_MISMATCH,
                "hello handshake timed out",
            ))
        }
    };

    validate_hello(&hello)?;
    let shm_cooldown_active = {
        let mut core_guard = lock_or_recover(core);
        core_guard.is_shm_cooldown_active()
    };
    let (selected_transport, degraded) =
        select_transport(&hello.capabilities, shm_cooldown_active)?;
    let hello_ack = BridgeControlMessage::HelloAck(HelloAckMessage {
        accepted: true,
        server_version: env!("CARGO_PKG_VERSION").to_string(),
        selected_transport: Some(selected_transport),
        reason: None,
    });
    write_control_message(&mut stream, &hello_ack)?;

    {
        let mut core_guard = lock_or_recover(core);
        core_guard.clear_error();
        core_guard.mark_streaming(selected_transport, degraded);
    }
    if degraded {
        let core_guard = lock_or_recover(core);
        tracing::warn!(
            target: "sutu::bridge",
            session_id = core_guard.active_session_id.unwrap_or_default(),
            transport = "tcp_lz4",
            fallback_reason = core_guard
                .last_fallback_reason
                .as_deref()
                .unwrap_or(E_SHM_ATTACH_FAIL),
            "bridge negotiated degraded transport after shm fallback"
        );
    }

    let heartbeat_timeout = Duration::from_millis(HEARTBEAT_TIMEOUT_MS);
    let heartbeat_interval = Duration::from_millis(HEARTBEAT_INTERVAL_MS);
    let mut last_heartbeat = Instant::now();
    let mut pending_tcp_chunk_meta: Option<FrameMetaMessage> = None;
    let mut shm_reader = transport_shm::ShmRingReader::new();
    let active_port = lock_or_recover(core).config.port;

    loop {
        if is_stop_requested(stop_rx) {
            return Err(BridgeRuntimeErrorInfo::new(
                E_STOP_REQUESTED,
                "bridge worker stop requested",
            ));
        }

        let next_deadline = Instant::now() + heartbeat_interval;
        match payload_reader.read_next_payload(&mut stream, stop_rx, Some(next_deadline))? {
            Some(payload) => {
                if let Some(meta) = pending_tcp_chunk_meta.take() {
                    let rust_recv_timestamp_ms = now_millis();
                    let mut frame = decode_tcp_chunk_to_frame(&meta, &payload)?;
                    let rust_decode_done_timestamp_ms = now_millis();
                    frame.transport = BridgeTransport::TcpLz4;
                    frame.rust_recv_timestamp_ms = rust_recv_timestamp_ms;
                    frame.rust_decode_done_timestamp_ms = rust_decode_done_timestamp_ms;
                    {
                        let mut core_guard = lock_or_recover(core);
                        core_guard.set_latest_frame(frame.clone());
                        core_guard.ack_frame(meta.frame_id);
                    }
                    let rust_store_done_timestamp_ms = now_millis();
                    frame.rust_store_done_timestamp_ms = rust_store_done_timestamp_ms;
                    let ack = BridgeControlMessage::Ack(AckMessage {
                        frame_id: meta.frame_id,
                    });
                    write_control_message(&mut stream, &ack)?;
                    let rust_ack_timestamp_ms = now_millis();
                    frame.rust_ack_timestamp_ms = rust_ack_timestamp_ms;
                    let rust_emit_timestamp_ms = now_millis();
                    frame.rust_emit_timestamp_ms = rust_emit_timestamp_ms;
                    {
                        let mut core_guard = lock_or_recover(core);
                        core_guard.set_latest_frame(frame.clone());
                    }
                    emit_bridge_frame_ready_event(BridgeFrameReadyEventPayload {
                        frame_id: frame.frame_id,
                        width: frame.width,
                        height: frame.height,
                        timestamp_ms: frame.timestamp_ms,
                        transport: BridgeTransport::TcpLz4,
                        rust_recv_timestamp_ms,
                        rust_decode_done_timestamp_ms,
                        rust_store_done_timestamp_ms,
                        rust_ack_timestamp_ms,
                        rust_emit_timestamp_ms,
                    });
                    continue;
                }

                let message = decode_control_message(&payload)?;
                match message {
                    BridgeControlMessage::Heartbeat(_) => {
                        last_heartbeat = Instant::now();
                        let (target_width, target_height) = {
                            let core_guard = lock_or_recover(core);
                            (
                                core_guard.target_stream_width,
                                core_guard.target_stream_height,
                            )
                        };
                        let response = BridgeControlMessage::Heartbeat(
                            crate::bridge::protocol::HeartbeatMessage {
                                timestamp_ms: now_millis(),
                                target_width,
                                target_height,
                            },
                        );
                        write_control_message(&mut stream, &response)?;
                    }
                    BridgeControlMessage::StartStream(_) => {
                        let ack = BridgeControlMessage::Ack(AckMessage { frame_id: 0 });
                        write_control_message(&mut stream, &ack)?;
                    }
                    BridgeControlMessage::StopStream(_) => {
                        return Ok(());
                    }
                    BridgeControlMessage::FrameMeta(meta) => {
                        let dropped = {
                            let mut core_guard = lock_or_recover(core);
                            core_guard.register_frame(meta.frame_id)
                        };
                        if let Some(dropped_frame_id) = dropped {
                            let session_id =
                                lock_or_recover(core).active_session_id.unwrap_or_default();
                            tracing::warn!(
                                target: "sutu::bridge",
                                session_id,
                                frame_id = meta.frame_id,
                                drop_reason = "max_inflight_frames",
                                dropped_frame_id,
                                "bridge dropped stale inflight frame"
                            );
                        }
                        match meta.transport {
                            BridgeTransport::TcpLz4 => {
                                if meta.chunk_size.unwrap_or_default() == 0 {
                                    return Err(BridgeRuntimeErrorInfo::new(
                                        E_PROTO_MISMATCH,
                                        "frame_meta tcp_lz4 missing chunk_size",
                                    ));
                                }
                                pending_tcp_chunk_meta = Some(meta);
                            }
                            BridgeTransport::Shm => {
                                let session_id =
                                    lock_or_recover(core).active_session_id.unwrap_or_default();
                                let rust_recv_timestamp_ms = now_millis();
                                let mut frame = match decode_shm_slot_to_frame(
                                    active_port,
                                    &meta,
                                    &mut shm_reader,
                                ) {
                                    Ok(frame) => frame,
                                    Err(error) => {
                                        if error.code == E_SHM_ATTACH_FAIL {
                                            tracing::warn!(
                                                target: "sutu::bridge",
                                                session_id,
                                                frame_id = meta.frame_id,
                                                transport = "shm",
                                                fallback_reason = E_SHM_ATTACH_FAIL,
                                                error_message = error.message.as_str(),
                                                "bridge shm read failed"
                                            );
                                        }
                                        let outbound_error =
                                            BridgeControlMessage::Error(ErrorMessage {
                                                code: error.code.clone(),
                                                message: error.message.clone(),
                                            });
                                        let _ = write_control_message(&mut stream, &outbound_error);
                                        return Err(error);
                                    }
                                };
                                let rust_decode_done_timestamp_ms = now_millis();
                                frame.transport = BridgeTransport::Shm;
                                frame.rust_recv_timestamp_ms = rust_recv_timestamp_ms;
                                frame.rust_decode_done_timestamp_ms = rust_decode_done_timestamp_ms;
                                if frame.frame_id != meta.frame_id
                                    || frame.timestamp_ms != meta.timestamp_ms
                                {
                                    tracing::warn!(
                                        target: "sutu::bridge",
                                        session_id,
                                        frame_id = meta.frame_id,
                                        slot_frame_id = frame.frame_id,
                                        timestamp_ms = meta.timestamp_ms,
                                        slot_timestamp_ms = frame.timestamp_ms,
                                        transport = "shm",
                                        drop_reason = "slot_overwritten_before_read",
                                        "bridge shm slot drift detected, frame payload accepted"
                                    );
                                }
                                {
                                    let mut core_guard = lock_or_recover(core);
                                    core_guard.set_latest_frame(frame.clone());
                                    core_guard.ack_frame(meta.frame_id);
                                }
                                let rust_store_done_timestamp_ms = now_millis();
                                frame.rust_store_done_timestamp_ms = rust_store_done_timestamp_ms;
                                let ack = BridgeControlMessage::Ack(AckMessage {
                                    frame_id: meta.frame_id,
                                });
                                write_control_message(&mut stream, &ack)?;
                                let rust_ack_timestamp_ms = now_millis();
                                frame.rust_ack_timestamp_ms = rust_ack_timestamp_ms;
                                let rust_emit_timestamp_ms = now_millis();
                                frame.rust_emit_timestamp_ms = rust_emit_timestamp_ms;
                                {
                                    let mut core_guard = lock_or_recover(core);
                                    core_guard.set_latest_frame(frame.clone());
                                }
                                emit_bridge_frame_ready_event(BridgeFrameReadyEventPayload {
                                    frame_id: frame.frame_id,
                                    width: frame.width,
                                    height: frame.height,
                                    timestamp_ms: frame.timestamp_ms,
                                    transport: BridgeTransport::Shm,
                                    rust_recv_timestamp_ms,
                                    rust_decode_done_timestamp_ms,
                                    rust_store_done_timestamp_ms,
                                    rust_ack_timestamp_ms,
                                    rust_emit_timestamp_ms,
                                });
                            }
                        }
                    }
                    BridgeControlMessage::Ack(ack) => {
                        let mut core_guard = lock_or_recover(core);
                        core_guard.ack_frame(ack.frame_id);
                    }
                    BridgeControlMessage::Error(error_message) => {
                        let mut core_guard = lock_or_recover(core);
                        core_guard.set_error(error_message.code, error_message.message);
                    }
                    BridgeControlMessage::Hello(_) | BridgeControlMessage::HelloAck(_) => {
                        return Err(BridgeRuntimeErrorInfo::new(
                            E_PROTO_MISMATCH,
                            "unexpected hello message in streaming phase",
                        ));
                    }
                }
            }
            None => {
                if last_heartbeat.elapsed() > heartbeat_timeout {
                    return Err(BridgeRuntimeErrorInfo::new(
                        E_HEARTBEAT_TIMEOUT,
                        "heartbeat timeout",
                    ));
                }
            }
        }
    }
}

fn decode_tcp_chunk_to_frame(
    meta: &FrameMetaMessage,
    chunk_payload: &[u8],
) -> Result<BridgeLatestFrame, BridgeRuntimeErrorInfo> {
    if !meta.pixel_format.eq_ignore_ascii_case("rgba8") {
        return Err(BridgeRuntimeErrorInfo::new(
            E_PROTO_MISMATCH,
            format!("unsupported pixel format: {}", meta.pixel_format),
        ));
    }

    let stride = meta.stride as usize;
    let height = meta.height as usize;
    let width = meta.width as usize;
    let row_bytes = width.checked_mul(4).ok_or_else(|| {
        BridgeRuntimeErrorInfo::new(E_MSG_TOO_LARGE, "frame row size overflow for rgba8")
    })?;
    if stride < row_bytes {
        return Err(BridgeRuntimeErrorInfo::new(
            E_PROTO_MISMATCH,
            format!("frame stride is smaller than rgba row size: {stride} < {row_bytes}"),
        ));
    }
    let expected_len = stride.checked_mul(height).ok_or_else(|| {
        BridgeRuntimeErrorInfo::new(E_MSG_TOO_LARGE, "frame payload size overflow")
    })?;
    let chunk_size = meta.chunk_size.unwrap_or_default() as usize;
    if chunk_size != chunk_payload.len() {
        return Err(BridgeRuntimeErrorInfo::new(
            E_PROTO_MISMATCH,
            format!(
                "frame chunk size mismatch: frame_meta={}, actual={}",
                chunk_size,
                chunk_payload.len()
            ),
        ));
    }

    let decoded =
        transport_tcp_lz4::decode_chunk_payload(chunk_payload, expected_len).map_err(|error| {
            BridgeRuntimeErrorInfo::new(
                E_PROTO_MISMATCH,
                format!("failed to decode chunk: {error}"),
            )
        })?;
    if decoded.len() < expected_len {
        return Err(BridgeRuntimeErrorInfo::new(
            E_PROTO_MISMATCH,
            format!(
                "decoded payload is smaller than expected: {} < {}",
                decoded.len(),
                expected_len
            ),
        ));
    }

    let rgba = if stride == row_bytes {
        decoded
    } else {
        let total = row_bytes.checked_mul(height).ok_or_else(|| {
            BridgeRuntimeErrorInfo::new(E_MSG_TOO_LARGE, "tight rgba output size overflow")
        })?;
        let mut packed = vec![0u8; total];
        for row in 0..height {
            let src_start = row * stride;
            let src_end = src_start + row_bytes;
            let dst_start = row * row_bytes;
            let dst_end = dst_start + row_bytes;
            packed[dst_start..dst_end].copy_from_slice(&decoded[src_start..src_end]);
        }
        packed
    };

    Ok(BridgeLatestFrame {
        frame_id: meta.frame_id,
        width: meta.width,
        height: meta.height,
        timestamp_ms: meta.timestamp_ms,
        transport: BridgeTransport::TcpLz4,
        rust_recv_timestamp_ms: 0,
        rust_decode_done_timestamp_ms: 0,
        rust_store_done_timestamp_ms: 0,
        rust_ack_timestamp_ms: 0,
        rust_emit_timestamp_ms: 0,
        rgba,
    })
}

fn decode_shm_slot_to_frame(
    port: u16,
    meta: &FrameMetaMessage,
    shm_reader: &mut transport_shm::ShmRingReader,
) -> Result<BridgeLatestFrame, BridgeRuntimeErrorInfo> {
    if !meta.pixel_format.eq_ignore_ascii_case("rgba8") {
        return Err(BridgeRuntimeErrorInfo::new(
            E_SHM_ATTACH_FAIL,
            format!("unsupported shm pixel format: {}", meta.pixel_format),
        ));
    }
    if meta.chunk_size.is_some() {
        return Err(BridgeRuntimeErrorInfo::new(
            E_SHM_ATTACH_FAIL,
            "frame_meta shm must not include chunk_size",
        ));
    }
    let shm_slot = meta.shm_slot.ok_or_else(|| {
        BridgeRuntimeErrorInfo::new(E_SHM_ATTACH_FAIL, "frame_meta shm missing shm_slot")
    })?;
    let slot_size = transport_shm::slot_size_with_header(
        transport_shm::expected_payload_len(meta.stride, meta.height).map_err(|error| {
            BridgeRuntimeErrorInfo::new(
                E_SHM_ATTACH_FAIL,
                format!(
                    "invalid shm payload dimensions width={} height={} stride={}: {error}",
                    meta.width, meta.height, meta.stride
                ),
            )
        })?,
    )
    .map_err(|error| {
        BridgeRuntimeErrorInfo::new(
            E_SHM_ATTACH_FAIL,
            format!(
                "invalid shm slot size width={} height={} stride={}: {error}",
                meta.width, meta.height, meta.stride
            ),
        )
    })?;
    let shm_ring_name = transport_shm::ring_name(port, slot_size);

    let stride = meta.stride as usize;
    let height = meta.height as usize;
    let width = meta.width as usize;
    let row_bytes = width.checked_mul(4).ok_or_else(|| {
        BridgeRuntimeErrorInfo::new(E_SHM_ATTACH_FAIL, "frame row size overflow for rgba8")
    })?;
    if stride < row_bytes {
        return Err(BridgeRuntimeErrorInfo::new(
            E_SHM_ATTACH_FAIL,
            format!("frame stride is smaller than rgba row size: {stride} < {row_bytes}"),
        ));
    }
    let expected_len = stride.checked_mul(height).ok_or_else(|| {
        BridgeRuntimeErrorInfo::new(E_SHM_ATTACH_FAIL, "frame payload size overflow")
    })?;
    let slot_data = shm_reader
        .read_slot_rgba8(port, shm_slot, meta.stride, meta.height)
        .map_err(|error| {
            BridgeRuntimeErrorInfo::new(
                E_SHM_ATTACH_FAIL,
                format!(
                    "failed to read shm slot {shm_slot} from ring={shm_ring_name} (w={} h={} stride={}): {error}",
                    meta.width,
                    meta.height,
                    meta.stride
                ),
            )
        })?;
    // Slot may be overwritten by a newer frame under burst load. Keep payload
    // integrity checks strict, but do not hard-fail on frame_id/timestamp drift.
    if slot_data.payload.len() < expected_len {
        return Err(BridgeRuntimeErrorInfo::new(
            E_SHM_ATTACH_FAIL,
            format!(
                "shm payload is smaller than expected: {} < {}",
                slot_data.payload.len(),
                expected_len
            ),
        ));
    }

    let slot_frame_id = slot_data.frame_id;
    let slot_timestamp_ms = slot_data.timestamp_ms;
    let rgba = if stride == row_bytes {
        slot_data.payload
    } else {
        let total = row_bytes.checked_mul(height).ok_or_else(|| {
            BridgeRuntimeErrorInfo::new(E_SHM_ATTACH_FAIL, "tight rgba output size overflow")
        })?;
        let mut packed = vec![0u8; total];
        for row in 0..height {
            let src_start = row * stride;
            let src_end = src_start + row_bytes;
            let dst_start = row * row_bytes;
            let dst_end = dst_start + row_bytes;
            packed[dst_start..dst_end].copy_from_slice(&slot_data.payload[src_start..src_end]);
        }
        packed
    };

    Ok(BridgeLatestFrame {
        frame_id: slot_frame_id,
        width: meta.width,
        height: meta.height,
        timestamp_ms: slot_timestamp_ms,
        transport: BridgeTransport::Shm,
        rust_recv_timestamp_ms: 0,
        rust_decode_done_timestamp_ms: 0,
        rust_store_done_timestamp_ms: 0,
        rust_ack_timestamp_ms: 0,
        rust_emit_timestamp_ms: 0,
        rgba,
    })
}

fn emit_bridge_frame_ready_event(payload: BridgeFrameReadyEventPayload) {
    let Some(app_handle) = bridge_app_handle() else {
        return;
    };
    if let Err(error) = app_handle.emit(BRIDGE_FRAME_READY_EVENT, payload) {
        tracing::warn!(
            target: "sutu::bridge",
            "failed to emit bridge frame event: {error}"
        );
    }
}

fn send_reject_hello_ack(stream: &mut TcpStream, reason: &str) {
    let reject = BridgeControlMessage::HelloAck(HelloAckMessage {
        accepted: false,
        server_version: env!("CARGO_PKG_VERSION").to_string(),
        selected_transport: None,
        reason: Some(reason.to_string()),
    });
    let _ = write_control_message(stream, &reject);
}

fn write_control_message(
    stream: &mut TcpStream,
    message: &BridgeControlMessage,
) -> Result<(), BridgeRuntimeErrorInfo> {
    let payload = encode_control_message(message)?;
    if payload.len() > MAX_CONTROL_MESSAGE_BYTES {
        return Err(BridgeRuntimeErrorInfo::new(
            E_MSG_TOO_LARGE,
            format!(
                "control message exceeds maximum payload: {} > {}",
                payload.len(),
                MAX_CONTROL_MESSAGE_BYTES
            ),
        ));
    }
    let framed = encode_frame(&payload)?;
    stream.write_all(&framed).map_err(|error| {
        BridgeRuntimeErrorInfo::new(
            E_SOCKET_IO,
            format!("failed to write framed message: {error}"),
        )
    })?;
    Ok(())
}

fn read_next_control_message(
    stream: &mut TcpStream,
    payload_reader: &mut FramedPayloadReader,
    stop_rx: &Receiver<()>,
    deadline: Option<Instant>,
) -> Result<Option<BridgeControlMessage>, BridgeRuntimeErrorInfo> {
    let payload = payload_reader.read_next_payload(stream, stop_rx, deadline)?;
    let Some(payload) = payload else {
        return Ok(None);
    };
    let message = decode_control_message(&payload)?;
    Ok(Some(message))
}
