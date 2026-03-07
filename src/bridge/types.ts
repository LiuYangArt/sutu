export type BridgeRuntimeState =
  | 'disabled'
  | 'listening'
  | 'handshaking'
  | 'streaming'
  | 'recovering';

export type BridgeTransport = 'shm' | 'tcp_lz4' | 'websocket';

export interface BridgeRuntimeErrorInfo {
  code: string;
  message: string;
}

export interface BridgeRuntimeStatus {
  state: BridgeRuntimeState;
  enabled: boolean;
  port: number;
  transport: BridgeTransport | null;
  degraded: boolean;
  sessionId: number | null;
  inflightFrames: number;
  maxInflightFrames: number;
  lastError: BridgeRuntimeErrorInfo | null;
  websocketUrl?: string | null;
  clientCount?: number;
}

export interface WebSocketBridgeFrame {
  frameId: number;
  width: number;
  height: number;
  timestampMs: number;
  transport: 'websocket';
  pngBytes: Uint8Array;
}
