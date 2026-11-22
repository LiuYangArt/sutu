/**
 * End-to-end persistence harness for artboard regression tests.
 *
 * It runs the real artboard store, navigation and IndexedDB workspace repo (on the mock
 * IndexedDB from `@/test/browserStorageMocks`). Only the outer boundaries are faked:
 * - the GPU canvas (`fakeCanvas`): mount, layer hydration, capture and drawing;
 * - the Tauri backend (`invoke`) with an in-memory `.sutu` file store;
 * - the native save dialog.
 *
 * `restartApp()` simulates a process restart: all pending timers are dropped (anything
 * not yet durable is lost), module state is reset with `vi.resetModules()`, and the GPU
 * canvas is cleared. IndexedDB and localStorage survive.
 *
 * Pixels are compared as layer PNG bytes per layer id. jsdom cannot decode PNG, and every
 * fake layer payload is a unique token, so byte equality stands in for pixel equality.
 *
 * Test files must install the module mocks with {@link installArtboardHarnessMocks}'s
 * factories (vi.mock is hoisted per file), see `artboardPersistRegression.test.ts`.
 */
import { expect, vi } from 'vitest';
import type { ProjectDataV2, LayerDataV2 } from '@/platform/formats/types';
import type { ArtboardDocumentV1 } from '@/artboard/types';

type StoreModule = typeof import('@/stores/artboard');
type RepoModule = typeof import('@/workspace/repo/artboardWorkspaceRepo');
type ExitModule = typeof import('@/appExitPersistence');
type ResidentModule = typeof import('@/artboard/residentCanvasSession');
type RegistryModule = typeof import('@/artboard/content/canvasContentRegistry');
type ProjectBridgeModule = typeof import('@/artboard/projectBridge');
type FileCanvasExportModule = typeof import('@/stores/fileCanvasExport');
type AdapterModule = typeof import('@/platform/adapter');
type ActivityModule = typeof import('@/stores/canvasContentActivity');

/** Content activity module of the running app instance (replaced on every restart). */
let appActivity: ActivityModule | null = null;

function activity(): ActivityModule {
  if (!appActivity) throw new Error('[harness] app not booted');
  return appActivity;
}

interface FakeCanvasLayer {
  id: string;
  name: string;
  isBackground: boolean;
  /** null: the GPU layer exists but its pixels were never loaded (blank). */
  bytes: number[] | null;
}

interface FakeCanvasDocument {
  width: number;
  height: number;
  dpi: number;
  layers: FakeCanvasLayer[];
}

export interface FakeSutuFile {
  board: ArtboardDocumentV1;
  managedSnapshots: Record<string, ProjectDataV2>;
  commitId: string;
}

interface HarnessState {
  runtime: 'web' | 'tauri';
  doc: FakeCanvasDocument | null;
  hydrateGate: Promise<void> | null;
  captureDelayMs: number;
  /** Delay of the composite read that starts every capture. */
  displayCanvasDelayMs: number;
  captureCount: number;
  /** Layer PNG reads through `getCanvasLayerPng`, by layer id. */
  layerReads: string[];
  layerPngSource: 'gpu' | 'cpu';
  failNextCapture: boolean;
  saveRequests: FakeSutuSaveRequest[];
  blankCounter: number;
  commitCounter: number;
  saveDialogPath: string | null;
  sutuFiles: Map<string, FakeSutuFile>;
  checkpoints: Map<string, FakeSutuFile>;
}

/** What the app sent with one `save_sutu_board` call. */
export interface FakeSutuSaveRequest {
  path: string;
  managedSnapshotWriteMode: string | undefined;
  /** Canvases whose snapshot the request carries. */
  snapshotItemIds: string[];
  /** Every layer byte array in the request is a plain array (JSON IPC safe). */
  bytesArePlainArrays: boolean;
  /** The request carries dirty tile fields (the artboard save path must not). */
  hasDirtyTiles: boolean;
  layerPixelsComplete: boolean;
}

const HARNESS_KEY = '__sutuArtboardPersistHarness';

/** Layer content shared by every never-loaded GPU layer. */
export const BLANK_LAYER_PNG = [0x89, 0x50, 0x4e, 0x47, 0x00];

/** A unique fake PNG payload standing for one distinct layer image. */
export function px(tag: number): number[] {
  return [0x89, 0x50, 0x4e, 0x47, 0xff, tag];
}

function createInitialState(): HarnessState {
  return {
    runtime: 'web',
    doc: null,
    hydrateGate: null,
    captureDelayMs: 0,
    displayCanvasDelayMs: 0,
    captureCount: 0,
    layerReads: [],
    layerPngSource: 'gpu',
    failNextCapture: false,
    saveRequests: [],
    blankCounter: 0,
    commitCounter: 0,
    saveDialogPath: null,
    sutuFiles: new Map(),
    checkpoints: new Map(),
  };
}

function harnessState(): HarnessState {
  const holder = globalThis as unknown as Record<string, HarnessState | undefined>;
  const existing = holder[HARNESS_KEY];
  if (existing) return existing;
  const created = createInitialState();
  holder[HARNESS_KEY] = created;
  return created;
}

function toNumberArray(value: LayerDataV2['layerPngBytes']): number[] | null {
  if (!value) return null;
  if (Array.isArray(value)) return [...value];
  if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
  return Array.from(value);
}

function captureFakeCanvas(doc: FakeCanvasDocument): ProjectDataV2 {
  const layers: LayerDataV2[] = doc.layers.map((layer) => ({
    id: layer.id,
    name: layer.name,
    type: 'raster',
    visible: true,
    locked: false,
    opacity: 1,
    blendMode: 'normal',
    isBackground: layer.isBackground,
    offsetX: 0,
    offsetY: 0,
    layerPngBytes: [...(layer.bytes ?? BLANK_LAYER_PNG)],
  }));
  const composite = [0x89, 0x50, 0x4e, 0x47, 0xcc, ...layers.flatMap((layer) => layer.id.length)];
  return {
    width: doc.width,
    height: doc.height,
    dpi: doc.dpi,
    metadata: { documentKind: 'canvas' },
    layers,
    thumbnailPngBytes: [...composite],
    flattenedPngBytes: [...composite],
  };
}

async function waitMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** Module mock factories. Each must be wired with vi.mock in the test file. */
export function createProjectBridgeMock(actual: ProjectBridgeModule): ProjectBridgeModule {
  return {
    ...actual,
    buildCurrentProjectSnapshot: async (options) => {
      const state = harnessState();
      const doc = harnessState().doc;
      if (!doc) throw new Error('[harness] capture without a mounted canvas');
      // Layers are read like the real capture: through `readLayerPng` when given.
      const readLayerPng = options?.readLayerPng;
      const layerBytes = readLayerPng
        ? await Promise.all(doc.layers.map(async (layer) => await readLayerPng(layer.id)))
        : null;
      await waitMs(state.captureDelayMs);
      if (state.failNextCapture) {
        state.failNextCapture = false;
        throw new Error('[harness] GPU readback failed');
      }
      state.captureCount += 1;
      const snapshot = captureFakeCanvas(doc);
      if (layerBytes) {
        snapshot.layers = snapshot.layers.map((layer, index) => ({
          ...layer,
          layerPngBytes: layerBytes[index],
        }));
      }
      return snapshot;
    },
    mountCanvasLoadingShellIntoDocument: (options) => {
      harnessState().doc = {
        width: options.width,
        height: options.height,
        dpi: options.dpi,
        layers: [{ id: 'loading-shell', name: 'Loading', isBackground: false, bytes: null }],
      };
    },
    mountProjectShellIntoDocument: (projectData) => {
      harnessState().doc = {
        width: projectData.width,
        height: projectData.height,
        dpi: projectData.dpi,
        layers: projectData.layers.map((layer) => ({
          id: layer.id,
          name: layer.name,
          isBackground: layer.isBackground === true,
          bytes: null,
        })),
      };
    },
    hydrateProjectLayerImages: async (projectData, options) => {
      const gate = harnessState().hydrateGate;
      if (gate) await gate;
      if (options?.shouldContinue && !options.shouldContinue()) return 'skipped';
      const doc = harnessState().doc;
      if (!doc) throw new Error('[harness] hydrate without a mounted canvas');
      const bytesById = new Map(
        projectData.layers.map((layer) => [layer.id, toNumberArray(layer.layerPngBytes)])
      );
      doc.layers = doc.layers.map((layer) => ({
        ...layer,
        bytes: bytesById.get(layer.id) ?? layer.bytes,
      }));
      return 'loaded';
    },
    createBlankProjectSnapshot: async (args) => {
      const state = harnessState();
      state.blankCounter += 1;
      const tag = 200 + state.blankCounter;
      return {
        width: args.width,
        height: args.height,
        dpi: args.dpi,
        metadata: { documentKind: 'canvas' },
        layers: [
          {
            id: `background-${state.blankCounter}`,
            name: 'Background',
            type: 'raster',
            visible: true,
            locked: false,
            opacity: 1,
            blendMode: 'normal',
            isBackground: true,
            offsetX: 0,
            offsetY: 0,
            layerPngBytes: px(tag),
          },
        ],
        thumbnailPngBytes: px(tag),
        flattenedPngBytes: px(tag),
      };
    },
  };
}

export function createFileCanvasExportMock(actual: FileCanvasExportModule): FileCanvasExportModule {
  return {
    ...actual,
    getCanvasFlattenedImageDisplayCanvas: async () => {
      await waitMs(harnessState().displayCanvasDelayMs);
      return undefined;
    },
    getCanvasLayerPng: async (layerId) => {
      const state = harnessState();
      const layer = state.doc?.layers.find((candidate) => candidate.id === layerId);
      if (!layer) return undefined;
      state.layerReads.push(layerId);
      return {
        bytes: Uint8Array.from(layer.bytes ?? BLANK_LAYER_PNG),
        source: state.layerPngSource,
      };
    },
  };
}

interface InvokePayload {
  request?: {
    path?: string;
    board?: ArtboardDocumentV1;
    managedSnapshots?: Record<string, ProjectDataV2>;
    managedSnapshotWriteMode?: string;
    layerPixelsComplete?: boolean;
    dirtyTilesByItem?: unknown;
    dirtyTilePayloadsByItem?: unknown;
    reason?: string;
  };
  path?: string;
  checkpointId?: string;
}

function nextCommitId(): string {
  const state = harnessState();
  state.commitCounter += 1;
  return `commit-${state.commitCounter}`;
}

function sessionPayload(commitId: string) {
  return {
    sessionId: 'sutu-session-1',
    accessMode: 'read-write' as const,
    conflictSessionIds: [],
    crashedSessionIds: [],
    hasRecoveryCandidate: false,
    activeCommitId: commitId,
    recoveryCommitId: null,
    heartbeatIntervalMs: 1000,
    staleTimeoutMs: 10000,
  };
}

function fakeInvoke(command: string, payload?: InvokePayload): unknown {
  const state = harnessState();
  switch (command) {
    case 'save_sutu_board': {
      const request = payload?.request;
      if (!request?.path || !request.board) throw new Error('[harness] bad save_sutu_board');
      const requested = Object.values(request.managedSnapshots ?? {});
      state.saveRequests.push({
        path: request.path,
        managedSnapshotWriteMode: request.managedSnapshotWriteMode,
        snapshotItemIds: Object.keys(request.managedSnapshots ?? {}).sort(),
        bytesArePlainArrays: requested.every((snapshot) =>
          snapshot.layers.every(
            (layer) => layer.layerPngBytes === undefined || Array.isArray(layer.layerPngBytes)
          )
        ),
        hasDirtyTiles: 'dirtyTilesByItem' in request || 'dirtyTilePayloadsByItem' in request,
        layerPixelsComplete: request.layerPixelsComplete === true,
      });
      const previous = state.sutuFiles.get(request.path);
      const itemIds = new Set(request.board.items.map((item) => item.id));
      const managedSnapshots: Record<string, ProjectDataV2> = {};
      for (const itemId of itemIds) {
        const written = request.managedSnapshots?.[itemId];
        const kept = previous?.managedSnapshots[itemId];
        if (written) managedSnapshots[itemId] = structuredClone(written);
        else if (kept) managedSnapshots[itemId] = kept;
      }
      const commitId = nextCommitId();
      state.sutuFiles.set(request.path, {
        board: structuredClone(request.board),
        managedSnapshots,
        commitId,
      });
      return { path: request.path, updatedAtMs: 1, session: sessionPayload(commitId) };
    }
    case 'load_sutu_board': {
      const file = payload?.path ? state.sutuFiles.get(payload.path) : undefined;
      if (!file) throw new Error(`[harness] missing .sutu file ${payload?.path ?? ''}`);
      return {
        board: structuredClone(file.board),
        previews: {},
        managedSnapshots: structuredClone(file.managedSnapshots),
        session: null,
        commitId: file.commitId,
      };
    }
    case 'save_sutu_checkpoint':
      return { checkpointId: 'checkpoint-latest', createdAtMs: 1, reused: false };
    case 'list_sutu_checkpoints':
      return [];
    case 'load_sutu_checkpoint': {
      const checkpoint = payload?.checkpointId
        ? state.checkpoints.get(payload.checkpointId)
        : undefined;
      if (!checkpoint) return null;
      return {
        board: structuredClone(checkpoint.board),
        previews: {},
        managedSnapshots: structuredClone(checkpoint.managedSnapshots),
        session: null,
      };
    }
    case 'touch_sutu_session':
    case 'close_sutu_session':
      return true;
    default:
      throw new Error(`[harness] unexpected invoke ${command}`);
  }
}

export function createAdapterMock(actual: AdapterModule): AdapterModule {
  return {
    ...actual,
    getRuntimeAdapterKind: () => harnessState().runtime,
    invoke: (async (command: string, args?: unknown) =>
      fakeInvoke(command, args as InvokePayload | undefined)) as AdapterModule['invoke'],
    save: async () => harnessState().saveDialogPath,
    appConfigDir: async () => 'C:/Users/tester/AppData/Roaming/com.sutu',
    join: async (...parts: string[]) => parts.join('/'),
    mkdir: async () => undefined,
  };
}

export interface ArtboardHarnessApp {
  store: StoreModule['useArtboardStore'];
  repo: RepoModule['idbArtboardWorkspaceRepo'];
  flushArtboardForExit: ExitModule['flushArtboardForExit'];
  resident: ResidentModule;
  registry: RegistryModule['canvasContentRegistry'];
}

async function importApp(): Promise<ArtboardHarnessApp> {
  const [storeModule, repoModule, exitModule, residentModule, registryModule, activityModule] =
    await Promise.all([
      import('@/stores/artboard'),
      import('@/workspace/repo/artboardWorkspaceRepo'),
      import('@/appExitPersistence'),
      import('@/artboard/residentCanvasSession'),
      import('@/artboard/content/canvasContentRegistry'),
      import('@/stores/canvasContentActivity'),
    ]);
  appActivity = activityModule;
  return {
    store: storeModule.useArtboardStore,
    repo: repoModule.idbArtboardWorkspaceRepo,
    flushArtboardForExit: exitModule.flushArtboardForExit,
    resident: residentModule,
    registry: registryModule.canvasContentRegistry,
  };
}

/** Advance fake time in small steps so timer-driven and microtask-driven work both run. */
export async function settle(ms = 200, stepMs = 5): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += stepMs) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
}

/** Drive fake time until `promise` settles; throws when it does not within `maxMs`. */
export async function runUntilSettled<T>(promise: Promise<T>, maxMs = 5000): Promise<T> {
  let done = false;
  const tracked = promise.finally(() => {
    done = true;
  });
  // A rejection is rethrown by the final `await`; mark it handled while timers advance.
  tracked.catch(() => undefined);
  for (let elapsed = 0; !done && elapsed < maxMs; elapsed += 1) {
    await vi.advanceTimersByTimeAsync(1);
  }
  if (!done) throw new Error(`[harness] promise did not settle within ${maxMs}ms`);
  return await tracked;
}

export const fakeCanvas = {
  /**
   * Replace the pixels of a layer on the mounted GPU canvas (a GPU commit). Marks the layer
   * content changed like the real commit paths do.
   */
  draw(layerId: string, bytes: number[]): void {
    const doc = harnessState().doc;
    const layer = doc?.layers.find((candidate) => candidate.id === layerId);
    if (!layer) throw new Error(`[harness] no mounted layer ${layerId}`);
    layer.bytes = [...bytes];
    activity().markLayerContentChanged(layerId);
  },
  /** A paint stroke starts (pointer down); its pixels land with {@link fakeCanvas.draw}. */
  beginStroke(): void {
    activity().notePaintStrokeActive(true);
  },
  endStroke(): void {
    activity().notePaintStrokeActive(false);
  },
  /** A complete stroke: start, commit the pixels, end. */
  stroke(layerId: string, bytes: number[]): void {
    fakeCanvas.beginStroke();
    fakeCanvas.draw(layerId, bytes);
    fakeCanvas.endStroke();
  },
  layers(): Array<{ id: string; bytes: number[] | null }> {
    return (harnessState().doc?.layers ?? []).map((layer) => ({
      id: layer.id,
      bytes: layer.bytes ? [...layer.bytes] : null,
    }));
  },
  /** Hold layer hydration until the returned release function is called. */
  blockHydration(): () => void {
    let release: () => void = () => undefined;
    harnessState().hydrateGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      harnessState().hydrateGate = null;
      release();
    };
  },
  /** Add a raster layer to the mounted canvas (marks its content changed). */
  addLayer(layerId: string, bytes: number[]): void {
    const doc = harnessState().doc;
    if (!doc) throw new Error('[harness] no mounted canvas');
    doc.layers.push({ id: layerId, name: layerId, isBackground: false, bytes: [...bytes] });
    activity().markLayerContentChanged(layerId);
  },
  /** Layer ids read back since the last call. */
  takeLayerReads(): string[] {
    const reads = harnessState().layerReads;
    harnessState().layerReads = [];
    return reads;
  },
  /** Read layers from the CPU fallback canvas instead of the GPU. */
  setLayerPngSource(source: 'gpu' | 'cpu'): void {
    harnessState().layerPngSource = source;
  },
  setDisplayCanvasDelay(ms: number): void {
    harnessState().displayCanvasDelayMs = ms;
  },
  setCaptureDelay(ms: number): void {
    harnessState().captureDelayMs = ms;
  },
  captureCount(): number {
    return harnessState().captureCount;
  },
  failNextCapture(): void {
    harnessState().failNextCapture = true;
  },
};

export const fakeIo = {
  /**
   * Make every workspace repo call wait `ms` of fake time first, so a save stays in flight
   * while other work runs. Applies to the given app instance only.
   */
  delayWorkspaceRepo(app: ArtboardHarnessApp, ms: number): void {
    const repo = app.repo as unknown as Record<string, unknown>;
    for (const [name, value] of Object.entries(repo)) {
      if (typeof value !== 'function') continue;
      const original = value as (...args: unknown[]) => Promise<unknown>;
      repo[name] = async (...args: unknown[]) => {
        await waitMs(ms);
        return await original.apply(app.repo, args);
      };
    }
  },
};

export const fakeTauri = {
  useRuntime(runtime: 'web' | 'tauri'): void {
    harnessState().runtime = runtime;
  },
  setSaveDialogPath(path: string | null): void {
    harnessState().saveDialogPath = path;
  },
  file(path: string): FakeSutuFile {
    const file = harnessState().sutuFiles.get(path);
    if (!file) throw new Error(`[harness] missing .sutu file ${path}`);
    return file;
  },
  saveRequests(): FakeSutuSaveRequest[] {
    return harnessState().saveRequests.map((request) => ({ ...request }));
  },
  /** Another writer saves `file` to `path` (new commit id). */
  writeFileExternally(path: string, file: Omit<FakeSutuFile, 'commitId'>): void {
    harnessState().sutuFiles.set(path, {
      board: structuredClone(file.board),
      managedSnapshots: structuredClone(file.managedSnapshots),
      commitId: nextCommitId(),
    });
  },
  putCheckpoint(checkpointId: string, file: Omit<FakeSutuFile, 'commitId'>): void {
    harnessState().checkpoints.set(checkpointId, {
      board: structuredClone(file.board),
      managedSnapshots: structuredClone(file.managedSnapshots),
      commitId: checkpointId,
    });
  },
};

/** First boot of a test: fresh harness state, fake timers and a fresh module graph. */
export async function bootApp(): Promise<ArtboardHarnessApp> {
  const holder = globalThis as unknown as Record<string, HarnessState | undefined>;
  holder[HARNESS_KEY] = createInitialState();
  localStorage.clear();
  vi.useFakeTimers({
    toFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      // Idle capture measures quiet time and capture intervals with Date.now().
      'Date',
    ],
  });
  vi.resetModules();
  return await importApp();
}

/**
 * Kill the running app without any further work (crash, or the window being destroyed
 * after exit) and start a new instance. Durable state is IndexedDB, localStorage and the
 * fake `.sutu` files.
 */
export async function restartApp(): Promise<ArtboardHarnessApp> {
  vi.clearAllTimers();
  const state = harnessState();
  state.doc = null;
  state.hydrateGate = null;
  state.captureDelayMs = 0;
  state.displayCanvasDelayMs = 0;
  vi.resetModules();
  return await importApp();
}

export async function shutdownHarness(): Promise<void> {
  vi.clearAllTimers();
  vi.useRealTimers();
}

/** Create a board with `count` blank canvases and persist it to the workspace. */
export async function createBoardWithCanvases(
  app: ArtboardHarnessApp,
  count: number
): Promise<{ boardId: string; itemIds: string[]; backgroundLayerIds: string[] }> {
  await runUntilSettled(app.store.getState().createNewArtboard());
  for (let index = 0; index < count; index += 1) {
    await runUntilSettled(app.store.getState().createCanvasFromBoard());
  }
  await settle(600);
  const board = app.store.getState().currentBoard;
  if (!board) throw new Error('[harness] board was not created');
  const itemIds = board.items.map((item) => item.id);
  const backgroundLayerIds = itemIds.map((itemId) => {
    const snapshot = app.registry.get(itemId)?.snapshot;
    const layerId = snapshot?.layers[0]?.id;
    if (!layerId) throw new Error(`[harness] canvas ${itemId} has no background layer`);
    return layerId;
  });
  return { boardId: board.boardId, itemIds, backgroundLayerIds };
}

/** Select a canvas, enter it and wait until it reports `ready` (unless hydration is held). */
export async function enterCanvas(app: ArtboardHarnessApp, itemId: string): Promise<void> {
  app.store.getState().selectItem(itemId);
  const entered = await runUntilSettled(app.store.getState().enterSelectedCanvas());
  if (!entered) throw new Error(`[harness] failed to enter canvas ${itemId}`);
  await settle(100);
}

export async function returnToBoard(app: ArtboardHarnessApp): Promise<boolean> {
  const returned = await runUntilSettled(app.store.getState().returnToBoard());
  await settle(600);
  return returned;
}

/** Durable per-layer content of every canvas of a board, read straight from the workspace. */
export async function readWorkspaceCanvases(
  app: ArtboardHarnessApp,
  boardId: string
): Promise<{ itemIds: string[]; layers: Record<string, Record<string, number[] | null>> }> {
  const runtimeBoard = await runUntilSettled(app.repo.loadRuntimeBoard(boardId));
  const layers: Record<string, Record<string, number[] | null>> = {};
  for (const [itemId, snapshot] of Object.entries(runtimeBoard.managedSnapshots)) {
    layers[itemId] = Object.fromEntries(
      snapshot.layers.map((layer) => [layer.id, toNumberArray(layer.layerPngBytes)])
    );
  }
  return { itemIds: runtimeBoard.board.items.map((item) => item.id), layers };
}

/** Assert the exact per-layer content of a canvas (same layer set, same bytes). */
export function expectCanvasLayers(
  actual: Record<string, number[] | null> | undefined,
  expected: Record<string, number[]>
): void {
  expect(actual, 'canvas content is missing').toBeDefined();
  expect(actual).toEqual(expected);
}
