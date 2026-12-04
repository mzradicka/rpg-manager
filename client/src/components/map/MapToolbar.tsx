/**
 * Grouped tactical map toolbar (spec Section 1 aesthetic).
 *
 * Navigate / draw / pin / fog / grid controls live in compact groups and
 * popovers so the strip stays readable without sacrificing any action. While
 * a grouped tool family is active (draw/erase, fog, measure) a contextual
 * sub-bar mounts directly beneath the toolbar with every family control
 * inline — and the matching popover unmounts, so no control (Draw color,
 * Stroke width, Fog brush radius, fog mode buttons, fog of war toggles,
 * Measure scale…) ever exists twice.
 * The GM staging banner, Fit View and "Sync Display Viewport" actions keep
 * their original labels so existing table-display and workspace tests stay
 * stable.
 */

import { useState } from 'react';
import {
  ArrowUpRight,
  Brush,
  ChevronDown,
  Circle as CircleIcon,
  Crosshair,
  Eraser,
  Eye,
  EyeOff,
  Grid3x3,
  Hand,
  Hexagon,
  Lock,
  MapPin,
  Maximize,
  MonitorUp,
  MousePointer2,
  Pencil,
  Radio,
  Redo2,
  RotateCcw,
  Ruler,
  Square as SquareIcon,
  Type as TypeIcon,
  Undo2,
} from 'lucide-react';
import type {
  GridConfig,
  GridType,
  SceneDetailDTO,
} from '@rpg-manager/shared';
import type { MapTool } from './MapStage';

export interface MapToolbarProps {
  isGm: boolean;
  /** Campaign `settings.allowPlayerDrawing` — enables the draw group. */
  canDraw?: boolean;
  tool: MapTool;
  onToolChange(tool: MapTool): void;
  scene: SceneDetailDTO | null;
  activeSceneId: string | null;
  drawColor: string;
  onDrawColorChange(color: string): void;
  strokeWidth: number;
  onStrokeWidthChange(px: number): void;
  fogBrushRadius: number;
  onFogBrushRadiusChange(px: number): void;
  fogEnabled: boolean;
  onFogToggle(enabled: boolean): void;
  onFogResetHidden(): void;
  onGridChange(grid: GridConfig): void;
  onFitView(): void;
  onSyncDisplayViewport(): void;
  onActivateScene(sceneId: string): void;

  /* -- Optional undo/redo + extended GM affordances ---------------------- */
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?(): void;
  onRedo?(): void;
  onFogRevealAll?(): void;
  /** Live fog-polygon draft state, surfaced inline while drawing. */
  activeFogPoly?: { mode: 'reveal' | 'hide'; vertexCount: number } | null;
  onFinishPolygon?(): void;
  onCancelPolygon?(): void;
  /** World units represented by one grid cell for the measure tool. */
  measureUnitsPerCell?: number;
  /** Label shown after the scaled measure distance (e.g. `ft`, `m`). */
  measureUnitLabel?: string;
  onMeasureConfigChange?(unitsPerCell: number, unitLabel: string): void;
}

const STROKE_WIDTH_OPTIONS = [2, 4, 8];

/** Quick-pick swatches shown in the contextual draw sub-bar. */
const DRAW_SWATCHES = ['#f59e0b', '#38bdf8', '#34d399', '#f87171', '#ffffff'];

const MEASURE_PRESETS = [
  { value: '5:ft', label: '5 ft', unitsPerCell: 5, unitLabel: 'ft' },
  { value: '10:ft', label: '10 ft', unitsPerCell: 10, unitLabel: 'ft' },
  { value: '1:m', label: '1 m', unitsPerCell: 1, unitLabel: 'm' },
] as const;

function toolButtonClass(active: boolean): string {
  return active
    ? 'tactical-btn border-player bg-player-soft text-player'
    : 'tactical-btn';
}

function drawToolLabel(tool: MapTool): string {
  switch (tool) {
    case 'draw_freehand':
      return 'Freehand';
    case 'draw_rect':
      return 'Rect';
    case 'draw_circle':
      return 'Circle';
    case 'draw_arrow':
      return 'Arrow';
    case 'draw_text':
      return 'Text';
    case 'erase':
      return 'Erase';
    default:
      return 'Draw';
  }
}

/** Fog tools are mode-prefixed: `fog_reveal_*` vs `fog_hide_*`. */
function fogModeOf(tool: MapTool): 'reveal' | 'hide' {
  return tool.startsWith('fog_hide') ? 'hide' : 'reveal';
}

/** Shape of the active fog tool; preserved when switching reveal/hide mode. */
function fogShapeOf(
  tool: MapTool,
): 'brush' | 'rect' | 'circle' | 'poly' {
  if (tool === 'fog_reveal_brush' || tool === 'fog_hide_brush') return 'brush';
  if (tool === 'fog_reveal_rect' || tool === 'fog_hide_rect') return 'rect';
  if (tool === 'fog_reveal_circle' || tool === 'fog_hide_circle') {
    return 'circle';
  }
  return 'poly';
}

export function MapToolbar({
  isGm,
  canDraw = false,
  tool,
  onToolChange,
  scene,
  activeSceneId,
  drawColor,
  onDrawColorChange,
  strokeWidth,
  onStrokeWidthChange,
  fogBrushRadius,
  onFogBrushRadiusChange,
  fogEnabled,
  onFogToggle,
  onFogResetHidden,
  onGridChange,
  onFitView,
  onSyncDisplayViewport,
  onActivateScene,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
  onFogRevealAll,
  activeFogPoly = null,
  onFinishPolygon,
  onCancelPolygon,
  measureUnitsPerCell = 5,
  measureUnitLabel = 'ft',
  onMeasureConfigChange,
}: MapToolbarProps) {
  const [drawOpen, setDrawOpen] = useState(false);
  const [fogOpen, setFogOpen] = useState(false);
  const [gridOpen, setGridOpen] = useState(false);

  const grid = scene?.grid ?? null;
  const showDrawTools = isGm || canDraw;
  const drawingActive = tool.startsWith('draw_');
  const drawGroupActive = drawingActive || tool === 'erase';
  const brushActive =
    tool === 'fog_reveal_brush' || tool === 'fog_hide_brush';
  const fogActive = tool.startsWith('fog_');
  const staging = isGm && scene != null && scene.id !== activeSceneId;
  const measureValue = `${measureUnitsPerCell}:${measureUnitLabel}`;
  const measureOptionExists = MEASURE_PRESETS.some(
    (preset) => preset.value === measureValue,
  );

  /* -- contextual sub-bar activation --------------------------------------- */
  const drawContextActive = showDrawTools && drawGroupActive;
  const fogContextActive = isGm && fogActive;
  const measureContextActive = tool === 'measure';
  const showContextBar =
    drawContextActive || fogContextActive || measureContextActive;
  const fogMode = fogModeOf(tool);
  const fogShape = fogShapeOf(tool);

  const fogColor = (mode: 'reveal' | 'hide') =>
    mode === 'reveal' ? '#38bdf8' : '#f59e0b';

  return (
    <div className="flex flex-col gap-1.5">
      {staging ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border border-gm/60 bg-gm-soft px-3 py-1.5"
        >
          <span className="flex items-center gap-2">
            <span className="font-mono text-[11px] font-bold tracking-[0.2em] text-gm">
              STAGING VIEW
            </span>
            <span className="text-[11px] text-ink-dim">
              {scene?.name} is not live for players or the table display.
            </span>
          </span>
          <button
            type="button"
            className="tactical-btn tactical-btn-gm"
            onClick={() => onActivateScene((scene as SceneDetailDTO).id)}
          >
            <Radio size={12} aria-hidden="true" />
            Push Scene Live
          </button>
        </div>
      ) : null}

      <div
        role="toolbar"
        aria-label="Map tools"
        className="flex flex-wrap items-center gap-1 border border-line bg-surface px-1.5 py-1"
      >
        {/* -- Navigate ---------------------------------------------------- */}
        <span className="flex flex-wrap items-center gap-1">
          <span className="tactical-label hidden pl-0.5 xl:inline">
            Navigate
          </span>
          <button
            type="button"
            title="Select tool"
            aria-label="Select tool"
            className={toolButtonClass(tool === 'select')}
            onClick={() => onToolChange('select')}
          >
            <MousePointer2 size={13} aria-hidden="true" />
            Select
            <span className="hidden font-mono text-[9px] text-ink-faint sm:inline">
              V
            </span>
          </button>
          <button
            type="button"
            title="Pan tool"
            aria-label="Pan tool"
            className={toolButtonClass(tool === 'pan')}
            onClick={() => onToolChange('pan')}
          >
            <Hand size={13} aria-hidden="true" />
            Pan
            <span className="hidden font-mono text-[9px] text-ink-faint sm:inline">
              H
            </span>
          </button>
          <button
            type="button"
            title="Measure tool"
            aria-label="Measure tool"
            className={toolButtonClass(tool === 'measure')}
            onClick={() => onToolChange('measure')}
          >
            <Ruler size={13} aria-hidden="true" />
            Measure
            <span className="hidden font-mono text-[9px] text-ink-faint sm:inline">
              M
            </span>
          </button>
        </span>

        {/* -- Draw -------------------------------------------------------- */}
        {showDrawTools ? (
          <span className="relative flex flex-wrap items-center gap-1 border-l border-line pl-1.5">
            <button
              type="button"
              title="Draw tools"
              aria-label="Draw tools"
              aria-expanded={drawOpen && !drawGroupActive}
              className={toolButtonClass(drawGroupActive)}
              onClick={() => setDrawOpen((open) => !open)}
            >
              <Pencil size={13} aria-hidden="true" />
              {drawToolLabel(tool)}
              <span
                aria-hidden="true"
                className="h-3 w-3 border border-line"
                style={{ backgroundColor: drawColor }}
              />
              <ChevronDown size={11} aria-hidden="true" />
            </button>

            {/* The popover only exists while the draw group is idle; an
                active draw/erase tool moves every control into the
                contextual sub-bar below so nothing mounts twice. */}
            {!drawGroupActive ? (
              <div
                role="menu"
                aria-label="Draw tools menu"
                className={
                  drawOpen
                    ? 'absolute top-full left-0 z-30 mt-1 w-56 border border-line bg-panel p-2 shadow-2xl'
                    : 'hidden'
                }
              >
                <div className="tactical-label mb-2 border-b border-line pb-1.5">
                  Draw tools
                </div>
                <div className="grid grid-cols-2 gap-1">
                  <button
                    type="button"
                    title="Freehand draw"
                    className={toolButtonClass(tool === 'draw_freehand')}
                    onClick={() => onToolChange('draw_freehand')}
                  >
                    <Pencil size={13} aria-hidden="true" />
                    Freehand
                  </button>
                  <button
                    type="button"
                    title="Rectangle draw"
                    aria-label="Rectangle draw"
                    className={toolButtonClass(tool === 'draw_rect')}
                    onClick={() => onToolChange('draw_rect')}
                  >
                    <SquareIcon size={13} aria-hidden="true" />
                    Rect
                  </button>
                  <button
                    type="button"
                    title="Circle draw"
                    aria-label="Circle draw"
                    className={toolButtonClass(tool === 'draw_circle')}
                    onClick={() => onToolChange('draw_circle')}
                  >
                    <CircleIcon size={13} aria-hidden="true" />
                    Circle
                  </button>
                  <button
                    type="button"
                    title="Arrow draw"
                    aria-label="Arrow draw"
                    className={toolButtonClass(tool === 'draw_arrow')}
                    onClick={() => onToolChange('draw_arrow')}
                  >
                    <ArrowUpRight size={13} aria-hidden="true" />
                    Arrow
                  </button>
                  <button
                    type="button"
                    title="Text annotation"
                    aria-label="Text annotation"
                    className={toolButtonClass(tool === 'draw_text')}
                    onClick={() => onToolChange('draw_text')}
                  >
                    <TypeIcon size={13} aria-hidden="true" />
                    Text
                  </button>
                  <button
                    type="button"
                    title="Erase drawing"
                    aria-label="Erase drawing"
                    className="tactical-btn"
                    onClick={() => onToolChange('erase')}
                  >
                    <Eraser size={13} aria-hidden="true" />
                    Erase
                  </button>
                </div>

                {drawOpen ? (
                  <div className="mt-2 flex items-center gap-2 border-t border-line pt-2">
                    <label className="flex items-center gap-1.5 text-[10px] text-ink-dim">
                      <span className="font-mono tracking-[0.1em] uppercase">
                        Color
                      </span>
                      <input
                        type="color"
                        aria-label="Draw color"
                        title="Draw color"
                        value={drawColor}
                        onChange={(event) =>
                          onDrawColorChange(event.target.value)
                        }
                        className="h-6 w-7 cursor-pointer border border-line bg-surface p-0.5"
                      />
                    </label>
                    <label className="flex items-center gap-1.5 text-[10px] text-ink-dim">
                      <span className="font-mono tracking-[0.1em] uppercase">
                        Width
                      </span>
                      <select
                        aria-label="Stroke width"
                        title="Stroke width"
                        value={strokeWidth}
                        onChange={(event) =>
                          onStrokeWidthChange(Number(event.target.value))
                        }
                        className="tactical-input min-h-0 w-auto px-1 py-0.5 font-mono text-[11px]"
                      >
                        {STROKE_WIDTH_OPTIONS.map((px) => (
                          <option key={px} value={px}>
                            {px}px
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                ) : null}
              </div>
            ) : null}
          </span>
        ) : null}

        {/* -- Pin --------------------------------------------------------- */}
        {isGm ? (
          <span className="flex flex-wrap items-center gap-1 border-l border-line pl-1.5">
            <button
              type="button"
              title="Place map pin"
              aria-label="Place map pin"
              className={toolButtonClass(tool === 'pin')}
              onClick={() => onToolChange('pin')}
            >
              <MapPin size={13} aria-hidden="true" />
              Pin
            </button>
          </span>
        ) : null}

        {/* -- Fog --------------------------------------------------------- */}
        {isGm ? (
          <span className="relative flex flex-wrap items-center gap-1 border-l border-line pl-1.5">
            <button
              type="button"
              title="Fog controls"
              aria-label={`Fog controls (${fogEnabled ? 'on' : 'off'})`}
              aria-expanded={fogOpen && !fogActive}
              className={toolButtonClass(fogActive)}
              onClick={() => setFogOpen((open) => !open)}
            >
              {fogEnabled ? (
                <Eye size={13} aria-hidden="true" />
              ) : (
                <EyeOff size={13} aria-hidden="true" />
              )}
              Fog
              <span className="font-mono text-[9px] tracking-[0.1em] text-ink-faint uppercase">
                {fogEnabled ? 'On' : 'Off'}
              </span>
              <ChevronDown size={11} aria-hidden="true" />
            </button>

            {/* While a fog tool is active every fog control (mode + shapes +
                radius + toggles + polygon draft actions) lives in the
                contextual sub-bar below; the popover unmounts entirely so
                no label is ever mounted twice. */}
            {!fogActive ? (
              <div
                role="menu"
                aria-label="Fog tools menu"
                className={
                  fogOpen
                    ? 'absolute top-full left-0 z-30 mt-1 w-64 border border-line bg-panel p-2.5 shadow-2xl'
                    : 'hidden'
                }
              >
                <div className="tactical-label mb-2 border-b border-line pb-1.5">
                  Fog of war
                </div>

                <div className="mb-2">
                  <div className="mb-1 flex items-center gap-1 font-mono text-[10px] tracking-[0.12em] text-player uppercase">
                    <Eye size={11} aria-hidden="true" />
                    Reveal
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    <button
                      type="button"
                      title="Fog: reveal brush"
                      aria-label="Fog: reveal brush"
                      className={toolButtonClass(tool === 'fog_reveal_brush')}
                      onClick={() => onToolChange('fog_reveal_brush')}
                    >
                      <Brush
                        size={13}
                        color={fogColor('reveal')}
                        aria-hidden="true"
                      />
                      Brush
                    </button>
                    <button
                      type="button"
                      title="Fog: reveal rect"
                      aria-label="Fog: reveal rect"
                      className={toolButtonClass(tool === 'fog_reveal_rect')}
                      onClick={() => onToolChange('fog_reveal_rect')}
                    >
                      <SquareIcon
                        size={13}
                        color={fogColor('reveal')}
                        aria-hidden="true"
                      />
                      Rect
                    </button>
                    <button
                      type="button"
                      title="Fog: reveal circle"
                      aria-label="Fog: reveal circle"
                      className={toolButtonClass(tool === 'fog_reveal_circle')}
                      onClick={() => onToolChange('fog_reveal_circle')}
                    >
                      <CircleIcon
                        size={13}
                        color={fogColor('reveal')}
                        aria-hidden="true"
                      />
                      Circle
                    </button>
                    <button
                      type="button"
                      title="Fog: reveal polygon"
                      aria-label="Fog: reveal polygon"
                      className={toolButtonClass(tool === 'fog_reveal_poly')}
                      onClick={() => onToolChange('fog_reveal_poly')}
                    >
                      <Hexagon
                        size={13}
                        color={fogColor('reveal')}
                        aria-hidden="true"
                      />
                      Poly
                    </button>
                  </div>
                </div>

                <div className="mb-2">
                  <div className="mb-1 flex items-center gap-1 font-mono text-[10px] tracking-[0.12em] text-gm uppercase">
                    <EyeOff size={11} aria-hidden="true" />
                    Hide
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    <button
                      type="button"
                      title="Fog: hide brush"
                      aria-label="Fog: hide brush"
                      className={toolButtonClass(tool === 'fog_hide_brush')}
                      onClick={() => onToolChange('fog_hide_brush')}
                    >
                      <Brush
                        size={13}
                        color={fogColor('hide')}
                        aria-hidden="true"
                      />
                      Brush
                    </button>
                    <button
                      type="button"
                      title="Fog: hide rect"
                      aria-label="Fog: hide rect"
                      className={toolButtonClass(tool === 'fog_hide_rect')}
                      onClick={() => onToolChange('fog_hide_rect')}
                    >
                      <SquareIcon
                        size={13}
                        color={fogColor('hide')}
                        aria-hidden="true"
                      />
                      Rect
                    </button>
                    <button
                      type="button"
                      title="Fog: hide circle"
                      aria-label="Fog: hide circle"
                      className={toolButtonClass(tool === 'fog_hide_circle')}
                      onClick={() => onToolChange('fog_hide_circle')}
                    >
                      <CircleIcon
                        size={13}
                        color={fogColor('hide')}
                        aria-hidden="true"
                      />
                      Circle
                    </button>
                    <button
                      type="button"
                      title="Fog: hide polygon"
                      aria-label="Fog: hide polygon"
                      className={toolButtonClass(tool === 'fog_hide_poly')}
                      onClick={() => onToolChange('fog_hide_poly')}
                    >
                      <Hexagon
                        size={13}
                        color={fogColor('hide')}
                        aria-hidden="true"
                      />
                      Poly
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1 border-t border-line pt-2">
                  <button
                    type="button"
                    title="Toggle fog of war"
                    aria-pressed={fogEnabled}
                    className="tactical-btn"
                    onClick={() => onFogToggle(!fogEnabled)}
                  >
                    {fogEnabled ? (
                      <Eye size={13} aria-hidden="true" />
                    ) : (
                      <EyeOff size={13} aria-hidden="true" />
                    )}
                    {fogEnabled ? 'Fog On' : 'Fog Off'}
                  </button>
                  <button
                    type="button"
                    title="Reveal all fog"
                    aria-label="Reveal all fog"
                    className="tactical-btn"
                    onClick={onFogRevealAll}
                  >
                    <Eye size={13} aria-hidden="true" />
                    Reveal All
                  </button>
                  <button
                    type="button"
                    title="Reset all hidden"
                    aria-label="Reset all hidden"
                    className="tactical-btn"
                    onClick={onFogResetHidden}
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    Hide All
                  </button>
                </div>
              </div>
            ) : null}
          </span>
        ) : null}

        {/* -- Grid -------------------------------------------------------- */}
        {isGm && grid ? (
          <span className="relative flex items-center border-l border-line pl-1.5">
            <button
              type="button"
              title="Grid settings"
              aria-label="Grid settings"
              aria-expanded={gridOpen}
              className="tactical-btn"
              onClick={() => setGridOpen((open) => !open)}
            >
              <Grid3x3 size={13} aria-hidden="true" />
              Grid
              <ChevronDown size={11} aria-hidden="true" />
            </button>
            {gridOpen ? (
              <div className="absolute top-full left-0 z-30 mt-1 w-60 border border-line bg-panel p-2.5 shadow-2xl">
                <div className="tactical-label mb-2 border-b border-line pb-1.5">
                  Grid settings
                </div>
                <label className="mb-2 block text-[10px] text-ink-dim">
                  Type
                  <select
                    aria-label="Grid type"
                    className="tactical-input mt-1 min-h-0 py-1"
                    value={grid.type}
                    onChange={(event) =>
                      onGridChange({
                        ...grid,
                        type: event.target.value as GridType,
                      })
                    }
                  >
                    <option value="none">None</option>
                    <option value="square">Square</option>
                    <option value="hex_pointy">Hex (pointy)</option>
                    <option value="hex_flat">Hex (flat)</option>
                  </select>
                </label>
                <label className="mb-2 block text-[10px] text-ink-dim">
                  Cell size
                  <input
                    type="number"
                    aria-label="Grid cell size"
                    min={10}
                    max={400}
                    className="tactical-input mt-1 min-h-0 py-1"
                    value={grid.cellSize}
                    onChange={(event) =>
                      onGridChange({
                        ...grid,
                        cellSize: Math.min(
                          400,
                          Math.max(10, Number(event.target.value) || 10),
                        ),
                      })
                    }
                  />
                </label>
                <label className="mb-2 block text-[10px] text-ink-dim">
                  Opacity
                  <input
                    type="range"
                    aria-label="Grid opacity"
                    min={0}
                    max={100}
                    value={Math.round(grid.opacity * 100)}
                    onChange={(event) =>
                      onGridChange({
                        ...grid,
                        opacity: Number(event.target.value) / 100,
                      })
                    }
                    className="mt-1 w-full"
                  />
                </label>
                <label className="mb-1.5 flex items-center gap-2 text-[11px] text-ink-dim">
                  <input
                    type="checkbox"
                    aria-label="Grid snap"
                    checked={grid.snap}
                    onChange={(event) =>
                      onGridChange({ ...grid, snap: event.target.checked })
                    }
                    className="h-3.5 w-3.5 accent-amber-500"
                  />
                  <Lock size={11} aria-hidden="true" />
                  Snap to grid
                </label>
                <label className="flex items-center gap-2 text-[11px] text-ink-dim">
                  <input
                    type="checkbox"
                    aria-label="Grid coordinates"
                    checked={grid.showCoordinates}
                    onChange={(event) =>
                      onGridChange({
                        ...grid,
                        showCoordinates: event.target.checked,
                      })
                    }
                    className="h-3.5 w-3.5 accent-amber-500"
                  />
                  <Crosshair size={11} aria-hidden="true" />
                  Show coordinates
                </label>
              </div>
            ) : null}
          </span>
        ) : null}

        {/* -- Measure scale lives in the contextual sub-bar (below) so it is
            never duplicated across two rows. ------------------------------ */}

        <span className="flex-1" />

        {/* -- Undo / Redo ------------------------------------------------- */}
        <span className="flex items-center gap-1 border-l border-line pl-1.5">
          <button
            type="button"
            title="Undo (Ctrl+Z)"
            aria-label="Undo (Ctrl+Z)"
            className="tactical-btn"
            disabled={!canUndo}
            onClick={onUndo}
          >
            <Undo2 size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            title="Redo (Ctrl+Y)"
            aria-label="Redo (Ctrl+Y)"
            className="tactical-btn"
            disabled={!canRedo}
            onClick={onRedo}
          >
            <Redo2 size={13} aria-hidden="true" />
          </button>
        </span>

        <button
          type="button"
          title="Fit view"
          aria-label="Fit view"
          className="tactical-btn"
          onClick={onFitView}
        >
          <Maximize size={13} aria-hidden="true" />
          Fit view
        </button>

        {isGm ? (
          <button
            type="button"
            title="Sync display viewport"
            aria-label="Sync display viewport"
            className="tactical-btn"
            onClick={onSyncDisplayViewport}
          >
            <MonitorUp size={13} aria-hidden="true" />
            Sync Display
          </button>
        ) : null}
      </div>

      {/* -- Contextual sub-bar --------------------------------------------------
        Mounts directly beneath the toolbar while a grouped tool family is
        active. The matching popovers above stay unmounted for as long as
        this bar is visible, so every control exists at most once. */}
      {showContextBar ? (
        <div
          data-testid="map-toolbar-context"
          className="flex flex-wrap items-center gap-x-1.5 gap-y-1 border border-line bg-panel px-1.5 py-1"
        >
          {/* -- Draw / erase ---------------------------------------------- */}
          {drawContextActive ? (
            <>
              <span className="flex flex-wrap items-center gap-1">
                <span className="tactical-label hidden pl-0.5 xl:inline">
                  Draw
                </span>
                <button
                  type="button"
                  title="Freehand draw"
                  className={toolButtonClass(tool === 'draw_freehand')}
                  onClick={() => onToolChange('draw_freehand')}
                >
                  <Pencil size={13} aria-hidden="true" />
                  Freehand
                </button>
                <button
                  type="button"
                  title="Rectangle draw"
                  aria-label="Rectangle draw"
                  className={toolButtonClass(tool === 'draw_rect')}
                  onClick={() => onToolChange('draw_rect')}
                >
                  <SquareIcon size={13} aria-hidden="true" />
                  Rect
                </button>
                <button
                  type="button"
                  title="Circle draw"
                  aria-label="Circle draw"
                  className={toolButtonClass(tool === 'draw_circle')}
                  onClick={() => onToolChange('draw_circle')}
                >
                  <CircleIcon size={13} aria-hidden="true" />
                  Circle
                </button>
                <button
                  type="button"
                  title="Arrow draw"
                  aria-label="Arrow draw"
                  className={toolButtonClass(tool === 'draw_arrow')}
                  onClick={() => onToolChange('draw_arrow')}
                >
                  <ArrowUpRight size={13} aria-hidden="true" />
                  Arrow
                </button>
                <button
                  type="button"
                  title="Text annotation"
                  className={toolButtonClass(tool === 'draw_text')}
                  onClick={() => onToolChange('draw_text')}
                >
                  <TypeIcon size={13} aria-hidden="true" />
                  Text
                </button>
                <button
                  type="button"
                  title="Erase drawing"
                  aria-label="Erase drawing"
                  className={toolButtonClass(tool === 'erase')}
                  onClick={() => onToolChange('erase')}
                >
                  <Eraser size={13} aria-hidden="true" />
                  Erase
                </button>
              </span>

              <span className="flex flex-wrap items-center gap-1 border-l border-line pl-1.5">
                {DRAW_SWATCHES.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    title={`Draw swatch ${hex}`}
                    aria-label={`Draw swatch ${hex}`}
                    aria-pressed={drawColor.toLowerCase() === hex}
                    className={`tactical-btn tactical-btn-ghost min-h-0 px-1 py-1 ${
                      drawColor.toLowerCase() === hex
                        ? 'border border-player'
                        : 'border border-line'
                    }`}
                    onClick={() => onDrawColorChange(hex)}
                  >
                    <span
                      aria-hidden="true"
                      className="block h-3.5 w-3.5"
                      style={{ backgroundColor: hex }}
                    />
                  </button>
                ))}
                <input
                  type="color"
                  aria-label="Draw color"
                  title="Draw color"
                  value={drawColor}
                  onChange={(event) => onDrawColorChange(event.target.value)}
                  className="h-6 w-7 cursor-pointer border border-line bg-surface p-0.5"
                />
              </span>

              <span className="flex flex-wrap items-center gap-1 border-l border-line pl-1.5">
                {STROKE_WIDTH_OPTIONS.map((px) => (
                  <button
                    key={px}
                    type="button"
                    title={`Stroke width ${px}px`}
                    aria-label={`Stroke width ${px}px`}
                    aria-pressed={strokeWidth === px}
                    className={toolButtonClass(strokeWidth === px)}
                    onClick={() => onStrokeWidthChange(px)}
                  >
                    {px}px
                  </button>
                ))}
                <select
                  aria-label="Stroke width"
                  title="Stroke width"
                  value={strokeWidth}
                  onChange={(event) =>
                    onStrokeWidthChange(Number(event.target.value))
                  }
                  className="tactical-input min-h-0 w-auto px-1 py-0.5 font-mono text-[11px]"
                >
                  {STROKE_WIDTH_OPTIONS.map((px) => (
                    <option key={px} value={px}>
                      {px}px
                    </option>
                  ))}
                </select>
              </span>
            </>
          ) : null}

          {/* -- Fog -------------------------------------------------------- */}
          {fogContextActive ? (
            <>
              <span className="flex flex-wrap items-center gap-1">
                <span className="tactical-label hidden pl-0.5 xl:inline">
                  Fog
                </span>
                <button
                  type="button"
                  title="Fog mode: reveal"
                  aria-label="Fog mode: reveal"
                  aria-pressed={fogMode === 'reveal'}
                  className={toolButtonClass(fogMode === 'reveal')}
                  onClick={() => onToolChange(`fog_reveal_${fogShape}`)}
                >
                  <Eye size={13} color={fogColor('reveal')} aria-hidden="true" />
                  Reveal
                </button>
                <button
                  type="button"
                  title="Fog mode: hide"
                  aria-label="Fog mode: hide"
                  aria-pressed={fogMode === 'hide'}
                  className={toolButtonClass(fogMode === 'hide')}
                  onClick={() => onToolChange(`fog_hide_${fogShape}`)}
                >
                  <EyeOff
                    size={13}
                    color={fogColor('hide')}
                    aria-hidden="true"
                  />
                  Hide
                </button>
              </span>

              <span className="flex flex-wrap items-center gap-1 border-l border-line pl-1.5">
                <button
                  type="button"
                  title={`Fog: ${fogMode} brush`}
                  aria-label={`Fog: ${fogMode} brush`}
                  aria-pressed={tool === `fog_${fogMode}_brush`}
                  className={toolButtonClass(tool === `fog_${fogMode}_brush`)}
                  onClick={() => onToolChange(`fog_${fogMode}_brush`)}
                >
                  <Brush
                    size={13}
                    color={fogColor(fogMode)}
                    aria-hidden="true"
                  />
                  Brush
                </button>
                <button
                  type="button"
                  title={`Fog: ${fogMode} rect`}
                  aria-label={`Fog: ${fogMode} rect`}
                  aria-pressed={tool === `fog_${fogMode}_rect`}
                  className={toolButtonClass(tool === `fog_${fogMode}_rect`)}
                  onClick={() => onToolChange(`fog_${fogMode}_rect`)}
                >
                  <SquareIcon
                    size={13}
                    color={fogColor(fogMode)}
                    aria-hidden="true"
                  />
                  Rect
                </button>
                <button
                  type="button"
                  title={`Fog: ${fogMode} circle`}
                  aria-label={`Fog: ${fogMode} circle`}
                  aria-pressed={tool === `fog_${fogMode}_circle`}
                  className={toolButtonClass(tool === `fog_${fogMode}_circle`)}
                  onClick={() => onToolChange(`fog_${fogMode}_circle`)}
                >
                  <CircleIcon
                    size={13}
                    color={fogColor(fogMode)}
                    aria-hidden="true"
                  />
                  Circle
                </button>
                <button
                  type="button"
                  title={`Fog: ${fogMode} poly`}
                  aria-label={`Fog: ${fogMode} poly`}
                  aria-pressed={tool === `fog_${fogMode}_poly`}
                  className={toolButtonClass(tool === `fog_${fogMode}_poly`)}
                  onClick={() => onToolChange(`fog_${fogMode}_poly`)}
                >
                  <Hexagon
                    size={13}
                    color={fogColor(fogMode)}
                    aria-hidden="true"
                  />
                  Poly
                </button>
              </span>

              {brushActive ? (
                <label className="flex items-center gap-1.5 border-l border-line pl-1.5 text-[10px] text-ink-dim">
                  <span className="font-mono tracking-[0.1em] uppercase">
                    Radius
                  </span>
                  <input
                    type="range"
                    aria-label="Fog brush radius"
                    title="Fog brush radius"
                    min={10}
                    max={200}
                    step={5}
                    value={fogBrushRadius}
                    onChange={(event) =>
                      onFogBrushRadiusChange(Number(event.target.value))
                    }
                    className="w-28"
                  />
                  <span className="tnum font-mono text-[10px] text-ink">
                    {fogBrushRadius}px
                  </span>
                </label>
              ) : null}

              <span className="flex flex-wrap items-center gap-1 border-l border-line pl-1.5">
                <button
                  type="button"
                  title="Toggle fog of war"
                  aria-pressed={fogEnabled}
                  className="tactical-btn"
                  onClick={() => onFogToggle(!fogEnabled)}
                >
                  {fogEnabled ? (
                    <Eye size={13} aria-hidden="true" />
                  ) : (
                    <EyeOff size={13} aria-hidden="true" />
                  )}
                  {fogEnabled ? 'Fog On' : 'Fog Off'}
                </button>
                <button
                  type="button"
                  title="Reveal all fog"
                  aria-label="Reveal all fog"
                  className="tactical-btn"
                  onClick={onFogRevealAll}
                >
                  <Eye size={13} aria-hidden="true" />
                  Reveal All
                </button>
                <button
                  type="button"
                  title="Reset all hidden"
                  aria-label="Reset all hidden"
                  className="tactical-btn"
                  onClick={onFogResetHidden}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  Hide All
                </button>
              </span>

              {activeFogPoly ? (
                <span className="flex items-center gap-1 border border-player/50 bg-player-soft px-1.5 py-0.5">
                  <span className="font-mono text-[10px] tracking-[0.08em] text-player uppercase">
                    {activeFogPoly.mode === 'reveal' ? 'Reveal' : 'Hide'} poly ·{' '}
                    {activeFogPoly.vertexCount} pts
                  </span>
                  <button
                    type="button"
                    className="tactical-btn tactical-btn-ghost min-h-0 px-1.5 py-0.5 text-[10px]"
                    disabled={!onFinishPolygon}
                    onClick={onFinishPolygon}
                  >
                    Finish Polygon
                  </button>
                  <button
                    type="button"
                    className="tactical-btn tactical-btn-ghost min-h-0 px-1.5 py-0.5 text-[10px]"
                    disabled={!onCancelPolygon}
                    onClick={onCancelPolygon}
                  >
                    Cancel
                  </button>
                </span>
              ) : null}
            </>
          ) : null}

          {/* -- Measure ------------------------------------------------------ */}
          {measureContextActive ? (
            <>
              <span className="flex flex-wrap items-center gap-1">
                <span className="tactical-label hidden pl-0.5 xl:inline">
                  Measure
                </span>
                <Ruler size={12} className="text-player" aria-hidden="true" />
                {MEASURE_PRESETS.map((preset) => (
                  <button
                    key={preset.value}
                    type="button"
                    title={`Measure scale ${preset.label}`}
                    aria-pressed={
                      measureUnitsPerCell === preset.unitsPerCell &&
                      measureUnitLabel === preset.unitLabel
                    }
                    className={toolButtonClass(
                      measureUnitsPerCell === preset.unitsPerCell &&
                        measureUnitLabel === preset.unitLabel,
                    )}
                    onClick={() =>
                      onMeasureConfigChange?.(
                        preset.unitsPerCell,
                        preset.unitLabel,
                      )
                    }
                  >
                    {preset.label}
                  </button>
                ))}
              </span>
              <label className="flex items-center gap-1 border-l border-line pl-1.5 text-[10px] text-ink-dim">
                <span className="font-mono tracking-[0.1em] uppercase">
                  Scale
                </span>
                <select
                  aria-label="Measure scale"
                  title="Measure scale"
                  value={measureOptionExists ? measureValue : ''}
                  onChange={(event) => {
                    const preset = MEASURE_PRESETS.find(
                      (entry) => entry.value === event.target.value,
                    );
                    if (!preset) return;
                    onMeasureConfigChange?.(
                      preset.unitsPerCell,
                      preset.unitLabel,
                    );
                  }}
                  className="tactical-input min-h-0 w-auto px-1 py-0.5 font-mono text-[11px]"
                >
                  {!measureOptionExists ? (
                    <option value="">{measureValue}</option>
                  ) : null}
                  {MEASURE_PRESETS.map((preset) => (
                    <option key={preset.value} value={preset.value}>
                      {preset.label}
                    </option>
                  ))}
                </select>
              </label>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
