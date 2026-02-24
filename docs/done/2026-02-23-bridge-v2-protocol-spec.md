# Blender Bridge V2 Protocol Spec (MVP Freeze)

Date: 2026-02-23  
Scope: Issue #158 MVP (`auto/manual + port + enable`)

## 1. Transport

1. Control plane: `TCP localhost:<port>` (`127.0.0.1` only).
2. Encoding: `MessagePack`.
3. Framing: `u32be payload_len + payload`.
4. Magic: `SUTU_BRIDGE_V2`.
5. Protocol version: `2`.
6. Max control message size: `1 MiB`.

## 2. Capability Negotiation

Hello (`Companion -> Sutu`) includes:

1. `magic`
2. `protocolVersion`
3. `capabilities`: `shm_ring`, `tcp_lz4`, `chunked_frame`
4. `clientName`
5. `clientVersion`

HelloAck (`Sutu -> Companion`) includes:

1. `accepted`
2. `serverVersion`
3. `selectedTransport`: `shm | tcp_lz4`
4. `reason` (set on rejection)

Selection policy:

1. Prefer `shm` if both advertised and runtime allows shared memory.
2. Fallback to `tcp_lz4` when `shm` unavailable.
3. Reject handshake when no compatible transport exists.

## 3. Message Set

MVP messages:

1. `hello` / `hello_ack`
2. `start_stream` / `stop_stream`
3. `frame_meta`
4. `ack`
5. `error`
6. `heartbeat`

`frame_meta` core fields:

1. `frameId` (`u64`)
2. `width` / `height` / `stride`
3. `pixelFormat` (MVP: `rgba8`)
4. `transport`
5. `shmSlot` (for shm) or `chunkSize` (for tcp_lz4)
6. `timestampMs`

## 4. Runtime Defaults

1. `heartbeatIntervalMs = 1000`
2. `heartbeatTimeoutMs = 5000`
3. `maxInflightFrames = 3` (drop oldest inflight frame first)
4. `reconnectBackoffMs = [500, 1000, 2000, 5000...]`

## 5. State Machine

`Disabled -> Listening -> Handshaking -> Streaming -> Recovering -> Listening/Disabled`

1. `enable=false`: force `Disabled`.
2. `enable=true + manual`: enter `Listening`.
3. `enable=true + auto`: enter `Listening`, attempt launcher, launcher failure keeps listening.
4. Handshake failure/timeout/socket errors: enter `Recovering`, then backoff and retry listen.
5. Heartbeat timeout: disconnect current session, return to `Listening` when enabled.

## 6. Error Codes

1. `E_PORT_INVALID`
2. `E_PORT_IN_USE`
3. `E_PROTO_MISMATCH`
4. `E_MSG_TOO_LARGE`
5. `E_SHM_ATTACH_FAIL`
6. `E_LAUNCH_FAILED`
7. `E_SOCKET_IO`
8. `E_HEARTBEAT_TIMEOUT`
