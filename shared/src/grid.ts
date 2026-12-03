import type { GridConfig } from './types.js';

const SQRT3 = Math.sqrt(3);

export interface Point {
  x: number;
  y: number;
}

/** Col/row pair. On hex grids these are axial `q`/`r` coordinates. */
export interface GridCell {
  col: number;
  row: number;
}

export interface CubeCoord {
  q: number;
  r: number;
  s: number;
}

/**
 * Round fractional cube coordinates while keeping `q + r + s === 0`.
 * Accepts either three numbers or a single cube-like object.
 */
export function cubeRound(q: number, r: number, s?: number): CubeCoord;
export function cubeRound(cube: { q: number; r: number; s?: number }): CubeCoord;
export function cubeRound(
  qOrCube: number | { q: number; r: number; s?: number },
  rArg?: number,
  sArg?: number,
): CubeCoord {
  const q = typeof qOrCube === 'number' ? qOrCube : qOrCube.q;
  const r = typeof qOrCube === 'number' ? (rArg as number) : qOrCube.r;
  const s =
    typeof qOrCube === 'number'
      ? (sArg ?? -q - r)
      : (qOrCube.s ?? -qOrCube.q - qOrCube.r);

  let rq = Math.round(q);
  let rr = Math.round(r);
  let rs = Math.round(s);

  const dq = Math.abs(rq - q);
  const dr = Math.abs(rr - r);
  const ds = Math.abs(rs - s);

  if (dq > dr && dq > ds) {
    rq = -rr - rs;
  } else if (dr > ds) {
    rr = -rq - rs;
  } else {
    rs = -rq - rr;
  }

  // Normalise negative zero so callers can compare rounded coordinates with
  // strict equality (e.g. `{ col: 0, row: 0 }`).
  return {
    q: rq === 0 ? 0 : rq,
    r: rr === 0 ? 0 : rr,
    s: rs === 0 ? 0 : rs,
  };
}

function safeCellSize(grid: GridConfig): number {
  return grid.cellSize > 0 ? grid.cellSize : 1;
}

function hexOrientation(grid: GridConfig): 'pointy' | 'flat' {
  return grid.type === 'hex_flat' ? 'flat' : 'pointy';
}

/** Centre point of a square or hex cell in world pixels. */
export function gridCellCenter(
  col: number,
  row: number,
  grid: GridConfig,
): Point {
  const size = safeCellSize(grid);

  switch (grid.type) {
    case 'square':
      return {
        x: grid.offsetX + (col + 0.5) * size,
        y: grid.offsetY + (row + 0.5) * size,
      };
    case 'hex_pointy':
      return {
        x: grid.offsetX + size * SQRT3 * (col + row / 2),
        y: grid.offsetY + size * 1.5 * row,
      };
    case 'hex_flat':
      return {
        x: grid.offsetX + size * 1.5 * col,
        y: grid.offsetY + size * SQRT3 * (row + col / 2),
      };
    case 'none':
    default:
      return {
        x: grid.offsetX + col * size,
        y: grid.offsetY + row * size,
      };
  }
}

/** Convert world pixels to the containing grid cell. */
export function pixelToGridCell(
  x: number,
  y: number,
  grid: GridConfig,
): GridCell {
  const size = safeCellSize(grid);
  const px = x - grid.offsetX;
  const py = y - grid.offsetY;

  switch (grid.type) {
    case 'square':
      return {
        col: Math.floor(px / size),
        row: Math.floor(py / size),
      };
    case 'hex_pointy': {
      const q = ((SQRT3 / 3) * px - (1 / 3) * py) / size;
      const r = ((2 / 3) * py) / size;
      const rounded = cubeRound(q, r);
      return { col: rounded.q, row: rounded.r };
    }
    case 'hex_flat': {
      const q = ((2 / 3) * px) / size;
      const r = ((-1 / 3) * px + (SQRT3 / 3) * py) / size;
      const rounded = cubeRound(q, r);
      return { col: rounded.q, row: rounded.r };
    }
    case 'none':
    default:
      return {
        col: Math.floor(px / size),
        row: Math.floor(py / size),
      };
  }
}

/**
 * Snap a world position to the nearest grid cell centre.
 * Returns the input untouched when grid snapping is disabled or there is no grid.
 */
export function snapToGrid(
  x: number,
  y: number,
  grid: GridConfig,
): Point {
  if (grid.type === 'none' || !grid.snap) {
    return { x, y };
  }

  const cell = pixelToGridCell(x, y, grid);
  return gridCellCenter(cell.col, cell.row, grid);
}

/**
 * Six hex corners as a flat `[x0, y0, ..., x5, y5]` array, suitable for a
 * closed Konva `<Line points={...} closed />` or a canvas path.
 */
export function hexCorners(
  cx: number,
  cy: number,
  cellSize: number,
  orientation: 'pointy' | 'flat',
): number[] {
  const points: number[] = [];
  const startAngle = orientation === 'pointy' ? -Math.PI / 6 : 0;

  for (let i = 0; i < 6; i += 1) {
    const angle = startAngle + (Math.PI / 3) * i;
    points.push(
      cx + cellSize * Math.cos(angle),
      cy + cellSize * Math.sin(angle),
    );
  }

  return points;
}

/** World-space width/height of a single grid cell. */
export function gridCellDimensions(
  grid: GridConfig,
): { width: number; height: number } {
  const size = safeCellSize(grid);

  switch (grid.type) {
    case 'hex_pointy':
      return { width: size * SQRT3, height: size * 2 };
    case 'hex_flat':
      return { width: size * 2, height: size * SQRT3 };
    case 'square':
    case 'none':
    default:
      return { width: size, height: size };
  }
}
