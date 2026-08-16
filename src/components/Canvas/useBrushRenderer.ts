import { useRef, useCallback, useEffect, useState } from 'react';
import { StrokeAccumulator, type StrokeFinalizeDebugSnapshot } from '@/utils/strokeBuffer';
import type { DabParams } from '@/utils/strokeDabParams';
import { DualBrushSettings, useToolStore } from '@/stores/tool';
import {
  GPUStrokeAccumulator,
  reportGPUFallback,
  type RenderBackend,
  type StrokeCompositeMode,
  type GpuScratchHandle,
  type GpuStrokePrepareResult,
} from '@/gpu';
import {
  computeDabShape,
  calculateDirection,
  isShapeDynamicsActive,
  type DynamicsInput,
  type RandomFn,
} from '@/utils/shapeDynamics';
import { applyScatter, isScatterActive } from '@/utils/scatterDynamics';
import {
  computeDabColor,
  createColorJitterSample,
  isColorDynamicsActive,
  type ColorJitterSample,
} from '@/utils/colorDynamics';
import { computeTextureDepth } from '@/utils/textureDynamics';
import { useSelectionStore } from '@/stores/selection';
import { useToastStore } from '@/stores/toast';
import { computeTilingReplicaPositions } from './tilingDab';
import {
  DualBrushSecondaryPipeline,
  KritaPressurePipeline,
  combineCurveOption,
  evaluateDynamicSensor,
  type PaintInfo,
} from '@/engine/kritaParityInput';
import { isLowPressureNormalizedPressure } from './inputSession/types';
import {
  LINEAR_PRESSURE_SENSOR_CONFIG,
  applyLowPressureStarterVisibility,
  cloneDualBrushSettings,
  createInitialPipelineConfig,
  createLowPressureDabClassificationCounters,
  mapStamperPressureToBrush,
  resolveEffectiveDynamicsConfig,
  resolveDabFlowAndOpacity,
  resolveRenderableDabSizeAndOpacity,
  resolveStrokeProgress,
  resolveTilingRadius,
} from './brushRenderer/helpers';
import { finalizeStrokeOnce as finalizeStrokeOnceHelper } from './brushRenderer/finalizeStroke';
import { initializeBrushRendererGpu } from './brushRenderer/gpuInit';
import {
  processBrushPoint,
  type BrushPointDynamics,
  type BrushPointInputMeta,
} from './brushRenderer/processPoint';
import type {
  BrushRenderConfig,
  LowPressureDabClassificationCounters,
  RenderPipelineDab,
  SkysphereStrokeProjectionContext,
  StrokeDualBrushLockState,
  StrokeFinalizeTrigger,
  UseBrushRendererProps,
  UseBrushRendererResult,
} from './brushRenderer/types';
import { useFanBrushRenderer } from './brushRenderer/useFanBrushRenderer';
import type { FanBrushTextureDefinition } from '@/stores/fanBrushTextures';
export type {
  BrushRenderConfig,
  UseBrushRendererProps,
  UseBrushRendererResult,
} from './brushRenderer/types';

function resolveSkysphereProjectionContext(
  config: BrushRenderConfig,
  width: number,
  height: number
): SkysphereStrokeProjectionContext | undefined {
  if (config.surfaceMode !== 'skysphere3d' || !config.skysphereProjection) {
    return undefined;
  }
  return {
    angles: { ...config.skysphereProjection.angles },
    documentWidth: width,
    documentHeight: height,
    surfaceWidth: width,
    surfaceHeight: height,
  };
}

export function useBrushRenderer({
  width,
  height,
  renderMode,
  benchmarkProfiler,
}: UseBrushRendererProps): UseBrushRendererResult {
  const [gpuAvailable, setGpuAvailable] = useState(false);
  const [forceCpu, setForceCpu] = useState(false);
  const pushToast = useToastStore((s) => s.pushToast);
  const dualBrush = useToolStore((s) => s.dualBrush);
  const cpuBufferRef = useRef<StrokeAccumulator | null>(null);
  const gpuBufferRef = useRef<GPUStrokeAccumulator | null>(null);
  const primaryPipelineRef = useRef<KritaPressurePipeline>(
    new KritaPressurePipeline(createInitialPipelineConfig())
  );
  const secondaryPipelineRef = useRef<DualBrushSecondaryPipeline>(
    new DualBrushSecondaryPipeline(createInitialPipelineConfig())
  );
  const finishingPromiseRef = useRef<Promise<void> | null>(null);
  const gpuCommitLockActiveRef = useRef(false);
  const gpuCommitLockResolveRef = useRef<(() => void) | null>(null);
  const strokeFinalizeRef = useRef<{
    finalized: boolean;
    trigger: StrokeFinalizeTrigger | null;
  }>({
    finalized: false,
    trigger: null,
  });
  const strokeCancelledRef = useRef(false);
  const previewVisibleRef = useRef(false);
  const strokeDualBrushLockRef = useRef<StrokeDualBrushLockState>({
    locked: false,
    enabled: false,
    dualBrush: null,
  });
  const strokeFinalizeDebugSnapshotRef = useRef<StrokeFinalizeDebugSnapshot | null>(null);
  const dualBrushTextureIdRef = useRef<string | null>(null);
  const prevDabPosRef = useRef<{ x: number; y: number } | null>(null);
  const prevSecondaryDabPosRef = useRef<{ x: number; y: number } | null>(null);
  const initialDirectionRef = useRef<number | null>(null);
  const lastDabPosRef = useRef<{ x: number; y: number } | null>(null);
  const lastDabSampleRef = useRef<{ x: number; y: number; pressure: number } | null>(null);
  const strokeOpacityRef = useRef<number>(1.0);
  const strokeCompositeModeRef = useRef<StrokeCompositeMode>('paint');
  const strokeCompositeModeLockedRef = useRef(false);
  const strokeColorJitterSampleRef = useRef<ColorJitterSample | null>(null);
  const lastConfigRef = useRef<BrushRenderConfig | null>(null);
  const lastPointerDynamicsRef = useRef<{ tiltX: number; tiltY: number; rotation: number }>({
    tiltX: 0,
    tiltY: 0,
    rotation: 0,
  });
  const lastSpacingPxRef = useRef(1);
  const strokeDabCountRef = useRef(0);
  const strokeDistanceRef = useRef(0);
  const strokeStartTimestampMsRef = useRef<number | null>(null);
  const strokeCurrentTimestampMsRef = useRef<number | null>(null);
  const nativeFallbackMinDabRecoveredPointIndexRef = useRef<number | null>(null);
  const lowPressureDabClassificationCountersRef = useRef<LowPressureDabClassificationCounters>(
    createLowPressureDabClassificationCounters()
  );
  const normalizedTimeRef = useRef<{
    lastTimestampMs: number | null;
    lastRawHostUs: number | null;
    lastRawDeviceUs: number | null;
    hostUs: number;
    deviceUs: number;
  }>({
    lastTimestampMs: null,
    lastRawHostUs: null,
    lastRawDeviceUs: null,
    hostUs: 0,
    deviceUs: 0,
  });
  useEffect(() => {
    return initializeBrushRendererGpu({
      width,
      height,
      gpuBufferRef,
      setGpuAvailable,
      benchmarkProfiler,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Intentionally run once; resize handled in separate effect
  }, []);
  useEffect(() => {
    if (gpuAvailable && gpuBufferRef.current) {
      gpuBufferRef.current.resize(width, height);
    }
  }, [width, height, gpuAvailable]);
  useEffect(() => {
    if (!gpuAvailable || !gpuBufferRef.current) {
      return;
    }
    if (!dualBrush?.texture) {
      dualBrushTextureIdRef.current = null;
      return;
    }
    const textureId = dualBrush.texture.id;
    if (dualBrushTextureIdRef.current === textureId) {
      return;
    }
    dualBrushTextureIdRef.current = textureId;
    gpuBufferRef.current.prewarmDualBrushTexture(dualBrush.texture);
  }, [gpuAvailable, dualBrush?.texture]);
  const backend: RenderBackend =
    gpuAvailable && gpuBufferRef.current && renderMode === 'gpu' && !forceCpu ? 'gpu' : 'canvas2d';
  const ensureCPUBuffer = useCallback(() => {
    if (!cpuBufferRef.current) {
      cpuBufferRef.current = new StrokeAccumulator(width, height);
    } else {
      const dims = cpuBufferRef.current.getDimensions();
      if (dims.width !== width || dims.height !== height) {
        cpuBufferRef.current.resize(width, height);
      }
    }
    return cpuBufferRef.current;
  }, [width, height]);
  const beginStroke = useCallback(
    async (hardness: number = 100, wetEdge: number = 0): Promise<void> => {
      if (finishingPromiseRef.current) {
        await finishingPromiseRef.current;
      }
      strokeCancelledRef.current = false;
      primaryPipelineRef.current.reset();
      secondaryPipelineRef.current.reset();
      strokeDualBrushLockRef.current = {
        locked: false,
        enabled: false,
        dualBrush: null,
      };
      strokeFinalizeDebugSnapshotRef.current = null;
      prevDabPosRef.current = null;
      prevSecondaryDabPosRef.current = null;
      initialDirectionRef.current = null;
      lastDabPosRef.current = null;
      lastDabSampleRef.current = null;
      strokeOpacityRef.current = 1.0;
      strokeCompositeModeRef.current = 'paint';
      strokeCompositeModeLockedRef.current = false;
      strokeColorJitterSampleRef.current = null;
      lastConfigRef.current = null;
      lastPointerDynamicsRef.current = { tiltX: 0, tiltY: 0, rotation: 0 };
      lastSpacingPxRef.current = 1;
      strokeDabCountRef.current = 0;
      strokeDistanceRef.current = 0;
      strokeStartTimestampMsRef.current = null;
      strokeCurrentTimestampMsRef.current = null;
      nativeFallbackMinDabRecoveredPointIndexRef.current = null;
      lowPressureDabClassificationCountersRef.current =
        createLowPressureDabClassificationCounters();
      normalizedTimeRef.current = {
        lastTimestampMs: null,
        lastRawHostUs: null,
        lastRawDeviceUs: null,
        hostUs: 0,
        deviceUs: 0,
      };
      strokeFinalizeRef.current = {
        finalized: false,
        trigger: null,
      };
      previewVisibleRef.current = true;
      if (backend === 'gpu' && gpuBufferRef.current) {
        gpuBufferRef.current.beginStroke();
      } else {
        const buffer = ensureCPUBuffer();
        buffer.beginStroke(hardness / 100, wetEdge);
      }
    },
    [backend, ensureCPUBuffer]
  );
  const stampDabToBackend = useCallback(
    (dabParams: DabParams): void => {
      if (backend === 'gpu' && gpuBufferRef.current) {
        gpuBufferRef.current.stampDab(dabParams);
      } else if (cpuBufferRef.current) {
        const cpuBuffer = cpuBufferRef.current;
        if (cpuBuffer.isUsingRustPath()) {
          void cpuBuffer.stampDabRust(dabParams);
        } else {
          cpuBuffer.stampDab(dabParams);
        }
      }
    },
    [backend]
  );
  const renderFanBrush = useFanBrushRenderer({
    backend,
    gpuBufferRef,
    strokeOpacityRef,
    strokeCompositeModeRef,
    lastDabPosRef,
    lastDabSampleRef,
  });
  const prewarmFanBrushTexture = useCallback(async (texture: FanBrushTextureDefinition): Promise<void> => {
    if (backend !== 'gpu' || !gpuBufferRef.current) throw new Error('Fan brush prototype requires WebGPU');
    await gpuBufferRef.current.prewarmFanBrushTexture(texture);
  }, [backend]);
  const stampDabWithTiling = useCallback(
    (dabParams: DabParams, config: BrushRenderConfig): void => {
      if (config.surfaceMode === 'skysphere3d') {
        stampDabToBackend(dabParams);
        return;
      }
      const targets = computeTilingReplicaPositions({
        x: dabParams.x,
        y: dabParams.y,
        radius: resolveTilingRadius(dabParams.size),
        width,
        height,
        enabled: config.tilingEnabled === true || config.canvasWrapMode === 'panoramaX',
        wrapMode: config.canvasWrapMode,
      });
      for (const target of targets) {
        stampDabToBackend({
          ...dabParams,
          x: target.x,
          y: target.y,
        });
      }
    },
    [height, stampDabToBackend, width]
  );
  const stampSecondaryDabs = useCallback(
    (
      dabs: Array<{ x: number; y: number }>,
      secondarySize: number,
      dualBrushSettings: DualBrushSettings,
      config: BrushRenderConfig,
      random: RandomFn
    ): void => {
      for (const secDab of dabs) {
        let secondaryDirection = 0;
        if (prevSecondaryDabPosRef.current) {
          secondaryDirection = calculateDirection(
            prevSecondaryDabPosRef.current.x,
            prevSecondaryDabPosRef.current.y,
            secDab.x,
            secDab.y
          );
        }
        prevSecondaryDabPosRef.current = { x: secDab.x, y: secDab.y };
        const targets =
          config.surfaceMode === 'skysphere3d'
            ? [{ x: secDab.x, y: secDab.y }]
            : computeTilingReplicaPositions({
                x: secDab.x,
                y: secDab.y,
                radius: resolveTilingRadius(secondarySize),
                width,
                height,
                enabled: config.tilingEnabled === true || config.canvasWrapMode === 'panoramaX',
                wrapMode: config.canvasWrapMode,
              });
        const secondaryDirectionRad = (secondaryDirection * Math.PI) / 180;
        for (const target of targets) {
          if (backend === 'gpu' && gpuBufferRef.current) {
            const projectionContext = resolveSkysphereProjectionContext(config, width, height);
            gpuBufferRef.current.stampSecondaryDab({
              x: target.x,
              y: target.y,
              size: secondarySize,
              dualBrush: dualBrushSettings,
              strokeAngle: secondaryDirectionRad,
              random,
              surfaceMode: projectionContext ? 'skysphere3d' : 'plane',
              skysphereProjection: projectionContext,
            });
          } else {
            const cpuBuffer = ensureCPUBuffer();
            cpuBuffer.stampSecondaryDab(
              target.x,
              target.y,
              secondarySize,
              {
                ...dualBrushSettings,
                brushTexture: dualBrushSettings.texture,
              },
              secondaryDirectionRad,
              random
            );
          }
        }
      }
    },
    [backend, ensureCPUBuffer, height, width]
  );
  const resolveStrokeLockedConfig = useCallback((config: BrushRenderConfig): BrushRenderConfig => {
    const dualBrushLock = strokeDualBrushLockRef.current;
    if (!dualBrushLock.locked) {
      const initialDualBrush =
        config.dualBrushEnabled && config.dualBrush
          ? cloneDualBrushSettings(config.dualBrush)
          : null;
      dualBrushLock.locked = true;
      dualBrushLock.enabled = Boolean(initialDualBrush);
      dualBrushLock.dualBrush = initialDualBrush;
    }
    if (dualBrushLock.enabled && dualBrushLock.dualBrush) {
      return { ...config, dualBrushEnabled: true, dualBrush: dualBrushLock.dualBrush };
    }
    return { ...config, dualBrushEnabled: false, dualBrush: undefined };
  }, []);
  const renderPrimaryDabs = useCallback(
    (
      dabs: RenderPipelineDab[],
      config: BrushRenderConfig,
      dynamics: { tiltX: number; tiltY: number; rotation: number },
      random: RandomFn
    ): void => {
      if (dabs.length === 0) {
        return;
      }
      const projectionContext = resolveSkysphereProjectionContext(config, width, height);
      const effectiveDynamics = resolveEffectiveDynamicsConfig(config);
      const effectiveShapeDynamics = effectiveDynamics.shapeDynamics;
      const effectiveTransfer = effectiveDynamics.transfer;
      const tiltX = dynamics.tiltX;
      const tiltY = dynamics.tiltY;
      const rotation = dynamics.rotation;
      const useShapeDynamics =
        effectiveShapeDynamics !== null && isShapeDynamicsActive(effectiveShapeDynamics);
      const delayFirstDabForInitialDirection =
        useShapeDynamics && effectiveShapeDynamics?.angleControl === 'initial';
      const useScatter = config.scatterEnabled && config.scatter && isScatterActive(config.scatter);
      const useColorDynamics =
        config.colorDynamicsEnabled &&
        config.colorDynamics &&
        isColorDynamicsActive(config.colorDynamics);
      const colorDynamicsApplyPerTip = config.colorDynamics?.applyPerTip !== false;
      let strokeColorJitterSample: ColorJitterSample | undefined;
      if (useColorDynamics && !colorDynamicsApplyPerTip) {
        if (!strokeColorJitterSampleRef.current) {
          strokeColorJitterSampleRef.current = createColorJitterSample(random);
        }
        strokeColorJitterSample = strokeColorJitterSampleRef.current;
      }
      const selectionState = useSelectionStore.getState();
      const hasSelection = selectionState.hasSelection;
      // Selection clipping is pixel-accurate only when the bitmap mask is ready.
      // During async mask build, center-point checks can leak soft dab edges outside selection.
      // Block stroke emission briefly to avoid writing out-of-selection pixels.
      if (hasSelection && selectionState.selectionMaskPending) {
        return;
      }
      const skipCpuSelectionCheck = backend === 'gpu' && config.selectionHandledByGpu === true;
      for (const dab of dabs) {
        if (
          !skipCpuSelectionCheck &&
          hasSelection &&
          !selectionState.isPointInSelection(dab.x, dab.y)
        ) {
          continue;
        }
        lastDabPosRef.current = { x: dab.x, y: dab.y };
        strokeDabCountRef.current += 1;
        const isLowPressureStarterDab =
          config.pressureInputGuaranteesDab !== true &&
          strokeDabCountRef.current === 1 &&
          isLowPressureNormalizedPressure(dab.pressure);
        const dabTimestampMs =
          typeof dab.timestampMs === 'number' && Number.isFinite(dab.timestampMs)
            ? dab.timestampMs
            : null;
        if (dabTimestampMs !== null) {
          if (strokeStartTimestampMsRef.current === null) {
            strokeStartTimestampMsRef.current = dabTimestampMs;
          }
          strokeCurrentTimestampMsRef.current = dabTimestampMs;
        }
        const basePressure = mapStamperPressureToBrush(config, dab.pressure);
        const sensorInfo: PaintInfo = {
          x_px: dab.x,
          y_px: dab.y,
          pressure_01: basePressure,
          drawing_speed_01:
            typeof dab.normalizedSpeed === 'number' && Number.isFinite(dab.normalizedSpeed)
              ? Math.max(0, Math.min(1, dab.normalizedSpeed))
              : 0,
          time_us:
            typeof dab.timeUs === 'number' && Number.isFinite(dab.timeUs)
              ? Math.max(0, Math.round(dab.timeUs))
              : Math.max(0, Math.round((dab.timestampMs ?? 0) * 1000)),
        };
        const pressureSensor = evaluateDynamicSensor(sensorInfo, LINEAR_PRESSURE_SENSOR_CONFIG);
        const dabPressure = combineCurveOption({
          constant: 1,
          values: [pressureSensor],
          mode: 'multiply',
          min: 0,
          max: 1,
        });
        lastDabSampleRef.current = { x: dab.x, y: dab.y, pressure: dabPressure };
        let dabSize = config.size;
        let dabRoundness = config.roundness / 100;
        let dabAngle = config.angle;
        let dabFlipX = false;
        let dabFlipY = false;
        let direction = 0;
        if (prevDabPosRef.current) {
          strokeDistanceRef.current += Math.hypot(
            dab.x - prevDabPosRef.current.x,
            dab.y - prevDabPosRef.current.y
          );
          direction = calculateDirection(
            prevDabPosRef.current.x,
            prevDabPosRef.current.y,
            dab.x,
            dab.y
          );
          if (initialDirectionRef.current === null) {
            initialDirectionRef.current = direction;
          }
        }
        if (
          delayFirstDabForInitialDirection &&
          initialDirectionRef.current === null &&
          prevDabPosRef.current === null
        ) {
          prevDabPosRef.current = { x: dab.x, y: dab.y };
          continue;
        }
        const dynamicsInput: DynamicsInput = {
          pressure: dabPressure,
          tiltX,
          tiltY,
          rotation,
          direction,
          initialDirection: initialDirectionRef.current ?? direction,
          ...resolveStrokeProgress({
            distancePx: strokeDistanceRef.current,
            dabCount: strokeDabCountRef.current,
            startTimestampMs: strokeStartTimestampMsRef.current,
            currentTimestampMs: strokeCurrentTimestampMsRef.current,
          }),
        };
        const { flow: dabFlow, dabOpacity } = resolveDabFlowAndOpacity(
          config,
          dynamicsInput,
          effectiveTransfer,
          strokeOpacityRef.current
        );
        if (useShapeDynamics && effectiveShapeDynamics) {
          const shape = computeDabShape(
            dabSize,
            config.angle,
            config.roundness,
            effectiveShapeDynamics,
            dynamicsInput,
            random
          );
          dabSize = shape.size;
          dabAngle = shape.angle;
          dabRoundness = shape.roundness;
          dabFlipX = shape.flipX;
          dabFlipY = shape.flipY;
        }
        prevDabPosRef.current = { x: dab.x, y: dab.y };
        let dabColor = config.color;
        if (useColorDynamics && config.colorDynamics) {
          const colorResult = computeDabColor(
            config.color,
            config.backgroundColor,
            config.colorDynamics,
            dynamicsInput,
            random,
            strokeColorJitterSample
          );
          dabColor = colorResult.color;
        }
        const scatteredPositions = useScatter
          ? applyScatter(
              {
                x: dab.x,
                y: dab.y,
                strokeAngle: (direction * Math.PI) / 180,
                diameter: dabSize,
                dynamics: dynamicsInput,
              },
              config.scatter!,
              random
            )
          : [{ x: dab.x, y: dab.y }];
        for (const pos of scatteredPositions) {
          const effectiveTextureSettings =
            config.textureEnabled && config.textureSettings
              ? (() => {
                  const settings = config.textureSettings!;
                  const dynamicDepth = computeTextureDepth(settings.depth, settings, dynamicsInput);
                  if (Math.abs(dynamicDepth - settings.depth) <= 1e-6) {
                    return settings;
                  }
                  return {
                    ...settings,
                    depth: dynamicDepth,
                  };
                })()
              : undefined;
          const renderDab = resolveRenderableDabSizeAndOpacity(dabSize, dabOpacity);
          const renderableDabOpacity = applyLowPressureStarterVisibility(
            renderDab.dabOpacity,
            dab.forceLowPressureVisibility === true || isLowPressureStarterDab
          );
          const dabParams: DabParams = {
            x: pos.x,
            y: pos.y,
            size: renderDab.size,
            flow: dabFlow,
            hardness: config.hardness / 100,
            maskType: config.maskType,
            color: dabColor,
            dabOpacity: renderableDabOpacity,
            roundness: dabRoundness,
            angle: dabAngle,
            texture: config.texture ?? undefined,
            flipX: dabFlipX,
            flipY: dabFlipY,
            wetEdge: config.wetEdgeEnabled ? config.wetEdge : 0,
            textureSettings: effectiveTextureSettings,
            noiseEnabled: config.noiseEnabled,
            noiseSize: config.noiseSize ?? 100,
            noiseSizeJitter: config.noiseSizeJitter ?? 0,
            noiseDensityJitter: config.noiseDensityJitter ?? 0,
            dualBrush:
              config.dualBrushEnabled && config.dualBrush
                ? {
                    ...config.dualBrush,
                    enabled: config.dualBrushEnabled,
                    brushTexture: config.dualBrush.texture,
                  }
                : undefined,
            baseSize: config.size,
            spacing: config.spacing,
            surfaceMode: projectionContext ? 'skysphere3d' : 'plane',
            skysphereProjection: projectionContext,
          };
          stampDabWithTiling(dabParams, config);
        }
      }
    },
    [
      backend,
      height,
      mapStamperPressureToBrush,
      resolveDabFlowAndOpacity,
      stampDabWithTiling,
      width,
    ]
  );
  const finalizeStrokeOnce = useCallback(
    (trigger: StrokeFinalizeTrigger): void => {
      finalizeStrokeOnceHelper({
        trigger,
        strokeFinalizeRef,
        strokeCancelledRef,
        lastConfigRef,
        lastPointerDynamicsRef,
        strokeDualBrushLockRef,
        primaryPipelineRef,
        secondaryPipelineRef,
        strokeFinalizeDebugSnapshotRef,
        stampSecondaryDabs,
        renderPrimaryDabs,
      });
    },
    [renderPrimaryDabs, stampSecondaryDabs]
  );
  const processPoint = useCallback(
    (
      x: number,
      y: number,
      pressure: number,
      config: BrushRenderConfig,
      pointIndex?: number,
      dynamics?: BrushPointDynamics,
      inputMeta?: BrushPointInputMeta
    ): void => {
      processBrushPoint({
        x,
        y,
        pressure,
        config,
        pointIndex,
        dynamics,
        inputMeta,
        backend,
        benchmarkProfiler,
        gpuBufferRef,
        primaryPipelineRef,
        secondaryPipelineRef,
        strokeCancelledRef,
        strokeCompositeModeLockedRef,
        strokeCompositeModeRef,
        strokeOpacityRef,
        lastConfigRef,
        lastPointerDynamicsRef,
        lastSpacingPxRef,
        strokeDabCountRef,
        strokeDistanceRef,
        strokeStartTimestampMsRef,
        strokeCurrentTimestampMsRef,
        nativeFallbackMinDabRecoveredPointIndexRef,
        lowPressureDabClassificationCountersRef,
        normalizedTimeRef,
        lastDabPosRef,
        resolveStrokeLockedConfig,
        mapStamperPressureToBrush,
        renderPrimaryDabs,
        stampSecondaryDabs,
      });
    },
    [
      backend,
      benchmarkProfiler,
      mapStamperPressureToBrush,
      renderPrimaryDabs,
      resolveStrokeLockedConfig,
      stampSecondaryDabs,
    ]
  );
  /**
   * End stroke and composite to layer
   * Returns a Promise that resolves when compositing is complete
   *
   * For GPU backend, uses atomic transaction pattern:
   * 1. Async: prepareEndStroke() - flush dabs, wait for GPU/preview ready
   * 2. Sync: compositeToLayer() + clear() - in same JS task to prevent flicker
   *
   * Optimization 7: Uses finishing lock to prevent tailgating race condition
   */
  const endStroke = useCallback(
    async (layerCtx: CanvasRenderingContext2D): Promise<void> => {
      if (strokeCancelledRef.current) {
        finalizeStrokeOnce('end-stroke');
        previewVisibleRef.current = false;
        return;
      }
      finalizeStrokeOnce('end-stroke');
      if (backend === 'gpu' && gpuBufferRef.current) {
        const gpuBuffer = gpuBufferRef.current;
        // Optimization 7: Create finishing lock promise
        // This prevents new stroke from starting (and calling clear()) during our async work
        finishingPromiseRef.current = (async () => {
          try {
            // 1. Async: wait for GPU and preview to be ready
            await gpuBuffer.prepareEndStroke();
            // 2. Sync atomic transaction: composite + clear in same JS task
            // This prevents browser paint between composite and clear (no flicker)
            gpuBuffer.compositeToLayer(
              layerCtx,
              strokeOpacityRef.current,
              strokeCompositeModeRef.current
            );
            gpuBuffer.clear();
          } finally {
            finishingPromiseRef.current = null;
          }
        })();
        await finishingPromiseRef.current;
      } else if (cpuBufferRef.current) {
        cpuBufferRef.current.endStroke(
          layerCtx,
          strokeOpacityRef.current,
          strokeCompositeModeRef.current
        );
      }
      previewVisibleRef.current = false;
    },
    [backend, finalizeStrokeOnce]
  );
  const finishPreviewStroke = useCallback(async (): Promise<void> => {
    if (strokeCancelledRef.current) {
      finalizeStrokeOnce('finish-preview');
      previewVisibleRef.current = false;
      return;
    }

    finalizeStrokeOnce('finish-preview');
    if (backend === 'gpu' && gpuBufferRef.current) {
      const gpuBuffer = gpuBufferRef.current;
      finishingPromiseRef.current = (async () => {
        try {
          await gpuBuffer.finishPreviewStroke();
        } finally {
          finishingPromiseRef.current = null;
        }
      })();
      await finishingPromiseRef.current;
    } else {
      cpuBufferRef.current?.finishPreviewStroke();
    }

    previewVisibleRef.current = true;
  }, [backend, finalizeStrokeOnce]);
  const getPreviewCanvas = useCallback(() => {
    if (backend === 'gpu' && gpuBufferRef.current) {
      return gpuBufferRef.current.getCanvas();
    }
    return cpuBufferRef.current?.getCanvas() ?? null;
  }, [backend]);
  const getPreviewOpacity = useCallback(() => strokeOpacityRef.current, []);
  const getPreviewCompositeMode = useCallback(() => strokeCompositeModeRef.current, []);
  const isStrokeActive = useCallback(() => {
    if (backend === 'gpu' && gpuBufferRef.current) {
      return gpuBufferRef.current.isActive();
    }
    return cpuBufferRef.current?.isActive() ?? false;
  }, [backend]);
  const hasPreviewStroke = useCallback(() => previewVisibleRef.current, []);
  const getLastDabPosition = useCallback(() => lastDabPosRef.current, []);
  const getLastDabSample = useCallback(() => lastDabSampleRef.current, []);
  const getDebugRects = useCallback(() => {
    if (backend === 'gpu' && gpuBufferRef.current) {
      return gpuBufferRef.current.getDebugRects();
    }
    return null;
  }, [backend]);
  const setGpuPreviewReadbackEnabled = useCallback((enabled: boolean) => {
    gpuBufferRef.current?.setPreviewReadbackEnabled(enabled);
  }, []);
  const getScratchHandle = useCallback((): GpuScratchHandle | null => {
    if (backend === 'gpu' && gpuBufferRef.current) {
      const texture = gpuBufferRef.current.getScratchTexture();
      if (!texture) return null;
      return {
        texture,
        renderScale: gpuBufferRef.current.getRenderScale(),
      };
    }
    return null;
  }, [backend]);
  const releaseGpuCommitLock = useCallback(() => {
    if (!gpuCommitLockActiveRef.current) return;
    gpuCommitLockActiveRef.current = false;
    const resolve = gpuCommitLockResolveRef.current;
    gpuCommitLockResolveRef.current = null;
    resolve?.();
    finishingPromiseRef.current = null;
  }, []);
  const prepareStrokeEndGpu = useCallback(async (): Promise<GpuStrokePrepareResult> => {
    const gpuBuffer = gpuBufferRef.current;
    if (backend === 'gpu' && gpuBuffer) {
      finalizeStrokeOnce('prepare-gpu');
      // Align GPU commit path with legacy endStroke lock to prevent tailgating.
      if (!gpuCommitLockActiveRef.current && !finishingPromiseRef.current) {
        gpuCommitLockActiveRef.current = true;
        finishingPromiseRef.current = new Promise<void>((resolve) => {
          gpuCommitLockResolveRef.current = resolve;
        });
      }
      try {
        await gpuBuffer.prepareEndStroke();
        const texture = gpuBuffer.getScratchTexture();
        return {
          dirtyRect: gpuBuffer.getDirtyRect(),
          strokeOpacity: strokeOpacityRef.current,
          compositeMode: strokeCompositeModeRef.current,
          scratch: texture
            ? {
                texture,
                renderScale: gpuBuffer.getRenderScale(),
              }
            : null,
        };
      } catch (error) {
        releaseGpuCommitLock();
        throw error;
      }
    }
    return {
      dirtyRect: null,
      strokeOpacity: strokeOpacityRef.current,
      compositeMode: strokeCompositeModeRef.current,
      scratch: null,
    };
  }, [backend, finalizeStrokeOnce, releaseGpuCommitLock]);
  const clearScratchGpu = useCallback(() => {
    try {
      if (backend === 'gpu' && gpuBufferRef.current) {
        gpuBufferRef.current.clear();
      }
    } finally {
      previewVisibleRef.current = false;
      releaseGpuCommitLock();
    }
  }, [backend, releaseGpuCommitLock]);
  const abortStroke = useCallback(() => {
    strokeCancelledRef.current = true;
    strokeFinalizeRef.current = {
      finalized: true,
      trigger: null,
    };
    lastConfigRef.current = null;
    prevDabPosRef.current = null;
    prevSecondaryDabPosRef.current = null;
    initialDirectionRef.current = null;
    lastDabPosRef.current = null;
    lastDabSampleRef.current = null;
    strokeDualBrushLockRef.current = {
      locked: false,
      enabled: false,
      dualBrush: null,
    };
    previewVisibleRef.current = false;
    primaryPipelineRef.current.reset();
    secondaryPipelineRef.current.reset();
    if (backend === 'gpu' && gpuBufferRef.current) {
      gpuBufferRef.current.abortStroke();
    } else {
      cpuBufferRef.current?.clear();
    }
    releaseGpuCommitLock();
  }, [backend, releaseGpuCommitLock]);
  // Backward-compatible aliases during API transition.
  const getGpuScratchTexture = useCallback(() => {
    return getScratchHandle()?.texture ?? null;
  }, [getScratchHandle]);
  const prepareEndStrokeGpu = useCallback(async () => {
    await prepareStrokeEndGpu();
  }, [prepareStrokeEndGpu]);
  const clearGpuScratch = useCallback(() => {
    clearScratchGpu();
  }, [clearScratchGpu]);
  const getGpuDirtyRect = useCallback(() => {
    if (backend === 'gpu' && gpuBufferRef.current) {
      return gpuBufferRef.current.getDirtyRect();
    }
    return null;
  }, [backend]);
  const getGpuRenderScale = useCallback(() => {
    if (backend === 'gpu' && gpuBufferRef.current) {
      return gpuBufferRef.current.getRenderScale();
    }
    return 1.0;
  }, [backend]);
  const getGpuDiagnosticsSnapshot = useCallback(() => {
    return gpuBufferRef.current?.getDiagnosticSnapshot() ?? null;
  }, []);
  const resetGpuDiagnostics = useCallback(() => {
    const gpu = gpuBufferRef.current;
    if (!gpu) {
      return false;
    }
    gpu.resetDiagnostics();
    return true;
  }, []);
  const getStrokeFinalizeDebugSnapshot = useCallback((): StrokeFinalizeDebugSnapshot | null => {
    const snapshot = strokeFinalizeDebugSnapshotRef.current;
    if (!snapshot) return null;
    return { ...snapshot };
  }, []);
  /**
   * Flush pending dabs to GPU (called once per frame by RAF loop)
   * This ensures all dabs accumulated during the frame are rendered together
   */
  const flushPending = useCallback(() => {
    if (backend === 'gpu' && gpuBufferRef.current) {
      gpuBufferRef.current.flush();
      const fallbackReason = gpuBufferRef.current.consumeFallbackRequest();
      if (fallbackReason && !forceCpu) {
        setForceCpu(true);
        strokeCancelledRef.current = true;
        gpuBufferRef.current.abortStroke();
        reportGPUFallback(fallbackReason);
        pushToast('GPU dual brush compute unavailable. Falling back to CPU.', {
          variant: 'error',
        });
      }
    }
    // CPU path doesn't need explicit flush - it renders immediately
  }, [backend, forceCpu, pushToast]);
  return {
    beginStroke,
    renderFanBrush,
    prewarmFanBrushTexture,
    processPoint,
    endStroke,
    finishPreviewStroke,
    abortStroke,
    getPreviewCanvas,
    getPreviewOpacity,
    getPreviewCompositeMode,
    isStrokeActive,
    hasPreviewStroke,
    getLastDabPosition,
    getLastDabSample,
    getDebugRects,
    flushPending,
    backend,
    gpuAvailable,
    setGpuPreviewReadbackEnabled,
    getScratchHandle,
    prepareStrokeEndGpu,
    clearScratchGpu,
    getGpuScratchTexture,
    prepareEndStrokeGpu,
    clearGpuScratch,
    getGpuDirtyRect,
    getGpuRenderScale,
    getGpuDiagnosticsSnapshot,
    resetGpuDiagnostics,
    getStrokeFinalizeDebugSnapshot,
  };
}
