interface TeardownSessionWithFinishParams {
  stage: string;
  pointerId?: number;
  teardownUnifiedIngressStroke: (stage: string) => void;
  endPointerSession: (pointerId?: number) => void;
  requestFinishCurrentStroke: () => Promise<void>;
}

export function teardownSessionWithFinish({
  stage,
  pointerId,
  teardownUnifiedIngressStroke,
  endPointerSession,
  requestFinishCurrentStroke,
}: TeardownSessionWithFinishParams): void {
  teardownUnifiedIngressStroke(stage);
  endPointerSession(pointerId);
  void requestFinishCurrentStroke();
}
