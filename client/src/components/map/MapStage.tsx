/**
 * Interactive Konva map stage (spec Section 5).
 *
 * Combines the full layer stack with responsive `ResizeObserver` sizing,
 * wheel zoom-to-pointer (0.15..4.0), pan via the Pan tool, middle-mouse or
 * Spacebar, and the draw/pin/fog/measure tool state machine. Viewport
 * changes are reported through `onViewportChange`; a GM-synced table
 * display can instead drive the view with the controlled `forcedViewport`
 * prop.
 *
 * Polygon fog drafts survive `mouseup`/`mouseleave` and only commit via the
 * start-vertex snap click, double click, `Enter`, or the floating
 * "Finish Polygon" bar; `Escape` (or a signal from the toolbar) cancels.
 * Entity sidebar drags land through the HTML5 `onDrop` handler which maps
 * client coordinates into world space and snaps via `snapToGrid`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent as ReactDragEvent } from 'react';
import type Konva from 'konva';
import { ZoomIn, ZoomOut } from 'lucide-react';
import {
  Circle,
  Group,
  Image,
  Layer,
  Line,
  Rect,
  Stage,
  Text,
} from 'react-konva';
import { pixelToGridCell, snapToGrid } from '@rpg-manager/shared';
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
import { columnLabel, GridLayer } from './GridLayer';
import { MapMinimap } from './MapMinimap';
import { PinLayer } from './PinLayer';
import { FALLBACK_CELL_SIZE, TokenLayer } from './TokenLayer';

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
  | 'fog_reveal_circle'
  | 'fog_hide_circle'
  | 'measure'
  | 'erase';

/** HTML5 drag-and-drop MIME type used by the entity sidebar list. */
export const ENTITY_DRAG_MIME = 'application/x-rpg-entity';

/** Payload carried by an `ENTITY_DRAG_MIME` HTML5 drag. */
export interface DraggedEntityPayload {
  entityId: string;
  name: string;
  portraitAssetId: string | null;
  ownerUserId: string | null;
}

/** Compact HUD hint per active tool (bottom-left pill). */
const TOOL_HINTS: Record<MapTool, string> = {
  select: 'Select · click tokens',
  pan: 'Pan · drag to move',
  draw_freehand: 'Freehand · drag to draw',
  draw_rect: 'Rect · drag to draw',
  draw_circle: 'Circle · drag to draw',
  draw_arrow: 'Arrow · drag to draw',
  draw_text: 'Text · click to place',
  pin: 'Pin · click to place',
  fog_reveal_brush: 'Fog reveal · drag to paint',
  fog_hide_brush: 'Fog hide · drag to paint',
  fog_reveal_rect: 'Fog reveal · drag rectangle',
  fog_hide_rect: 'Fog hide · drag rectangle',
  fog_reveal_poly: 'Fog poly · click vertices, Enter to finish',
  fog_hide_poly: 'Fog poly · click vertices, Enter to finish',
  fog_reveal_circle: 'Fog circle · drag from center',
  fog_hide_circle: 'Fog circle · drag from center',
  measure: 'Measure · drag to measure',
  erase: 'Erase · click a drawing',
};

/** Start-vertex snap radius (world px at scale 1) for closing polygons. */
const FOG_POLY_SNAP_RADIUS = 14;

/** Minimum radius (world px) for a dragged fog circle to commit. */
const FOG_CIRCLE_MIN_RADIUS = 4;

/** Double-click duplicate vertices closer than this (scaled) are dropped. */
const FOG_POLY_DBLCLICK_DEDUPE = 2;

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
 * Compass HUD visuals
 * ------------------------------------------------------------------------ */

/** Zoom step factor applied by the HUD zoom controls. */
const ZOOM_STEP = 1.25;

/** Scale-bar caliper width bounds (px) for the HUD scale readout. */
const SCALE_BAR_MIN_PX = 24;
const SCALE_BAR_MAX_PX = 96;

/**
 * Crisp vector compass rose on a 72x72 grid: double ring, 45-degree ticks,
 * four slate cardinal points with the north point and `N` letter
 * highlighted in tactical amber (`#f59e0b`).
 */
function CompassRose({
  size,
  testId,
}: {
  size: number;
  testId?: string;
}) {
  const tickCoordinates = [45, 135, 225, 315].map((angle) => {
    const rad = (angle * Math.PI) / 180;
    return {
      key: angle,
      x1: 36 + Math.cos(rad) * 21.5,
      y1: 36 + Math.sin(rad) * 21.5,
      x2: 36 + Math.cos(rad) * 26,
      y2: 36 + Math.sin(rad) * 26,
    };
  });

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 72 72"
      aria-hidden="true"
      data-testid={testId}
      className="block select-none"
    >
      <circle
        cx="36"
        cy="36"
        r="27"
        fill="#12161d"
        stroke="#334052"
        strokeWidth="2"
      />
      <circle
        cx="36"
        cy="36"
        r="21.5"
        fill="none"
        stroke="#262f3d"
        strokeWidth="1"
      />
      {tickCoordinates.map((tick) => (
        <line
          key={tick.key}
          x1={tick.x1}
          y1={tick.y1}
          x2={tick.x2}
          y2={tick.y2}
          stroke="#334052"
          strokeWidth="1.5"
        />
      ))}

      {/* East / south / west points in slate. */}
      <path d="M61 36 L36 32.5 L36 36 Z" fill="#46566d" />
      <path d="M61 36 L36 39.5 L36 36 Z" fill="#262f3d" />
      <path d="M36 61 L32.5 36 L36 36 Z" fill="#46566d" />
      <path d="M36 61 L39.5 36 L36 36 Z" fill="#262f3d" />
      <path d="M11 36 L36 32.5 L36 36 Z" fill="#46566d" />
      <path d="M11 36 L36 39.5 L36 36 Z" fill="#262f3d" />

      {/* North point highlighted in GM amber. */}
      <path d="M36 11 L32.5 36 L36 36 Z" fill="#f59e0b" />
      <path d="M36 11 L39.5 36 L36 36 Z" fill="#8a5f0a" />

      <circle
        cx="36"
        cy="36"
        r="3.5"
        fill="#12161d"
        stroke="#f59e0b"
        strokeWidth="1.5"
      />

      <text
        data-testid={testId ? `${testId}-n` : undefined}
        x="36"
        y="8"
        textAnchor="middle"
        fill="#f59e0b"
        fontSize="8.5"
        fontFamily="JetBrains Mono, IBM Plex Mono, monospace"
        fontWeight="700"
      >
        N
      </text>
      <text
        x="67"
        y="39"
        textAnchor="middle"
        fill="#67758a"
        fontSize="8"
        fontFamily="JetBrains Mono, IBM Plex Mono, monospace"
        fontWeight="700"
      >
        E
      </text>
      <text
        x="36"
        y="70"
        textAnchor="middle"
        fill="#67758a"
        fontSize="8"
        fontFamily="JetBrains Mono, IBM Plex Mono, monospace"
        fontWeight="700"
      >
        S
      </text>
      <text
        x="5"
        y="39"
        textAnchor="middle"
        fill="#67758a"
        fontSize="8"
        fontFamily="JetBrains Mono, IBM Plex Mono, monospace"
        fontWeight="700"
      >
        W
      </text>
    </svg>
  );
}

/** Caliper bar width (px) for one grid cell at the current zoom. */
function scaleBarCaliperWidth(
  scene: SceneDetailDTO,
  stageScale: number,
): number {
  const cellSize =
    scene.grid.type !== 'none' && scene.grid.cellSize > 0
      ? scene.grid.cellSize
      : FALLBACK_CELL_SIZE;
  const scaled = cellSize * stageScale;
  if (!Number.isFinite(scaled)) return SCALE_BAR_MIN_PX;
  return Math.min(SCALE_BAR_MAX_PX, Math.max(SCALE_BAR_MIN_PX, scaled));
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
  | { kind: 'fog_poly'; mode: 'reveal' | 'hide'; points: number[] }
  | { kind: 'fog_circle'; mode: 'reveal' | 'hide'; center: Point; edge: Point }
  | { kind: 'measure'; start: Point; end: Point };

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
  | { mode: 'reveal' | 'hide'; shape: 'circle'; cx: number; cy: number; r: number };

/** Commit state for an in-progress polygon, surfaced to the toolbar. */
export interface FogPolyState {
  mode: 'reveal' | 'hide';
  vertexCount: number;
}

/** Split a flat `[x0, y0, x1, y1, ...]` array into vertex points. */
function flatPointsToVertices(
  points: number[],
): Array<{ x: number; y: number }> {
  const vertices: Array<{ x: number; y: number }> = [];
  for (let index = 0; index + 1 < points.length; index += 2) {
    vertices.push({ x: points[index] as number, y: points[index + 1] as number });
  }
  return vertices;
}

/** Parse and validate an `ENTITY_DRAG_MIME` HTML5 drag payload. */
export function parseEntityDragPayload(
  dataTransfer: DataTransfer | null,
): DraggedEntityPayload | null {
  try {
    const raw = dataTransfer?.getData(ENTITY_DRAG_MIME);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DraggedEntityPayload>;
    if (typeof parsed.entityId !== 'string' || parsed.entityId.length === 0) {
      return null;
    }
    return {
      entityId: parsed.entityId,
      name: typeof parsed.name === 'string' ? parsed.name : '',
      portraitAssetId:
        typeof parsed.portraitAssetId === 'string'
          ? parsed.portraitAssetId
          : null,
      ownerUserId:
        typeof parsed.ownerUserId === 'string' ? parsed.ownerUserId : null,
    };
  } catch {
    return null;
  }
}

/** Round a measure value to one decimal for the floating readout. */
function roundMeasureValue(value: number): number {
  return Math.round(value * 10) / 10;
}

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
  /** Label shown after the scaled measure distance (e.g. `ft`, `m`). */
  measureUnitLabel?: string;
  /** World units represented by one grid cell for the measure tool. */
  measureUnitsPerCell?: number;
  /** Increment to commit the active fog polygon (toolbar Finish button). */
  finishFogPolySignal?: number;
  /** Increment to cancel the active fog polygon (toolbar Cancel button). */
  cancelFogPolySignal?: number;
  /** Live fog-polygon commit state for the toolbar's finish affordance. */
  onFogPolyStateChange?(state: FogPolyState | null): void;
  /** HTML5 entity drop from the sidebar: receives world (snapped) coords. */
  onDropEntity?(payload: DraggedEntityPayload, x: number, y: number): void;
  /** Double click / double tap on a token (edit affordance). */
  onDoubleClickToken?(token: TokenDTO): void;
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
  /**
   * Extra right offset (px) for the top-right compass pill and the
   * bottom-right minimap so both clear an open inspector drawer.
   */
  rightInsetPx?: number;
  /** Start the bottom-right minimap collapsed (workspace dock look). */
  defaultMinimapCollapsed?: boolean;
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
  measureUnitLabel = 'ft',
  measureUnitsPerCell = 5,
  finishFogPolySignal,
  cancelFogPolySignal,
  onFogPolyStateChange,
  onDropEntity,
  onDoubleClickToken,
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
  rightInsetPx = 0,
  defaultMinimapCollapsed = false,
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
  const [cursorWorld, setCursorWorld] = useState<Point | null>(null);
  const [lastMeasure, setLastMeasure] = useState<{
    start: Point;
    end: Point;
  } | null>(null);

  const sceneBackgroundAssetId = scene?.backgroundAssetId ?? null;
  const backgroundImage = useAssetImage(sceneBackgroundAssetId, displayToken);

  const onViewportChangeRef = useRef(onViewportChange);
  useEffect(() => {
    onViewportChangeRef.current = onViewportChange;
  });

  const onFogPolyStateChangeRef = useRef(onFogPolyStateChange);
  useEffect(() => {
    onFogPolyStateChangeRef.current = onFogPolyStateChange;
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

  /**
   * Report live fog-polygon commit state to the parent (toolbar) whenever the
   * active draft changes. Non-polygon drafts report `null`. Emissions are
   * deduplicated so rapid mousemove updates never spam the callback.
   */
  const lastFogPolyStateKeyRef = useRef<string | null>(null);
  const emitFogPolyState = useCallback((current: Draft | null) => {
    const key =
      current && current.kind === 'fog_poly'
        ? `${current.mode}:${current.points.length / 2}`
        : null;
    if (key === lastFogPolyStateKeyRef.current) return;
    lastFogPolyStateKeyRef.current = key;
    if (current && current.kind === 'fog_poly') {
      onFogPolyStateChangeRef.current?.({
        mode: current.mode,
        vertexCount: current.points.length / 2,
      });
    } else {
      onFogPolyStateChangeRef.current?.(null);
    }
  }, []);

  const beginDraft = useCallback(
    (next: Draft) => {
      draftRef.current = next;
      setDraft(next);
      emitFogPolyState(next);
    },
    [emitFogPolyState],
  );

  const updateDraft = useCallback(
    (next: Draft) => {
      draftRef.current = next;
      setDraft(next);
      emitFogPolyState(next);
    },
    [emitFogPolyState],
  );

  const clearDraft = useCallback(() => {
    draftRef.current = null;
    setDraft(null);
    emitFogPolyState(null);
  }, [emitFogPolyState]);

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

  /**
   * Zooms to `nextScale` while pinning the world point currently under the
   * stage centre, so the HUD zoom controls never yank the camera sideways.
   */
  const zoomAroundCenter = useCallback(
    (nextScale: number) => {
      const box = sizeRef.current;
      const view = viewportRef.current;
      const scale = clampMapScale(nextScale);
      const centerX = box.width / 2;
      const centerY = box.height / 2;
      const worldX = (centerX - view.x) / view.scale;
      const worldY = (centerY - view.y) / view.scale;
      const next: MapViewport = {
        x: centerX - worldX * scale,
        y: centerY - worldY * scale,
        scale,
      };
      applyViewport(next);
      onViewportChangeRef.current?.(next);
    },
    [applyViewport],
  );

  const handleZoomOut = useCallback(() => {
    zoomAroundCenter(viewportRef.current.scale / ZOOM_STEP);
  }, [zoomAroundCenter]);

  const handleZoomReset = useCallback(() => {
    zoomAroundCenter(1);
  }, [zoomAroundCenter]);

  const handleZoomIn = useCallback(() => {
    zoomAroundCenter(viewportRef.current.scale * ZOOM_STEP);
  }, [zoomAroundCenter]);

  const handleFitView = useCallback(() => {
    fitViewTo(scene, sizeRef.current);
  }, [fitViewTo, scene]);

  /** Minimap navigation: apply and report the requested viewport verbatim. */
  const handleMinimapNavigate = useCallback(
    (next: MapViewport) => {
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

  /* -- tool / scene change resets any in-progress draft --------------------- */

  const lastToolRef = useRef(tool);
  const lastSceneIdRef = useRef(scene?.id);
  useEffect(() => {
    if (lastToolRef.current === tool && lastSceneIdRef.current === scene?.id) {
      return;
    }
    lastToolRef.current = tool;
    lastSceneIdRef.current = scene?.id;
    clearDraft();
    setLastMeasure(null);
  }, [clearDraft, scene?.id, tool]);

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

  /* -- polygon / measure keyboard shortcuts ---------------------------------- */

  useEffect(() => {
    if (readOnly) return;

    const isTypingTarget = (target: EventTarget | null): boolean =>
      target instanceof HTMLElement &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return;
      const current = draftRef.current;
      if (event.key === 'Enter') {
        if (current && current.kind === 'fog_poly') {
          event.preventDefault();
          commitFogPoly(current);
        }
        return;
      }
      if (event.key === 'Escape') {
        if (current && current.kind === 'fog_poly') {
          clearDraft();
          return;
        }
        if (current && current.kind === 'measure') {
          clearDraft();
        }
        setLastMeasure(null);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [clearDraft, commitFogPoly, readOnly]);

  /* -- toolbar finish / cancel polygon signals ------------------------------- */

  const lastFinishFogPolySignalRef = useRef(finishFogPolySignal);
  useEffect(() => {
    if (finishFogPolySignal === undefined) return;
    if (finishFogPolySignal === lastFinishFogPolySignalRef.current) return;
    lastFinishFogPolySignalRef.current = finishFogPolySignal;
    const current = draftRef.current;
    if (current && current.kind === 'fog_poly') commitFogPoly(current);
  }, [commitFogPoly, finishFogPolySignal]);

  const lastCancelFogPolySignalRef = useRef(cancelFogPolySignal);
  useEffect(() => {
    if (cancelFogPolySignal === undefined) return;
    if (cancelFogPolySignal === lastCancelFogPolySignalRef.current) return;
    lastCancelFogPolySignalRef.current = cancelFogPolySignal;
    const current = draftRef.current;
    if (current && current.kind === 'fog_poly') clearDraft();
  }, [cancelFogPolySignal, clearDraft]);

  const handleFinishFogPoly = useCallback(() => {
    const current = draftRef.current;
    if (current && current.kind === 'fog_poly') commitFogPoly(current);
  }, [commitFogPoly]);

  const handleCancelFogPoly = useCallback(() => {
    const current = draftRef.current;
    if (current && current.kind === 'fog_poly') clearDraft();
  }, [clearDraft]);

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
        case 'fog_circle': {
          const radius = Math.hypot(
            current.edge.x - current.center.x,
            current.edge.y - current.center.y,
          );
          if (radius >= FOG_CIRCLE_MIN_RADIUS) {
            onFogOperation?.({
              id: newId(),
              mode: current.mode,
              shape: 'circle',
              cx: current.center.x,
              cy: current.center.y,
              r: radius,
            });
          }
          break;
        }
        case 'measure':
          // Measure drags commit through handleMouseUp into lastMeasure.
          break;
        case 'fog_poly':
          // Polygons only ever commit via commitFogPoly (snap click, double
          // click, Enter or the Finish button) — never clear them here.
          return;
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
            const snapRadius =
              FOG_POLY_SNAP_RADIUS / viewportRef.current.scale;
            if (
              enoughVertices &&
              Math.hypot(world.x - firstX, world.y - firstY) <= snapRadius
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
        case 'fog_reveal_circle':
        case 'fog_hide_circle':
          beginDraft({
            kind: 'fog_circle',
            mode: tool === 'fog_reveal_circle' ? 'reveal' : 'hide',
            center: world,
            edge: world,
          });
          return;
        case 'measure':
          beginDraft({ kind: 'measure', start: world, end: world });
          return;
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

      const world = pointerWorld();
      if (!world) return;

      // Track the cursor for the HUD pill and polygon rubber band.
      setCursorWorld(world);

      const current = draftRef.current;
      if (!current) return;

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
        case 'fog_circle':
          updateDraft({ ...current, edge: world });
          return;
        case 'arrow':
          updateDraft({ ...current, end: world });
          return;
        case 'measure':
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
        // Polygon drafts are click-accumulated: mouseup must never commit or
        // clear them (they finish via snap click, dblclick, Enter or Cancel).
        if (current.kind === 'fog_poly') return;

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
            case 'fog_circle':
              updateDraft({ ...current, edge: world });
              commitDraft({ ...current, edge: world });
              return;
            case 'arrow':
              updateDraft({ ...current, end: world });
              commitDraft({ ...current, end: world });
              return;
            case 'measure':
              // The finished measurement persists until the next drag,
              // Escape or a tool change.
              setLastMeasure({ start: current.start, end: world });
              clearDraft();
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
      // Only genuine stage-level clicks clear the token selection; clicks or
      // drags that ended on a token node must keep it selected.
      if (tool === 'select' && event.target === event.currentTarget) {
        onSelectToken?.(null);
      }
    },
    [
      clearDraft,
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

      // A double click lands right after a second mousedown on the same
      // spot, so drop the trailing near-identical vertex before committing.
      let points = current.points;
      if (points.length > 6) {
        const scale = viewportRef.current.scale;
        const lastX = points[points.length - 2] as number;
        const lastY = points[points.length - 1] as number;
        const prevX = points[points.length - 4] as number;
        const prevY = points[points.length - 3] as number;
        if (Math.hypot(lastX - prevX, lastY - prevY) < FOG_POLY_DBLCLICK_DEDUPE / scale) {
          points = points.slice(0, -2);
        }
      }
      commitFogPoly({ ...current, points });
    },
    [commitFogPoly],
  );

  /**
   * Leaving the stage finishes an in-flight middle-button pan and hides the
   * cursor readout, but polygon drafts survive so a slip past the canvas
   * edge never destroys collected vertices.
   */
  const handleMouseLeave = useCallback(
    (_event: Konva.KonvaEventObject<MouseEvent>) => {
      if (middlePanRef.current) {
        middlePanRef.current = null;
        onViewportChangeRef.current?.(viewportRef.current);
      }
      setCursorWorld(null);
      const current = draftRef.current;
      if (!current) return;
      if (current.kind === 'fog_poly') return;
      clearDraft();
    },
    [clearDraft],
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
      // Only genuine stage drags move the camera. Token and other node
      // drags bubble `dragend` through the stage — those must never hijack
      // the viewport with the node's own position.
      if (event.target !== event.currentTarget) return;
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

  /* -- HTML5 entity drag & drop from the sidebar ---------------------------- */

  const canDropEntity = isGm && !readOnly && Boolean(onDropEntity);

  const handleEntityDragOver = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!canDropEntity) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    },
    [canDropEntity],
  );

  const handleEntityDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!canDropEntity) return;
      const payload = parseEntityDragPayload(event.dataTransfer);
      if (!payload) return;
      event.preventDefault();

      // Map the HTML5 client coordinates into scene world space, then snap
      // to the grid when the scene has one with snapping enabled.
      const rect = event.currentTarget.getBoundingClientRect();
      const view = viewportRef.current;
      const x = (event.clientX - rect.left - view.x) / view.scale;
      const y = (event.clientY - rect.top - view.y) / view.scale;
      const snapped =
        scene && scene.grid.type !== 'none' && scene.grid.snap
          ? snapToGrid(x, y, scene.grid)
          : { x, y };
      onDropEntity?.(payload, Math.round(snapped.x), Math.round(snapped.y));
    },
    [canDropEntity, onDropEntity, scene],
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
      case 'fog_circle':
        return {
          mode: draft.mode,
          shape: 'circle',
          cx: draft.center.x,
          cy: draft.center.y,
          r: Math.hypot(
            draft.edge.x - draft.center.x,
            draft.edge.y - draft.center.y,
          ),
        };
      default:
        // Live polygons render through the dedicated overlay below.
        return null;
    }
  }, [draft]);

  /** In-progress polygon draft (drives the live overlay + finish bar). */
  const fogPolyDraft = draft && draft.kind === 'fog_poly' ? draft : null;

  /** Live or last-completed measurement for the overlay readout. */
  const measureInfo = useMemo(() => {
    const source =
      draft && draft.kind === 'measure' ? draft : lastMeasure;
    if (!source) return null;
    const dx = source.end.x - source.start.x;
    const dy = source.end.y - source.start.y;
    const px = Math.hypot(dx, dy);
    const cellSize =
      scene && scene.grid.type !== 'none' && scene.grid.cellSize > 0
        ? scene.grid.cellSize
        : FALLBACK_CELL_SIZE;
    const cells = roundMeasureValue(px / cellSize);
    const scaled = roundMeasureValue((px / cellSize) * measureUnitsPerCell);
    return { start: source.start, end: source.end, px: Math.round(px), cells, scaled };
  }, [draft, lastMeasure, measureUnitsPerCell, scene]);

  /** HUD grid-cell label under the cursor (square grids use A1 labels). */
  const hudCellLabel = useMemo(() => {
    if (!scene || scene.grid.type === 'none' || !cursorWorld) return null;
    const cell = pixelToGridCell(cursorWorld.x, cursorWorld.y, scene.grid);
    if (scene.grid.type === 'square') {
      return `CELL ${columnLabel(cell.col)}${cell.row + 1}`;
    }
    return `CELL ${cell.col}·${cell.row}`;
  }, [cursorWorld, scene]);

  /* -- render ------------------------------------------------------------------- */

  const cursor = readOnly
    ? 'default'
    : panEnabled
      ? 'grab'
      : isDrawTool(tool) || isFogTool(tool) || tool === 'pin' || tool === 'measure'
        ? 'crosshair'
        : 'default';

  if (!scene) {
    return (
      <div
        ref={containerRef}
        className="relative h-full w-full overflow-hidden bg-canvas"
        data-testid="map-stage-empty"
      >
        {readOnly ? (
          <div className="absolute inset-0 flex items-center justify-center font-mono text-xs tracking-[0.18em] text-ink-faint uppercase">
            No scene loaded
          </div>
        ) : (
          <>
            <img
              src="/art/empty-map.jpg"
              alt=""
              draggable={false}
              className="pointer-events-none absolute inset-0 h-full w-full select-none object-cover opacity-30"
            />
            <div className="absolute inset-0 flex items-center justify-center px-6">
              <div className="flex max-w-sm flex-col items-center gap-3 rounded-3xl glass-surface px-8 py-6 text-center">
                <CompassRose size={72} testId="map-empty-compass" />
                <div className="text-sm font-semibold tracking-wide text-ink">
                  No scene loaded
                </div>
                <p className="text-[11px] leading-relaxed text-slate-400">
                  Create or select a scene in the Scenes tab or filmstrip
                </p>
              </div>
            </div>
          </>
        )}
      </div>
    );
  }

  const fogColor = (mode: 'reveal' | 'hide') =>
    mode === 'reveal' ? '#38bdf8' : '#f59e0b';

  const fogPolyColor = fogPolyDraft ? fogColor(fogPolyDraft.mode) : '#38bdf8';
  const fogPolyVertices = fogPolyDraft
    ? flatPointsToVertices(fogPolyDraft.points)
    : [];

  return (
    <div
      ref={containerRef}
      className="relative h-full w-full overflow-hidden bg-canvas"
      style={{ cursor }}
      onDragOver={canDropEntity ? handleEntityDragOver : undefined}
      onDrop={canDropEntity ? handleEntityDrop : undefined}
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
        onMouseLeave={handleMouseLeave}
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
          onDoubleClickToken={onDoubleClickToken}
        />

        <FogLayer
          fog={scene.fog}
          sceneWidth={scene.width}
          sceneHeight={scene.height}
          isGm={isGm}
        />

        {fogPreview || fogPolyDraft || measureInfo ? (
          <Layer name="gm-overlay" listening={false}>
            {fogPreview?.shape === 'rect' ? (
              <Rect
                x={fogPreview.x}
                y={fogPreview.y}
                width={fogPreview.width}
                height={fogPreview.height}
                fill="transparent"
                stroke={fogColor(fogPreview.mode)}
                strokeWidth={2 / viewport.scale}
                dash={[6 / viewport.scale, 4 / viewport.scale]}
                listening={false}
              />
            ) : null}
            {fogPreview?.shape === 'brush' ? (
              <Line
                points={fogPreview.points}
                stroke={fogColor(fogPreview.mode)}
                strokeWidth={Math.max(4, fogBrushRadius * 2)}
                lineCap="round"
                lineJoin="round"
                opacity={0.55}
                listening={false}
              />
            ) : null}
            {fogPreview?.shape === 'circle' ? (
              <Circle
                x={fogPreview.cx}
                y={fogPreview.cy}
                radius={fogPreview.r}
                fill="transparent"
                stroke={fogColor(fogPreview.mode)}
                strokeWidth={2 / viewport.scale}
                dash={[6 / viewport.scale, 4 / viewport.scale]}
                listening={false}
              />
            ) : null}

            {fogPolyDraft ? (
              <>
                {/* Committed vertices so far (open polyline). */}
                <Line
                  points={fogPolyDraft.points}
                  stroke={fogPolyColor}
                  strokeWidth={2 / viewport.scale}
                  listening={false}
                />
                {/* Rubber band from the last vertex to the cursor. */}
                {cursorWorld && fogPolyDraft.points.length >= 2 ? (
                  <Line
                    points={[
                      fogPolyDraft.points[fogPolyDraft.points.length - 2] as number,
                      fogPolyDraft.points[fogPolyDraft.points.length - 1] as number,
                      cursorWorld.x,
                      cursorWorld.y,
                    ]}
                    stroke={fogPolyColor}
                    strokeWidth={1.5 / viewport.scale}
                    dash={[5 / viewport.scale, 5 / viewport.scale]}
                    opacity={0.8}
                    listening={false}
                  />
                ) : null}
                {/* Start-vertex snap ring once the polygon is closeable. */}
                {fogPolyDraft.points.length >= 6 ? (
                  <Circle
                    x={fogPolyDraft.points[0] as number}
                    y={fogPolyDraft.points[1] as number}
                    radius={FOG_POLY_SNAP_RADIUS / viewport.scale}
                    fill="transparent"
                    stroke={fogPolyColor}
                    strokeWidth={2 / viewport.scale}
                    dash={[4 / viewport.scale, 3 / viewport.scale]}
                    listening={false}
                  />
                ) : null}
                {fogPolyVertices.map((vertex, index) => (
                  <Circle
                    key={`fog-poly-vertex-${index}`}
                    x={vertex.x}
                    y={vertex.y}
                    radius={4 / viewport.scale}
                    fill={fogPolyColor}
                    listening={false}
                  />
                ))}
              </>
            ) : null}

            {measureInfo ? (
              <>
                <Line
                  points={[
                    measureInfo.start.x,
                    measureInfo.start.y,
                    measureInfo.end.x,
                    measureInfo.end.y,
                  ]}
                  stroke="#38bdf8"
                  strokeWidth={2 / viewport.scale}
                  dash={[8 / viewport.scale, 6 / viewport.scale]}
                  listening={false}
                />
                <Circle
                  x={measureInfo.start.x}
                  y={measureInfo.start.y}
                  radius={4 / viewport.scale}
                  fill="#38bdf8"
                  listening={false}
                />
                <Circle
                  x={measureInfo.end.x}
                  y={measureInfo.end.y}
                  radius={4 / viewport.scale}
                  fill="#38bdf8"
                  listening={false}
                />
                <Group
                  x={measureInfo.end.x + 12 / viewport.scale}
                  y={measureInfo.end.y - 30 / viewport.scale}
                  listening={false}
                >
                  <Rect
                    width={230}
                    height={22}
                    fill="#12161d"
                    stroke="#262f3d"
                    strokeWidth={1}
                    cornerRadius={2}
                    listening={false}
                  />
                  <Text
                    text={`${measureInfo.scaled} ${measureUnitLabel} · ${measureInfo.cells} cells · ${measureInfo.px} px`}
                    x={8}
                    y={6}
                    fontSize={12}
                    fontFamily="JetBrains Mono, IBM Plex Mono, monospace"
                    fill="#38bdf8"
                    listening={false}
                  />
                </Group>
              </>
            ) : null}
          </Layer>
        ) : null}
      </Stage>

      {/* Read-only table displays show none of the interaction HUD. */}
      {!readOnly ? (
        <>
          {/* Bottom-left coordinate pill. */}
          <div
            data-testid="map-hud"
            className="pointer-events-none absolute bottom-[74px] left-5 z-20 flex max-w-[70%] items-center gap-2 rounded-full glass-surface px-3 py-1 text-[11px] text-slate-300"
          >
            <span className="truncate font-medium text-gm">
              {TOOL_HINTS[tool]}
            </span>
            <span aria-hidden="true" className="text-white/25">
              |
            </span>
            <span data-testid="map-hud-cursor" className="tnum">
              {cursorWorld
                ? `${Math.round(cursorWorld.x)}, ${Math.round(cursorWorld.y)}`
                : '—, —'}
            </span>
            {hudCellLabel ? (
              <span data-testid="map-hud-cell" className="tnum">
                {hudCellLabel}
              </span>
            ) : null}
            <span aria-hidden="true" className="text-white/25">
              |
            </span>
            <span data-testid="map-hud-zoom" className="tnum">
              {Math.round(viewport.scale * 100)}%
            </span>
          </div>

          {/* Top-right compass & scale pill. */}
          <div
            data-testid="map-compass-hud"
            className="absolute top-5 z-20 flex items-center gap-2.5 rounded-2xl glass-surface p-2"
            style={{ right: 20 + rightInsetPx }}
          >
            <CompassRose size={48} testId="map-compass-rose" />
            <div
              data-testid="map-scale-bar"
              className="flex flex-col items-end gap-1 pb-1"
            >
              <span className="tnum text-[10px] font-medium tracking-wide text-slate-300 uppercase">
                1 sq = {measureUnitsPerCell} {measureUnitLabel}
              </span>
              <div
                data-testid="map-scale-caliper"
                aria-hidden="true"
                className="h-[6px] rounded-t-sm border-x-2 border-t-2 border-gm/80"
                style={{ width: scaleBarCaliperWidth(scene, viewport.scale) }}
              />
            </div>
          </div>

          {/* Bottom-right navigation minimap (above the zoom pill). */}
          <div
            className="absolute bottom-[72px] z-20"
            style={{ right: 20 + rightInsetPx }}
          >
            <MapMinimap
              scene={scene}
              viewport={viewport}
              stageSize={size}
              displayToken={displayToken}
              onNavigate={handleMinimapNavigate}
              defaultCollapsed={defaultMinimapCollapsed}
            />
          </div>

          {/* Bottom-right zoom pill. */}
          <div
            data-testid="map-zoom-controls"
            className="absolute right-5 bottom-5 z-20 flex h-11 items-center gap-1.5 rounded-full glass-surface px-3"
          >
            <button
              type="button"
              className="flex h-8 w-8 items-center justify-center rounded-full text-slate-300 transition hover:bg-white/10 hover:text-white"
              aria-label="Zoom out"
              onClick={handleZoomOut}
            >
              <ZoomOut size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="tnum flex h-8 items-center justify-center rounded-full px-2.5 text-[11px] font-semibold text-slate-300 transition hover:bg-white/10 hover:text-white"
              aria-label="Reset zoom to 100%"
              onClick={handleZoomReset}
            >
              100%
            </button>
            <button
              type="button"
              className="flex h-8 w-8 items-center justify-center rounded-full text-slate-300 transition hover:bg-white/10 hover:text-white"
              aria-label="Zoom in"
              onClick={handleZoomIn}
            >
              <ZoomIn size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="flex h-8 items-center justify-center rounded-full px-2.5 text-[11px] font-semibold text-slate-300 transition hover:bg-white/10 hover:text-white"
              aria-label="Fit map to view"
              onClick={handleFitView}
            >
              Fit
            </button>
          </div>

          {fogPolyDraft ? (
            <div
              data-testid="map-fog-poly-bar"
              className="absolute bottom-[88px] left-1/2 z-30 flex -translate-x-1/2 items-center gap-3 rounded-full glass-surface-strong px-4 py-1.5"
            >
              <span className="text-[11px] font-medium tracking-wide text-slate-300 uppercase">
                {fogPolyDraft.mode === 'reveal' ? 'Fog reveal poly' : 'Fog hide poly'}{' '}
                · {fogPolyDraft.points.length / 2} pts
              </span>
              <button
                type="button"
                className="flex h-7 items-center rounded-full bg-white/10 px-3 text-[11px] font-semibold text-white transition hover:bg-white/20"
                onClick={handleFinishFogPoly}
              >
                Finish Polygon
              </button>
              <button
                type="button"
                className="flex h-7 items-center rounded-full px-3 text-[11px] font-semibold text-slate-300 transition hover:bg-white/10 hover:text-white"
                onClick={handleCancelFogPoly}
              >
                Cancel
              </button>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
