import type { ResizeCanvasOptions } from '@/stores/document';
import type {
  CurvesSessionInfo,
  CurvesPreviewPayload,
  CurvesPreviewResult,
  CurvesCommitRequest,
  CurvesCommitResult,
} from '@/types/curves';

interface Surface {
  clear: () => void | Promise<boolean>;
  resize: (options: ResizeCanvasOptions) => void | Promise<boolean>;
}
interface Curves {
  begin: () => CurvesSessionInfo | null;
  preview: (id: string, payload: CurvesPreviewPayload) => CurvesPreviewResult;
  commit: (
    id: string,
    payload: CurvesPreviewPayload,
    request?: CurvesCommitRequest
  ) => Promise<CurvesCommitResult>;
  cancel: (id: string) => void;
}
function registry<T>() {
  let current: T | undefined;
  return {
    get: () => current,
    register(owner: T) {
      current = owner;
      return () => {
        if (current === owner) current = undefined;
      };
    },
  };
}
export const surfaceActions = registry<Surface>();
export const curvesActions = registry<Curves>();
export const pendingReadback = registry<(id: string) => boolean>();
