/**
 * Tokens layer (spec Section 5, layer 5).
 *
 * Tokens size by `sizeCells * effectiveCellSize` (falling back to 50px on
 * gridless scenes), render as circular-clipped images, tactical icon-pack
 * emblems (when `meta.icon` names a built-in preset) or colour + initials,
 * and drag for the GM or owning players. `dragEnd` snaps through
 * `snapToGrid` from `@rpg-manager/shared` before reporting the move.
 *
 * Every interactive handler cancels Konva event bubbling so stage-level
 * handlers never mistake token interactions for background activity, and a
 * transparent full-disc `<Circle>` keeps the whole token hit-testable even
 * when the avatar image is clipped or fails to load. `token.rotation` only
 * applies to the inner avatar group — labels and GM badges stay upright.
 */

import { useEffect, useState } from 'react';
import type Konva from 'konva';
import { Circle, Group, Image, Label, Layer, Rect, Tag, Text } from 'react-konva';
import {
  snapToGrid,
  type GridConfig,
  type TokenDTO,
} from '@rpg-manager/shared';
import { getTokenIcon, tokenIconDataUrl } from '../../assets/tokenIcons';
import { useAssetImage } from '../../hooks/useCampaignSocket';
import type { MapTool } from './MapStage';

/** Cell size used for token sizing on gridless scenes. */
export const FALLBACK_CELL_SIZE = 50;

/** Name pills hide once the stage is zoomed far out. */
const TOKEN_LABEL_MIN_SCALE = 0.25;

export interface TokenLayerProps {
  tokens: TokenDTO[];
  grid: GridConfig;
  isGm: boolean;
  currentUserId?: string | null;
  tool?: MapTool;
  stageScale?: number;
  selectedTokenId?: string | null;
  readOnly?: boolean;
  displayToken?: string;
  onSelectToken?(token: TokenDTO | null): void;
  onMoveToken?(tokenId: string, x: number, y: number): void;
  onDoubleClickToken?(token: TokenDTO): void;
}

/** Pixels per grid cell for token sizing (50px fallback on gridless scenes). */
export function effectiveCellSize(grid: GridConfig): number {
  return grid.type === 'none' || grid.cellSize <= 0
    ? FALLBACK_CELL_SIZE
    : grid.cellSize;
}

/** Snap a token's drag end to the nearest grid cell centre (pure helper). */
export function snapTokenDragEnd(
  x: number,
  y: number,
  grid: GridConfig,
): { x: number; y: number } {
  if (grid.type === 'none' || !grid.snap) return { x, y };
  return snapToGrid(x, y, grid);
}

/** GMs drag anything; players only their own unlocked tokens. */
export function canDragToken(
  token: TokenDTO,
  viewer: { isGm: boolean; currentUserId?: string | null },
): boolean {
  if (viewer.isGm) return true;
  return (
    !token.locked &&
    token.ownerUserId != null &&
    token.ownerUserId === viewer.currentUserId
  );
}

/** Up to two uppercase initials for the fallback circle rendering. */
export function tokenInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) {
    return (words[0] as string).slice(0, 2).toUpperCase();
  }
  const first = words[0] as string;
  const last = words[words.length - 1] as string;
  return `${first.charAt(0)}${last.charAt(0)}`.toUpperCase();
}

/**
 * Load an inline data URL (e.g. a tactical icon-pack SVG) into an
 * `HTMLImageElement` usable by Konva `<Image>`. Returns `null` while loading,
 * when `dataUrl` is `null`, or when decoding fails. Uses only `window.Image`
 * so the mocked `react-konva` primitives stay unchanged.
 */
export function useDataUrlImage(dataUrl: string | null): HTMLImageElement | null {
  const [image, setImage] = useState<HTMLImageElement | null>(null);

  useEffect(() => {
    if (!dataUrl) {
      setImage(null);
      return;
    }

    let cancelled = false;
    const loader = new window.Image();
    loader.onload = () => {
      if (!cancelled) setImage(loader);
    };
    loader.onerror = () => {
      if (!cancelled) setImage(null);
    };
    loader.src = dataUrl;

    return () => {
      cancelled = true;
      loader.onload = null;
      loader.onerror = null;
    };
  }, [dataUrl]);

  return image;
}

interface TokenNodeProps {
  token: TokenDTO;
  grid: GridConfig;
  isGm: boolean;
  currentUserId: string | null;
  tool: MapTool;
  stageScale: number;
  selected: boolean;
  readOnly: boolean;
  displayToken?: string;
  canInteract: boolean;
  onSelectToken?(token: TokenDTO | null): void;
  onMoveToken?(tokenId: string, x: number, y: number): void;
  onDoubleClickToken?(token: TokenDTO): void;
}

/**
 * Stop Konva event bubbling at the token so stage-level handlers never treat
 * token interactions as background clicks, drags or double clicks.
 */
function stopBubble(
  event: Konva.KonvaEventObject<MouseEvent | TouchEvent | DragEvent>,
): void {
  event.cancelBubble = true;
}

function TokenNode({
  token,
  grid,
  isGm,
  currentUserId,
  stageScale,
  selected,
  readOnly,
  displayToken,
  canInteract,
  onSelectToken,
  onMoveToken,
  onDoubleClickToken,
}: TokenNodeProps) {
  const size = Math.max(10, token.sizeCells * effectiveCellSize(grid));
  const radius = size / 2;
  const image = useAssetImage(token.imageAssetId, displayToken);
  const iconPreset = getTokenIcon(
    typeof token.meta?.icon === 'string' ? token.meta.icon : null,
  );
  const iconImage = useDataUrlImage(
    image || !iconPreset ? null : tokenIconDataUrl(iconPreset.id, iconPreset.defaultAccent),
  );

  const draggable =
    canInteract && canDragToken(token, { isGm, currentUserId });

  const showLabel = token.showLabel && stageScale >= TOKEN_LABEL_MIN_SCALE;
  const hiddenFromViewers =
    token.visibilityMode === 'gm_only' || !token.visibleOnDisplay;

  function handleClick(event: Konva.KonvaEventObject<MouseEvent | TouchEvent>) {
    event.cancelBubble = true;
    onSelectToken?.(token);
  }

  function handleDblClick(
    event: Konva.KonvaEventObject<MouseEvent | TouchEvent>,
  ) {
    event.cancelBubble = true;
    onDoubleClickToken?.(token);
  }

  function handleDragEnd(event: Konva.KonvaEventObject<DragEvent>) {
    event.cancelBubble = true;
    const node = event.target;
    const snapped = snapTokenDragEnd(node.x(), node.y(), grid);
    node.position(snapped);
    onMoveToken?.(token.id, snapped.x, snapped.y);
  }

  return (
    <Group
      id={`token-${token.id}`}
      name="map-token"
      x={token.x}
      y={token.y}
      draggable={draggable}
      onMouseDown={stopBubble}
      onMouseUp={stopBubble}
      onClick={canInteract ? handleClick : undefined}
      onTap={canInteract ? handleClick : undefined}
      onDblClick={canInteract ? handleDblClick : undefined}
      onDblTap={canInteract ? handleDblClick : undefined}
      onDragStart={draggable ? stopBubble : undefined}
      onDragMove={draggable ? stopBubble : undefined}
      onDragEnd={draggable ? handleDragEnd : undefined}
    >
      {selected ? (
        <Circle
          radius={radius + 4}
          stroke="#f59e0b"
          strokeWidth={2 / stageScale}
          listening={false}
        />
      ) : null}

      {/* Only the avatar disc rotates; labels and badges stay upright. */}
      {image ? (
        <Group
          rotation={token.rotation}
          clipFunc={(context) => {
            context.beginPath();
            context.arc(0, 0, radius, 0, Math.PI * 2, false);
            context.closePath();
          }}
        >
          <Image
            image={image}
            width={size}
            height={size}
            offsetX={radius}
            offsetY={radius}
            listening={false}
          />
        </Group>
      ) : (
        <Group rotation={token.rotation}>
          <Circle
            radius={radius}
            fill={token.color}
            stroke="#0b0d11"
            strokeWidth={2}
            listening={false}
          />
          {iconPreset ? (
            <Circle
              radius={Math.max(4, radius - 3)}
              stroke="#f8fafc"
              strokeWidth={1}
              opacity={0.28}
              listening={false}
            />
          ) : null}
          {iconPreset && iconImage ? (
            <Image
              image={iconImage}
              width={size * 0.72}
              height={size * 0.72}
              offsetX={size * 0.36}
              offsetY={size * 0.36}
              listening={false}
            />
          ) : (
            <Text
              text={tokenInitials(token.name)}
              width={size}
              height={size}
              offsetX={radius}
              offsetY={radius}
              fontSize={Math.max(9, radius * 0.72)}
              fontStyle="bold"
              align="center"
              verticalAlign="middle"
              fill="#f8fafc"
              listening={false}
            />
          )}
        </Group>
      )}

      {/* Transparent full-disc hit target: keeps the whole token clickable
          even when the avatar image is clipped or fails to load. Rendered
          above the avatar so it wins Konva hit tests across the disc. */}
      <Circle radius={radius} fill="transparent" listening={true} />


      {isGm && token.locked ? (
        <Group x={radius * 0.74} y={-radius * 0.74} listening={false}>
          <Rect
            width={14}
            height={14}
            offsetX={7}
            offsetY={7}
            fill="#f59e0b"
            cornerRadius={2}
          />
          <Text
            text="L"
            width={14}
            height={14}
            offsetX={7}
            offsetY={7}
            fontSize={9}
            fontStyle="bold"
            align="center"
            verticalAlign="middle"
            fill="#1a1204"
          />
        </Group>
      ) : null}

      {isGm && hiddenFromViewers ? (
        <Group x={-radius * 0.74} y={-radius * 0.74} listening={false}>
          <Rect
            width={14}
            height={14}
            offsetX={7}
            offsetY={7}
            fill="#64748b"
            cornerRadius={2}
          />
          <Text
            text="H"
            width={14}
            height={14}
            offsetX={7}
            offsetY={7}
            fontSize={9}
            fontStyle="bold"
            align="center"
            verticalAlign="middle"
            fill="#0b0d11"
          />
        </Group>
      ) : null}

      {showLabel ? (
        <Label y={radius + 4} listening={false}>
          <Tag
            fill="#12161d"
            stroke="#262f3d"
            cornerRadius={2}
            pointerDirection="up"
            pointerWidth={8}
            pointerHeight={5}
          />
          <Text
            text={token.name}
            fontSize={11}
            padding={5}
            fill="#e6edf6"
          />
        </Label>
      ) : null}
    </Group>
  );
}

export function TokenLayer({
  tokens,
  grid,
  isGm,
  currentUserId = null,
  tool = 'select',
  stageScale = 1,
  selectedTokenId = null,
  readOnly = false,
  displayToken,
  onSelectToken,
  onMoveToken,
  onDoubleClickToken,
}: TokenLayerProps) {
  const canInteract = !readOnly && tool === 'select';

  return (
    <Layer name="tokens" listening={canInteract}>
      {tokens.map((token) => (
        <TokenNode
          key={token.id}
          token={token}
          grid={grid}
          isGm={isGm}
          currentUserId={currentUserId}
          tool={tool}
          stageScale={stageScale}
          selected={selectedTokenId === token.id}
          readOnly={readOnly}
          displayToken={displayToken}
          canInteract={
            canInteract &&
            Boolean(onMoveToken || onSelectToken || onDoubleClickToken)
          }
          onSelectToken={onSelectToken}
          onMoveToken={onMoveToken}
          onDoubleClickToken={onDoubleClickToken}
        />
      ))}
    </Layer>
  );
}
