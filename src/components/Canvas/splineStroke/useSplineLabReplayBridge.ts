import { useEffect } from 'react';
import type { ToolType } from '@/stores/tool';
import { buildReplayBrushSnapshot } from './useLastStrokeSplineSessionHelpers';
import type { LastStrokeCapture } from './types';

interface ReplayLatestSplineResult {
  ok: boolean;
  path?: string;
  anchorCount?: number;
  selectedStrokeIndex?: number;
  error?: string;
}

interface UseSplineLabReplayBridgeParams {
  activeLayerId: string | null;
  currentTool: ToolType;
  isEditingActive: () => boolean;
  startSessionFromCapture: (capture: LastStrokeCapture) => Promise<boolean>;
}

export function useSplineLabReplayBridge({
  activeLayerId,
  currentTool,
  isEditingActive,
  startSessionFromCapture,
}: UseSplineLabReplayBridgeParams): void {
  useEffect(() => {
    window.__splineLabReplayLatestAsSession = async (): Promise<ReplayLatestSplineResult> => {
      try {
        const loadLatest = window.__splineLabLoadLatest;
        if (typeof loadLatest !== 'function') {
          return {
            ok: false,
            error: 'Spline Lab load API unavailable',
          };
        }
        if (!activeLayerId) {
          return {
            ok: false,
            error: 'No active layer selected',
          };
        }
        if (currentTool !== 'brush' && currentTool !== 'eraser') {
          return {
            ok: false,
            error: 'Current tool must be brush or eraser',
          };
        }
        if (isEditingActive()) {
          return {
            ok: false,
            error: 'A spline session is already active',
          };
        }

        const loaded = await loadLatest();
        if (!loaded?.artifact) {
          return {
            ok: false,
            error: 'Spline Lab latest artifact not found',
          };
        }
        const selectedStroke = loaded.artifact.selectedStroke;
        const selectedPoints = selectedStroke?.points ?? [];
        if (selectedPoints.length < 2) {
          return {
            ok: false,
            error: 'Selected stroke in latest artifact is invalid',
          };
        }

        const pointerId =
          typeof selectedStroke.pointerId === 'number' && Number.isInteger(selectedStroke.pointerId)
            ? selectedStroke.pointerId
            : 0;
        const brushSnapshot = buildReplayBrushSnapshot(currentTool, loaded.artifact.brushSnapshot);
        const started = await Promise.resolve(
          startSessionFromCapture({
            pointerId,
            layerId: activeLayerId,
            tool: currentTool,
            brushSnapshot,
            points: selectedPoints.map((point) => ({ ...point })),
          })
        );

        if (!started) {
          return {
            ok: false,
            error: 'Failed to start spline session from latest artifact',
          };
        }

        return {
          ok: true,
          path: loaded.path,
          anchorCount: loaded.artifact.fit.path.anchors.length,
          selectedStrokeIndex: loaded.artifact.selectedStroke.index,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    };

    return () => {
      delete window.__splineLabReplayLatestAsSession;
    };
  }, [activeLayerId, currentTool, isEditingActive, startSessionFromCapture]);
}
