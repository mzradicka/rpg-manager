import { describe, expect, it } from 'vitest';
import {
  cubeRound,
  gridCellCenter,
  gridCellDimensions,
  hexCorners,
  pixelToGridCell,
  snapToGrid,
} from '../grid.js';
import { isPointFogged } from '../fog.js';
import { canViewerSeeItem } from '../visibility.js';
import type { FogState, GridConfig } from '../types.js';

const baseGrid = {
  color: '#262f3d',
  opacity: 0.5,
  snap: true,
  showCoordinates: false,
} satisfies Omit<GridConfig, 'type' | 'cellSize' | 'offsetX' | 'offsetY'>;

const squareGrid: GridConfig = {
  ...baseGrid,
  type: 'square',
  cellSize: 100,
  offsetX: 0,
  offsetY: 0,
};

const pointyGrid: GridConfig = {
  ...baseGrid,
  type: 'hex_pointy',
  cellSize: 40,
  offsetX: 0,
  offsetY: 0,
};

const flatGrid: GridConfig = {
  ...baseGrid,
  type: 'hex_flat',
  cellSize: 40,
  offsetX: 0,
  offsetY: 0,
};

function closeTo(actual: number, expected: number, digits = 6): void {
  expect(actual).toBeCloseTo(expected, digits);
}

describe('square grid math', () => {
  it('snaps points to cell centres', () => {
    expect(snapToGrid(10, 10, squareGrid)).toEqual({ x: 50, y: 50 });
    expect(snapToGrid(149, 251, squareGrid)).toEqual({ x: 150, y: 250 });
    expect(snapToGrid(-10, -10, squareGrid)).toEqual({ x: -50, y: -50 });
  });

  it('honours grid offsets', () => {
    const offsetGrid: GridConfig = {
      ...squareGrid,
      offsetX: 20,
      offsetY: 30,
    };

    expect(pixelToGridCell(20, 30, offsetGrid)).toEqual({ col: 0, row: 0 });
    expect(snapToGrid(20, 30, offsetGrid)).toEqual({ x: 70, y: 80 });
    expect(snapToGrid(119, 129, offsetGrid)).toEqual({ x: 70, y: 80 });
  });

  it('does not snap when snapping is disabled or the grid type is none', () => {
    expect(snapToGrid(13, 27, { ...squareGrid, snap: false })).toEqual({
      x: 13,
      y: 27,
    });
    expect(snapToGrid(13, 27, { ...squareGrid, type: 'none' })).toEqual({
      x: 13,
      y: 27,
    });
  });

  it('converts pixels to the containing cell', () => {
    expect(pixelToGridCell(0, 0, squareGrid)).toEqual({ col: 0, row: 0 });
    expect(pixelToGridCell(99.9, 99.9, squareGrid)).toEqual({
      col: 0,
      row: 0,
    });
    expect(pixelToGridCell(100, 100, squareGrid)).toEqual({ col: 1, row: 1 });
    expect(pixelToGridCell(-1, -1, squareGrid)).toEqual({ col: -1, row: -1 });
  });

  it('reports square cell dimensions', () => {
    expect(gridCellDimensions(squareGrid)).toEqual({ width: 100, height: 100 });
  });
});

describe('hex grid math', () => {
  it('rounds cube coordinates and keeps q + r + s = 0', () => {
    const rounded = cubeRound(0.1, 0.1, -0.2);
    expect(rounded).toEqual({ q: 0, r: 0, s: 0 });

    const other = cubeRound(1.6, -0.4);
    expect(Number.isInteger(other.q)).toBe(true);
    expect(Number.isInteger(other.r)).toBe(true);
    expect(Number.isInteger(other.s)).toBe(true);
    expect(other.q + other.r + other.s).toBe(0);
  });

  it('round-trips pointy hex centres through pixelToGridCell', () => {
    for (let q = -4; q <= 4; q += 1) {
      for (let r = -4; r <= 4; r += 1) {
        const centre = gridCellCenter(q, r, pointyGrid);
        expect(pixelToGridCell(centre.x, centre.y, pointyGrid)).toEqual({
          col: q,
          row: r,
        });

        const snapped = snapToGrid(centre.x + 2, centre.y - 2, pointyGrid);
        closeTo(snapped.x, centre.x);
        closeTo(snapped.y, centre.y);
      }
    }
  });

  it('round-trips flat hex centres through pixelToGridCell', () => {
    for (let q = -4; q <= 4; q += 1) {
      for (let r = -4; r <= 4; r += 1) {
        const centre = gridCellCenter(q, r, flatGrid);
        expect(pixelToGridCell(centre.x, centre.y, flatGrid)).toEqual({
          col: q,
          row: r,
        });

        const snapped = snapToGrid(centre.x - 2, centre.y + 2, flatGrid);
        closeTo(snapped.x, centre.x);
        closeTo(snapped.y, centre.y);
      }
    }
  });

  it('uses the expected pointy and flat axial spacing', () => {
    const pointy = gridCellCenter(1, 0, pointyGrid);
    closeTo(pointy.x, 40 * Math.sqrt(3));
    closeTo(pointy.y, 0);

    const flat = gridCellCenter(0, 1, flatGrid);
    closeTo(flat.x, 0);
    closeTo(flat.y, 40 * Math.sqrt(3));

    expect(gridCellDimensions(pointyGrid)).toEqual({
      width: 40 * Math.sqrt(3),
      height: 80,
    });
    expect(gridCellDimensions(flatGrid)).toEqual({
      width: 80,
      height: 40 * Math.sqrt(3),
    });
  });

  it('produces twelve corner coordinates at the circumradius', () => {
    for (const orientation of ['pointy', 'flat'] as const) {
      const cx = 123;
      const cy = -45;
      const size = 30;
      const corners = hexCorners(cx, cy, size, orientation);

      expect(corners).toHaveLength(12);

      for (let i = 0; i < 6; i += 1) {
        const x = corners[i * 2] as number;
        const y = corners[i * 2 + 1] as number;
        closeTo(Math.hypot(x - cx, y - cy), size);
      }
    }

    const pointyCorners = hexCorners(0, 0, 10, 'pointy');
    closeTo(pointyCorners[0] as number, 10 * Math.cos(-Math.PI / 6));
    closeTo(pointyCorners[1] as number, 10 * Math.sin(-Math.PI / 6));

    const flatCorners = hexCorners(0, 0, 10, 'flat');
    closeTo(flatCorners[0] as number, 10);
    closeTo(flatCorners[1] as number, 0);
  });
});

const hiddenByDefault: FogState = {
  enabled: true,
  defaultHidden: true,
  operations: [],
};

describe('fog of war evaluator', () => {
  it('never hides points when fog is disabled', () => {
    const fog: FogState = {
      enabled: false,
      defaultHidden: true,
      operations: [
        {
          id: 'hide-everything',
          mode: 'hide',
          shape: 'rect',
          x: -1000,
          y: -1000,
          width: 2000,
          height: 2000,
        },
      ],
    };

    expect(isPointFogged(0, 0, fog)).toBe(false);
  });

  it('uses defaultHidden when there are no operations', () => {
    expect(isPointFogged(10, 10, hiddenByDefault)).toBe(true);
    expect(
      isPointFogged(10, 10, { ...hiddenByDefault, defaultHidden: false }),
    ).toBe(false);
  });

  it('reveals rectangles, including negative width and height', () => {
    const fog: FogState = {
      ...hiddenByDefault,
      operations: [
        {
          id: 'rect',
          mode: 'reveal',
          shape: 'rect',
          x: 100,
          y: 100,
          width: 200,
          height: 100,
        },
      ],
    };

    expect(isPointFogged(150, 150, fog)).toBe(false);
    expect(isPointFogged(100, 100, fog)).toBe(false);
    expect(isPointFogged(300, 200, fog)).toBe(false);
    expect(isPointFogged(99, 150, fog)).toBe(true);
    expect(isPointFogged(150, 201, fog)).toBe(true);

    const negative: FogState = {
      ...hiddenByDefault,
      operations: [
        {
          id: 'negative',
          mode: 'reveal',
          shape: 'rect',
          x: 300,
          y: 300,
          width: -200,
          height: -100,
        },
      ],
    };

    expect(isPointFogged(200, 250, negative)).toBe(false);
    expect(isPointFogged(100, 250, negative)).toBe(false);
    expect(isPointFogged(99, 250, negative)).toBe(true);
    expect(isPointFogged(200, 199, negative)).toBe(true);
  });

  it('reveals circles including their boundary', () => {
    const fog: FogState = {
      ...hiddenByDefault,
      operations: [
        {
          id: 'circle',
          mode: 'reveal',
          shape: 'circle',
          cx: 500,
          cy: 500,
          r: 100,
        },
      ],
    };

    expect(isPointFogged(500, 500, fog)).toBe(false);
    expect(isPointFogged(550, 500, fog)).toBe(false);
    expect(isPointFogged(600, 500, fog)).toBe(false);
    expect(isPointFogged(601, 500, fog)).toBe(true);
    expect(isPointFogged(500, 399, fog)).toBe(true);
  });

  it('reveals polygon interiors via ray casting', () => {
    const fog: FogState = {
      ...hiddenByDefault,
      operations: [
        {
          id: 'poly',
          mode: 'reveal',
          shape: 'polygon',
          points: [0, 0, 100, 0, 100, 100, 0, 100],
        },
      ],
    };

    expect(isPointFogged(50, 50, fog)).toBe(false);
    expect(isPointFogged(1, 99, fog)).toBe(false);
    expect(isPointFogged(150, 50, fog)).toBe(true);
    expect(isPointFogged(-1, 50, fog)).toBe(true);
    expect(isPointFogged(50, -1, fog)).toBe(true);
  });

  it('reveals brush strokes, segment caps and single-point brushes', () => {
    const brush: FogState = {
      ...hiddenByDefault,
      operations: [
        {
          id: 'brush',
          mode: 'reveal',
          shape: 'brush',
          points: [0, 0, 100, 0],
          radius: 10,
        },
      ],
    };

    expect(isPointFogged(50, 0, brush)).toBe(false);
    expect(isPointFogged(50, 10, brush)).toBe(false);
    expect(isPointFogged(50, 10.1, brush)).toBe(true);
    expect(isPointFogged(100, 10, brush)).toBe(false);
    expect(isPointFogged(100, 11, brush)).toBe(true);
    expect(isPointFogged(-10, 0, brush)).toBe(false);

    const dot: FogState = {
      ...hiddenByDefault,
      operations: [
        {
          id: 'dot',
          mode: 'reveal',
          shape: 'brush',
          points: [50, 50],
          radius: 10,
        },
      ],
    };

    expect(isPointFogged(55, 50, dot)).toBe(false);
    expect(isPointFogged(60, 50, dot)).toBe(false);
    expect(isPointFogged(61, 50, dot)).toBe(true);

    const empty: FogState = {
      ...hiddenByDefault,
      operations: [
        {
          id: 'empty',
          mode: 'reveal',
          shape: 'brush',
          points: [],
          radius: 10,
        },
      ],
    };

    expect(isPointFogged(50, 50, empty)).toBe(true);
  });

  it('applies operations in order so hide can override reveal', () => {
    const fog: FogState = {
      ...hiddenByDefault,
      operations: [
        {
          id: 'reveal-all',
          mode: 'reveal',
          shape: 'rect',
          x: 0,
          y: 0,
          width: 100,
          height: 100,
        },
        {
          id: 'hide-centre',
          mode: 'hide',
          shape: 'circle',
          cx: 50,
          cy: 50,
          r: 10,
        },
      ],
    };

    expect(isPointFogged(25, 25, fog)).toBe(false);
    expect(isPointFogged(50, 50, fog)).toBe(true);
    expect(isPointFogged(200, 200, fog)).toBe(true);

    const reversed: FogState = {
      ...hiddenByDefault,
      operations: [...fog.operations].reverse(),
    };

    expect(isPointFogged(50, 50, reversed)).toBe(false);
  });

  it('hides points inside hide operations when the map starts revealed', () => {
    const fog: FogState = {
      enabled: true,
      defaultHidden: false,
      operations: [
        {
          id: 'hide',
          mode: 'hide',
          shape: 'circle',
          cx: 50,
          cy: 50,
          r: 20,
        },
      ],
    };

    expect(isPointFogged(50, 50, fog)).toBe(true);
    expect(isPointFogged(80, 50, fog)).toBe(false);
  });
});

describe('canViewerSeeItem', () => {
  const hiddenItem = {
    visibilityMode: 'gm_only' as const,
    visibleOnDisplay: false,
    ownerUserId: null,
  };

  it('always lets the GM see an item', () => {
    expect(canViewerSeeItem({ kind: 'gm' }, hiddenItem)).toBe(true);
    expect(
      canViewerSeeItem(
        { kind: 'gm' },
        { visibilityMode: 'custom', visibleOnDisplay: false },
        { canView: false },
      ),
    ).toBe(true);
  });

  it('lets display viewers see only items published to the display', () => {
    expect(
      canViewerSeeItem(
        { kind: 'display' },
        { ...hiddenItem, visibleOnDisplay: true },
      ),
    ).toBe(true);

    expect(canViewerSeeItem({ kind: 'display' }, hiddenItem)).toBe(false);

    expect(
      canViewerSeeItem(
        { kind: 'display' },
        {
          visibilityMode: 'all_players',
          visibleOnDisplay: false,
          ownerUserId: null,
        },
      ),
    ).toBe(false);
  });

  it('shows players their own items regardless of visibility mode', () => {
    expect(
      canViewerSeeItem(
        { kind: 'player', userId: 'player-1' },
        { ...hiddenItem, ownerUserId: 'player-1' },
      ),
    ).toBe(true);

    expect(
      canViewerSeeItem(
        { kind: 'player', userId: 'player-1' },
        { ...hiddenItem, ownerUserId: 'player-2' },
      ),
    ).toBe(false);
  });

  it('shows players all_players items and hides gm_only items', () => {
    expect(
      canViewerSeeItem(
        { kind: 'player', userId: 'player-1' },
        {
          visibilityMode: 'all_players',
          visibleOnDisplay: false,
          ownerUserId: null,
        },
      ),
    ).toBe(true);

    expect(
      canViewerSeeItem({ kind: 'player', userId: 'player-1' }, hiddenItem),
    ).toBe(false);
  });

  it('uses custom rules for custom visibility', () => {
    const customItem = {
      visibilityMode: 'custom' as const,
      visibleOnDisplay: false,
      ownerUserId: null,
    };

    expect(
      canViewerSeeItem(
        { kind: 'player', userId: 'player-1' },
        customItem,
        { canView: true },
      ),
    ).toBe(true);

    expect(
      canViewerSeeItem(
        { kind: 'player', userId: 'player-1' },
        customItem,
        { canView: false },
      ),
    ).toBe(false);

    expect(
      canViewerSeeItem({ kind: 'player', userId: 'player-1' }, customItem),
    ).toBe(false);
  });
});
