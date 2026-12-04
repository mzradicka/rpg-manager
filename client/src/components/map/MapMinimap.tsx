/**
 * Collapsible bottom-right minimap (spec Section 4.3, task-18).
 *
 * Fits the whole `scene.width x scene.height` world into a fixed
 * `176x104` tactical inset: background colour, optional background art,
 * subtle quarter grid lines, scaled token dots and the live stage
 * viewport rectangle. Pressing (or dragging across) the inset maps the
 * minimap pointer position back into clamped world coordinates and asks
 * the stage to centre that point, preserving the current zoom scale.
 *
 * jsdom reports a `0x0` bounding rect, so the pointer mapping falls back
 * to the fixed `MINIMAP_WIDTH` / `MINIMAP_HEIGHT` (still relative to
 * `rect.left` / `rect.top`) to keep click tests deterministic.
 */

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { ChevronDown, ChevronUp, Map as MapIcon } from 'lucide-react';
import type { SceneDetailDTO } from '@rpg-manager/shared';
import { assetsApi } from '../../api/client';
import type { MapViewport } from './MapStage';

export interface MapMinimapProps {
  scene: SceneDetailDTO;
  viewport: MapViewport;
  stageSize: { width: number; height: number };
  displayToken?: string;
  onNavigate: (nextViewport: MapViewport) => void;
}

export const MINIMAP_WIDTH = 176;
export const MINIMAP_HEIGHT = 104;

/** Diameter (px) of the scaled token dots. */
const TOKEN_DOT_SIZE = 6;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function MapMinimap({
  scene,
  viewport,
  stageSize,
  displayToken,
  onNavigate,
}: MapMinimapProps) {
  const [collapsed, setCollapsed] = useState(false);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  /** World -> minimap fit metrics (scene scaled to fit, centred). */
  const fit = useMemo(() => {
    const raw =
      scene.width > 0 && scene.height > 0
        ? Math.min(MINIMAP_WIDTH / scene.width, MINIMAP_HEIGHT / scene.height)
        : 1;
    const fitScale = Number.isFinite(raw) && raw > 0 ? raw : 1;
    const width = scene.width * fitScale;
    const height = scene.height * fitScale;
    return {
      fitScale,
      width,
      height,
      offsetX: (MINIMAP_WIDTH - width) / 2,
      offsetY: (MINIMAP_HEIGHT - height) / 2,
    };
  }, [scene.width, scene.height]);

  /** Positive, finite stand-in for the current viewport scale. */
  const safeScale =
    Number.isFinite(viewport.scale) && viewport.scale > 0
      ? viewport.scale
      : 1;

  const navigateFromPointer = useCallback(
    (clientX: number, clientY: number) => {
      const element = surfaceRef.current;
      if (!element) return;

      const rect = element.getBoundingClientRect();
      // jsdom rects are 0x0: fall back to the fixed inset dimensions so
      // synthetic clicks stay deterministic.
      const rectWidth = rect.width > 0 ? rect.width : MINIMAP_WIDTH;
      const rectHeight = rect.height > 0 ? rect.height : MINIMAP_HEIGHT;

      const mx = clamp(clientX - rect.left, 0, rectWidth);
      const my = clamp(clientY - rect.top, 0, rectHeight);

      const wx = clamp((mx - fit.offsetX) / fit.fitScale, 0, scene.width);
      const wy = clamp((my - fit.offsetY) / fit.fitScale, 0, scene.height);

      onNavigate({
        x: stageSize.width / 2 - wx * safeScale,
        y: stageSize.height / 2 - wy * safeScale,
        scale: viewport.scale,
      });
    },
    [
      fit.fitScale,
      fit.offsetX,
      fit.offsetY,
      onNavigate,
      safeScale,
      scene.height,
      scene.width,
      stageSize.height,
      stageSize.width,
      viewport.scale,
    ],
  );

  const handleMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      draggingRef.current = true;
      navigateFromPointer(event.clientX, event.clientY);
    },
    [navigateFromPointer],
  );

  const handleMouseMove = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (!draggingRef.current) return;
      navigateFromPointer(event.clientX, event.clientY);
    },
    [navigateFromPointer],
  );

  const handleMouseUp = useCallback(() => {
    draggingRef.current = false;
  }, []);

  const handleMouseLeave = useCallback(() => {
    draggingRef.current = false;
  }, []);

  /** Stage viewport expressed in minimap pixels, clamped to the inset. */
  const viewRect = useMemo(() => {
    const worldLeft = -viewport.x / safeScale;
    const worldTop = -viewport.y / safeScale;
    const worldWidth = stageSize.width / safeScale;
    const worldHeight = stageSize.height / safeScale;
    const left = clamp(fit.offsetX + worldLeft * fit.fitScale, 0, MINIMAP_WIDTH);
    const top = clamp(fit.offsetY + worldTop * fit.fitScale, 0, MINIMAP_HEIGHT);
    const right = clamp(
      fit.offsetX + (worldLeft + worldWidth) * fit.fitScale,
      0,
      MINIMAP_WIDTH,
    );
    const bottom = clamp(
      fit.offsetY + (worldTop + worldHeight) * fit.fitScale,
      0,
      MINIMAP_HEIGHT,
    );
    return {
      left,
      top,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top),
    };
  }, [
    fit.fitScale,
    fit.offsetX,
    fit.offsetY,
    safeScale,
    stageSize.height,
    stageSize.width,
    viewport.x,
    viewport.y,
  ]);

  return (
    <div
      data-testid="map-minimap"
      className="absolute bottom-2 right-2 z-20 flex flex-col items-end"
    >
      <button
        type="button"
        className="tactical-btn tactical-btn-ghost min-h-0 gap-1 px-1.5 py-0.5 text-[9px] tracking-[0.14em]"
        aria-label={collapsed ? 'Expand minimap' : 'Collapse minimap'}
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((open) => !open)}
      >
        <MapIcon size={10} aria-hidden="true" />
        Minimap
        {collapsed ? (
          <ChevronUp size={10} aria-hidden="true" />
        ) : (
          <ChevronDown size={10} aria-hidden="true" />
        )}
      </button>

      {collapsed ? null : (
        <div
          ref={surfaceRef}
          data-testid="minimap-surface"
          className="relative mt-1 cursor-crosshair overflow-hidden border border-line"
          style={{
            width: MINIMAP_WIDTH,
            height: MINIMAP_HEIGHT,
            backgroundColor: scene.backgroundColor,
          }}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseLeave}
        >
          {scene.backgroundAssetId ? (
            <img
              src={assetsApi.url(scene.backgroundAssetId, displayToken)}
              alt=""
              draggable={false}
              className="pointer-events-none absolute select-none"
              style={{
                left: fit.offsetX,
                top: fit.offsetY,
                width: fit.width,
                height: fit.height,
              }}
            />
          ) : null}

          {/* Subtle quarter grid lines. */}
          {[0.25, 0.5, 0.75].map((fraction) => (
            <span
              key={`minimap-grid-v-${fraction}`}
              aria-hidden="true"
              className="pointer-events-none absolute top-0 h-px w-full bg-ink-faint/25"
              style={{ left: `${fraction * 100}%` }}
            />
          ))}
          {[0.25, 0.5, 0.75].map((fraction) => (
            <span
              key={`minimap-grid-h-${fraction}`}
              aria-hidden="true"
              className="pointer-events-none absolute left-0 h-full w-px bg-ink-faint/25"
              style={{ top: `${fraction * 100}%` }}
            />
          ))}

          {/* Scaled token dots. */}
          {scene.tokens.map((token) => (
            <span
              key={token.id}
              data-testid="minimap-token-dot"
              title={token.name}
              className="pointer-events-none absolute rounded-full border border-canvas"
              style={{
                left:
                  fit.offsetX + token.x * fit.fitScale - TOKEN_DOT_SIZE / 2,
                top: fit.offsetY + token.y * fit.fitScale - TOKEN_DOT_SIZE / 2,
                width: TOKEN_DOT_SIZE,
                height: TOKEN_DOT_SIZE,
                backgroundColor: token.color,
              }}
            />
          ))}

          {/* Live stage viewport indicator. */}
          <span
            data-testid="minimap-viewport-rect"
            aria-hidden="true"
            className="pointer-events-none absolute border border-player/80 bg-player/10"
            style={{
              left: viewRect.left,
              top: viewRect.top,
              width: viewRect.width,
              height: viewRect.height,
            }}
          />
        </div>
      )}
    </div>
  );
}
