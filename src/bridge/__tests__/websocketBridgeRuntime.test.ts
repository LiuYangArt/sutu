import { beforeEach, describe, expect, it } from 'vitest';
import { WebSocketBridgeRuntime } from '@/bridge/websocketBridgeRuntime';

class FakeWebSocket {
  binaryType: BinaryType = 'blob';
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  readonly sentPayloads: Array<string | ArrayBufferLike | Blob | ArrayBufferView> = [];
  closeArgs: { code?: number; reason?: string } | null = null;

  constructor(readonly url: string) {}

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    this.sentPayloads.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeArgs = { code, reason };
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  emitMessage(data: unknown): void {
    this.onmessage?.(new MessageEvent('message', { data }));
  }

  emitClose(code = 1006, reason = 'unexpected_close'): void {
    this.readyState = 3;
    this.onclose?.(new CloseEvent('close', { code, reason }));
  }

  emitError(): void {
    this.onerror?.(new Event('error'));
  }
}

function createPngPayloadBase64(): string {
  return window.btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47));
}

describe('WebSocketBridgeRuntime', () => {
  let sockets: FakeWebSocket[];
  let scheduledReconnect: (() => void) | null;
  let scheduleReconnect: (callback: () => void, delayMs: number) => number;
  let clearReconnect: (token: number) => void;
  let scheduleReconnectCallCount: number;

  beforeEach(() => {
    sockets = [];
    scheduledReconnect = null;
    scheduleReconnectCallCount = 0;
    scheduleReconnect = (callback: () => void, _delayMs: number) => {
      scheduleReconnectCallCount += 1;
      scheduledReconnect = callback;
      return 1;
    };
    clearReconnect = (_token: number) => undefined;
  });

  function createRuntime(): WebSocketBridgeRuntime {
    return new WebSocketBridgeRuntime({
      createSocket: (url) => {
        const socket = new FakeWebSocket(url);
        sockets.push(socket);
        return socket;
      },
      scheduleReconnect,
      clearReconnect,
    });
  }

  it('handshakes and transitions to streaming when websocket peer accepts', () => {
    const runtime = createRuntime();
    const statuses: string[] = [];

    runtime.subscribeStatus((status) => {
      statuses.push(status.state);
    });

    runtime.configure({
      url: ' ws://127.0.0.1:40122 ',
      enableConnection: true,
    });

    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toBe('ws://127.0.0.1:40122');
    expect(runtime.getStatus()).toMatchObject({
      enabled: true,
      port: 40122,
      state: 'listening',
      transport: 'websocket',
      websocketUrl: 'ws://127.0.0.1:40122',
    });

    sockets[0]?.emitOpen();

    expect(runtime.getStatus()).toMatchObject({
      state: 'handshaking',
      transport: 'websocket',
    });
    expect(sockets[0]?.sentPayloads).toHaveLength(1);
    expect(JSON.parse(String(sockets[0]?.sentPayloads[0]))).toEqual({
      type: 'hello',
      protocolVersion: 1,
      clientName: 'sutu_web',
    });

    sockets[0]?.emitMessage(
      JSON.stringify({
        type: 'hello_ack',
        accepted: true,
        selectedTransport: 'websocket',
      })
    );

    expect(runtime.getStatus()).toMatchObject({
      state: 'streaming',
      sessionId: 1,
      clientCount: 1,
      transport: 'websocket',
      lastError: null,
    });
    expect(statuses).toContain('listening');
    expect(statuses).toContain('handshaking');
    expect(statuses).toContain('streaming');
  });

  it('decodes websocket frame payloads and notifies frame listeners', () => {
    const runtime = createRuntime();
    const frames: Array<{
      frameId: number;
      width: number;
      height: number;
      timestampMs: number;
      transport: string;
      pngBytes: Uint8Array;
    }> = [];

    runtime.subscribeFrames((frame) => {
      frames.push(frame);
    });

    runtime.configure({
      url: 'ws://127.0.0.1:30122',
      enableConnection: true,
    });
    sockets[0]?.emitOpen();
    sockets[0]?.emitMessage(JSON.stringify({ type: 'hello_ack', accepted: true }));

    sockets[0]?.emitMessage(
      JSON.stringify({
        type: 'frame',
        frameId: 7,
        width: 0.4,
        height: 0.2,
        timestampMs: 1234.6,
        imageData: createPngPayloadBase64(),
      })
    );

    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      frameId: 7,
      width: 1,
      height: 1,
      timestampMs: 1235,
      transport: 'websocket',
    });
    expect(Array.from(frames[0]?.pngBytes ?? [])).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it('records decode errors for malformed frame payloads', () => {
    const runtime = createRuntime();

    runtime.configure({
      url: 'ws://127.0.0.1:30122',
      enableConnection: true,
    });
    sockets[0]?.emitOpen();
    sockets[0]?.emitMessage(JSON.stringify({ type: 'hello_ack', accepted: true }));
    sockets[0]?.emitMessage(
      JSON.stringify({
        type: 'frame',
        frameId: 1,
        width: 1920,
        height: 1080,
        imageData: '!!!not-base64!!!',
      })
    );

    expect(runtime.getStatus().lastError).toEqual({
      code: 'E_WS_FRAME_DECODE',
      message: 'Failed to decode websocket bridge frame payload',
    });
  });

  it('schedules reconnect after unexpected socket close', () => {
    const runtime = createRuntime();

    runtime.configure({
      url: 'ws://127.0.0.1:30122',
      enableConnection: true,
    });
    sockets[0]?.emitOpen();
    sockets[0]?.emitMessage(JSON.stringify({ type: 'hello_ack', accepted: true }));

    sockets[0]?.emitClose(1006, 'peer_lost');

    expect(runtime.getStatus()).toMatchObject({
      state: 'recovering',
      sessionId: null,
      clientCount: 0,
      lastError: {
        code: 'E_WS_CLOSED',
        message: 'peer_lost',
      },
    });
    expect(scheduleReconnectCallCount).toBe(1);

    scheduledReconnect?.();

    expect(sockets).toHaveLength(2);
    expect(runtime.getStatus()).toMatchObject({
      state: 'recovering',
      transport: 'websocket',
    });
  });

  it('does not reconnect when websocket URL is invalid', () => {
    const runtime = createRuntime();

    runtime.configure({
      url: 'http://127.0.0.1:30122',
      enableConnection: true,
    });

    expect(sockets).toHaveLength(0);
    expect(scheduleReconnectCallCount).toBe(0);
    expect(runtime.getStatus()).toMatchObject({
      enabled: true,
      state: 'disabled',
      transport: null,
      lastError: {
        code: 'E_WS_INVALID_URL',
        message: 'WebSocket URL must start with ws:// or wss://',
      },
    });
  });
});
