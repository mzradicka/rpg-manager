/**
 * Interactive Konva map stage (spec Section 5).
 *
 * Combines the full layer stack with responsive `ResizeObserver` sizing,
 * wheel zoom-to-pointer (0.15..4.0), pan via the Pan tool, middle-mouse or
 * Spacebar, and the draw/pin/fog tool state machine. Viewport changes are
 * reported through `onViewportChange`; a GM-synced table display can instead
 * drive the view with the controlled `forcedViewport` prop.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type Konva from 'konva';
import { Image, Layer, Line, Rect, Stage } from 'react-konva';
import type {
  CreateDrawingInput,
  FogOperation,
  MapPinDTO,
  SceneDetailDTO,
  TokenDTO,
} from '@rpg-manager/shared';
import { useAssetImage, type DisplayViewport } from '../../hooks/useCampaignSocket';
import { DrawingLayer, type DrawingPreview } from './DrawingLayer';
import { FogLayer } from './FogLayer';
import { GridLayer } from './GridLayer';
import { PinLayer } from './PinLayer';
import { TokenLayer } from './TokenLayer';

/* --------------------------------------------------------------------------
 * Tool model
 * ------------------------------------------------------------------------ */

export type MapTool =
  | 'select'
  | 'pan'
  | 'draw_freehand'
  | 'draw_rect'
  | 'draw_circle'
  | 'draw_arrow'
  | 'draw_text'
  | 'pin'
  | 'fog_reveal_brush'
  | 'fog_hide_brush'
  | 'fog_reveal_rect'
  | 'fog_hide_rect'
  | 'fog_reveal_poly'
  | 'fog_hide_poly'
  | 'erase';

export interface MapViewport {
  x: number;
  y: number;
  scale: number;
}

export const MAP_SCALE_MIN = 0.15;
export const MAP_SCALE_MAX = 4.0;

export function clampMapScale(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1;
  return Math.min(MAP_SCALE_MAX, Math.max(MAP_SCALE_MIN, scale));
}

/* --------------------------------------------------------------------------
 * Draft (in-progress tool) model
 * ------------------------------------------------------------------------ */

interface Point {
  x: number;
  y: number;
}

type Draft =
  | { kind: 'freehand'; points: number[] }
  | { kind: 'rect'; origin: Point; corner: Point }
  | { kind: 'circle'; center: Point; edge: Point }
  | { kind: 'arrow'; start: Point; end: Point }
  | { kind: 'fog_rect'; mode: 'reveal' | 'hide'; origin: Point; corner: Point }
  | { kind: 'fog_brush'; mode: 'reveal' | 'hide'; points: number[] }
  | { kind: 'fog_poly'; mode: 'reveal' | 'hide'; points: number[] };

type FogPreview =
  | {
      mode: 'reveal' | 'hide';
      shape: 'rect';
      x: number;
      y: number;
      width: number;
      height: number;
    }
  | { mode: 'reveal' | 'hide'; shape: 'brush'; points: number[] }
  | { mode: 'reveal' | 'hide'; shape: 'polygon'; points: number[] };

function newId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  return `local-${Math.random().toString(36).slice(2, 10)}`;
}

function isDrawTool(tool: MapTool): boolean {
  return (
    tool === 'draw_freehand' ||
    tool === 'draw_rect' ||
    tool === 'draw_circle' ||
    tool === 'draw_arrow' ||
    tool === 'draw_text'
  );
}

function isFogTool(tool: MapTool): boolean {
  return tool.startsWith('fog_');
}

/* --------------------------------------------------------------------------
 * Props
 * ------------------------------------------------------------------------ */

export interface MapStageProps {
  scene: SceneDetailDTO | null;
  isGm: boolean;
  /** Fully controlled, non-interactive mode (table display). */
  readOnly?: boolean;
  displayToken?: string;
  currentUserId?: string | null;
  tool?: MapTool;
  drawColor?: string;
  strokeWidth?: number;
  fogBrushRadius?: number;
  selectedTokenId?: string | null;
  /** Viewport pushed from the GM; applied verbatim for matching scenes. */
  forcedViewport?: DisplayViewport | null;
  /** Increment to re-fit the scene into the container (toolbar Fit View). */
  fitViewSignal?: number;
  onViewportChange?(viewport: MapViewport): void;
  onSelectToken?(token: TokenDTO | null): void;
  onMoveToken?(tokenId: string, x: number, y: number): void;
  onAddDrawing?(drawing: CreateDrawingInput): void;
  onDeleteDrawing?(drawingId: string): void;
  onPlacePin?(x: number, y: number): void;
  onFogOperation?(operation: FogOperation): void;
  onOpenPinScene?(pin: MapPinDTO): void;
  onOpenPinEntity?(pin: MapPinDTO): void;
  onEditPin?(pin: MapPinDTO): void;
}

const FIT_PADDING_FACTOR = 0.96;

export function MapStage({
  scene,
  isGm,
  readOnly = false,
  displayToken,
  currentUserId = null,
  tool = 'select',
  drawColor = '#f59e0b',
  strokeWidth = 3,
  fogBrushRadius = 40,
  selectedTokenId = null,
  forcedViewport = null,
  fitViewSignal,
  onViewportChange,
  onSelectToken,
  onMoveToken,
  onAddDrawing,
  onDeleteDrawing,
  onPlacePin,
  onFogOperation,
  onOpenPinScene,
  onOpenPinEntity,
  onEditPin,
}: MapStageProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<Konva.Stage | null>(null);

  const [size, setSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const sizeRef = useRef(size);

  const [viewport, setViewport] = useState<MapViewport>({
    x: 0,
    y: 0,
    scale: 1,
  });
  const viewportRef = useRef(viewport);

  const [spaceHeld, setSpaceHeld] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const middlePanRef = useRef<Point | null>(null);
  const hasFittedRef = useRef(false);

  const sceneBackgroundAssetId = scene?.backgroundAssetId ?? null;
  const backgroundImage = useAssetImage(sceneBackgroundAssetId, displayToken);

  const onViewportChangeRef = useRef(onViewportChange);
  useEffect(() => {
    onViewportChangeRef.current = onViewportChange;
  });

  /* -- viewport + draft plumbing -------------------------------------------- */

  const applyViewport = useCallback((next: MapViewport) => {
    viewportRef.current = next;
    setViewport(next);
  }, []);

  const applySize = useCallback((next: { width: number; height: number }) => {
    sizeRef.current = next;
    setSize(next);
  }, []);

  const beginDraft = useCallback((next: Draft) => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  const updateDraft = useCallback((next: Draft) => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  const clearDraft = useCallback(() => {
    draftRef.current = null;
    setDraft(null);
  }, []);

  const fitViewTo = useCallback(
    (target: SceneDetailDTO | null, box: { width: number; height: number }) => {
      if (!target || box.width <= 0 || box.height <= 0) return;
      const scale =
        Math.min(box.width / target.width, box.height / target.height) *
        FIT_PADDING_FACTOR;
      const next: MapViewport = {
        x: (box.width - target.width * scale) / 2,
        y: (box.height - target.height * scale) / 2,
        scale,
      };
      hasFittedRef.current = true;
      applyViewport(next);
      onViewportChangeRef.current?.(next);
    },
    [applyViewport],
  );

  /* -- responsive sizing ----------------------------------------------------- */

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;

    const measure = () => {
      const rect = element.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        applySize({ width: rect.width, height: rect.height });
      }
    };
    measure();

    if (typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) applySize({ width, height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [applySize]);

  /* -- fit on scene change / first measurement / fit signal ----------------- */

  useEffect(() => {
    // A fresh scene always starts fitted; a synced GM viewport may override.
    hasFittedRef.current = false;
    fitViewTo(scene, sizeRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene?.id]);

  useEffect(() => {
    const box = sizeRef.current;
    if (box.width <= 0 || box.height <= 0) return;
    if (hasFittedRef.current) return;
    fitViewTo(scene, box);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size.width, size.height, scene?.id]);

  useEffect(() => {
    const forced = forcedViewport;
    if (!forced) return;
    if (scene && forced.sceneId !== scene.id) return;
    hasFittedRef.current = true;
    applyViewport({
      x: forced.x,
      y: forced.y,
      scale: clampMapScale(forced.scale),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forcedViewport, scene?.id]);

  const lastFitSignalRef = useRef(fitViewSignal);
  useEffect(() => {
    if (fitViewSignal === undefined) return;
    if (fitViewSignal === lastFitSignalRef.current) return;
    lastFitSignalRef.current = fitViewSignal;
    fitViewTo(scene, sizeRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitViewSignal]);

  /* -- spacebar pan ---------------------------------------------------------- */

  useEffect(() => {
    if (readOnly) return;

    const isTypingTarget = (target: EventTarget | null): boolean =>
      target instanceof HTMLElement &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || isTypingTarget(event.target)) return;
      event.preventDefault();
      setSpaceHeld(true);
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return;
      setSpaceHeld(false);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [readOnly]);

  /* -- pointer helpers -------------------------------------------------------- */

  const pointerWorld = useCallback((): Point | null => {
    const stage = stageRef.current;
    if (!stage) return null;
    const pointer = stage.getPointerPosition();
    if (!pointer) return null;
    const view = viewportRef.current;
    return {
      x: (pointer.x - view.x) / view.scale,
      y: (pointer.y - view.y) / view.scale,
    };
  }, []);

  const panEnabled = !readOnly && (tool === 'pan' || spaceHeld);

  /* -- stage interaction ------------------------------------------------------ */

  const commitFogPoly = useCallback(
    (current: Extract<Draft, { kind: 'fog_poly' }>) => {
      if (current.points.length >= 6) {
        onFogOperation?.({
          id: newId(),
          mode: current.mode,
          shape: 'polygon',
          points: current.points,
        });
      }
      clearDraft();
    },
    [clearDraft, onFogOperation],
  );

  const commitDraft = useCallback(
    (current: Draft) => {
      switch (current.kind) {
        case 'freehand': {
          if (current.points.length >= 4) {
            onAddDrawing?.({
              kind: 'freehand',
              data: {
                points: current.points,
                stroke: drawColor,
                strokeWidth,
              },
            });
          }
          break;
        }
        case 'rect': {
          const x = Math.min(current.origin.x, current.corner.x);
          const y = Math.min(current.origin.y, current.corner.y);
          const width = Math.abs(current.corner.x - current.origin.x);
          const height = Math.abs(current.corner.y - current.origin.y);
          if (width > 2 && height > 2) {
            onAddDrawing?.({
              kind: 'rect',
              data: {
                x,
                y,
                width,
                height,
                stroke: drawColor,
                strokeWidth,
                fill: 'transparent',
              },
            });
          }
          break;
        }
        case 'circle': {
          const radius = Math.hypot(
            current.edge.x - current.center.x,
            current.edge.y - current.center.y,
          );
          if (radius > 2) {
            onAddDrawing?.({
              kind: 'circle',
              data: {
                x: current.center.x,
                y: current.center.y,
                radius,
                stroke: drawColor,
                strokeWidth,
                fill: 'transparent',
              },
            });
          }
          break;
        }
        case 'arrow': {
          const dx = current.end.x - current.start.x;
          const dy = current.end.y - current.start.y;
          if (Math.hypot(dx, dy) > 4) {
            onAddDrawing?.({
              kind: 'arrow',
              data: {
                points: [
                  current.start.x,
                  current.start.y,
                  current.end.x,
                  current.end.y,
                ],
                stroke: drawColor,
                strokeWidth,
              },
            });
          }
          break;
        }
        case 'fog_rect': {
          const x = Math.min(current.origin.x, current.corner.x);
          const y = Math.min(current.origin.y, current.corner.y);
          const width = Math.abs(current.corner.x - current.origin.x);
          const height = Math.abs(current.corner.y - current.origin.y);
          if (width > 1 && height > 1) {
            onFogOperation?.({
              id: newId(),
              mode: current.mode,
              shape: 'rect',
              x,
              y,
              width,
              height,
            });
          }
          break;
        }
        case 'fog_brush': {
          if (current.points.length >= 2) {
            onFogOperation?.({
              id: newId(),
              mode: current.mode,
              shape: 'brush',
              points: current.points,
              radius: fogBrushRadius,
            });
          }
          break;
        }
        case 'fog_poly':
          break;
      }
      clearDraft();
    },
    [clearDraft, drawColor, fogBrushRadius, onAddDrawing, onFogOperation, strokeWidth],
  );

  const handleMouseDown = useCallback(
    (event: Konva.KonvaEventObject<MouseEvent>) => {
      if (readOnly) return;

      if (event.evt.button === 1) {
        event.evt.preventDefault();
        middlePanRef.current = { x: event.evt.clientX, y: event.evt.clientY };
        return;
      }
      if (event.evt.button !== 0 || panEnabled) return;

      const world = pointerWorld();
      if (!world) return;

      switch (tool) {
        case 'draw_freehand':
          beginDraft({ kind: 'freehand', points: [world.x, world.y] });
          return;
        case 'draw_rect':
          beginDraft({ kind: 'rect', origin: world, corner: world });
          return;
        case 'draw_circle':
          beginDraft({ kind: 'circle', center: world, edge: world });
          return;
        case 'draw_arrow':
          beginDraft({ kind: 'arrow', start: world, end: world });
          return;
        case 'fog_reveal_rect':
        case 'fog_hide_rect':
          beginDraft({
            kind: 'fog_rect',
            mode: tool === 'fog_reveal_rect' ? 'reveal' : 'hide',
            origin: world,
            corner: world,
          });
          return;
        case 'fog_reveal_brush':
        case 'fog_hide_brush':
          beginDraft({
            kind: 'fog_brush',
            mode: tool === 'fog_reveal_brush' ? 'reveal' : 'hide',
            points: [world.x, world.y],
          });
          return;
        case 'fog_reveal_poly':
        case 'fog_hide_poly': {
          const mode = tool === 'fog_reveal_poly' ? 'reveal' : 'hide';
          const existing = draftRef.current;
          if (existing && existing.kind === 'fog_poly' && existing.mode === mode) {
            const firstX = existing.points[0] as number;
            const firstY = existing.points[1] as number;
            const enoughVertices = existing.points.length >= 6;
            if (
              enoughVertices &&
              Math.hypot(world.x - firstX, world.y - firstY) < 12
            ) {
              commitFogPoly(existing);
              return;
            }
            updateDraft({
              ...existing,
              points: [...existing.points, world.x, world.y],
            });
          } else {
            beginDraft({
              kind: 'fog_poly',
              mode,
              points: [world.x, world.y],
            });
          }
          return;
        }
        default:
          return;
      }
    },
    [
      beginDraft,
      commitFogPoly,
      panEnabled,
      pointerWorld,
      readOnly,
      tool,
      updateDraft,
    ],
  );

  const handleMouseMove = useCallback(
    (event: Konva.KonvaEventObject<MouseEvent>) => {
      if (middlePanRef.current && !readOnly) {
        const last = middlePanRef.current;
        const view = viewportRef.current;
        applyViewport({
          ...view,
          x: view.x + (event.evt.clientX - last.x),
          y: view.y + (event.evt.clientY - last.y),
        });
        middlePanRef.current = {
          x: event.evt.clientX,
          y: event.evt.clientY,
        };
        return;
      }

      const current = draftRef.current;
      if (!current) return;

      const world = pointerWorld();
      if (!world) return;

      switch (current.kind) {
        case 'freehand':
        case 'fog_brush':
          updateDraft({
            ...current,
            points: [...current.points, world.x, world.y],
          });
          return;
        case 'rect':
        case 'fog_rect':
          updateDraft({ ...current, corner: world });
          return;
        case 'circle':
          updateDraft({ ...current, edge: world });
          return;
        case 'arrow':
          updateDraft({ ...current, end: world });
          return;
        default:
          return;
      }
    },
    [applyViewport, pointerWorld, readOnly, updateDraft],
  );

  const handleMouseUp = useCallback(
    (event: Konva.KonvaEventObject<MouseEvent>) => {
      if (middlePanRef.current) {
        middlePanRef.current = null;
        onViewportChangeRef.current?.(viewportRef.current);
        return;
      }
      if (event.evt.button !== 0) return;

      const current = draftRef.current;
      if (current) {
        const world = pointerWorld();
        if (world) {
          switch (current.kind) {
            case 'rect':
            case 'fog_rect':
              updateDraft({ ...current, corner: world });
              commitDraft({ ...current, corner: world });
              return;
            case 'circle':
              updateDraft({ ...current, edge: world });
              commitDraft({ ...current, edge: world });
              return;
            case 'arrow':
              updateDraft({ ...current, end: world });
              commitDraft({ ...current, end: world });
              return;
            default:
              commitDraft(current);
              return;
          }
        }
        commitDraft(current);
        return;
      }

      if (readOnly || panEnabled) return;

      const world = pointerWorld();
      if (!world) return;

      if (tool === 'draw_text' && isGm) {
        const text = window.prompt('Annotation text', '');
        if (text && text.trim()) {
          onAddDrawing?.({
            kind: 'text',
            data: {
              x: world.x,
              y: world.y,
              text: text.trim(),
              fontSize: 18,
              stroke: drawColor,
              strokeWidth: 1,
            },
          });
        }
        return;
      }
      if (tool === 'pin' && isGm) {
        onPlacePin?.(world.x, world.y);
        return;
      }
      if (tool === 'select') {
        onSelectToken?.(null);
      }
    },
    [
      commitDraft,
      drawColor,
      isGm,
      onAddDrawing,
      onPlacePin,
      onSelectToken,
      panEnabled,
      pointerWorld,
      readOnly,
      tool,
      updateDraft,
    ],
  );

  const handleDblClick = useCallback(
    (event: Konva.KonvaEventObject<MouseEvent>) => {
      const current = draftRef.current;
      if (!current || current.kind !== 'fog_poly') return;
      event.cancelBubble = true;
      commitFogPoly(current);
    },
    [commitFogPoly],
  );

  const handleWheel = useCallback(
    (event: Konva.KonvaEventObject<WheelEvent>) => {
      if (readOnly) return;
      event.evt.preventDefault();

      const stage = stageRef.current;
      if (!stage) return;
      const pointer = stage.getPointerPosition();
      if (!pointer) return;

      const view = viewportRef.current;
      const factor = Math.exp(-event.evt.deltaY * 0.0018);
      const scale = clampMapScale(view.scale * factor);
      const worldX = (pointer.x - view.x) / view.scale;
      const worldY = (pointer.y - view.y) / view.scale;
      const next: MapViewport = {
        x: pointer.x - worldX * scale,
        y: pointer.y - worldY * scale,
        scale,
      };
      applyViewport(next);
      onViewportChangeRef.current?.(next);
    },
    [applyViewport, readOnly],
  );

  const handleStageDragEnd = useCallback(
    (event: Konva.KonvaEventObject<DragEvent>) => {
      const node = event.target as Konva.Stage;
      const next: MapViewport = {
        x: node.x(),
        y: node.y(),
        scale: node.scaleX(),
      };
      applyViewport(next);
      onViewportChangeRef.current?.(next);
    },
    [applyViewport],
  );

  /* -- live previews ----------------------------------------------------------- */

  const drawingPreview = useMemo<DrawingPreview | null>(() => {
    if (!draft) return null;
    switch (draft.kind) {
      case 'freehand':
        return {
          kind: 'freehand',
          data: { points: draft.points, stroke: drawColor, strokeWidth },
        };
      case 'rect':
        return {
          kind: 'rect',
          data: {
            x: Math.min(draft.origin.x, draft.corner.x),
            y: Math.min(draft.origin.y, draft.corner.y),
            width: Math.abs(draft.corner.x - draft.origin.x),
            height: Math.abs(draft.corner.y - draft.origin.y),
            stroke: drawColor,
            strokeWidth,
            fill: 'transparent',
          },
        };
      case 'circle':
        return {
          kind: 'circle',
          data: {
            x: draft.center.x,
            y: draft.center.y,
            radius: Math.hypot(
              draft.edge.x - draft.center.x,
              draft.edge.y - draft.center.y,
            ),
            stroke: drawColor,
            strokeWidth,
            fill: 'transparent',
          },
        };
      case 'arrow':
        return {
          kind: 'arrow',
          data: {
            points: [
              draft.start.x,
              draft.start.y,
              draft.end.x,
              draft.end.y,
            ],
            stroke: drawColor,
            strokeWidth,
          },
        };
      default:
        return null;
    }
  }, [draft, drawColor, strokeWidth]);

  const fogPreview = useMemo<FogPreview | null>(() => {
    if (!draft) return null;
    switch (draft.kind) {
      case 'fog_rect':
        return {
          mode: draft.mode,
          shape: 'rect',
          x: Math.min(draft.origin.x, draft.corner.x),
          y: Math.min(draft.origin.y, draft.corner.y),
          width: Math.abs(draft.corner.x - draft.origin.x),
          height: Math.abs(draft.corner.y - draft.origin.y),
        };
      case 'fog_brush':
        return { mode: draft.mode, shape: 'brush', points: draft.points };
      case 'fog_poly':
        return { mode: draft.mode, shape: 'polygon', points: draft.points };
      default:
        return null;
    }
  }, [draft]);

  /* -- render ------------------------------------------------------------------- */

  const cursor = readOnly
    ? 'default'
    : panEnabled
      ? 'grab'
      : isDrawTool(tool) || isFogTool(tool) || tool === 'pin'
        ? 'crosshair'
        : 'default';

  if (!scene) {
    return (
      <div
        ref={containerRef}
        className="relative h-full w-full overflow-hidden bg-canvas"
        data-testid="map-stage-empty"
      >
        <div className="absolute inset-0 flex items-center justify-center font-mono text-xs tracking-[0.18em] text-ink-faint uppercase">
          No scene loaded
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="relative h-full w-full overflow-hidden bg-canvas"
      style={{ cursor }}
    >
      <Stage
        ref={stageRef}
        width={size.width}
        height={size.height}
        x={viewport.x}
        y={viewport.y}
        scaleX={viewport.scale}
        scaleY={viewport.scale}
        draggable={panEnabled}
        listening={!readOnly}
        onDragEnd={handleStageDragEnd}
        onWheel={handleWheel}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onDblClick={handleDblClick}
        onMouseLeave={clearDraft}
      >
        <Layer name="background" listening={false}>
          <Rect
            x={0}
            y={0}
            width={scene.width}
            height={scene.height}
            fill={scene.backgroundColor}
            listening={false}
          />
          {backgroundImage ? (
            <Image
              image={backgroundImage}
              width={scene.width}
              height={scene.height}
              listening={false}
            />
          ) : null}
        </Layer>

        {scene.grid.type !== 'none' ? (
          <GridLayer
            grid={scene.grid}
            sceneWidth={scene.width}
            sceneHeight={scene.height}
            stageScale={viewport.scale}
          />
        ) : null}

        <DrawingLayer
          drawings={scene.drawings}
          tool={tool}
          isGm={isGm}
          currentUserId={currentUserId}
          preview={drawingPreview}
          onDeleteDrawing={readOnly ? undefined : onDeleteDrawing}
        />

        <PinLayer
          pins={scene.pins}
          isGm={isGm}
          tool={tool}
          stageScale={viewport.scale}
          onOpenScene={onOpenPinScene}
          onOpenEntity={onOpenPinEntity}
          onSelectPin={onEditPin}
        />

        <TokenLayer
          tokens={scene.tokens}
          grid={scene.grid}
          isGm={isGm}
          currentUserId={currentUserId}
          tool={tool}
          stageScale={viewport.scale}
          selectedTokenId={selectedTokenId}
          readOnly={readOnly}
          displayToken={displayToken}
          onSelectToken={onSelectToken}
          onMoveToken={onMoveToken}
        />

        <FogLayer
          fog={scene.fog}
          sceneWidth={scene.width}
          sceneHeight={scene.height}
          isGm={isGm}
        />

        {fogPreview ? (
          <Layer name="gm-overlay" listening={false}>
            {fogPreview.shape === 'rect' ? (
              <Rect
                x={fogPreview.x}
                y={fogPreview.y}
                width={fogPreview.width}
                height={fogPreview.height}
                fill="transparent"
                stroke={fogPreview.mode === 'reveal' ? '#38bdf8' : '#f59e0b'}
                strokeWidth={2 / viewport.scale}
                dash={[6 / viewport.scale, 4 / viewport.scale]}
                listening={false}
              />
            ) : null}
            {fogPreview.shape === 'brush' ? (
              <Line
                points={fogPreview.points}
                stroke={fogPreview.mode === 'reveal' ? '#38bdf8' : '#f59e0b'}
                strokeWidth={Math.max(4, fogBrushRadius * 2)}
                lineCap="round"
                lineJoin="round"
                opacity={0.55}
                listening={false}
              />
            ) : null}
            {fogPreview.shape === 'polygon' ? (
              <Line
                points={fogPreview.points}
                closed
                fill="transparent"
                stroke={fogPreview.mode === 'reveal' ? '#38bdf8' : '#f59e0b'}
                strokeWidth={2 / viewport.scale}
                dash={[6 / viewport.scale, 4 / viewport.scale]}
                opacity={0.8}
                listening={false}
              />
            ) : null}
          </Layer>
        ) : null}
      </Stage>
    </div>
  );
}
