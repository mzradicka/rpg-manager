import type { FogOperation, FogState } from './types.js';

function pointInRect(
  x: number,
  y: number,
  op: Extract<FogOperation, { shape: 'rect' }>,
): boolean {
  const minX = Math.min(op.x, op.x + op.width);
  const maxX = Math.max(op.x, op.x + op.width);
  const minY = Math.min(op.y, op.y + op.height);
  const maxY = Math.max(op.y, op.y + op.height);

  return x >= minX && x <= maxX && y >= minY && y <= maxY;
}

function pointInCircle(
  x: number,
  y: number,
  op: Extract<FogOperation, { shape: 'circle' }>,
): boolean {
  const dx = x - op.cx;
  const dy = y - op.cy;
  return dx * dx + dy * dy <= op.r * op.r;
}

/**
 * Ray-casting point-in-polygon test over a flat `[x0, y0, x1, y1, ...]` array.
 * Points on an edge are treated as inside for practical map boundaries.
 */
function pointInPolygon(x: number, y: number, points: number[]): boolean {
  const count = Math.floor(points.length / 2);
  if (count < 3) {
    return false;
  }

  let inside = false;

  for (let i = 0, j = count - 1; i < count; j = i, i += 1) {
    const xi = points[i * 2] as number;
    const yi = points[i * 2 + 1] as number;
    const xj = points[j * 2] as number;
    const yj = points[j * 2 + 1] as number;

    const crosses = yi > y !== yj > y;
    if (
      crosses &&
      x < ((xj - xi) * (y - yi)) / (yj - yi) + xi
    ) {
      inside = !inside;
    }
  }

  return inside;
}

function pointSegmentDistanceSquared(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;

  if (lengthSquared === 0) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }

  let t = ((px - ax) * dx + (py - ay) * dy) / lengthSquared;
  t = Math.max(0, Math.min(1, t));

  const closestX = ax + t * dx;
  const closestY = ay + t * dy;
  const ex = px - closestX;
  const ey = py - closestY;
  return ex * ex + ey * ey;
}

function pointNearBrush(
  x: number,
  y: number,
  op: Extract<FogOperation, { shape: 'brush' }>,
): boolean {
  const count = Math.floor(op.points.length / 2);
  if (count === 0) {
    return false;
  }

  const radiusSquared = op.radius * op.radius;

  if (count === 1) {
    const px = op.points[0] as number;
    const py = op.points[1] as number;
    const dx = x - px;
    const dy = y - py;
    return dx * dx + dy * dy <= radiusSquared;
  }

  for (let i = 0; i < count - 1; i += 1) {
    const ax = op.points[i * 2] as number;
    const ay = op.points[i * 2 + 1] as number;
    const bx = op.points[(i + 1) * 2] as number;
    const by = op.points[(i + 1) * 2 + 1] as number;

    if (
      pointSegmentDistanceSquared(x, y, ax, ay, bx, by) <= radiusSquared
    ) {
      return true;
    }
  }

  return false;
}

/** Test whether a world-space point is covered by a single fog operation. */
export function isPointInFogOperation(
  x: number,
  y: number,
  op: FogOperation,
): boolean {
  switch (op.shape) {
    case 'rect':
      return pointInRect(x, y, op);
    case 'circle':
      return pointInCircle(x, y, op);
    case 'polygon':
      return pointInPolygon(x, y, op.points);
    case 'brush':
      return pointNearBrush(x, y, op);
    default:
      return false;
  }
}

/**
 * Evaluate whether a point is hidden by fog-of-war.
 *
 * Disabled fog never hides anything. Otherwise the result starts at
 * `defaultHidden` and each operation is applied in order, so later
 * operations win (a `hide` can re-cover a previously revealed area).
 */
export function isPointFogged(
  x: number,
  y: number,
  fog: FogState,
): boolean {
  if (!fog.enabled) {
    return false;
  }

  let hidden = fog.defaultHidden;

  for (const operation of fog.operations) {
    if (isPointInFogOperation(x, y, operation)) {
      hidden = operation.mode === 'hide';
    }
  }

  return hidden;
}
