import type { SelectionPoint } from './selection';

export function createRectPath(start: SelectionPoint, end: SelectionPoint): SelectionPoint[] {
  const x1 = Math.min(start.x, end.x);
  const y1 = Math.min(start.y, end.y);
  const x2 = Math.max(start.x, end.x);
  const y2 = Math.max(start.y, end.y);

  const points = [
    { x: x1, y: y1 },
    { x: x2, y: y1 },
    { x: x2, y: y2 },
    { x: x1, y: y2 },
    { x: x1, y: y1 },
  ];

  return points.map((p) => ({ ...p, type: 'polygonal' }));
}

export function createEllipsePath(start: SelectionPoint, end: SelectionPoint): SelectionPoint[] {
  const x1 = Math.min(start.x, end.x);
  const y1 = Math.min(start.y, end.y);
  const x2 = Math.max(start.x, end.x);
  const y2 = Math.max(start.y, end.y);
  const centerX = (x1 + x2) / 2;
  const centerY = (y1 + y2) / 2;
  const radiusX = (x2 - x1) / 2;
  const radiusY = (y2 - y1) / 2;

  const maxRadius = Math.max(radiusX, radiusY);
  const perimeterApprox =
    Math.PI *
    (3 * (radiusX + radiusY) - Math.sqrt((3 * radiusX + radiusY) * (radiusX + 3 * radiusY)));
  const chordTargetPx = 10;
  const byPerimeter = Math.ceil(perimeterApprox / chordTargetPx);

  const maxSagittaPx = 0.35;
  const ratio = maxRadius > 0 ? 1 - maxSagittaPx / maxRadius : 1;
  const angle = Math.acos(Math.max(-1, Math.min(1, ratio)));
  const bySagitta = angle > 0 ? Math.ceil(Math.PI / angle) : 0;

  const segments = Math.max(48, Math.min(360, Math.max(byPerimeter, bySagitta)));
  const points: SelectionPoint[] = [];
  for (let i = 0; i <= segments; i += 1) {
    const theta = (i / segments) * Math.PI * 2;
    points.push({
      x: centerX + Math.cos(theta) * radiusX,
      y: centerY + Math.sin(theta) * radiusY,
      type: 'polygonal',
    });
  }
  return points;
}
