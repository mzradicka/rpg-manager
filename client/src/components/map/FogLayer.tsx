/**
 * Fog-of-war layer (spec Section 5, layer 6).
 *
 * Renders an opaque `#080a0e` cover when `defaultHidden`, then replays every
 * fog operation in order. `reveal` operations use Konva's
 * `destination-out` composite, which cuts holes in THIS layer's canvas only
 * (layers underneath stay intact); `hide` operations paint fog back with
 * `source-over`. GMs see the whole layer at 0.55 opacity, players and table
 * displays at full opacity.
 */

import { Circle, Layer, Line, Rect } from 'react-konva';
import type { FogOperation, FogState } from '@rpg-manager/shared';

export const FOG_COLOR = '#080a0e';

export interface FogLayerProps {
  fog: FogState;
  sceneWidth: number;
  sceneHeight: number;
  isGm: boolean;
}

function FogOpShape({ operation }: { operation: FogOperation }) {
  const composite =
    operation.mode === 'reveal' ? 'destination-out' : 'source-over';

  switch (operation.shape) {
    case 'rect':
      return (
        <Rect
          x={operation.x}
          y={operation.y}
          width={operation.width}
          height={operation.height}
          fill={FOG_COLOR}
          globalCompositeOperation={composite}
          listening={false}
        />
      );
    case 'circle':
      return (
        <Circle
          x={operation.cx}
          y={operation.cy}
          radius={operation.r}
          fill={FOG_COLOR}
          globalCompositeOperation={composite}
          listening={false}
        />
      );
    case 'polygon':
      return (
        <Line
          points={operation.points}
          closed
          fill={FOG_COLOR}
          globalCompositeOperation={composite}
          listening={false}
        />
      );
    case 'brush':
      return (
        <Line
          points={operation.points}
          stroke={FOG_COLOR}
          strokeWidth={operation.radius * 2}
          lineCap="round"
          lineJoin="round"
          globalCompositeOperation={composite}
          listening={false}
        />
      );
    default:
      return null;
  }
}

export function FogLayer({
  fog,
  sceneWidth,
  sceneHeight,
  isGm,
}: FogLayerProps) {
  if (!fog.enabled) return null;

  return (
    <Layer name="fog" opacity={isGm ? 0.55 : 1} listening={false}>
      {fog.defaultHidden ? (
        <Rect
          x={0}
          y={0}
          width={sceneWidth}
          height={sceneHeight}
          fill={FOG_COLOR}
          listening={false}
        />
      ) : null}
      {fog.operations.map((operation) => (
        <FogOpShape key={operation.id} operation={operation} />
      ))}
    </Layer>
  );
}
