import type { BridgeRuntimeStatus, WebSocketBridgeFrame } from '@/bridge/types';

interface WebSocketBridgeConfig {
  url: string;
  enableConnection: boolean;
}

interface WebSocketLike {
  binaryType: BinaryType;
  readyState: number;
  close(code?: number, reason?: string): void;
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
}

interface WebSocketBridgeRuntimeOptions {
  createSocket?: (url: string) => WebSocketLike;
  scheduleReconnect?: (callback: () => void, delayMs: number) => number;
  clearReconnect?: (token: number) => void;
}

interface WebSocketHelloAckMessage {
  type: 'hello_ack';
  accepted: boolean;
  serverVersion?: string;
  selectedTransport?: string;
  reason?: string;
}

interface WebSocketBridgeFrameMessage {
  type: 'frame';
  frameId: number;
  width: number;
  height: number;
  timestampMs?: number;
  mimeType?: string;
  imageData?: string;
}

type WebSocketBridgeMessage = WebSocketHelloAckMessage | WebSocketBridgeFrameMessage;

const DEFAULT_URL = 'ws://127.0.0.1:30122';
const DEFAULT_PORT = 30122;
const WS_NORMAL_CLOSE_CODE = 1000;
const WS_RECONNECT_DELAY_MS = 1200;
const WS_PROTOCOL_VERSION = 1;

function getSocketFactory(): (url: string) => WebSocketLike {
  return (url: string) => new WebSocket(url);
}

function getScheduleReconnect(): (callback: () => void, delayMs: number) => number {
  return (callback, delayMs) => window.setTimeout(callback, delayMs);
}

function getClearReconnect(): (token: number) => void {
  return (token) => window.clearTimeout(token);
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_URL;
}

function isValidWebSocketUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
  } catch {
    return false;
  }
}

function decodeBase64PngBytes(raw: string): Uint8Array | null {
  try {
    const binary = window.atob(raw);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

function parseBridgeMessage(data: unknown): WebSocketBridgeMessage | null {
  if (typeof data !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  if (record.type === 'hello_ack' && typeof record.accepted === 'boolean') {
    return {
      type: 'hello_ack',
      accepted: record.accepted,
      serverVersion: typeof record.serverVersion === 'string' ? record.serverVersion : undefined,
      selectedTransport:
        typeof record.selectedTransport === 'string' ? record.selectedTransport : undefined,
      reason: typeof record.reason === 'string' ? record.reason : undefined,
    };
  }
  if (
    record.type === 'frame' &&
    typeof record.frameId === 'number' &&
    typeof record.width === 'number' &&
    typeof record.height === 'number' &&
    typeof record.imageData === 'string'
  ) {
    return {
      type: 'frame',
      frameId: record.frameId,
      width: record.width,
      height: record.height,
      timestampMs: typeof record.timestampMs === 'number' ? record.timestampMs : undefined,
      mimeType: typeof record.mimeType === 'string' ? record.mimeType : undefined,
      imageData: record.imageData,
    };
  }
  return null;
}

export class WebSocketBridgeRuntime {
  private readonly createSocket: (url: string) => WebSocketLike;
  private readonly scheduleReconnect: (callback: () => void, delayMs: number) => number;
  private readonly clearReconnect: (token: number) => void;

  private socket: WebSocketLike | null = null;
  private reconnectToken: number | null = null;
  private statusListeners = new Set<(status: BridgeRuntimeStatus) => void>();
  private frameListeners = new Set<(frame: WebSocketBridgeFrame) => void>();
  private currentSessionId = 0;
  private config: WebSocketBridgeConfig = {
    url: DEFAULT_URL,
    enableConnection: false,
  };
  private status: BridgeRuntimeStatus = {
    state: 'disabled',
    enabled: false,
    port: DEFAULT_PORT,
    transport: null,
    degraded: false,
    sessionId: null,
    inflightFrames: 0,
    maxInflightFrames: 1,
    lastError: null,
    websocketUrl: DEFAULT_URL,
    clientCount: 0,
  };

  constructor(options: WebSocketBridgeRuntimeOptions = {}) {
    this.createSocket = options.createSocket ?? getSocketFactory();
    this.scheduleReconnect = options.scheduleReconnect ?? getScheduleReconnect();
    this.clearReconnect = options.clearReconnect ?? getClearReconnect();
  }

  getStatus(): BridgeRuntimeStatus {
    return { ...this.status };
  }

  configure(nextConfig: WebSocketBridgeConfig): void {
    const normalizedUrl = normalizeUrl(nextConfig.url);
    const shouldEnable = Boolean(nextConfig.enableConnection);
    const urlChanged = this.config.url !== normalizedUrl;
    const enabledChanged = this.config.enableConnection !== shouldEnable;
    this.config = {
      url: normalizedUrl,
      enableConnection: shouldEnable,
    };
    this.setStatus({
      enabled: shouldEnable,
      websocketUrl: normalizedUrl,
      port: this.resolvePort(normalizedUrl),
    });

    if (!shouldEnable) {
      this.clearReconnectTimer();
      this.closeSocket('disabled_by_user');
      this.setStatus({
        state: 'disabled',
        transport: null,
        sessionId: null,
        lastError: null,
        clientCount: 0,
      });
      return;
    }

    if (!urlChanged && !enabledChanged && this.socket) {
      return;
    }

    if (!isValidWebSocketUrl(normalizedUrl)) {
      this.clearReconnectTimer();
      this.closeSocket('invalid_url');
      this.setStatus({
        state: 'disabled',
        transport: null,
        sessionId: null,
        clientCount: 0,
        lastError: {
          code: 'E_WS_INVALID_URL',
          message: 'WebSocket URL must start with ws:// or wss://',
        },
      });
      return;
    }

    this.clearReconnectTimer();
    this.closeSocket('reconfigure');
    this.connect(urlChanged ? 'listening' : 'recovering');
  }

  subscribeStatus(listener: (status: BridgeRuntimeStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.getStatus());
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  subscribeFrames(listener: (frame: WebSocketBridgeFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  dispose(): void {
    this.clearReconnectTimer();
    this.closeSocket('disposed');
    this.statusListeners.clear();
    this.frameListeners.clear();
  }

  private resolvePort(url: string): number {
    try {
      const parsed = new URL(url);
      if (parsed.port) {
        const port = Number.parseInt(parsed.port, 10);
        if (Number.isInteger(port) && port > 0) {
          return port;
        }
      }
      if (parsed.protocol === 'wss:') return 443;
      if (parsed.protocol === 'ws:') return 80;
    } catch {
      return DEFAULT_PORT;
    }
    return DEFAULT_PORT;
  }

  private connect(nextState: BridgeRuntimeStatus['state']): void {
    if (!this.config.enableConnection) return;
    this.setStatus({
      state: nextState,
      transport: 'websocket',
      sessionId: null,
      lastError: null,
      clientCount: 0,
    });

    let socket: WebSocketLike;
    try {
      socket = this.createSocket(this.config.url);
    } catch (error) {
      this.handleSocketFailure(
        'E_WS_CONNECT',
        error instanceof Error ? error.message : String(error),
        true
      );
      return;
    }

    this.socket = socket;
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => {
      this.setStatus({
        state: 'handshaking',
        transport: 'websocket',
        lastError: null,
      });
      socket.send(
        JSON.stringify({
          type: 'hello',
          protocolVersion: WS_PROTOCOL_VERSION,
          clientName: 'sutu_web',
        })
      );
    };
    socket.onmessage = (event) => {
      this.handleSocketMessage(event.data);
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (!this.config.enableConnection) return;
      if (event.code === WS_NORMAL_CLOSE_CODE) {
        this.setStatus({
          state: 'disabled',
          transport: null,
          sessionId: null,
          clientCount: 0,
        });
        return;
      }
      this.handleSocketFailure(
        'E_WS_CLOSED',
        event.reason || `WebSocket closed (${event.code || 'unknown'})`,
        true
      );
    };
    socket.onerror = () => {
      this.handleSocketFailure('E_WS_RUNTIME', 'WebSocket runtime error', true);
    };
  }

  private handleSocketMessage(data: unknown): void {
    const message = parseBridgeMessage(data);
    if (!message) return;

    if (message.type === 'hello_ack') {
      if (!message.accepted) {
        this.handleSocketFailure(
          'E_WS_REJECTED',
          message.reason || 'WebSocket bridge rejected by peer',
          false
        );
        this.closeSocket('rejected');
        return;
      }
      this.currentSessionId += 1;
      this.setStatus({
        state: 'streaming',
        transport: 'websocket',
        sessionId: this.currentSessionId,
        lastError: null,
        clientCount: 1,
      });
      return;
    }

    if (message.type !== 'frame') return;
    const imageData = message.imageData;
    const pngBytes = imageData ? decodeBase64PngBytes(imageData) : null;
    if (!pngBytes) {
      this.setStatus({
        lastError: {
          code: 'E_WS_FRAME_DECODE',
          message: 'Failed to decode websocket bridge frame payload',
        },
      });
      return;
    }

    const frame: WebSocketBridgeFrame = {
      frameId: message.frameId,
      width: Math.max(1, Math.round(message.width)),
      height: Math.max(1, Math.round(message.height)),
      timestampMs: Math.round(message.timestampMs ?? Date.now()),
      transport: 'websocket',
      pngBytes,
    };
    for (const listener of this.frameListeners) {
      listener(frame);
    }
  }

  private handleSocketFailure(code: string, message: string, shouldReconnect: boolean): void {
    this.setStatus({
      state: shouldReconnect && this.config.enableConnection ? 'recovering' : 'disabled',
      transport: this.config.enableConnection ? 'websocket' : null,
      lastError: { code, message },
      clientCount: 0,
      sessionId: null,
    });
    if (shouldReconnect && this.config.enableConnection) {
      this.scheduleReconnectIfNeeded();
    }
  }

  private scheduleReconnectIfNeeded(): void {
    if (this.reconnectToken !== null || !this.config.enableConnection) return;
    this.reconnectToken = this.scheduleReconnect(() => {
      this.reconnectToken = null;
      this.closeSocket('reconnect');
      this.connect('recovering');
    }, WS_RECONNECT_DELAY_MS);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectToken === null) return;
    this.clearReconnect(this.reconnectToken);
    this.reconnectToken = null;
  }

  private closeSocket(reason: string): void {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    try {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.close(WS_NORMAL_CLOSE_CODE, reason);
    } catch {
      // Ignore socket close failures during reconfigure/shutdown.
    }
  }

  private setStatus(patch: Partial<BridgeRuntimeStatus>): void {
    this.status = {
      ...this.status,
      ...patch,
    };
    for (const listener of this.statusListeners) {
      listener(this.getStatus());
    }
  }
}

let runtimeSingleton: WebSocketBridgeRuntime | null = null;

export function getWebSocketBridgeRuntime(): WebSocketBridgeRuntime {
  if (!runtimeSingleton) {
    runtimeSingleton = new WebSocketBridgeRuntime();
  }
  return runtimeSingleton;
}

export function __resetWebSocketBridgeRuntimeForTests(): void {
  runtimeSingleton?.dispose();
  runtimeSingleton = null;
}
