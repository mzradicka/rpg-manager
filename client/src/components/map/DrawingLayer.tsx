/**
 * Drawings & annotations layer (spec Section 5, layer 3).
 *
 * Renders persisted `freehand` / `rect` / `circle` / `arrow` / `text`
 * drawings plus the live drag preview while a GM or player is drawing. With
 * the `erase` tool active, clicking a drawing the viewer is allowed to delete
 * invokes `onDeleteDrawing(drawing.id)`.
 */

import type Konva from 'konva';
import { Arrow, Circle, Layer, Line, Rect, Text } from 'react-konva';
import type {
  DrawingDTO,
  DrawingData,
  DrawingKind,
} from '@rpg-manager/shared';
import type { MapTool } from './MapStage';

export interface DrawingPreview {
  kind: DrawingKind;
  data: DrawingData;
}

export interface DrawingLayerProps {
  drawings: DrawingDTO[];
  tool: MapTool;
  isGm: boolean;
  currentUserId?: string | null;
  /** Live in-progress geometry rendered dashed on top of the scene. */
  preview?: DrawingPreview | null;
  /** Only provided when the viewer may erase drawings. */
  onDeleteDrawing?: (drawingId: string) => void;
}

/** GMs erase anything; players only erase drawings they created. */
export function canDeleteDrawing(
  drawing: DrawingDTO,
  viewer: { isGm: boolean; currentUserId?: string | null },
): boolean {
  if (viewer.isGm) return true;
  return (
    drawing.createdByUserId != null &&
    drawing.createdByUserId === viewer.currentUserId
  );
}

interface Viewer {
  isGm: boolean;
  currentUserId?: string | null;
}

function DrawingShape({
  drawing,
  interactive,
  onDeleteDrawing,
}: {
  drawing: DrawingDTO;
  interactive: boolean;
  onDeleteDrawing?: (drawingId: string) => void;
}) {
  const data = drawing.data;

  const handleClick = (event: Konva.KonvaEventObject<MouseEvent | TouchEvent>) => {
    event.cancelBubble = true;
    onDeleteDrawing?.(drawing.id);
  };

  const interactiveProps = interactive
    ? { onClick: handleClick, onTap: handleClick }
    : {};

  switch (drawing.kind) {
    case 'freehand':
      return (
        <Line
          id={drawing.id}
          name="map-drawing"
          points={data.points ?? []}
          stroke={data.stroke}
          strokeWidth={data.strokeWidth}
          lineCap="round"
          lineJoin="round"
          hitStrokeWidth={Math.max(data.strokeWidth, 16)}
          opacity={data.opacity ?? 1}
          listening={interactive}
          {...interactiveProps}
        />
      );
    case 'rect':
      return (
        <Rect
          id={drawing.id}
          name="map-drawing"
          x={data.x ?? 0}
          y={data.y ?? 0}
          width={data.width ?? 0}
          height={data.height ?? 0}
          fill={data.fill ?? 'transparent'}
          stroke={data.stroke}
          strokeWidth={data.strokeWidth}
          opacity={data.opacity ?? 1}
          listening={interactive}
          {...interactiveProps}
        />
      );
    case 'circle':
      return (
        <Circle
          id={drawing.id}
          name="map-drawing"
          x={data.x ?? 0}
          y={data.y ?? 0}
          radius={data.radius ?? 0}
          fill={data.fill ?? 'transparent'}
          stroke={data.stroke}
          strokeWidth={data.strokeWidth}
          opacity={data.opacity ?? 1}
          listening={interactive}
          {...interactiveProps}
        />
      );
    case 'arrow':
      return (
        <Arrow
          id={drawing.id}
          name="map-drawing"
          points={data.points ?? []}
          stroke={data.stroke}
          fill={data.stroke}
          strokeWidth={data.strokeWidth}
          pointerLength={12}
          pointerWidth={9}
          hitStrokeWidth={Math.max(data.strokeWidth, 16)}
          opacity={data.opacity ?? 1}
          listening={interactive}
          {...interactiveProps}
        />
      );
    case 'text':
      return (
        <Text
          id={drawing.id}
          name="map-drawing"
          text={data.text ?? ''}
          x={data.x ?? 0}
          y={data.y ?? 0}
          fontSize={data.fontSize ?? 18}
          fontStyle="bold"
          fill={data.stroke}
          opacity={data.opacity ?? 1}
          padding={2}
          listening={interactive}
          {...interactiveProps}
        />
      );
    default:
      return null;
  }
}

function PreviewShape({ preview }: { preview: DrawingPreview }) {
  const data = preview.data;
  const dashed = preview.kind !== 'freehand';

  switch (preview.kind) {
    case 'freehand':
      return (
        <Line
          points={data.points ?? []}
          stroke={data.stroke}
          strokeWidth={data.strokeWidth}
          lineCap="round"
          lineJoin="round"
          listening={false}
        />
      );
    case 'rect':
      return (
        <Rect
          x={data.x ?? 0}
          y={data.y ?? 0}
          width={data.width ?? 0}
          height={data.height ?? 0}
          fill="transparent"
          stroke={data.stroke}
          strokeWidth={data.strokeWidth}
          dash={dashed ? [6, 4] : undefined}
          listening={false}
        />
      );
    case 'circle':
      return (
        <Circle
          x={data.x ?? 0}
          y={data.y ?? 0}
          radius={data.radius ?? 0}
          fill="transparent"
          stroke={data.stroke}
          strokeWidth={data.strokeWidth}
          dash={dashed ? [6, 4] : undefined}
          listening={false}
        />
      );
    case 'arrow':
      return (
        <Arrow
          points={data.points ?? []}
          stroke={data.stroke}
          fill={data.stroke}
          strokeWidth={data.strokeWidth}
          pointerLength={12}
          pointerWidth={9}
          dash={dashed ? [6, 4] : undefined}
          listening={false}
        />
      );
    case 'text':
      return (
        <Text
          text={data.text ?? ''}
          x={data.x ?? 0}
          y={data.y ?? 0}
          fontSize={data.fontSize ?? 18}
          fontStyle="bold"
          fill={data.stroke}
          listening={false}
        />
      );
    default:
      return null;
  }
}

export function DrawingLayer({
  drawings,
  tool,
  isGm,
  currentUserId = null,
  preview,
  onDeleteDrawing,
}: DrawingLayerProps) {
  const viewer: Viewer = { isGm, currentUserId };
  const erasing = tool === 'erase' && Boolean(onDeleteDrawing);

  return (
    <Layer name="drawings" listening={erasing}>
      {drawings.map((drawing) => (
        <DrawingShape
          key={drawing.id}
          drawing={drawing}
          interactive={erasing && canDeleteDrawing(drawing, viewer)}
          onDeleteDrawing={onDeleteDrawing}
        />
      ))}
      {preview ? <PreviewShape preview={preview} /> : null}
    </Layer>
  );
}
