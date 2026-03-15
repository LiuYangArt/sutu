import { useCallback, useEffect, useRef } from 'react';
import { invoke, isTauriRuntime, listen } from '@/platform/adapter';
import { useDocumentStore } from '@/stores/document';
import { useSettingsStore, type BridgeSettings } from '@/stores/settings';
import { getWebSocketBridgeRuntime } from '@/bridge/websocketBridgeRuntime';
import type { WebSocketBridgeFrame } from '@/bridge/types';
import {
  BRIDGE_LOAD_BREAKDOWN_ENABLED,
  BRIDGE_PERF_FRAME_LOG_ENABLED,
  BRIDGE_PERF_MIN_SAMPLES_FOR_P95,
  BRIDGE_PERF_SUMMARY_LOG_ENABLED,
  BRIDGE_PERF_WINDOW_MS,
  bridgeTrace,
  clampDurationMs,
  formatDurationMs,
  resolveBridgeFramePlacement,
  syncBridgeStreamTargetSize,
  type BridgeCachedFrameInfo,
  type BridgeFrameReadyEventPayload,
  type BridgePerfSample,
} from '@/appBridgeShared';

interface QueuedBridgeFrameEvent {
  source: 'desktop' | 'websocket';
  payload: BridgeFrameReadyEventPayload | WebSocketBridgeFrame;
  frontendEventEpochMs: number;
  frontendEventPerfMs: number;
}

const isTauri = isTauriRuntime;

export function useBridgeFrameRuntime(args: {
  settingsLoaded: boolean;
  bridgeSettings: BridgeSettings;
}): {
  syncBridgeStreamTargetSizeIfNeeded: (
    targetWidth: number | null,
    targetHeight: number | null
  ) => Promise<void>;
} {
  const { settingsLoaded, bridgeSettings } = args;
  const bridgeLayerIdRef = useRef<string | null>(null);
  const bridgeFrameQueueRef = useRef<QueuedBridgeFrameEvent[]>([]);
  const bridgeFrameProcessingRef = useRef(false);
  const bridgePerfWindowStartMsRef = useRef<number>(Date.now());
  const bridgePerfSamplesRef = useRef<BridgePerfSample[]>([]);
  const lastBridgeTargetRef = useRef<{ width: number | null; height: number | null } | null>(null);

  const ensureBridgeLayer = useCallback((): string | null => {
    const docState = useDocumentStore.getState();
    const cachedId = bridgeLayerIdRef.current;
    if (
      cachedId &&
      docState.layers.some((layer) => layer.id === cachedId && layer.type === 'raster')
    ) {
      bridgeTrace('reuse cached BlenderBridge layer', { layerId: cachedId });
      return cachedId;
    }

    const existingByName = docState.layers.find(
      (layer) => layer.type === 'raster' && layer.name === 'BlenderBridge'
    );
    if (existingByName) {
      bridgeLayerIdRef.current = existingByName.id;
      bridgeTrace('reuse existing BlenderBridge layer by name', { layerId: existingByName.id });
      return existingByName.id;
    }

    const previousSelection = {
      activeLayerId: docState.activeLayerId,
      selectedLayerIds: [...docState.selectedLayerIds],
      layerSelectionAnchorId: docState.layerSelectionAnchorId,
    };

    docState.addLayer({ name: 'BlenderBridge', type: 'raster' });
    const afterAdd = useDocumentStore.getState();
    const createdId = afterAdd.activeLayerId;
    if (!createdId) {
      bridgeTrace('failed to create BlenderBridge layer: activeLayerId is null');
      return null;
    }
    bridgeLayerIdRef.current = createdId;
    bridgeTrace('created BlenderBridge layer', { layerId: createdId });

    if (previousSelection.activeLayerId || previousSelection.selectedLayerIds.length > 0) {
      afterAdd.setLayerSelection(
        previousSelection.selectedLayerIds,
        previousSelection.activeLayerId,
        previousSelection.layerSelectionAnchorId
      );
    } else {
      afterAdd.clearLayerSelection();
    }

    return createdId;
  }, []);

  const recordBridgePerfSample = useCallback((sample: BridgePerfSample): void => {
    if (!BRIDGE_PERF_FRAME_LOG_ENABLED && !BRIDGE_PERF_SUMMARY_LOG_ENABLED) return;

    if (BRIDGE_PERF_FRAME_LOG_ENABLED) {
      console.info(
        `[BridgePerf] eventFrame=${sample.eventFrameId} frame=${sample.frameId} match=${sample.frameMatched ? 1 : 0} transport=${sample.transport} ` +
          `e2e=${formatDurationMs(sample.endToEndMs)} ` +
          `b2r=${formatDurationMs(sample.blenderToRustMs)} ` +
          `r_decode=${formatDurationMs(sample.rustDecodeMs)} ` +
          `r_store=${formatDurationMs(sample.rustStoreMs)} ` +
          `r_ack=${formatDurationMs(sample.rustAckMs)} ` +
          `r_emit=${formatDurationMs(sample.rustEmitGapMs)} ` +
          `r2f=${formatDurationMs(sample.rustToFrontendEventMs)} ` +
          `f_after_emit=${formatDurationMs(sample.frontendAfterEmitMs)} ` +
          `queue=${formatDurationMs(sample.frontendQueueWaitMs)} ` +
          `invoke=${formatDurationMs(sample.frontendInvokeMs)} ` +
          `invoke_r_fetch=${formatDurationMs(sample.invokeRustFetchMs)} ` +
          `invoke_r_resize=${formatDurationMs(sample.invokeRustResizeMs)} ` +
          `invoke_r_store=${formatDurationMs(sample.invokeRustStoreMs)} ` +
          `invoke_r_total=${formatDurationMs(sample.invokeRustTotalMs)} ` +
          `invoke_ipc=${formatDurationMs(sample.invokeIpcOverheadMs)} ` +
          `load=${formatDurationMs(sample.frontendLoadMs)} ` +
          `apply=${formatDurationMs(sample.frontendApplyMs)}`
      );
    }
    if (!BRIDGE_PERF_SUMMARY_LOG_ENABLED) return;

    bridgePerfSamplesRef.current.push(sample);
    const nowMs = Date.now();
    const elapsedMs = nowMs - bridgePerfWindowStartMsRef.current;
    if (elapsedMs < BRIDGE_PERF_WINDOW_MS) return;

    const samples = bridgePerfSamplesRef.current;
    bridgePerfSamplesRef.current = [];
    bridgePerfWindowStartMsRef.current = nowMs;
    if (samples.length <= 0) return;

    const includeP95 = samples.length >= BRIDGE_PERF_MIN_SAMPLES_FOR_P95;
    const summarize = (
      values: number[]
    ): { avg: number; p95: number | null; max: number } | null => {
      if (values.length === 0) return null;
      const sorted = [...values].sort((a, b) => a - b);
      const avg = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
      const p95 = includeP95
        ? (sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ??
          sorted[sorted.length - 1] ??
          0)
        : null;
      const max = sorted[sorted.length - 1] ?? 0;
      return { avg, p95, max };
    };

    const metricText = (
      summary: { avg: number; p95: number | null; max: number } | null
    ): string => {
      if (!summary) return 'n/a';
      if (summary.p95 === null) {
        return `avg/max=${summary.avg.toFixed(2)}/${summary.max.toFixed(2)}ms`;
      }
      return `avg/p95/max=${summary.avg.toFixed(2)}/${summary.p95.toFixed(2)}/${summary.max.toFixed(2)}ms`;
    };

    const endToEnd = summarize(
      samples.flatMap((item) => (item.endToEndMs === null ? [] : [item.endToEndMs]))
    );
    const blenderToRust = summarize(
      samples.flatMap((item) => (item.blenderToRustMs === null ? [] : [item.blenderToRustMs]))
    );
    const rustDecode = summarize(
      samples.flatMap((item) => (item.rustDecodeMs === null ? [] : [item.rustDecodeMs]))
    );
    const rustStore = summarize(
      samples.flatMap((item) => (item.rustStoreMs === null ? [] : [item.rustStoreMs]))
    );
    const rustAck = summarize(
      samples.flatMap((item) => (item.rustAckMs === null ? [] : [item.rustAckMs]))
    );
    const rustEmitGap = summarize(
      samples.flatMap((item) => (item.rustEmitGapMs === null ? [] : [item.rustEmitGapMs]))
    );
    const rustToFrontend = summarize(
      samples.flatMap((item) =>
        item.rustToFrontendEventMs === null ? [] : [item.rustToFrontendEventMs]
      )
    );
    const frontendAfterEmit = summarize(
      samples.flatMap((item) =>
        item.frontendAfterEmitMs === null ? [] : [item.frontendAfterEmitMs]
      )
    );
    const queueWait = summarize(samples.map((item) => item.frontendQueueWaitMs));
    const invokeWait = summarize(samples.map((item) => item.frontendInvokeMs));
    const invokeRustFetch = summarize(
      samples.flatMap((item) => (item.invokeRustFetchMs === null ? [] : [item.invokeRustFetchMs]))
    );
    const invokeRustResize = summarize(
      samples.flatMap((item) => (item.invokeRustResizeMs === null ? [] : [item.invokeRustResizeMs]))
    );
    const invokeRustStore = summarize(
      samples.flatMap((item) => (item.invokeRustStoreMs === null ? [] : [item.invokeRustStoreMs]))
    );
    const invokeRustTotal = summarize(
      samples.flatMap((item) => (item.invokeRustTotalMs === null ? [] : [item.invokeRustTotalMs]))
    );
    const invokeIpc = summarize(
      samples.flatMap((item) =>
        item.invokeIpcOverheadMs === null ? [] : [item.invokeIpcOverheadMs]
      )
    );
    const loadWait = summarize(samples.map((item) => item.frontendLoadMs));
    const frontendApply = summarize(samples.map((item) => item.frontendApplyMs));
    const shmCount = samples.filter((item) => item.transport === 'shm').length;
    const tcpCount = samples.filter((item) => item.transport === 'tcp_lz4').length;
    const websocketCount = samples.filter((item) => item.transport === 'websocket').length;
    const mismatchCount = samples.filter((item) => !item.frameMatched).length;

    console.info(
      `[BridgePerfSummary] window=${(elapsedMs / 1000).toFixed(1)}s samples=${samples.length} ` +
        `transport(shm/tcp/ws)=${shmCount}/${tcpCount}/${websocketCount} frameMismatch=${mismatchCount} ` +
        `e2e(${metricText(endToEnd)}) ` +
        `b2r=${metricText(blenderToRust)} ` +
        `r_decode=${metricText(rustDecode)} ` +
        `r_store=${metricText(rustStore)} ` +
        `r_ack=${metricText(rustAck)} ` +
        `r_emit=${metricText(rustEmitGap)} ` +
        `r2f=${metricText(rustToFrontend)} ` +
        `f_after_emit=${metricText(frontendAfterEmit)} ` +
        `queue=${metricText(queueWait)} ` +
        `invoke=${metricText(invokeWait)} ` +
        `invoke_r_fetch=${metricText(invokeRustFetch)} ` +
        `invoke_r_resize=${metricText(invokeRustResize)} ` +
        `invoke_r_store=${metricText(invokeRustStore)} ` +
        `invoke_r_total=${metricText(invokeRustTotal)} ` +
        `invoke_ipc=${metricText(invokeIpc)} ` +
        `load=${metricText(loadWait)} ` +
        `apply=${metricText(frontendApply)}`
    );
  }, []);

  const applyBridgeFrameToLayer = useCallback(
    async (queuedEvent: QueuedBridgeFrameEvent): Promise<void> => {
      if (queuedEvent.source !== 'desktop') {
        const eventPayload = queuedEvent.payload as WebSocketBridgeFrame;
        const applyStartPerfMs = performance.now();
        const layerId = ensureBridgeLayer();
        if (!layerId) return;

        const docState = useDocumentStore.getState();
        const placement = resolveBridgeFramePlacement(
          eventPayload.width,
          eventPayload.height,
          docState.width,
          docState.height
        );
        if (!placement) return;

        const loader = window.__loadLayerImages;
        if (!loader) return;

        const loadStartPerfMs = performance.now();
        await loader([
          {
            id: layerId,
            pngBytes: eventPayload.pngBytes,
            offsetX: placement.offsetX,
            offsetY: placement.offsetY,
            drawWidth: placement.drawWidth,
            drawHeight: placement.drawHeight,
            skipThumbnail: true,
            traceBridgePerf: BRIDGE_LOAD_BREAKDOWN_ENABLED,
          },
        ]);
        const loadEndPerfMs = performance.now();
        const applyDonePerfMs = performance.now();
        const applyDoneEpochMs = Date.now();

        recordBridgePerfSample({
          eventFrameId: eventPayload.frameId,
          frameId: eventPayload.frameId,
          frameMatched: true,
          transport: 'websocket',
          blenderToRustMs: null,
          rustDecodeMs: null,
          rustStoreMs: null,
          rustAckMs: null,
          rustEmitGapMs: null,
          rustToFrontendEventMs: null,
          frontendAfterEmitMs: null,
          frontendQueueWaitMs: Math.max(0, applyStartPerfMs - queuedEvent.frontendEventPerfMs),
          frontendInvokeMs: 0,
          invokeRustFetchMs: null,
          invokeRustResizeMs: null,
          invokeRustStoreMs: null,
          invokeRustTotalMs: null,
          invokeIpcOverheadMs: null,
          frontendLoadMs: Math.max(0, loadEndPerfMs - loadStartPerfMs),
          frontendApplyMs: Math.max(0, applyDonePerfMs - applyStartPerfMs),
          endToEndMs: clampDurationMs(applyDoneEpochMs - eventPayload.timestampMs),
        });
        bridgeTrace('apply websocket frame done', { layerId, frameId: eventPayload.frameId });
        return;
      }

      const eventPayload = queuedEvent.payload as BridgeFrameReadyEventPayload;
      const applyStartPerfMs = performance.now();
      const applyStartEpochMs = Date.now();
      bridgeTrace('apply frame start', eventPayload);
      if (!isTauri()) {
        bridgeTrace('skip apply frame: tauri runtime unavailable');
        return;
      }
      const layerId = ensureBridgeLayer();
      if (!layerId) {
        bridgeTrace('skip apply frame: target layer unavailable');
        return;
      }

      const docState = useDocumentStore.getState();
      if (
        eventPayload.width <= 0 ||
        eventPayload.height <= 0 ||
        docState.width <= 0 ||
        docState.height <= 0
      ) {
        bridgeTrace('skip apply frame: invalid frame/doc dimensions', {
          frame: { width: eventPayload.width, height: eventPayload.height },
          doc: { width: docState.width, height: docState.height },
        });
        return;
      }

      const placement = resolveBridgeFramePlacement(
        eventPayload.width,
        eventPayload.height,
        docState.width,
        docState.height
      );
      if (!placement) {
        bridgeTrace('skip apply frame: invalid placement');
        return;
      }

      const invokeStartPerfMs = performance.now();
      const frameInfo = await invoke<BridgeCachedFrameInfo>('bridge_cache_latest_frame_for_layer', {
        layerId,
        preferredWidth: placement.drawWidth,
        preferredHeight: placement.drawHeight,
      });
      const invokeEndPerfMs = performance.now();
      bridgeTrace('cached latest frame for layer', { layerId, frameInfo });

      const loader = window.__loadLayerImages;
      if (!loader) {
        bridgeTrace('skip apply frame: __loadLayerImages is not ready');
        return;
      }

      bridgeTrace('apply frame draw params', {
        layerId,
        drawWidth: placement.drawWidth,
        drawHeight: placement.drawHeight,
        cachedWidth: frameInfo.cachedWidth,
        cachedHeight: frameInfo.cachedHeight,
        offsetX: placement.offsetX,
        offsetY: placement.offsetY,
        docWidth: docState.width,
        docHeight: docState.height,
      });

      const loadStartPerfMs = performance.now();
      await loader([
        {
          id: layerId,
          offsetX: placement.offsetX,
          offsetY: placement.offsetY,
          drawWidth: placement.drawWidth,
          drawHeight: placement.drawHeight,
          skipThumbnail: true,
          traceBridgePerf: BRIDGE_LOAD_BREAKDOWN_ENABLED,
        },
      ]);
      const loadEndPerfMs = performance.now();
      bridgeTrace('apply frame done', { layerId, frameId: frameInfo.frameId });

      const applyDonePerfMs = performance.now();
      const applyDoneEpochMs = Date.now();
      const frameMatched = frameInfo.frameId === eventPayload.frameId;
      const blenderToRustMs = clampDurationMs(
        frameInfo.rustRecvTimestampMs - frameInfo.timestampMs
      );
      const rustDecodeMs = clampDurationMs(
        frameInfo.rustDecodeDoneTimestampMs - frameInfo.rustRecvTimestampMs
      );
      const rustStoreMs = clampDurationMs(
        frameInfo.rustStoreDoneTimestampMs - frameInfo.rustDecodeDoneTimestampMs
      );
      const rustAckMs = clampDurationMs(
        frameInfo.rustAckTimestampMs - frameInfo.rustStoreDoneTimestampMs
      );
      const rustEmitGapMs = clampDurationMs(
        frameInfo.rustEmitTimestampMs - frameInfo.rustAckTimestampMs
      );
      const rustToFrontendEventMs = frameMatched
        ? clampDurationMs(queuedEvent.frontendEventEpochMs - eventPayload.rustEmitTimestampMs)
        : null;
      const frontendAfterEmitMs = clampDurationMs(
        applyStartEpochMs - frameInfo.rustEmitTimestampMs
      );
      const frontendQueueWaitMs = Math.max(0, applyStartPerfMs - queuedEvent.frontendEventPerfMs);
      const frontendInvokeMs = Math.max(0, invokeEndPerfMs - invokeStartPerfMs);
      const invokeRustFetchMs = clampDurationMs(frameInfo.rustCacheFetchMs);
      const invokeRustResizeMs = clampDurationMs(frameInfo.rustCacheResizeMs);
      const invokeRustStoreMs = clampDurationMs(frameInfo.rustCacheStoreMs);
      const invokeRustTotalMs = clampDurationMs(frameInfo.rustCacheTotalMs);
      const invokeIpcOverheadMs = clampDurationMs(frontendInvokeMs - frameInfo.rustCacheTotalMs);
      const frontendLoadMs = Math.max(0, loadEndPerfMs - loadStartPerfMs);
      const frontendApplyMs = Math.max(0, applyDonePerfMs - applyStartPerfMs);
      const endToEndMs = clampDurationMs(applyDoneEpochMs - frameInfo.timestampMs);

      recordBridgePerfSample({
        eventFrameId: eventPayload.frameId,
        frameId: frameInfo.frameId,
        frameMatched,
        transport: frameInfo.transport,
        blenderToRustMs,
        rustDecodeMs,
        rustStoreMs,
        rustAckMs,
        rustEmitGapMs,
        rustToFrontendEventMs,
        frontendAfterEmitMs,
        frontendQueueWaitMs,
        frontendInvokeMs,
        invokeRustFetchMs,
        invokeRustResizeMs,
        invokeRustStoreMs,
        invokeRustTotalMs,
        invokeIpcOverheadMs,
        frontendLoadMs,
        frontendApplyMs,
        endToEndMs,
      });
    },
    [ensureBridgeLayer, recordBridgePerfSample]
  );

  const syncBridgeStreamTargetSizeIfNeeded = useCallback(
    async (targetWidth: number | null, targetHeight: number | null): Promise<void> => {
      const previous = lastBridgeTargetRef.current;
      if (previous?.width === targetWidth && previous.height === targetHeight) return;
      lastBridgeTargetRef.current = { width: targetWidth, height: targetHeight };
      await syncBridgeStreamTargetSize(targetWidth, targetHeight);
    },
    []
  );

  const drainBridgeFrameQueue = useCallback(async (): Promise<void> => {
    if (bridgeFrameProcessingRef.current) return;
    bridgeFrameProcessingRef.current = true;
    try {
      while (bridgeFrameQueueRef.current.length > 0) {
        bridgeTrace('drain queue tick', { queueSize: bridgeFrameQueueRef.current.length });
        const latest = bridgeFrameQueueRef.current[bridgeFrameQueueRef.current.length - 1];
        bridgeFrameQueueRef.current.length = 0;
        if (!latest) break;
        try {
          await applyBridgeFrameToLayer(latest);
        } catch (error) {
          console.warn('[Bridge] Failed to apply frame to layer', error);
          bridgeTrace('apply frame failed', error);
        }
      }
    } finally {
      bridgeFrameProcessingRef.current = false;
    }
  }, [applyBridgeFrameToLayer]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    const bridgeFrameQueue = bridgeFrameQueueRef.current;
    const runtime = getWebSocketBridgeRuntime();

    const setupDesktopListener = async () => {
      try {
        const teardown = await listen<BridgeFrameReadyEventPayload>(
          'bridge-frame-ready',
          (event) => {
            if (disposed) return;
            bridgeTrace('received bridge-frame-ready event', event.payload);
            bridgeFrameQueue.push({
              source: 'desktop',
              payload: event.payload,
              frontendEventEpochMs: Date.now(),
              frontendEventPerfMs: performance.now(),
            });
            bridgeTrace('queued frame event', { queueSize: bridgeFrameQueue.length });
            void drainBridgeFrameQueue();
          }
        );
        if (disposed) {
          teardown();
          return;
        }
        unlisten = teardown;
        bridgeTrace('bridge-frame-ready listener registered');
      } catch (error) {
        console.warn('[Bridge] Failed to register frame listener', error);
        bridgeTrace('bridge-frame-ready listener register failed', error);
      }
    };

    if (isTauri()) {
      void setupDesktopListener();
    } else {
      const currentBridgeSettings = useSettingsStore.getState().bridge;
      runtime.configure({
        url: currentBridgeSettings.websocketUrl,
        enableConnection: false,
      });
    }
    return () => {
      disposed = true;
      bridgeFrameQueue.length = 0;
      if (unlisten) unlisten();
      bridgeTrace('bridge-frame-ready listener disposed');
    };
  }, [drainBridgeFrameQueue]);

  useEffect(() => {
    if (!settingsLoaded) return;
    if (isTauri()) return;
    getWebSocketBridgeRuntime().configure({
      url: bridgeSettings.websocketUrl,
      enableConnection: false,
    });
  }, [settingsLoaded, bridgeSettings.enableConnection, bridgeSettings.websocketUrl]);

  return { syncBridgeStreamTargetSizeIfNeeded };
}
