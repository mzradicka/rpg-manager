/**
 * Konva map tool engine tests (task-11 gate).
 *
 * `react-konva` is mocked into prop-recording primitives (same technique as
 * `map-konva.test.tsx`) plus a scriptable stage pointer: the mock wires the
 * `ref` passed by `MapStage` (React 19 refs-as-props) to a fake
 * `getPointerPosition()` node so recorded stage handlers can be invoked
 * directly with synthetic Konva events. That makes polygon vertex
 * accumulation (mouseup / mouseleave never clear), start-vertex snap close,
 * Enter/Escape/Finish/Cancel commits, double-click trailing-vertex dedupe,
 * the fog-circle radius threshold, the measure readout, token bubbling
 * isolation + hit discs, the stage drag-end target guard, HTML5 entity drop
 * snapping and the read-only isolation invariant all deterministic under
 * jsdom.
 */

import '@testing-library/jest-dom/vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { GridConfig, SceneDetailDTO, TokenDTO } from '@rpg-manager/shared';
import {
  ENTITY_DRAG_MIME,
  MapStage,
  parseEntityDragPayload,
  type DraggedEntityPayload,
  type FogPolyState,
} from '../MapStage';
import { TokenLayer } from '../TokenLayer';

/* --------------------------------------------------------------------------
 * react-konva mock: prop-recording primitives + scriptable stage pointer
 * ------------------------------------------------------------------------ */

type MockProps = Record<string, unknown> & { children?: ReactNode };

interface KonvaToolsMockApi {
  props(tag: string): MockProps[];
  last(tag: string): MockProps | undefined;
  reset(): void;
  setPointer(x: number, y: number): void;
}

declare global {
  // eslint-disable-next-line no-var
  var __konvaToolsMock: KonvaToolsMockApi;
}

vi.mock('react-konva', async () => {
  const React = await import('react');
  const registry = new Map<string, MockProps[]>();
  const pointer = { x: 0, y: 0 };
  const fakeStageNode = {
    getPointerPosition: () => ({ x: pointer.x, y: pointer.y }),
  };

  const api: KonvaToolsMockApi = {
    props(tag) {
      return registry.get(tag) ?? [];
    },
    last(tag) {
      return (registry.get(tag) ?? []).at(-1);
    },
    reset() {
      registry.clear();
    },
    setPointer(x, y) {
      pointer.x = x;
      pointer.y = y;
    },
  };
  globalThis.__konvaToolsMock = api;

  function konvaMock(tag: string) {
    function MockComponent(props: MockProps) {
      registry.set(tag, [...(registry.get(tag) ?? []), props]);
      const { children, ref, ...rest } = props;
      // React 19 passes `ref` to function components as a plain prop; wire
      // the fake stage node so `stage.getPointerPosition()` works in tests.
      React.useEffect(() => {
        if (tag !== 'Stage' || !ref) return;
        if (typeof ref === 'function') {
          (ref as (node: unknown) => void)(fakeStageNode);
        } else {
          (ref as { current: unknown }).current = fakeStageNode;
        }
      });
      const domProps: Record<string, string> = {};
      for (const [key, value] of Object.entries(rest)) {
        if (
          typeof value === 'string' ||
          typeof value === 'number' ||
          typeof value === 'boolean'
        ) {
          domProps[`data-${key.toLowerCase()}`] = String(value);
        }
      }
      const text = typeof rest.text === 'string' ? rest.text : null;
      return React.createElement(
        'div',
        { 'data-testid': `konva-${tag}`, ...domProps },
        text ?? children,
      );
    }
    MockComponent.displayName = `Konva${tag}Mock`;
    return MockComponent;
  }

  return {
    Stage: konvaMock('Stage'),
    Layer: konvaMock('Layer'),
    Shape: konvaMock('Shape'),
    Rect: konvaMock('Rect'),
    Image: konvaMock('Image'),
    Group: konvaMock('Group'),
    Circle: konvaMock('Circle'),
    Line: konvaMock('Line'),
    Arrow: konvaMock('Arrow'),
    Text: konvaMock('Text'),
    Label: konvaMock('Label'),
    Tag: konvaMock('Tag'),
  };
});

/* --------------------------------------------------------------------------
 * DTO fixtures
 * ------------------------------------------------------------------------ */

const ISO = '2026-01-01T00:00:00.000Z';

function makeGrid(overrides: Partial<GridConfig> = {}): GridConfig {
  return {
    type: 'square',
    cellSize: 50,
    offsetX: 0,
    offsetY: 0,
    color: '#334052',
    opacity: 0.5,
    snap: true,
    showCoordinates: false,
    ...overrides,
  };
}

function makeScene(overrides: Partial<SceneDetailDTO> = {}): SceneDetailDTO {
  return {
    id: 'scene-1',
    campaignId: 'campaign-1',
    parentSceneId: null,
    name: 'Raven Bridge',
    mapType: 'battle',
    width: 1600,
    height: 900,
    backgroundColor: '#0d1117',
    backgroundAssetId: null,
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
    sortOrder: 0,
    createdAt: ISO,
    updatedAt: ISO,
    grid: makeGrid(),
    fog: { enabled: true, defaultHidden: true, operations: [] },
    tokens: [],
    drawings: [],
    pins: [],
    ...overrides,
  };
}

function makeToken(overrides: Partial<TokenDTO> = {}): TokenDTO {
  return {
    id: 'token-1',
    campaignId: 'campaign-1',
    sceneId: 'scene-1',
    entityId: null,
    ownerUserId: 'user-1',
    name: 'Kaelen Vos',
    imageAssetId: null,
    x: 0,
    y: 0,
    sizeCells: 1,
    rotation: 0,
    color: '#38bdf8',
    showLabel: true,
    locked: false,
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
    meta: {},
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

/* --------------------------------------------------------------------------
 * Stage handler harness
 * ------------------------------------------------------------------------ */

function konva(): KonvaToolsMockApi {
  return globalThis.__konvaToolsMock;
}

interface FakeKonvaEvent {
  evt: Record<string, unknown>;
  target: unknown;
  currentTarget: unknown;
  cancelBubble: boolean;
}

/** Sentinel used as both target and currentTarget for stage-level events. */
const STAGE_NODE = { konva: 'stage' };

function stageEvent(overrides: Partial<FakeKonvaEvent> = {}): FakeKonvaEvent {
  return {
    evt: { button: 0, preventDefault: () => {} },
    target: STAGE_NODE,
    currentTarget: STAGE_NODE,
    cancelBubble: false,
    ...overrides,
  };
}

function stageProps(): MockProps {
  const props = konva().last('Stage');
  if (!props) throw new Error('Konva Stage was not rendered');
  return props;
}

function stageHandler(key: string): (event: FakeKonvaEvent) => void {
  const handler = stageProps()[key];
  if (typeof handler !== 'function') {
    throw new Error(`Stage handler "${key}" is not attached`);
  }
  return handler as (event: FakeKonvaEvent) => void;
}

function pointerDown(): void {
  act(() => {
    stageHandler('onMouseDown')(stageEvent());
  });
}

function pointerMove(): void {
  act(() => {
    stageHandler('onMouseMove')(stageEvent());
  });
}

function pointerUp(): void {
  act(() => {
    stageHandler('onMouseUp')(stageEvent());
  });
}

/** Click a polygon vertex (mousedown + the never-clearing mouseup). */
function addVertex(x: number, y: number): void {
  konva().setPointer(x, y);
  pointerDown();
  pointerUp();
}

/** jsdom has no DragEvent: build a raw drop event with assigned extras. */
function htmlDropEvent(
  clientX: number,
  clientY: number,
  payload: unknown,
): Event {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.assign(event, {
    clientX,
    clientY,
    dataTransfer: {
      getData: (mime: string) =>
        mime === ENTITY_DRAG_MIME ? JSON.stringify(payload) : '',
    },
  });
  return event;
}

function mapContainer(container: HTMLElement): HTMLElement {
  const element = container.firstElementChild;
  if (!(element instanceof HTMLElement)) {
    throw new Error('MapStage container was not rendered');
  }
  return element;
}

beforeEach(() => {
  konva().reset();
  konva().setPointer(0, 0);
  // A no-op ResizeObserver keeps the measured size at 0 so the viewport
  // stays the identity transform: pointer coords == world coords.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
});

afterEach(() => {
  cleanup();
  konva().reset();
  vi.unstubAllGlobals();
});

/* --------------------------------------------------------------------------
 * Fog polygon tool
 * ------------------------------------------------------------------------ */

describe('MapStage fog polygon tool', () => {
  function renderPolyStage() {
    const onFogOperation = vi.fn();
    const onFogPolyStateChange = vi.fn<(state: FogPolyState | null) => void>();
    render(
      <MapStage
        scene={makeScene()}
        isGm
        tool="fog_reveal_poly"
        onFogOperation={onFogOperation}
        onFogPolyStateChange={onFogPolyStateChange}
      />,
    );
    return { onFogOperation, onFogPolyStateChange };
  }

  it('accumulates vertices across mouseups and closes on the start-vertex snap', () => {
    const { onFogOperation, onFogPolyStateChange } = renderPolyStage();
    expect(onFogPolyStateChange).not.toHaveBeenCalled();

    addVertex(100, 100);
    addVertex(200, 100);
    addVertex(200, 200);

    expect(onFogOperation).not.toHaveBeenCalled();
    expect(onFogPolyStateChange).toHaveBeenLastCalledWith({
      mode: 'reveal',
      vertexCount: 3,
    });

    // mouseup must never clear the draft: the 4th click keeps appending.
    addVertex(300, 150);
    expect(onFogPolyStateChange).toHaveBeenLastCalledWith({
      mode: 'reveal',
      vertexCount: 4,
    });

    // Live overlay: open polyline, rubber band to the cursor, vertex dots
    // and the start-vertex snap ring once the polygon is closeable.
    konva().setPointer(340, 160);
    pointerMove();
    const lines = konva().props('Line');
    expect(
      lines.find(
        (line) =>
          Array.isArray(line.points) && (line.points as number[]).length === 8,
      ),
    ).toMatchObject({ stroke: '#38bdf8' });
    const rubberBand = lines.find(
      (line) =>
        Array.isArray(line.points) &&
        (line.points as number[]).length === 4 &&
        (line.points as number[])[0] === 300 &&
        (line.points as number[])[1] === 150,
    );
    expect(rubberBand?.points).toEqual([300, 150, 340, 160]);
    const circles = konva().props('Circle');
    expect(
      circles.find((circle) => circle.radius === 4 && circle.x === 200 && circle.y === 200),
    ).toBeDefined();
    expect(
      circles.find(
        (circle) => circle.radius === 14 && circle.x === 100 && circle.y === 100,
      ),
    ).toMatchObject({ stroke: '#38bdf8' });

    // The floating finish affordance appears while a draft is active.
    expect(screen.getByTestId('map-fog-poly-bar')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Finish Polygon' }),
    ).toBeInTheDocument();

    // Clicking within the 14px snap ring of the first vertex commits.
    konva().setPointer(104, 103);
    pointerDown();
    expect(onFogOperation).toHaveBeenCalledTimes(1);
    expect(onFogOperation).toHaveBeenCalledWith({
      id: expect.any(String),
      mode: 'reveal',
      shape: 'polygon',
      points: [100, 100, 200, 100, 200, 200, 300, 150],
    });
    expect(onFogPolyStateChange).toHaveBeenLastCalledWith(null);
    expect(screen.queryByTestId('map-fog-poly-bar')).not.toBeInTheDocument();
  });

  it('keeps the draft alive across stage mouseleave', () => {
    const { onFogPolyStateChange } = renderPolyStage();
    addVertex(50, 50);
    addVertex(150, 50);
    addVertex(150, 150);

    konva().setPointer(155, 155);
    pointerMove();
    expect(screen.getByTestId('map-hud-cursor').textContent).toBe('155, 155');

    // Leaving the stage clears the cursor readout but never the draft.
    act(() => {
      stageHandler('onMouseLeave')(stageEvent());
    });
    expect(screen.getByTestId('map-hud-cursor').textContent).toBe('—, —');
    expect(onFogPolyStateChange).toHaveBeenLastCalledWith({
      mode: 'reveal',
      vertexCount: 3,
    });

    addVertex(260, 260);
    expect(onFogPolyStateChange).toHaveBeenLastCalledWith({
      mode: 'reveal',
      vertexCount: 4,
    });
  });

  it('commits with Enter and cancels with Escape', () => {
    const { onFogOperation, onFogPolyStateChange } = renderPolyStage();

    konva().setPointer(10, 10);
    pointerDown();
    konva().setPointer(90, 10);
    pointerDown();
    konva().setPointer(90, 90);
    pointerDown();

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onFogOperation).toHaveBeenCalledTimes(1);
    expect(onFogOperation).toHaveBeenCalledWith({
      id: expect.any(String),
      mode: 'reveal',
      shape: 'polygon',
      points: [10, 10, 90, 10, 90, 90],
    });
    expect(onFogPolyStateChange).toHaveBeenLastCalledWith(null);

    // Enter with fewer than three vertices abandons the draft silently.
    konva().setPointer(500, 500);
    pointerDown();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onFogOperation).toHaveBeenCalledTimes(1);
    expect(onFogPolyStateChange).toHaveBeenLastCalledWith(null);

    // Escape cancels an in-progress draft without committing.
    konva().setPointer(30, 30);
    pointerDown();
    konva().setPointer(60, 30);
    pointerDown();
    expect(screen.getByTestId('map-fog-poly-bar')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onFogPolyStateChange).toHaveBeenLastCalledWith(null);
    expect(screen.queryByTestId('map-fog-poly-bar')).not.toBeInTheDocument();
    expect(onFogOperation).toHaveBeenCalledTimes(1);
  });

  it('dedupes the trailing duplicate vertex on double click before committing', () => {
    const { onFogOperation } = renderPolyStage();
    addVertex(100, 100);
    addVertex(200, 100);
    addVertex(200, 200);
    // The double click's second mousedown lands on (almost) the same spot.
    konva().setPointer(200.6, 200.2);
    pointerDown();
    pointerUp();

    const event = stageEvent();
    act(() => {
      stageHandler('onDblClick')(event);
    });

    expect(event.cancelBubble).toBe(true);
    expect(onFogOperation).toHaveBeenCalledTimes(1);
    expect(onFogOperation).toHaveBeenCalledWith({
      id: expect.any(String),
      mode: 'reveal',
      shape: 'polygon',
      points: [100, 100, 200, 100, 200, 200],
    });
  });

  it('finishes and cancels through the floating bar buttons', () => {
    const { onFogOperation, onFogPolyStateChange } = renderPolyStage();
    addVertex(10, 10);
    addVertex(110, 10);
    addVertex(110, 110);

    fireEvent.click(screen.getByRole('button', { name: 'Finish Polygon' }));
    expect(onFogOperation).toHaveBeenCalledTimes(1);
    expect(onFogOperation).toHaveBeenCalledWith({
      id: expect.any(String),
      mode: 'reveal',
      shape: 'polygon',
      points: [10, 10, 110, 10, 110, 110],
    });
    expect(screen.queryByTestId('map-fog-poly-bar')).not.toBeInTheDocument();

    // The Cancel button drops a fresh draft without committing.
    addVertex(500, 500);
    expect(screen.getByTestId('map-fog-poly-bar')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onFogPolyStateChange).toHaveBeenLastCalledWith(null);
    expect(onFogOperation).toHaveBeenCalledTimes(1);
  });

  it('honours finishFogPolySignal / cancelFogPolySignal increments', () => {
    const scene = makeScene();
    const onFogOperation = vi.fn();
    const onFogPolyStateChange = vi.fn<(state: FogPolyState | null) => void>();
    const { rerender } = render(
      <MapStage
        scene={scene}
        isGm
        tool="fog_reveal_poly"
        finishFogPolySignal={0}
        cancelFogPolySignal={0}
        onFogOperation={onFogOperation}
        onFogPolyStateChange={onFogPolyStateChange}
      />,
    );

    konva().setPointer(20, 20);
    pointerDown();
    konva().setPointer(80, 20);
    pointerDown();
    konva().setPointer(80, 80);
    pointerDown();

    rerender(
      <MapStage
        scene={scene}
        isGm
        tool="fog_reveal_poly"
        finishFogPolySignal={1}
        cancelFogPolySignal={0}
        onFogOperation={onFogOperation}
        onFogPolyStateChange={onFogPolyStateChange}
      />,
    );
    expect(onFogOperation).toHaveBeenCalledTimes(1);
    expect(onFogPolyStateChange).toHaveBeenLastCalledWith(null);

    konva().setPointer(400, 400);
    pointerDown();
    rerender(
      <MapStage
        scene={scene}
        isGm
        tool="fog_reveal_poly"
        finishFogPolySignal={1}
        cancelFogPolySignal={1}
        onFogOperation={onFogOperation}
        onFogPolyStateChange={onFogPolyStateChange}
      />,
    );
    expect(onFogPolyStateChange).toHaveBeenLastCalledWith(null);
    expect(onFogOperation).toHaveBeenCalledTimes(1);
  });

  it('resets the polygon draft when the tool changes', () => {
    const scene = makeScene();
    const onFogPolyStateChange = vi.fn<(state: FogPolyState | null) => void>();
    const { rerender } = render(
      <MapStage
        scene={scene}
        isGm
        tool="fog_reveal_poly"
        onFogPolyStateChange={onFogPolyStateChange}
      />,
    );

    konva().setPointer(20, 20);
    pointerDown();
    expect(screen.getByTestId('map-fog-poly-bar')).toBeInTheDocument();

    rerender(
      <MapStage
        scene={scene}
        isGm
        tool="select"
        onFogPolyStateChange={onFogPolyStateChange}
      />,
    );
    expect(onFogPolyStateChange).toHaveBeenLastCalledWith(null);
    expect(screen.queryByTestId('map-fog-poly-bar')).not.toBeInTheDocument();
  });
});

/* --------------------------------------------------------------------------
 * Fog circle tool
 * ------------------------------------------------------------------------ */

describe('MapStage fog circle tool', () => {
  it('commits a reveal circle once the dragged radius clears the threshold', () => {
    const onFogOperation = vi.fn();
    render(
      <MapStage
        scene={makeScene()}
        isGm
        tool="fog_reveal_circle"
        onFogOperation={onFogOperation}
      />,
    );

    konva().setPointer(100, 100);
    pointerDown();
    konva().setPointer(160, 100);
    pointerMove();

    // Live dashed preview circle while dragging.
    expect(
      konva().props('Circle').find((circle) => circle.radius === 60),
    ).toMatchObject({ x: 100, y: 100, stroke: '#38bdf8' });

    pointerUp();
    expect(onFogOperation).toHaveBeenCalledTimes(1);
    expect(onFogOperation).toHaveBeenCalledWith({
      id: expect.any(String),
      mode: 'reveal',
      shape: 'circle',
      cx: 100,
      cy: 100,
      r: 60,
    });
  });

  it('drops circles under the 4px threshold and commits hide mode', () => {
    const onFogOperation = vi.fn();
    render(
      <MapStage
        scene={makeScene()}
        isGm
        tool="fog_hide_circle"
        onFogOperation={onFogOperation}
      />,
    );

    konva().setPointer(100, 100);
    pointerDown();
    konva().setPointer(102, 100);
    pointerMove();
    pointerUp();
    expect(onFogOperation).not.toHaveBeenCalled();

    // A real drag in hide mode commits with mode 'hide'.
    konva().setPointer(100, 100);
    pointerDown();
    konva().setPointer(100, 130);
    pointerMove();
    pointerUp();
    expect(onFogOperation).toHaveBeenCalledTimes(1);
    expect(onFogOperation).toHaveBeenCalledWith({
      id: expect.any(String),
      mode: 'hide',
      shape: 'circle',
      cx: 100,
      cy: 100,
      r: 30,
    });
  });
});

/* --------------------------------------------------------------------------
 * Measure tool
 * ------------------------------------------------------------------------ */

describe('MapStage measure tool', () => {
  it('shows a live readout in units, cells and pixels that persists until Escape', () => {
    render(<MapStage scene={makeScene()} isGm tool="measure" />);

    konva().setPointer(0, 0);
    pointerDown();
    konva().setPointer(100, 0);
    pointerMove();

    const readout = '10 ft · 2 cells · 100 px';
    expect(screen.getByText(readout)).toBeInTheDocument();
    const measureLine = konva()
      .props('Line')
      .find(
        (line) =>
          Array.isArray(line.points) &&
          (line.points as number[]).length === 4 &&
          (line.points as number[])[2] === 100,
      );
    expect(measureLine?.points).toEqual([0, 0, 100, 0]);
    expect(
      konva().props('Circle').find((circle) => circle.x === 100 && circle.y === 0),
    ).toMatchObject({ radius: 4, fill: '#38bdf8' });

    pointerUp();
    // The last measurement persists between drags.
    expect(screen.getByText(readout)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText(readout)).not.toBeInTheDocument();
  });

  it('honours custom units per cell and clears the readout on tool change', () => {
    const scene = makeScene();
    const { rerender } = render(
      <MapStage
        scene={scene}
        isGm
        tool="measure"
        measureUnitLabel="m"
        measureUnitsPerCell={2}
      />,
    );

    konva().setPointer(0, 0);
    pointerDown();
    konva().setPointer(100, 0);
    pointerMove();
    pointerUp();
    expect(screen.getByText('4 m · 2 cells · 100 px')).toBeInTheDocument();

    rerender(
      <MapStage
        scene={scene}
        isGm
        tool="select"
        measureUnitLabel="m"
        measureUnitsPerCell={2}
      />,
    );
    expect(screen.queryByText('4 m · 2 cells · 100 px')).not.toBeInTheDocument();
  });
});

/* --------------------------------------------------------------------------
 * TokenLayer interaction hardening
 * ------------------------------------------------------------------------ */

describe('TokenLayer interaction hardening', () => {
  const grid = makeGrid({ type: 'square', cellSize: 50 });

  it('cancels bubbling on every handler and keeps the full disc hit-testable', () => {
    const onSelectToken = vi.fn();
    const onMoveToken = vi.fn();
    const onDoubleClickToken = vi.fn();
    const token = makeToken({ id: 't-1', rotation: 45 });

    render(
      <TokenLayer
        tokens={[token]}
        grid={grid}
        isGm
        currentUserId="user-1"
        tool="select"
        onSelectToken={onSelectToken}
        onMoveToken={onMoveToken}
        onDoubleClickToken={onDoubleClickToken}
      />,
    );

    const group = konva()
      .props('Group')
      .find((entry) => entry.id === 'token-t-1');
    expect(group).toBeDefined();

    const dragNode = { x: () => 623, y: () => 441, position: () => {} };
    for (const key of [
      'onMouseDown',
      'onMouseUp',
      'onClick',
      'onTap',
      'onDblClick',
      'onDblTap',
      'onDragStart',
      'onDragMove',
      'onDragEnd',
    ]) {
      const handler = group?.[key];
      expect(typeof handler).toBe('function');
      const event = { cancelBubble: false, target: dragNode };
      act(() => {
        (handler as (event: unknown) => void)(event);
      });
      expect(event.cancelBubble).toBe(true);
    }

    expect(onSelectToken).toHaveBeenCalledWith(token);
    expect(onDoubleClickToken).toHaveBeenCalledWith(token);
    // The drag end snapped (623, 441) into cell centre (625, 425).
    expect(onMoveToken).toHaveBeenCalledWith('t-1', 625, 425);

    // Transparent full-disc hit target above the avatar keeps the whole
    // token clickable even with a clipped or missing image.
    const circles = konva().props('Circle');
    expect(circles[0]).toMatchObject({ radius: 25, fill: '#38bdf8' });
    expect(
      circles.find(
        (circle) => circle.fill === 'transparent' && circle.listening === true,
      ),
    ).toMatchObject({ radius: 25 });
  });

  it('rotates only the avatar group, never labels or GM badges', () => {
    const token = makeToken({
      id: 't-rot',
      rotation: 90,
      locked: true,
      visibilityMode: 'gm_only',
      visibleOnDisplay: false,
    });
    render(
      <TokenLayer
        tokens={[token]}
        grid={grid}
        isGm
        currentUserId="user-1"
        tool="select"
        onMoveToken={vi.fn()}
      />,
    );

    // Exactly one rotated group: the inner avatar disc.
    const rotated = konva()
      .props('Group')
      .filter((entry) => typeof entry.rotation === 'number');
    expect(rotated).toHaveLength(1);
    expect(rotated[0]?.rotation).toBe(90);

    // The name pill and the lock/hidden badges stay upright.
    const label = konva().props('Label')[0];
    expect(label?.y).toBe(29);
    expect(label?.rotation).toBeUndefined();
    const badges = konva()
      .props('Group')
      .filter((entry) => entry.rotation === undefined && typeof entry.x === 'number');
    for (const badge of badges) {
      if (badge.id === undefined) expect(badge.rotation).toBeUndefined();
    }
  });

  it('routes token double clicks through MapStage onDoubleClickToken', () => {
    const onDoubleClickToken = vi.fn();
    const token = makeToken({ id: 'token-1' });
    render(
      <MapStage
        scene={makeScene({ tokens: [token] })}
        isGm
        tool="select"
        currentUserId="user-1"
        onDoubleClickToken={onDoubleClickToken}
      />,
    );

    const group = konva()
      .props('Group')
      .find((entry) => entry.id === 'token-token-1');
    expect(typeof group?.onDblClick).toBe('function');

    const event = { cancelBubble: false, target: {} };
    act(() => {
      (group?.onDblClick as (event: unknown) => void)(event);
    });
    expect(event.cancelBubble).toBe(true);
    expect(onDoubleClickToken).toHaveBeenCalledWith(token);
  });
});

/* --------------------------------------------------------------------------
 * Camera + selection + entity drop guards
 * ------------------------------------------------------------------------ */

describe('MapStage camera, selection and entity drop guards', () => {
  it('only applies genuine stage drags to the viewport', () => {
    const onViewportChange = vi.fn();
    render(
      <MapStage
        scene={makeScene()}
        isGm
        tool="pan"
        onViewportChange={onViewportChange}
      />,
    );

    const stageNode = { x: () => 10, y: () => -4, scaleX: () => 2 };
    const tokenNode = { x: () => 625, y: () => 425, scaleX: () => 1 };

    // A token dragend bubbling through the stage must not move the camera.
    act(() => {
      stageHandler('onDragEnd')({
        evt: {},
        target: tokenNode,
        currentTarget: stageNode,
        cancelBubble: false,
      });
    });
    expect(onViewportChange).not.toHaveBeenCalled();

    act(() => {
      stageHandler('onDragEnd')({
        evt: {},
        target: stageNode,
        currentTarget: stageNode,
        cancelBubble: false,
      });
    });
    expect(onViewportChange).toHaveBeenCalledWith({ x: 10, y: -4, scale: 2 });
  });

  it('clears the token selection only for stage-level mouseups', () => {
    const onSelectToken = vi.fn();
    render(
      <MapStage
        scene={makeScene()}
        isGm
        tool="select"
        onSelectToken={onSelectToken}
      />,
    );

    act(() => {
      stageHandler('onMouseUp')(stageEvent());
    });
    expect(onSelectToken).toHaveBeenCalledWith(null);

    // A mouseup that ended on a token node keeps the selection.
    const onToken = stageEvent();
    onToken.target = { konva: 'Group' };
    act(() => {
      stageHandler('onMouseUp')(onToken);
    });
    expect(onSelectToken).toHaveBeenCalledTimes(1);
  });

  it('drops entities with grid snapping from HTML5 sidebar drags', () => {
    const onDropEntity = vi.fn();
    const { container } = render(
      <MapStage
        scene={makeScene()}
        isGm
        tool="select"
        onDropEntity={onDropEntity}
      />,
    );
    const mapEl = mapContainer(container);

    // dragOver must allow the drop.
    const dragOverEvent = new Event('dragover', {
      bubbles: true,
      cancelable: true,
    });
    Object.assign(dragOverEvent, { dataTransfer: {} });
    act(() => {
      fireEvent(mapEl, dragOverEvent);
    });
    expect(dragOverEvent.defaultPrevented).toBe(true);

    const payload: DraggedEntityPayload = {
      entityId: 'entity-1',
      name: 'Orc Grunt',
      portraitAssetId: 'port-9',
      ownerUserId: 'user-1',
    };
    const dropEvent = htmlDropEvent(213, 263, payload);
    act(() => {
      fireEvent(mapEl, dropEvent);
    });
    expect(dropEvent.defaultPrevented).toBe(true);

    // Identity viewport: client (213, 263) snaps into square cell (4, 5)
    // with centre (225, 275).
    expect(onDropEntity).toHaveBeenCalledTimes(1);
    expect(onDropEntity).toHaveBeenCalledWith(payload, 225, 275);
  });

  it('passes raw rounded coordinates when there is nothing to snap to', () => {
    const cases = [
      makeGrid({ type: 'none', snap: true }),
      makeGrid({ type: 'square', snap: false }),
    ];

    for (const grid of cases) {
      cleanup();
      konva().reset();

      const onDropEntity = vi.fn();
      const { container } = render(
        <MapStage
          scene={makeScene({ grid })}
          isGm
          onDropEntity={onDropEntity}
        />,
      );
      const payload: DraggedEntityPayload = {
        entityId: 'entity-2',
        name: 'Wraith',
        portraitAssetId: null,
        ownerUserId: null,
      };
      act(() => {
        fireEvent(mapContainer(container), htmlDropEvent(213.4, 263.6, payload));
      });
      expect(onDropEntity).toHaveBeenCalledWith(payload, 213, 264);
    }
  });

  it('parses and validates ENTITY_DRAG_MIME payloads', () => {
    expect(ENTITY_DRAG_MIME).toBe('application/x-rpg-entity');

    const dataTransfer = (raw: string): DataTransfer =>
      ({
        getData: (mime: string) =>
          mime === ENTITY_DRAG_MIME ? raw : '',
      }) as DataTransfer;

    expect(
      parseEntityDragPayload(
        dataTransfer(
          JSON.stringify({
            entityId: 'e-1',
            name: 'Orc',
            portraitAssetId: 'p-1',
            ownerUserId: 'u-1',
          }),
        ),
      ),
    ).toEqual({
      entityId: 'e-1',
      name: 'Orc',
      portraitAssetId: 'p-1',
      ownerUserId: 'u-1',
    });
    expect(parseEntityDragPayload(dataTransfer('not json'))).toBeNull();
    expect(
      parseEntityDragPayload(dataTransfer(JSON.stringify({ name: 'NoId' }))),
    ).toBeNull();
    expect(parseEntityDragPayload(dataTransfer(''))).toBeNull();
    expect(parseEntityDragPayload(null)).toBeNull();
    // Missing optional fields normalise to empty / null.
    expect(
      parseEntityDragPayload(dataTransfer(JSON.stringify({ entityId: 'e-2' }))),
    ).toEqual({
      entityId: 'e-2',
      name: '',
      portraitAssetId: null,
      ownerUserId: null,
    });
  });
});

/* --------------------------------------------------------------------------
 * Read-only isolation (table display invariant)
 * ------------------------------------------------------------------------ */

describe('MapStage read-only isolation', () => {
  it('renders no HUD, no polygon bar and no drop handlers for displays', () => {
    const onDropEntity = vi.fn();
    const { container } = render(
      <MapStage
        scene={makeScene()}
        isGm={false}
        readOnly
        onDropEntity={onDropEntity}
      />,
    );

    expect(screen.queryByTestId('map-hud')).not.toBeInTheDocument();
    expect(screen.queryByTestId('map-fog-poly-bar')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(konva().last('Stage')).toMatchObject({
      listening: false,
      draggable: false,
    });

    const mapEl = mapContainer(container);
    const dropEvent = htmlDropEvent(10, 10, {
      entityId: 'e-1',
      name: 'Sneak',
    });
    act(() => {
      fireEvent(mapEl, dropEvent);
    });
    expect(onDropEntity).not.toHaveBeenCalled();

    const dragOverEvent = new Event('dragover', {
      bubbles: true,
      cancelable: true,
    });
    Object.assign(dragOverEvent, { dataTransfer: {} });
    act(() => {
      fireEvent(mapEl, dragOverEvent);
    });
    expect(dragOverEvent.defaultPrevented).toBe(false);
  });

  it('shows the compact HUD pill with tool hint, cursor, cell and zoom for GMs', () => {
    render(<MapStage scene={makeScene()} isGm tool="fog_reveal_poly" />);

    const hud = screen.getByTestId('map-hud');
    expect(hud).toBeInTheDocument();
    expect(hud.textContent).toContain('Fog poly');
    expect(screen.getByTestId('map-hud-zoom').textContent).toBe('100%');
    expect(screen.getByTestId('map-hud-cursor').textContent).toBe('—, —');

    konva().setPointer(213, 263);
    pointerMove();
    expect(screen.getByTestId('map-hud-cursor').textContent).toBe('213, 263');
    expect(screen.getByTestId('map-hud-cell').textContent).toBe('CELL E6');
  });
});
