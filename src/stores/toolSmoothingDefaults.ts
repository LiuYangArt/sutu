import { detectPlatformKind } from '@/utils/platform';
import { getRuntimeKind, type RuntimeKind } from '@/platform/runtime';
import type { PlatformKind } from '@/utils/platform';
import type { ToolSmoothingMode } from '@/engine/kritaParityInput/toolSmoothing/types';

export function normalizeToolSmoothingMode(value: unknown): ToolSmoothingMode | null {
  return value === 'basic' || value === 'none' ? value : null;
}

export function resolveDefaultToolSmoothingMode(
  platform: PlatformKind,
  runtime: RuntimeKind
): ToolSmoothingMode {
  return runtime === 'web' && platform === 'macos' ? 'basic' : 'none';
}

export function getDefaultToolSmoothingMode(): ToolSmoothingMode {
  return resolveDefaultToolSmoothingMode(detectPlatformKind(), getRuntimeKind());
}
