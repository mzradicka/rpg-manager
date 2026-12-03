/**
 * Non-interactive grid renderer (spec Section 5, layer 2).
 *
 * Square, pointy-hex and flat-hex overlays are batched into a single
 * `<Shape sceneFunc>` stroke pass using the grid math from
 * `@rpg-manager/shared`; coordinate labels are only drawn when
 * `grid.showCoordinates` is set and the stage is zoomed in far enough
 * (`stageScale >= 0.45`).
 */

import { useCallback, useMemo } from 'react';
import { Layer, Shape, Text } from 'react-konva';
import type Konva from 'konva';
import {
  gridCellCenter,
  gridCellDimensions,
  hexCorners,
} from '@rpg-manager/shared';
import type { GridConfig } from '@rpg-manager/shared';

/** Coordinate labels appear once the stage is zoomed to 45% or more. */
export const GRID_LABEL_MIN_SCALE = 0.45;

/** Hard safety valves against pathological `cellSize` values. */
const MAX_GRID_CELLS = 60_000;
const MAX_LABEL_CELLS = 1_600;

export interface GridLayerProps {
  grid: GridConfig;
  sceneWidth: number;
  sceneHeight: number;
  stageScale: number;
}

function safeCellSize(grid: GridConfig): number {
  return grid.cellSize > 0 ? grid.cellSize : 1;
}

/** 0 -> A, 25 -> Z, 26 -> AA, used for tactical coordinate labels. */
export function columnLabel(col: number): string {
  let value = col;
  let label = '';
  do {
    label = String.fromCharCode(65 + (value % 26)) + label;
    value = Math.floor(value / 26) - 1;
  } while (value >= 0);
  return label;
}

interface GridLabel {
  key: string;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  centered: boolean;
}

export function GridLayer({
  grid,
  sceneWidth,
  sceneHeight,
  stageScale,
}: GridLayerProps) {
  const size = safeCellSize(grid);

  const sceneFunc = useCallback(
    (context: Konva.Context, shape: Konva.Shape) => {
      context.beginPath();

      if (grid.type === 'square') {
        for (let x = grid.offsetX; x <= sceneWidth; x += size) {
          if (x < 0) continue;
          context.moveTo(x, 0);
          context.lineTo(x, sceneHeight);
        }
        for (let y = grid.offsetY; y <= sceneHeight; y += size) {
          if (y < 0) continue;
          context.moveTo(0, y);
          context.lineTo(sceneWidth, y);
        }
      } else if (grid.type === 'hex_pointy' || grid.type === 'hex_flat') {
        const orientation = grid.type === 'hex_flat' ? 'flat' : 'pointy';
        const dims = gridCellDimensions(grid);
        const cols = Math.ceil(sceneWidth / dims.width) + 2;
        const rows = Math.ceil(sceneHeight / dims.height) + 2;
        if (cols * rows > MAX_GRID_CELLS) return;

        for (let row = -1; row <= rows; row += 1) {
          for (let col = -1; col <= cols; col += 1) {
            const center = gridCellCenter(col, row, grid);
            if (
              center.x < -size ||
              center.x > sceneWidth + size ||
              center.y < -size ||
              center.y > sceneHeight + size
            ) {
              continue;
            }
            const corners = hexCorners(center.x, center.y, size, orientation);
            context.moveTo(corners[0] as number, corners[1] as number);
            for (let i = 2; i < corners.length; i += 2) {
              context.lineTo(
                corners[i] as number,
                corners[i + 1] as number,
              );
            }
            context.closePath();
          }
        }
      } else {
        return;
      }

      context.fillStrokeShape(shape);
    },
    [grid, sceneHeight, sceneWidth, size],
  );

  const labels = useMemo<GridLabel[]>(() => {
    if (!grid.showCoordinates || stageScale < GRID_LABEL_MIN_SCALE) {
      return [];
    }

    if (grid.type === 'square') {
      const cols = Math.ceil((sceneWidth - grid.offsetX) / size);
      const rows = Math.ceil((sceneHeight - grid.offsetY) / size);
      if (cols * rows > MAX_LABEL_CELLS || cols <= 0 || rows <= 0) return [];

      const out: GridLabel[] = [];
      for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) {
          out.push({
            key: `sq-${col}-${row}`,
            text: `${columnLabel(col)}${row + 1}`,
            x: grid.offsetX + col * size + 3,
            y: grid.offsetY + row * size + 3,
            width: Math.max(12, size - 6),
            height: size,
            centered: false,
          });
        }
      }
      return out;
    }

    if (grid.type === 'hex_pointy' || grid.type === 'hex_flat') {
      const dims = gridCellDimensions(grid);
      const cols = Math.ceil(sceneWidth / dims.width) + 2;
      const rows = Math.ceil(sceneHeight / dims.height) + 2;
      if (cols * rows > MAX_LABEL_CELLS) return [];

      const out: GridLabel[] = [];
      for (let row = -1; row <= rows; row += 1) {
        for (let col = -1; col <= cols; col += 1) {
          const center = gridCellCenter(col, row, grid);
          if (
            center.x < -size ||
            center.x > sceneWidth + size ||
            center.y < -size ||
            center.y > sceneHeight + size
          ) {
            continue;
          }
          out.push({
            key: `hex-${col}-${row}`,
            text: `${columnLabel(col)}${row + 1}`,
            x: center.x,
            y: center.y,
            width: size * 1.6,
            height: size * 1.6,
            centered: true,
          });
        }
      }
      return out;
    }

    return [];
  }, [grid, sceneHeight, sceneWidth, size, stageScale]);

  if (grid.type === 'none') return null;

  const labelFontSize = Math.max(8, Math.min(11, size * 0.24));

  return (
    <Layer name="grid" listening={false}>
      <Shape
        sceneFunc={sceneFunc}
        stroke={grid.color}
        strokeWidth={1}
        fillEnabled={false}
        opacity={grid.opacity}
        listening={false}
      />
      {labels.map((label) =>
        label.centered ? (
          <Text
            key={label.key}
            text={label.text}
            x={label.x}
            y={label.y}
            width={label.width}
            height={label.height}
            offsetX={label.width / 2}
            offsetY={label.height / 2}
            fontSize={labelFontSize}
            fontFamily="JetBrains Mono, IBM Plex Mono, monospace"
            align="center"
            verticalAlign="middle"
            fill={grid.color}
            opacity={grid.opacity}
            listening={false}
          />
        ) : (
          <Text
            key={label.key}
            text={label.text}
            x={label.x}
            y={label.y}
            width={label.width}
            fontSize={labelFontSize}
            fontFamily="JetBrains Mono, IBM Plex Mono, monospace"
            fill={grid.color}
            opacity={grid.opacity}
            listening={false}
          />
        ),
      )}
    </Layer>
  );
}
