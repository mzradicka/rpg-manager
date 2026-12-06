/**
 * Map navigation HUD tests (task-18 gate).
 *
 * Covers the collapsible `MapMinimap` (toggle + pointer-to-viewport
 * math), the `MapStage` compass/scale/zoom HUD (amber-highlighted rose,
 * `1 sq = …` caliper bar, centred zoom buttons, Fit control), the rich
 * empty-state art, the strict read-only isolation invariant, and the
 * `SceneTreePanel` visual rows (framed thumbnails, map-type badge art,
 * `LIVE` / `STAGED` badges and the left border indicators).
 *
 * `react-konva` is mocked into prop-recording primitives (same technique
 * as `map-konva.test.tsx`); jsdom reports `0x0` bounding rects, which the
 * minimap pointer mapping handles through its fixed-dimension fallback.
 */

import '@testing-library/jest-dom/vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type {
  GridConfig,
  SceneDetailDTO,
  SceneSummaryDTO,
  TokenDTO,
} from '@rpg-manager/shared';
import {
  MINIMAP_HEIGHT,
  MINIMAP_WIDTH,
  MapMinimap,
} from '../MapMinimap';
import { MapStage } from '../MapStage';
import { SceneTreePanel } from '../SceneTreePanel';

/* --------------------------------------------------------------------------
 * react-konva mock: prop-recording <div data-testid="konva-*"> primitives
 * ------------------------------------------------------------------------ */

type MockProps = Record<string, unknown> & { children?: ReactNode };

interface KonvaNavMockApi {
  props(tag: string): MockProps[];
  last(tag: string): MockProps | undefined;
  reset(): void;
}

declare global {
  // eslint-disable-next-line no-var
  var __konvaNavMock: KonvaNavMockApi;
}

vi.mock('react-konva', async () => {
  const React = await import('react');
  const registry = new Map<string, MockProps[]>();

  const api: KonvaNavMockApi = {
    props(tag: string) {
      return registry.get(tag) ?? [];
    },
    last(tag: string) {
      return (registry.get(tag) ?? []).at(-1);
    },
    reset() {
      registry.clear();
    },
  };
  globalThis.__konvaNavMock = api;

  function konvaMock(tag: string) {
    function MockComponent(props: MockProps) {
      registry.set(tag, [...(registry.get(tag) ?? []), props]);
      const { children, ...rest } = props;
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
 * Scriptable fakes
 * ------------------------------------------------------------------------ */

class FakeResizeObserver {
  static last: FakeResizeObserver | null = null;
  readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    FakeResizeObserver.last = this;
  }

  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function konva(): KonvaNavMockApi {
  return globalThis.__konvaNavMock;
}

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

function makeScene(
  overrides: Partial<SceneDetailDTO> = {},
): SceneDetailDTO {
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

function makeSummary(
  overrides: Partial<SceneSummaryDTO> = {},
): SceneSummaryDTO {
  return {
    id: 'scene-x',
    campaignId: 'campaign-1',
    parentSceneId: null,
    name: 'Scene',
    mapType: 'battle',
    width: 1920,
    height: 1080,
    backgroundColor: '#0d1117',
    backgroundAssetId: null,
    visibilityMode: 'gm_only',
    visibleOnDisplay: false,
    sortOrder: 0,
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

beforeEach(() => {
  konva().reset();
  FakeResizeObserver.last = null;
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  cleanup();
  konva().reset();
  vi.unstubAllGlobals();
});

/* --------------------------------------------------------------------------
 * MapMinimap
 * ------------------------------------------------------------------------ */

describe('MapMinimap', () => {
  /**
   * 880x520 fits into 176x104 at exactly 0.2 (no centre offset), so the
   * pointer math stays free of floating-point drift under jsdom's `0x0`
   * rect fallback (clientX/clientY map straight onto minimap pixels).
   */
  const fittedScene = makeScene({
    width: 880,
    height: 520,
    tokens: [
      makeToken({ id: 'tok-center', x: 440, y: 260, color: '#38bdf8' }),
      makeToken({ id: 'tok-origin', x: 0, y: 0, color: '#f59e0b' }),
    ],
  });

  function renderMinimap(
    overrides: Partial<Parameters<typeof MapMinimap>[0]> = {},
  ) {
    const onNavigate = vi.fn();
    const props = {
      scene: fittedScene,
      viewport: { x: 0, y: 0, scale: 1 },
      stageSize: { width: 800, height: 600 },
      onNavigate,
      ...overrides,
    };
    render(<MapMinimap {...props} />);
    return { onNavigate, props };
  }

  it('exports the fixed tactical inset dimensions', () => {
    expect(MINIMAP_WIDTH).toBe(176);
    expect(MINIMAP_HEIGHT).toBe(104);
  });

  it('renders the fitted world with token dots, grid and a viewport rect', () => {
    renderMinimap();

    const surface = screen.getByTestId('minimap-surface');
    expect(surface).toBeInTheDocument();
    expect(surface).toHaveStyle({
      width: '176px',
      height: '104px',
      backgroundColor: '#0d1117',
    });

    expect(screen.getAllByTestId('minimap-token-dot')).toHaveLength(2);
    expect(screen.getByTestId('minimap-viewport-rect')).toBeInTheDocument();

    // Stage viewport (800x600 at scale 1) maps to a 160px wide indicator
    // clamped to the 104px inset height.
    expect(screen.getByTestId('minimap-viewport-rect')).toHaveStyle({
      width: '160px',
      height: '104px',
    });
  });

  it('collapses and expands through the toggle button', () => {
    renderMinimap();

    expect(screen.getByTestId('minimap-surface')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse minimap' }));
    expect(screen.queryByTestId('minimap-surface')).toBeNull();
    expect(screen.queryByTestId('minimap-viewport-rect')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Expand minimap' }));
    expect(screen.getByTestId('minimap-surface')).toBeInTheDocument();
    expect(screen.getByTestId('minimap-viewport-rect')).toBeInTheDocument();
  });

  it('maps clicks and pressed drags into centred viewport navigation', () => {
    const { onNavigate } = renderMinimap();
    const surface = screen.getByTestId('minimap-surface');

    // Click the minimap centre (88, 52) -> world (440, 260).
    fireEvent.mouseDown(surface, { clientX: 88, clientY: 52 });
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenLastCalledWith({
      x: 800 / 2 - 440,
      y: 600 / 2 - 260,
      scale: 1,
    });

    // Drag towards the far corner while pressed: (176, 104) -> (880, 520).
    fireEvent.mouseMove(surface, { clientX: 176, clientY: 104 });
    expect(onNavigate).toHaveBeenCalledTimes(2);
    expect(onNavigate).toHaveBeenLastCalledWith({
      x: 800 / 2 - 880,
      y: 600 / 2 - 520,
      scale: 1,
    });

    // Out-of-bounds pointer positions clamp to the world bounds.
    fireEvent.mouseMove(surface, { clientX: 400, clientY: 400 });
    expect(onNavigate).toHaveBeenCalledTimes(3);
    expect(onNavigate).toHaveBeenLastCalledWith({
      x: 800 / 2 - 880,
      y: 600 / 2 - 520,
      scale: 1,
    });

    // Releasing ends the drag: further moves never navigate.
    fireEvent.mouseUp(surface, { clientX: 176, clientY: 104 });
    fireEvent.mouseMove(surface, { clientX: 10, clientY: 10 });
    expect(onNavigate).toHaveBeenCalledTimes(3);

    // A fresh press navigates again, preserving the current zoom scale.
    fireEvent.mouseDown(surface, { clientX: 44, clientY: 26 });
    expect(onNavigate).toHaveBeenLastCalledWith({
      x: 800 / 2 - 220,
      y: 600 / 2 - 130,
      scale: 1,
    });
  });

  it('loads background art with the display token when present', () => {
    renderMinimap({
      scene: makeScene({
        width: 880,
        height: 520,
        backgroundAssetId: 'asset-9',
      }),
      displayToken: 'tok-42',
    });

    const img = screen
      .getByTestId('minimap-surface')
      .querySelector('img');
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute('src', '/api/assets/asset-9?displayToken=tok-42');
    expect(img).toHaveAttribute('alt', '');
    expect(img).toHaveAttribute('draggable', 'false');
  });
});

/* --------------------------------------------------------------------------
 * MapStage compass HUD, zoom controls and minimap integration
 * ------------------------------------------------------------------------ */

describe('MapStage navigation HUD', () => {
  it('renders the compass rose, scale bar, zoom controls and minimap', () => {
    render(<MapStage scene={makeScene()} isGm />);

    const hud = screen.getByTestId('map-compass-hud');
    expect(hud).toBeInTheDocument();

    // Crisp vector rose with the north point highlighted in GM amber.
    const rose = screen.getByTestId('map-compass-rose');
    expect(rose.textContent).toContain('N');
    expect(rose.textContent).toContain('E');
    expect(rose.textContent).toContain('S');
    expect(rose.textContent).toContain('W');
    const north = within(rose).getByTestId('map-compass-rose-n');
    expect(north).toHaveTextContent('N');
    expect(north).toHaveAttribute('fill', '#f59e0b');

    // Scale readout: one 50px cell at scale 1 -> a 50px caliper bar.
    const scaleBar = screen.getByTestId('map-scale-bar');
    expect(scaleBar).toHaveTextContent('1 sq = 5 ft');
    expect(screen.getByTestId('map-scale-caliper')).toHaveStyle({
      width: '50px',
    });

    const controls = screen.getByTestId('map-zoom-controls');
    expect(
      within(controls).getByRole('button', { name: 'Zoom out' }),
    ).toBeInTheDocument();
    expect(
      within(controls).getByRole('button', { name: 'Reset zoom to 100%' }),
    ).toBeInTheDocument();
    expect(
      within(controls).getByRole('button', { name: 'Zoom in' }),
    ).toBeInTheDocument();
    expect(
      within(controls).getByRole('button', { name: 'Fit map to view' }),
    ).toBeInTheDocument();

    expect(screen.getByTestId('map-minimap')).toBeInTheDocument();
    expect(screen.getByTestId('minimap-surface')).toBeInTheDocument();
  });

  it('zooms in steps around the stage centre and reports the viewport', () => {
    const onViewportChange = vi.fn();
    render(
      <MapStage scene={makeScene()} isGm onViewportChange={onViewportChange} />,
    );
    const controls = screen.getByTestId('map-zoom-controls');

    // The unmeasured jsdom container keeps the identity viewport.
    fireEvent.click(within(controls).getByRole('button', { name: 'Zoom in' }));
    expect(onViewportChange).toHaveBeenLastCalledWith({
      x: 0,
      y: 0,
      scale: 1.25,
    });
    expect(screen.getByTestId('map-hud-zoom').textContent).toBe('125%');
    expect(konva().last('Stage')).toMatchObject({
      x: 0,
      y: 0,
      scaleX: 1.25,
      scaleY: 1.25,
    });

    fireEvent.click(
      within(controls).getByRole('button', { name: 'Zoom out' }),
    );
    expect(onViewportChange).toHaveBeenLastCalledWith({
      x: 0,
      y: 0,
      scale: 1,
    });
    expect(screen.getByTestId('map-hud-zoom').textContent).toBe('100%');

    fireEvent.click(within(controls).getByRole('button', { name: 'Zoom in' }));
    fireEvent.click(within(controls).getByRole('button', { name: 'Zoom in' }));
    expect(onViewportChange).toHaveBeenLastCalledWith({
      x: 0,
      y: 0,
      scale: 1.5625,
    });
    expect(screen.getByTestId('map-hud-zoom').textContent).toBe('156%');

    fireEvent.click(
      within(controls).getByRole('button', { name: 'Reset zoom to 100%' }),
    );
    expect(onViewportChange).toHaveBeenLastCalledWith({
      x: 0,
      y: 0,
      scale: 1,
    });
    expect(screen.getByTestId('map-hud-zoom').textContent).toBe('100%');
    expect(konva().last('Stage')).toMatchObject({
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
    });
  });

  it('fits the measured container through the Fit control', () => {
    const onViewportChange = vi.fn();
    const scene = makeScene({ width: 1600, height: 900 });
    render(
      <MapStage
        scene={scene}
        isGm
        onViewportChange={onViewportChange}
      />,
    );

    act(() => {
      (FakeResizeObserver.last as FakeResizeObserver).callback(
        [
          { contentRect: { width: 800, height: 600 } },
        ] as unknown as ResizeObserverEntry[],
        {} as ResizeObserver,
      );
    });

    const expectedScale = Math.min(800 / 1600, 600 / 900) * 0.96;
    const expectedX = (800 - 1600 * expectedScale) / 2;
    const expectedY = (600 - 900 * expectedScale) / 2;
    expect(onViewportChange).toHaveBeenCalledWith({
      x: expectedX,
      y: expectedY,
      scale: expectedScale,
    });

    fireEvent.click(
      within(screen.getByTestId('map-zoom-controls')).getByRole('button', {
        name: 'Fit map to view',
      }),
    );
    expect(onViewportChange).toHaveBeenLastCalledWith({
      x: expectedX,
      y: expectedY,
      scale: expectedScale,
    });
    expect(konva().last('Stage')).toMatchObject({
      x: expectedX,
      y: expectedY,
      scaleX: expectedScale,
    });
  });

  it('drives the stage viewport through minimap clicks', () => {
    const onViewportChange = vi.fn();
    render(
      <MapStage
        scene={makeScene({ width: 880, height: 520 })}
        isGm
        onViewportChange={onViewportChange}
      />,
    );

    const surface = screen.getByTestId('minimap-surface');
    // Minimap centre (88, 52) -> world (440, 260); the unmeasured stage
    // centres on (0, 0), so the camera lands at (-440, -260) at scale 1.
    fireEvent.mouseDown(surface, { clientX: 88, clientY: 52 });
    expect(onViewportChange).toHaveBeenLastCalledWith({
      x: -440,
      y: -260,
      scale: 1,
    });
    expect(konva().last('Stage')).toMatchObject({
      x: -440,
      y: -260,
      scaleX: 1,
      scaleY: 1,
    });
  });
});

/* --------------------------------------------------------------------------
 * MapStage empty state & read-only isolation
 * ------------------------------------------------------------------------ */

describe('MapStage empty state and read-only isolation', () => {
  it('shows the rich empty state with backdrop art and a compass emblem', () => {
    const { container } = render(<MapStage scene={null} isGm />);

    expect(screen.getByTestId('map-stage-empty')).toBeInTheDocument();

    const backdrop = container.querySelector('img[src="/art/empty-map.jpg"]');
    expect(backdrop).not.toBeNull();
    expect(backdrop).toHaveAttribute('alt', '');
    expect(backdrop).toHaveAttribute('draggable', 'false');
    expect(backdrop).toHaveClass('opacity-30');

    expect(screen.getByTestId('map-empty-compass')).toBeInTheDocument();
    expect(screen.getByText('No scene loaded')).toBeInTheDocument();
    expect(
      screen.getByText('Create or select a scene in the Scenes tab or filmstrip'),
    ).toBeInTheDocument();
  });

  it('keeps the read-only empty state minimal and inert', () => {
    const { container } = render(
      <MapStage scene={null} isGm={false} readOnly />,
    );

    expect(screen.getByTestId('map-stage-empty')).toBeInTheDocument();
    expect(screen.getByText('No scene loaded')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.queryByTestId('map-empty-compass')).toBeNull();
    expect(
      screen.queryByText('Create or select a scene in the Scenes tab or filmstrip'),
    ).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('renders zero overlays, buttons or drop handlers when read-only', () => {
    const onDropEntity = vi.fn();
    const { container } = render(
      <MapStage
        scene={makeScene()}
        isGm={false}
        readOnly
        displayToken="tok-42"
        onDropEntity={onDropEntity}
      />,
    );

    expect(screen.queryByTestId('map-hud')).toBeNull();
    expect(screen.queryByTestId('map-fog-poly-bar')).toBeNull();
    expect(screen.queryByTestId('map-compass-hud')).toBeNull();
    expect(screen.queryByTestId('map-scale-bar')).toBeNull();
    expect(screen.queryByTestId('map-zoom-controls')).toBeNull();
    expect(screen.queryByTestId('map-minimap')).toBeNull();
    expect(screen.queryByTestId('minimap-surface')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(konva().last('Stage')).toMatchObject({
      listening: false,
      draggable: false,
    });

    // No HTML5 drop handler is mounted for table displays.
    const mapEl = container.firstElementChild as HTMLElement;
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
    Object.assign(dropEvent, {
      clientX: 10,
      clientY: 10,
      dataTransfer: {
        getData: (mime: string) =>
          mime === 'application/x-rpg-entity'
            ? JSON.stringify({ entityId: 'e-1', name: 'Sneak' })
            : '',
      },
    });
    act(() => {
      fireEvent(mapEl, dropEvent);
    });
    expect(onDropEntity).not.toHaveBeenCalled();
  });
});

/* --------------------------------------------------------------------------
 * SceneTreePanel visual rows
 * ------------------------------------------------------------------------ */

describe('SceneTreePanel visual rows', () => {
  const treeScenes: SceneSummaryDTO[] = [
    makeSummary({
      id: 'scene-live',
      name: 'Live Battle',
      mapType: 'battle',
      backgroundAssetId: 'asset-live',
      visibilityMode: 'all_players',
      sortOrder: 0,
    }),
    makeSummary({
      id: 'scene-staged',
      name: 'Staged World',
      mapType: 'world',
      parentSceneId: 'scene-live',
      visibilityMode: 'gm_only',
      sortOrder: 1,
    }),
    makeSummary({
      id: 'scene-theater',
      name: 'Court Theater',
      mapType: 'theater',
      visibilityMode: 'custom',
      visibleOnDisplay: true,
      sortOrder: 2,
    }),
  ];

  function renderTree(
    overrides: Partial<Parameters<typeof SceneTreePanel>[0]> = {},
  ) {
    const props = {
      campaignId: 'campaign-1',
      scenes: treeScenes,
      activeSceneId: 'scene-live',
      selectedSceneId: 'scene-staged',
      isGm: true,
      onSelectScene: vi.fn(),
      onActivateScene: vi.fn(),
      onDeleteScene: vi.fn(),
      onOpenVisibility: vi.fn(),
      onCreateScene: vi.fn(),
      ...overrides,
    };
    const view = render(<SceneTreePanel {...props} />);
    return { props, container: view.container };
  }

  it('renders framed thumbnails with the map-type badge art per scene', () => {
    const { container } = renderTree();

    const thumbs = container.querySelectorAll('img');
    expect(thumbs).toHaveLength(3);
    expect(thumbs[0]).toHaveAttribute('src', '/api/assets/asset-live');
    expect(thumbs[1]).toHaveAttribute('src', '/art/empty-map.jpg');
    expect(thumbs[2]).toHaveAttribute('src', '/art/empty-map.jpg');
    for (const thumb of thumbs) {
      expect(thumb).toHaveAttribute('alt', '');
      expect(thumb).toHaveAttribute('draggable', 'false');
    }

    expect(screen.getByTestId('scene-maptype-battle')).toBeInTheDocument();
    expect(screen.getByTestId('scene-maptype-world')).toBeInTheDocument();
    expect(screen.getByTestId('scene-maptype-theater')).toBeInTheDocument();
  });

  it('marks the live scene and the GM-staged scene with clear badges', () => {
    renderTree();

    const liveLi = screen.getByText('Live Battle').closest('li') as HTMLElement;
    expect(within(liveLi).getByText('LIVE')).toBeInTheDocument();
    expect(within(liveLi).getByText('BATTLE')).toBeInTheDocument();
    expect(within(liveLi).getByText('PLAYERS')).toBeInTheDocument();
    expect(liveLi).toHaveClass('border-l-success');

    const stagedLi = screen
      .getByText('Staged World')
      .closest('li') as HTMLElement;
    expect(within(stagedLi).getByText('STAGED')).toBeInTheDocument();
    expect(within(stagedLi).getByText('WORLD')).toBeInTheDocument();
    expect(within(stagedLi).getByText('HIDDEN')).toBeInTheDocument();
    expect(stagedLi).toHaveClass('border-l-gm');

    const theaterLi = screen
      .getByText('Court Theater')
      .closest('li') as HTMLElement;
    expect(within(theaterLi).getByText('THEATER')).toBeInTheDocument();
    expect(within(theaterLi).getByText('CUSTOM')).toBeInTheDocument();
    expect(within(theaterLi).getByText('TV')).toBeInTheDocument();
    expect(theaterLi).toHaveClass('border-l-transparent');

    // Depth indentation contract survives the visual upgrade.
    expect(liveLi.dataset.depth).toBe('0');
    expect(stagedLi.dataset.depth).toBe('1');
    expect(theaterLi.dataset.depth).toBe('0');
    const stagedButton = within(stagedLi).getByText('Staged World')
      .closest('button') as HTMLElement;
    expect(stagedButton).toHaveStyle({ paddingLeft: '20px' });
  });

  it('keeps the GM action row intact alongside the thumbnail', () => {
    const { props } = renderTree();
    const stagedLi = screen
      .getByText('Staged World')
      .closest('li') as HTMLElement;

    fireEvent.click(within(stagedLi).getByTitle('Push scene live'));
    expect(props.onActivateScene).toHaveBeenCalledWith('scene-staged');

    fireEvent.click(within(stagedLi).getByTitle(/visibility/i));
    expect(props.onOpenVisibility).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'scene-staged' }),
    );

    fireEvent.click(within(stagedLi).getByTitle('Delete scene'));
    expect(props.onDeleteScene).not.toHaveBeenCalled();
    fireEvent.click(within(stagedLi).getByTitle('Confirm delete scene'));
    expect(props.onDeleteScene).toHaveBeenCalledWith('scene-staged');

    fireEvent.click(within(stagedLi).getByText('Staged World'));
    expect(props.onSelectScene).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'scene-staged' }),
    );
  });

  it('shows the rich empty state with empty-map art and a creation tip', () => {
    const { container } = renderTree({
      scenes: [],
      activeSceneId: null,
      selectedSceneId: null,
    });

    expect(screen.getByText('No scenes yet.')).toBeInTheDocument();
    const art = container.querySelector('img[src="/art/empty-map.jpg"]');
    expect(art).not.toBeNull();
    expect(art).toHaveAttribute('draggable', 'false');
    expect(screen.getByText(/new scene button above/i)).toBeInTheDocument();
  });

  it('suggests waiting for the GM on the player empty state', () => {
    renderTree({
      scenes: [],
      activeSceneId: null,
      selectedSceneId: null,
      isGm: false,
    });

    expect(screen.getByText('No scenes yet.')).toBeInTheDocument();
    expect(screen.getByText(/ask them to publish/i)).toBeInTheDocument();
    expect(
      screen.queryByText(/new scene button above/i),
    ).not.toBeInTheDocument();
  });
});
