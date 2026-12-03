/**
 * Dense tactical map toolbar (spec Section 1 aesthetic).
 *
 * Select / pan / draw / pin / fog / grid controls on one dark strip, plus
 * "Fit View", the GM "Sync Display Viewport" action and the amber
 * `STAGING VIEW` banner with a "Push Scene Live" button shown whenever a GM
 * is editing a scene that is not the live one.
 */

import { useState } from 'react';
import {
  ArrowUpRight,
  Brush,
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
  RotateCcw,
  Square as SquareIcon,
  Type as TypeIcon,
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
}

const STROKE_WIDTH_OPTIONS = [2, 4, 8];

function toolButtonClass(active: boolean): string {
  return active
    ? 'tactical-btn border-player bg-player-soft text-player'
    : 'tactical-btn';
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
}: MapToolbarProps) {
  const [gridOpen, setGridOpen] = useState(false);

  const grid = scene?.grid ?? null;
  const showDrawTools = isGm || canDraw;
  const drawingActive = tool.startsWith('draw_');
  const brushActive =
    tool === 'fog_reveal_brush' || tool === 'fog_hide_brush';
  const staging = isGm && scene != null && scene.id !== activeSceneId;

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
        <button
          type="button"
          title="Select tool"
          className={toolButtonClass(tool === 'select')}
          onClick={() => onToolChange('select')}
        >
          <MousePointer2 size={13} aria-hidden="true" />
          Select
        </button>
        <button
          type="button"
          title="Pan tool"
          className={toolButtonClass(tool === 'pan')}
          onClick={() => onToolChange('pan')}
        >
          <Hand size={13} aria-hidden="true" />
          Pan
        </button>

        {showDrawTools ? (
          <span className="flex flex-wrap items-center gap-1 border-l border-line pl-1.5">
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
              className={toolButtonClass(tool === 'draw_rect')}
              onClick={() => onToolChange('draw_rect')}
            >
              <SquareIcon size={13} aria-hidden="true" />
              Rect
            </button>
            <button
              type="button"
              title="Circle draw"
              className={toolButtonClass(tool === 'draw_circle')}
              onClick={() => onToolChange('draw_circle')}
            >
              <CircleIcon size={13} aria-hidden="true" />
              Circle
            </button>
            <button
              type="button"
              title="Arrow draw"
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
              className={toolButtonClass(tool === 'erase')}
              onClick={() => onToolChange('erase')}
            >
              <Eraser size={13} aria-hidden="true" />
              Erase
            </button>
            {drawingActive ? (
              <span className="flex items-center gap-1.5">
                <input
                  type="color"
                  aria-label="Draw color"
                  title="Draw color"
                  value={drawColor}
                  onChange={(event) => onDrawColorChange(event.target.value)}
                  className="h-6 w-7 cursor-pointer border border-line bg-surface p-0.5"
                />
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
            ) : null}
          </span>
        ) : null}

        {isGm ? (
          <span className="flex flex-wrap items-center gap-1 border-l border-line pl-1.5">
            <button
              type="button"
              title="Place map pin"
              className={toolButtonClass(tool === 'pin')}
              onClick={() => onToolChange('pin')}
            >
              <MapPin size={13} aria-hidden="true" />
              Pin
            </button>
          </span>
        ) : null}

        {isGm ? (
          <span className="flex flex-wrap items-center gap-1 border-l border-line pl-1.5">
            <span className="tactical-label hidden md:inline">Fog</span>
            <button
              type="button"
              title="Fog: reveal brush"
              className={toolButtonClass(tool === 'fog_reveal_brush')}
              onClick={() => onToolChange('fog_reveal_brush')}
            >
              <Brush
                size={13}
                color={fogColor('reveal')}
                aria-hidden="true"
              />
              Reveal brush
            </button>
            <button
              type="button"
              title="Fog: hide brush"
              className={toolButtonClass(tool === 'fog_hide_brush')}
              onClick={() => onToolChange('fog_hide_brush')}
            >
              <Brush size={13} color={fogColor('hide')} aria-hidden="true" />
              Hide brush
            </button>
            <button
              type="button"
              title="Fog: reveal rect"
              className={toolButtonClass(tool === 'fog_reveal_rect')}
              onClick={() => onToolChange('fog_reveal_rect')}
            >
              <SquareIcon
                size={13}
                color={fogColor('reveal')}
                aria-hidden="true"
              />
              Reveal rect
            </button>
            <button
              type="button"
              title="Fog: hide rect"
              className={toolButtonClass(tool === 'fog_hide_rect')}
              onClick={() => onToolChange('fog_hide_rect')}
            >
              <SquareIcon size={13} color={fogColor('hide')} aria-hidden="true" />
              Hide rect
            </button>
            <button
              type="button"
              title="Fog: reveal polygon"
              className={toolButtonClass(tool === 'fog_reveal_poly')}
              onClick={() => onToolChange('fog_reveal_poly')}
            >
              <Hexagon
                size={13}
                color={fogColor('reveal')}
                aria-hidden="true"
              />
              Reveal poly
            </button>
            <button
              type="button"
              title="Fog: hide polygon"
              className={toolButtonClass(tool === 'fog_hide_poly')}
              onClick={() => onToolChange('fog_hide_poly')}
            >
              <Hexagon size={13} color={fogColor('hide')} aria-hidden="true" />
              Hide poly
            </button>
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
              {fogEnabled ? 'Fog on' : 'Fog off'}
            </button>
            <button
              type="button"
              title="Reset all hidden"
              className="tactical-btn"
              onClick={onFogResetHidden}
            >
              <RotateCcw size={13} aria-hidden="true" />
              Reset
            </button>
            {brushActive ? (
              <label className="flex items-center gap-1.5 text-[10px] text-ink-dim">
                <span className="font-mono tracking-[0.1em] uppercase">
                  Radius
                </span>
                <input
                  type="range"
                  aria-label="Fog brush radius"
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
          </span>
        ) : null}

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

        <span className="flex-1" />

        <button
          type="button"
          title="Fit view"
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
            className="tactical-btn"
            onClick={onSyncDisplayViewport}
          >
            <MonitorUp size={13} aria-hidden="true" />
            Sync Display
          </button>
        ) : null}
      </div>
    </div>
  );
}
