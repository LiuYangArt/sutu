interface TeardownSessionWithFinishParams {
  stage: string;
  pointerId?: number;
  teardownPayload?: Record<string, unknown>;
  teardownUnifiedIngressStroke: (stage: string, payload?: Record<string, unknown>) => void;
  endPointerSession: (pointerId?: number) => void;
  requestFinishCurrentStroke: () => Promise<void>;
}

export function teardownSessionWithFinish({
  stage,
  pointerId,
  teardownPayload,
  teardownUnifiedIngressStroke,
  endPointerSession,
  requestFinishCurrentStroke,
}: TeardownSessionWithFinishParams): void {
  teardownUnifiedIngressStroke(stage, teardownPayload);
  endPointerSession(pointerId);
  void requestFinishCurrentStroke();
}
