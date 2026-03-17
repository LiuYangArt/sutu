import { appDotStorageKey } from '@/constants/appMeta';
import { BaseDirectory, exists, mkdir, readTextFile, writeTextFile } from '@/platform/adapter';
import type {
  FixedCaptureSource,
  FixedStrokeCaptureLoadResult,
  FixedStrokeCaptureSaveResult,
} from '@/test/strokeCaptureFixedFile';
import type { StrokeCaptureData } from '@/test/StrokeCapture';
import {
  createSplineLabArtifact,
  isSplineLabArtifact,
  type SplineLabArtifact,
  type SplineLabLoadResult,
  type SplineLabSaveResult,
} from './splineStroke/splineLabArtifact';

const DEBUG_CAPTURE_DIR = 'debug-data';
const DEBUG_CAPTURE_FILE_NAME = 'debug-stroke-capture.json';
const DEBUG_CAPTURE_RELATIVE_PATH = `${DEBUG_CAPTURE_DIR}/${DEBUG_CAPTURE_FILE_NAME}`;
const DEBUG_CAPTURE_LOCAL_KEY = appDotStorageKey('debug-data.debug-stroke-capture');
const SPLINE_LAB_DIR = `${DEBUG_CAPTURE_DIR}/spline-lab`;
const SPLINE_LAB_LATEST_FILE_NAME = 'latest.json';
const SPLINE_LAB_LATEST_RELATIVE_PATH = `${SPLINE_LAB_DIR}/${SPLINE_LAB_LATEST_FILE_NAME}`;
const SPLINE_LAB_LOCAL_KEY = appDotStorageKey('debug-data.spline-lab.latest');

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function parseSplineLabArtifactInput(
  artifact: SplineLabArtifact | string | undefined
): SplineLabArtifact | null {
  if (!artifact) return null;
  if (typeof artifact === 'string') {
    try {
      const parsed = JSON.parse(artifact) as unknown;
      return isSplineLabArtifact(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return isSplineLabArtifact(artifact) ? artifact : null;
}

export function parseStrokeCaptureInput(
  capture: StrokeCaptureData | string | undefined,
  fallback: StrokeCaptureData | null
): StrokeCaptureData | null {
  if (!capture) return fallback;
  if (typeof capture === 'string') {
    try {
      const parsed = JSON.parse(capture) as unknown;
      if (
        isRecord(parsed) &&
        parsed.version === 1 &&
        Array.isArray(parsed.samples) &&
        isRecord(parsed.metadata)
      ) {
        return parsed as unknown as StrokeCaptureData;
      }
    } catch {
      return null;
    }
    return null;
  }
  return capture;
}

function resolveFixedCapturePaths(): {
  fileName: string;
  appConfigPath: string;
  localStoragePath: string;
} {
  return {
    fileName: DEBUG_CAPTURE_FILE_NAME,
    appConfigPath: `AppConfig/${DEBUG_CAPTURE_RELATIVE_PATH}`,
    localStoragePath: `localStorage:${DEBUG_CAPTURE_LOCAL_KEY}`,
  };
}

function resolveSplineLabPaths(): {
  fileName: string;
  latestPath: string;
  localStoragePath: string;
} {
  return {
    fileName: SPLINE_LAB_LATEST_FILE_NAME,
    latestPath: `AppConfig/${SPLINE_LAB_LATEST_RELATIVE_PATH}`,
    localStoragePath: `localStorage:${SPLINE_LAB_LOCAL_KEY}`,
  };
}

export async function saveFixedStrokeCapture({
  capture,
  fallbackCapture,
  tauriRuntime,
}: {
  capture?: StrokeCaptureData | string;
  fallbackCapture: StrokeCaptureData | null;
  tauriRuntime: boolean;
}): Promise<FixedStrokeCaptureSaveResult> {
  const resolvedCapture = parseStrokeCaptureInput(capture, fallbackCapture);
  const paths = resolveFixedCapturePaths();
  const fallbackSource: FixedCaptureSource = tauriRuntime ? 'appconfig' : 'localstorage';
  const fallbackPath = tauriRuntime ? paths.appConfigPath : paths.localStoragePath;

  if (!resolvedCapture) {
    return {
      ok: false,
      path: fallbackPath,
      name: paths.fileName,
      source: fallbackSource,
      error: 'invalid capture input',
    };
  }

  const serialized = JSON.stringify(resolvedCapture, null, 2);

  if (tauriRuntime) {
    try {
      await mkdir(DEBUG_CAPTURE_DIR, { baseDir: BaseDirectory.AppConfig, recursive: true });
      await writeTextFile(DEBUG_CAPTURE_RELATIVE_PATH, serialized, {
        baseDir: BaseDirectory.AppConfig,
      });
      return {
        ok: true,
        path: paths.appConfigPath,
        name: paths.fileName,
        source: 'appconfig',
      };
    } catch (error) {
      return {
        ok: false,
        path: paths.appConfigPath,
        name: paths.fileName,
        source: 'appconfig',
        error: String(error),
      };
    }
  }

  try {
    window.localStorage.setItem(DEBUG_CAPTURE_LOCAL_KEY, serialized);
    return {
      ok: true,
      path: paths.localStoragePath,
      name: paths.fileName,
      source: 'localstorage',
    };
  } catch (error) {
    return {
      ok: false,
      path: paths.localStoragePath,
      name: paths.fileName,
      source: 'localstorage',
      error: String(error),
    };
  }
}

export async function loadFixedStrokeCapture(
  tauriRuntime: boolean
): Promise<FixedStrokeCaptureLoadResult | null> {
  const paths = resolveFixedCapturePaths();
  if (tauriRuntime) {
    try {
      const hasFile = await exists(DEBUG_CAPTURE_RELATIVE_PATH, {
        baseDir: BaseDirectory.AppConfig,
      });
      if (!hasFile) {
        return null;
      }

      const serialized = await readTextFile(DEBUG_CAPTURE_RELATIVE_PATH, {
        baseDir: BaseDirectory.AppConfig,
      });
      const capture = parseStrokeCaptureInput(serialized, null);
      if (!capture) {
        return null;
      }

      return {
        capture,
        path: paths.appConfigPath,
        name: paths.fileName,
        source: 'appconfig',
      };
    } catch {
      return null;
    }
  }

  try {
    const serialized = window.localStorage.getItem(DEBUG_CAPTURE_LOCAL_KEY);
    if (!serialized) return null;
    const capture = parseStrokeCaptureInput(serialized, null);
    if (!capture) return null;
    return {
      capture,
      path: paths.localStoragePath,
      name: paths.fileName,
      source: 'localstorage',
    };
  } catch {
    return null;
  }
}

export async function saveSplineLabCase({
  capture,
  fallbackCapture,
  tauriRuntime,
}: {
  capture?: StrokeCaptureData | string;
  fallbackCapture: StrokeCaptureData | null;
  tauriRuntime: boolean;
}): Promise<SplineLabSaveResult> {
  const resolvedCapture = parseStrokeCaptureInput(capture, fallbackCapture);
  const paths = resolveSplineLabPaths();
  const fallbackSource = tauriRuntime ? 'appconfig' : 'localstorage';
  const fallbackPath = tauriRuntime ? paths.latestPath : paths.localStoragePath;

  if (!resolvedCapture) {
    return {
      ok: false,
      path: fallbackPath,
      latestPath: fallbackPath,
      name: paths.fileName,
      source: fallbackSource,
      error: 'invalid capture input',
    };
  }

  let artifact: SplineLabArtifact;
  try {
    artifact = createSplineLabArtifact(resolvedCapture);
  } catch (error) {
    return {
      ok: false,
      path: fallbackPath,
      latestPath: fallbackPath,
      name: paths.fileName,
      source: fallbackSource,
      error: String(error),
    };
  }

  const serialized = JSON.stringify(artifact, null, 2);
  const diagnostics = {
    selectedStrokeSampleCount: artifact.diagnostics.selectedStrokeSampleCount,
    anchorCount: artifact.diagnostics.anchorCount,
    resampledPointCount: artifact.diagnostics.resampledPointCount,
    maxFitErrorPx: artifact.diagnostics.maxFitErrorPx,
    meanFitErrorPx: artifact.diagnostics.meanFitErrorPx,
    collapsedHandleNonEndpointCount: artifact.diagnostics.collapsedHandleNonEndpointCount,
    maxDistancePx: artifact.diagnostics.maxDistancePx,
    rmsDistancePx: artifact.diagnostics.rmsDistancePx,
  };

  if (tauriRuntime) {
    try {
      await mkdir(SPLINE_LAB_DIR, { baseDir: BaseDirectory.AppConfig, recursive: true });
      await writeTextFile(SPLINE_LAB_LATEST_RELATIVE_PATH, serialized, {
        baseDir: BaseDirectory.AppConfig,
      });

      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const historyFileName = `case-${stamp}.json`;
      const historyRelativePath = `${SPLINE_LAB_DIR}/${historyFileName}`;
      let historyPath: string | undefined;
      try {
        await writeTextFile(historyRelativePath, serialized, {
          baseDir: BaseDirectory.AppConfig,
        });
        historyPath = `AppConfig/${historyRelativePath}`;
      } catch (error) {
        console.warn('[SplineLab] failed to write history artifact', error);
      }

      return {
        ok: true,
        path: paths.latestPath,
        latestPath: paths.latestPath,
        historyPath,
        name: paths.fileName,
        source: 'appconfig',
        diagnostics,
      };
    } catch (error) {
      return {
        ok: false,
        path: paths.latestPath,
        latestPath: paths.latestPath,
        name: paths.fileName,
        source: 'appconfig',
        error: String(error),
        diagnostics,
      };
    }
  }

  try {
    window.localStorage.setItem(SPLINE_LAB_LOCAL_KEY, serialized);
    return {
      ok: true,
      path: paths.localStoragePath,
      latestPath: paths.localStoragePath,
      name: paths.fileName,
      source: 'localstorage',
      diagnostics,
    };
  } catch (error) {
    return {
      ok: false,
      path: paths.localStoragePath,
      latestPath: paths.localStoragePath,
      name: paths.fileName,
      source: 'localstorage',
      error: String(error),
      diagnostics,
    };
  }
}

export async function loadSplineLabLatest(
  tauriRuntime: boolean
): Promise<SplineLabLoadResult | null> {
  const paths = resolveSplineLabPaths();
  if (tauriRuntime) {
    try {
      const hasFile = await exists(SPLINE_LAB_LATEST_RELATIVE_PATH, {
        baseDir: BaseDirectory.AppConfig,
      });
      if (!hasFile) {
        return null;
      }

      const serialized = await readTextFile(SPLINE_LAB_LATEST_RELATIVE_PATH, {
        baseDir: BaseDirectory.AppConfig,
      });
      const artifact = parseSplineLabArtifactInput(serialized);
      if (!artifact) {
        return null;
      }

      return {
        artifact,
        path: paths.latestPath,
        name: paths.fileName,
        source: 'appconfig',
      };
    } catch {
      return null;
    }
  }

  try {
    const serialized = window.localStorage.getItem(SPLINE_LAB_LOCAL_KEY);
    if (!serialized) return null;
    const artifact = parseSplineLabArtifactInput(serialized);
    if (!artifact) return null;
    return {
      artifact,
      path: paths.localStoragePath,
      name: paths.fileName,
      source: 'localstorage',
    };
  } catch {
    return null;
  }
}
