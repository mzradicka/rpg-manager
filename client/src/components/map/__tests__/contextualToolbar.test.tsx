/**
 * Task 20 gate: contextual `MapToolbar` sub-bar + workspace breadcrumbs.
 *
 * The first suite renders `MapToolbar` directly and proves the contextual
 * sub-bar mounts immediately when a grouped tool family (draw/erase, fog,
 * measure) is active — with every guarded control (`Draw color`,
 * `Stroke width`, `Fog brush radius`, `Fog: hide brush`, `Toggle fog of war`,
 * `Reset all hidden`, `Measure scale`) existing exactly once, because the
 * matching popover unmounts while the sub-bar is visible.
 *
 * The second suite exercises the pure `buildSceneAncestors` helper (root,
 * multi-level and cycle-safe chains). The third mounts the full
 * `CampaignWorkspace` against a scriptable `FakeWebSocket` snapshot and
 * verifies the scene hierarchy breadcrumb bar: ancestor navigation clicks,
 * `aria-current` marking, `LIVE FOR PLAYERS` vs `GM STAGING ONLY` status
 * pills, dimensions and the grid badge.
 */

import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type {
  CampaignMemberDTO,
  CampaignSummaryDTO,
  ClientWsMessage,
  EntityDTO,
  FogState,
  GridConfig,
  ProjectedCampaignState,
  SceneDetailDTO,
  SceneSummaryDTO,
  UserDTO,
} from '@rpg-manager/shared';
import { aiApi, entitiesApi, scenesApi } from '../../../api/client';
import { markTutorialSeen } from '../../TutorialModal';
import { buildSceneAncestors, CampaignWorkspace } from '../../../pages/CampaignWorkspace';
import { MapToolbar, type MapToolbarProps } from '../MapToolbar';
import { AuthContext, type AuthContextValue } from '../../../state/auth';

/* --------------------------------------------------------------------------
 * react-konva mock: prop-recording <div data-testid="konva-*"> primitives
 * (only the workspace mounts require it)
 * ------------------------------------------------------------------------ */

type MockProps = Record<string, unknown> & { children?: ReactNode };

interface KonvaMockApi {
  props(tag: string): MockProps[];
  last(tag: string): MockProps | undefined;
  reset(): void;
}

declare global {
  // eslint-disable-next-line no-var
  var __konvaMock: KonvaMockApi;
}

vi.mock('react-konva', async () => {
  const React = await import('react');
  const registry = new Map<string, MockProps[]>();

  const api: KonvaMockApi = {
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
  globalThis.__konvaMock = api;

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
 * REST client stub: nothing in these flows may touch the network
 * ------------------------------------------------------------------------ */

vi.mock('../../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/client')>();
  return {
    ...actual,
    aiApi: {
      getConfig: vi.fn(),
      saveConfig: vi.fn(),
      testConnection: vi.fn(),
      chat: vi.fn(),
    },
    entitiesApi: {
      ...actual.entitiesApi,
      list: vi.fn(),
      create: vi.fn(),
    },
    scenesApi: {
      ...actual.scenesApi,
      upsertToken: vi.fn(),
    },
  };
});

/* --------------------------------------------------------------------------
 * Scriptable fakes
 * ------------------------------------------------------------------------ */

type WsListener = (event: { data?: string }) => void;

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = 0;
  sent: string[] = [];
  private listeners = new Map<string, WsListener[]>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: WsListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: WsListener): void {
    const list = (this.listeners.get(type) ?? []).filter(
      (existing) => existing !== listener,
    );
    this.listeners.set(type, list);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }

  emit(type: string, event: { data?: string } = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  open(): void {
    this.readyState = 1;
    this.emit('open');
  }

  receive(message: unknown): void {
    this.emit('message', { data: JSON.stringify(message) });
  }
}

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

function konva(): KonvaMockApi {
  return globalThis.__konvaMock;
}

/* --------------------------------------------------------------------------
 * DTO fixtures
 * ------------------------------------------------------------------------ */

const ISO = '2026-01-01T00:00:00.000Z';

const GM_USER: UserDTO = {
  id: 'user-gm',
  username: 'vex-commander',
  role: 'gm',
  createdAt: ISO,
};

const GM_MEMBER: CampaignMemberDTO = {
  userId: 'user-gm',
  username: 'vex-commander',
  role: 'gm',
  joinedAt: ISO,
};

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

function makeFog(overrides: Partial<FogState> = {}): FogState {
  return { enabled: true, defaultHidden: true, operations: [], ...overrides };
}

function makeScene(overrides: Partial<SceneDetailDTO> = {}): SceneDetailDTO {
  return {
    id: 'scene-cellar',
    campaignId: 'campaign-1',
    parentSceneId: 'scene-battle',
    name: 'Smuggler Cellar',
    mapType: 'battle',
    width: 1600,
    height: 900,
    backgroundColor: '#0d1117',
    backgroundAssetId: null,
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
    sortOrder: 2,
    createdAt: ISO,
    updatedAt: ISO,
    grid: makeGrid(),
    fog: makeFog(),
    tokens: [],
    drawings: [],
    pins: [],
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
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
    sortOrder: 0,
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function makeCampaign(
  overrides: Partial<CampaignSummaryDTO> = {},
): CampaignSummaryDTO {
  return {
    id: 'campaign-1',
    name: 'The Ashen Frontier',
    description: '',
    ownerGmId: 'user-gm',
    activeSceneId: 'scene-cellar',
    settings: { allowPlayerMapBrowse: false, allowPlayerDrawing: false },
    turnTracker: {
      round: 1,
      visibleToPlayers: true,
      visibleOnDisplay: true,
      entries: [],
    },
    inviteCode: 'ASHEN42',
    displayToken: 'display-token-42',
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function makeEntity(overrides: Partial<EntityDTO> = {}): EntityDTO {
  return {
    id: 'entity-1',
    campaignId: 'campaign-1',
    templateId: null,
    ownerUserId: 'user-1',
    name: 'Kaelen Vos',
    category: 'character',
    portraitAssetId: null,
    data: {},
    tags: [],
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

const WORLD_SUMMARY = makeSummary({
  id: 'scene-world',
  name: 'Ashen Frontier',
  mapType: 'world',
  parentSceneId: null,
  sortOrder: 0,
});

const BATTLE_SUMMARY = makeSummary({
  id: 'scene-battle',
  name: 'Raven Bridge',
  mapType: 'battle',
  parentSceneId: 'scene-world',
  sortOrder: 1,
});

const CELLAR_SUMMARY = makeSummary({
  id: 'scene-cellar',
  name: 'Smuggler Cellar',
  mapType: 'battle',
  parentSceneId: 'scene-battle',
  sortOrder: 2,
});

function makeCellarScene(grid: GridConfig = makeGrid()): SceneDetailDTO {
  return makeScene({ grid });
}

function makeState(
  overrides: Partial<ProjectedCampaignState> = {},
): ProjectedCampaignState {
  return {
    campaign: makeCampaign(),
    activeSceneId: 'scene-cellar',
    watchedSceneId: null,
    scenes: [WORLD_SUMMARY, BATTLE_SUMMARY, CELLAR_SUMMARY],
    activeScene: makeCellarScene(),
    entities: [makeEntity()],
    templates: [],
    members: [GM_MEMBER],
    viewerRole: 'gm',
    ...overrides,
  };
}

const UNCONFIGURED_AI = {
  configured: false,
  providerName: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  apiKeyMasked: '',
  hasApiKey: false,
  systemPrompt: '',
  updatedAt: null,
};

/* --------------------------------------------------------------------------
 * Harness
 * ------------------------------------------------------------------------ */

function authValueFor(user: UserDTO): AuthContextValue {
  return {
    user,
    loading: false,
    error: null,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn(),
    clearError: vi.fn(),
  };
}

function sentMessagesOf(socket: FakeWebSocket): ClientWsMessage[] {
  return socket.sent.map((raw) => JSON.parse(raw) as ClientWsMessage);
}

/**
 * Mounts the workspace, stubs the tutorial flag and hydrates the live
 * projection through the fake socket.
 */
function renderWorkspace(
  options: { state?: ProjectedCampaignState } = {},
): { socket: FakeWebSocket; sent: () => ClientWsMessage[] } {
  markTutorialSeen(true);
  render(
    <AuthContext.Provider value={authValueFor(GM_USER)}>
      <CampaignWorkspace campaignId="campaign-1" onBackToLobby={vi.fn()} />
    </AuthContext.Provider>,
  );

  const socket = FakeWebSocket.instances.at(-1) as FakeWebSocket;
  act(() => {
    socket.open();
    socket.receive({
      type: 'state:snapshot',
      state: options.state ?? makeState(),
    });
  });
  return { socket, sent: () => sentMessagesOf(socket) };
}

/** Full `MapToolbar` prop set with overridable fields. */
function toolbarProps(overrides: Partial<MapToolbarProps> = {}): MapToolbarProps {
  return {
    isGm: true,
    canDraw: false,
    tool: 'select',
    onToolChange: vi.fn(),
    scene: makeCellarScene(),
    activeSceneId: 'scene-cellar',
    drawColor: '#f59e0b',
    onDrawColorChange: vi.fn(),
    strokeWidth: 3,
    onStrokeWidthChange: vi.fn(),
    fogBrushRadius: 40,
    onFogBrushRadiusChange: vi.fn(),
    fogEnabled: true,
    onFogToggle: vi.fn(),
    onFogResetHidden: vi.fn(),
    onGridChange: vi.fn(),
    onFitView: vi.fn(),
    onSyncDisplayViewport: vi.fn(),
    onActivateScene: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  // Deterministic per-test storage (Node 22 can expose an unusable global).
  const store = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key) => (store.has(key) ? store.get(key)! : null),
    key: (index) => Array.from(store.keys())[index] ?? null,
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  window.localStorage.clear();

  konva().reset();
  FakeWebSocket.instances = [];
  FakeResizeObserver.last = null;
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);

  // REST stubs (restoreMocks resets implementations between tests).
  vi.mocked(aiApi.getConfig).mockResolvedValue(UNCONFIGURED_AI);
  vi.mocked(aiApi.saveConfig).mockResolvedValue({
    ...UNCONFIGURED_AI,
    configured: true,
    apiKeyMasked: 'sk-...1234',
    hasApiKey: true,
    updatedAt: ISO,
  });
  vi.mocked(aiApi.testConnection).mockResolvedValue({ ok: true });
  vi.mocked(aiApi.chat).mockResolvedValue({
    reply: 'ok',
    model: 'gpt-4o-mini',
  });
  vi.mocked(entitiesApi.list).mockResolvedValue({ entities: [] });
  vi.mocked(entitiesApi.create).mockResolvedValue({
    entity: makeEntity({ id: 'entity-new', name: 'Oracle' }),
  });
});

afterEach(() => {
  cleanup();
  konva().reset();
  vi.unstubAllGlobals();
  FakeWebSocket.instances = [];
});

/* --------------------------------------------------------------------------
 * Contextual MapToolbar sub-bar
 * ------------------------------------------------------------------------ */

describe('MapToolbar contextual sub-bar', () => {
  it('mounts the draw sub-bar immediately with single-instance controls', () => {
    const onToolChange = vi.fn();
    const onDrawColorChange = vi.fn();
    const onStrokeWidthChange = vi.fn();
    render(
      <MapToolbar
        {...toolbarProps({
          tool: 'draw_freehand',
          onToolChange,
          onDrawColorChange,
          onStrokeWidthChange,
        })}
      />,
    );

    // The sub-bar mounts directly beneath the main toolbar.
    const toolbar = screen.getByRole('toolbar');
    const context = screen.getByTestId('map-toolbar-context');
    expect(toolbar.nextElementSibling).toBe(context);

    // Shape launchers appear exactly once (the draw popover unmounts).
    for (const title of [
      'Freehand draw',
      'Rectangle draw',
      'Circle draw',
      'Arrow draw',
      'Text annotation',
      'Erase drawing',
    ]) {
      expect(screen.getAllByTitle(title)).toHaveLength(1);
    }

    // Swatches, custom color input, stroke pills and select: single mounts.
    for (const hex of [
      '#f59e0b',
      '#38bdf8',
      '#34d399',
      '#f87171',
      '#ffffff',
    ]) {
      expect(screen.getByLabelText(`Draw swatch ${hex}`)).toBeInTheDocument();
    }
    expect(screen.getAllByLabelText('Draw color')).toHaveLength(1);
    expect(screen.getAllByLabelText('Stroke width')).toHaveLength(1);

    // Every control routes through the workspace callbacks.
    fireEvent.click(screen.getByLabelText('Draw swatch #38bdf8'));
    expect(onDrawColorChange).toHaveBeenCalledWith('#38bdf8');
    fireEvent.click(screen.getByLabelText('Stroke width 8px'));
    expect(onStrokeWidthChange).toHaveBeenCalledWith(8);
    fireEvent.change(screen.getByLabelText('Stroke width'), {
      target: { value: '4' },
    });
    expect(onStrokeWidthChange).toHaveBeenCalledWith(4);
    fireEvent.click(screen.getByTitle('Rectangle draw'));
    expect(onToolChange).toHaveBeenCalledWith('draw_rect');
  });

  it('keeps draw color/width out of the idle toolbar and singular in the popover', () => {
    const { rerender } = render(
      <MapToolbar {...toolbarProps({ tool: 'select' })} />,
    );

    // Idle: no sub-bar, no mounted color/width controls anywhere.
    expect(screen.queryByTestId('map-toolbar-context')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Draw color')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Stroke width')).not.toBeInTheDocument();
    expect(screen.getAllByTitle('Freehand draw')).toHaveLength(1);

    // Opening the popover mounts color/width exactly once (popover copy).
    fireEvent.click(screen.getByTitle('Draw tools'));
    expect(screen.getAllByLabelText('Draw color')).toHaveLength(1);
    expect(screen.getAllByLabelText('Stroke width')).toHaveLength(1);

    // Activating a draw tool swaps every control into the sub-bar instead.
    rerender(<MapToolbar {...toolbarProps({ tool: 'draw_rect' })} />);
    expect(screen.getByTestId('map-toolbar-context')).toBeInTheDocument();
    expect(screen.getAllByLabelText('Draw color')).toHaveLength(1);
    expect(screen.getAllByLabelText('Stroke width')).toHaveLength(1);
    expect(screen.getAllByTitle('Freehand draw')).toHaveLength(1);
    expect(screen.getAllByTitle('Rectangle draw')).toHaveLength(1);
  });

  it('mounts the fog sub-bar with mode, shapes, radius and bulk toggles once', () => {
    const onToolChange = vi.fn();
    const onFogBrushRadiusChange = vi.fn();
    const onFogToggle = vi.fn();
    const onFogResetHidden = vi.fn();
    const { rerender } = render(
      <MapToolbar
        {...toolbarProps({
          tool: 'fog_hide_brush',
          fogBrushRadius: 65,
          onToolChange,
          onFogBrushRadiusChange,
          onFogToggle,
          onFogResetHidden,
        })}
      />,
    );

    expect(screen.getByTestId('map-toolbar-context')).toBeInTheDocument();

    // Reveal vs Hide mode toggles preserve the active brush shape.
    const revealMode = screen.getByRole('button', { name: 'Fog mode: reveal' });
    const hideMode = screen.getByRole('button', { name: 'Fog mode: hide' });
    expect(revealMode).toHaveAttribute('aria-pressed', 'false');
    expect(hideMode).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(revealMode);
    expect(onToolChange).toHaveBeenCalledWith('fog_reveal_brush');

    // Shape buttons carry the live mode in their titles.
    expect(screen.getByTitle('Fog: hide brush')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    fireEvent.click(screen.getByTitle('Fog: hide rect'));
    expect(onToolChange).toHaveBeenCalledWith('fog_hide_rect');
    expect(screen.getByTitle('Fog: hide circle')).toBeInTheDocument();
    expect(screen.getByTitle('Fog: hide poly')).toBeInTheDocument();

    // Single-instance guards: the fog popover is fully unmounted.
    expect(screen.getAllByLabelText('Fog brush radius')).toHaveLength(1);
    expect(screen.getAllByTitle('Toggle fog of war')).toHaveLength(1);
    expect(screen.getAllByLabelText('Reveal all fog')).toHaveLength(1);
    expect(screen.getAllByLabelText('Reset all hidden')).toHaveLength(1);
    expect(screen.queryAllByTitle('Fog: reveal brush')).toHaveLength(0);

    // Radius + fog of war toggles route through the callbacks.
    fireEvent.change(screen.getByLabelText('Fog brush radius'), {
      target: { value: '90' },
    });
    expect(onFogBrushRadiusChange).toHaveBeenCalledWith(90);
    fireEvent.click(screen.getByTitle('Toggle fog of war'));
    expect(onFogToggle).toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByLabelText('Reset all hidden'));
    expect(onFogResetHidden).toHaveBeenCalledTimes(1);

    // Leaving the fog family unmounts the sub-bar and restores the popover.
    rerender(<MapToolbar {...toolbarProps({ tool: 'select' })} />);
    expect(screen.queryByTestId('map-toolbar-context')).not.toBeInTheDocument();
    expect(screen.getAllByTitle('Toggle fog of war')).toHaveLength(1);
    expect(screen.getAllByTitle('Reset all hidden')).toHaveLength(1);
    expect(screen.getAllByTitle('Fog: reveal brush')).toHaveLength(1);
    expect(screen.getAllByTitle('Fog: hide brush')).toHaveLength(1);
    expect(screen.queryByLabelText('Fog brush radius')).not.toBeInTheDocument();
  });

  it('surfaces Finish Polygon and Cancel in the fog sub-bar during a draft', () => {
    const onFinishPolygon = vi.fn();
    const onCancelPolygon = vi.fn();
    render(
      <MapToolbar
        {...toolbarProps({
          tool: 'fog_reveal_poly',
          activeFogPoly: { mode: 'reveal', vertexCount: 4 },
          onFinishPolygon,
          onCancelPolygon,
        })}
      />,
    );

    expect(screen.getByTestId('map-toolbar-context')).toBeInTheDocument();
    // The brush-only radius control stays absent for the polygon tool.
    expect(screen.queryByLabelText('Fog brush radius')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Finish Polygon' }));
    expect(onFinishPolygon).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancelPolygon).toHaveBeenCalledTimes(1);
  });

  it('moves the measure scale picker into the measure sub-bar with presets', () => {
    const onMeasureConfigChange = vi.fn();
    const { rerender } = render(
      <MapToolbar
        {...toolbarProps({
          tool: 'measure',
          measureUnitsPerCell: 5,
          measureUnitLabel: 'ft',
          onMeasureConfigChange,
        })}
      />,
    );

    const toolbar = screen.getByRole('toolbar');
    const context = screen.getByTestId('map-toolbar-context');
    expect(toolbar.nextElementSibling).toBe(context);

    // Exactly one Measure scale select, mounted inside the sub-bar only.
    expect(screen.getAllByLabelText('Measure scale')).toHaveLength(1);
    expect(
      within(toolbar).queryByLabelText('Measure scale'),
    ).not.toBeInTheDocument();
    const scaleSelect = within(context).getByLabelText('Measure scale');

    // Preset buttons reflect and drive the active scale.
    expect(
      within(context).getByRole('button', { name: '5 ft' }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(
      within(context).getByRole('button', { name: '10 ft' }),
    ).toHaveAttribute('aria-pressed', 'false');
    expect(
      within(context).getByRole('button', { name: '1 m' }),
    ).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(within(context).getByRole('button', { name: '10 ft' }));
    expect(onMeasureConfigChange).toHaveBeenCalledWith(10, 'ft');
    fireEvent.change(scaleSelect, { target: { value: '1:m' } });
    expect(onMeasureConfigChange).toHaveBeenCalledWith(1, 'm');

    rerender(<MapToolbar {...toolbarProps({ tool: 'select' })} />);
    expect(screen.queryByTestId('map-toolbar-context')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Measure scale')).not.toBeInTheDocument();
  });

  it('shows the draw sub-bar to drawing players but never the fog controls', () => {
    const { rerender } = render(
      <MapToolbar
        {...toolbarProps({ isGm: false, canDraw: true, tool: 'select' })}
      />,
    );
    expect(screen.queryByTestId('map-toolbar-context')).not.toBeInTheDocument();

    rerender(
      <MapToolbar
        {...toolbarProps({ isGm: false, canDraw: true, tool: 'draw_freehand' })}
      />,
    );
    expect(screen.getByTestId('map-toolbar-context')).toBeInTheDocument();
    expect(screen.getAllByLabelText('Draw color')).toHaveLength(1);
    expect(screen.queryByTitle('Toggle fog of war')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Fog: hide brush')).not.toBeInTheDocument();
  });
});

/* --------------------------------------------------------------------------
 * buildSceneAncestors
 * ------------------------------------------------------------------------ */

describe('buildSceneAncestors', () => {
  const world = makeSummary({
    id: 'scene-world',
    name: 'Ashen Frontier',
    mapType: 'world',
    parentSceneId: null,
  });
  const battle = makeSummary({
    id: 'scene-battle',
    name: 'Raven Bridge',
    mapType: 'battle',
    parentSceneId: 'scene-world',
  });
  const cellar = makeSummary({
    id: 'scene-cellar',
    name: 'Smuggler Cellar',
    mapType: 'battle',
    parentSceneId: 'scene-battle',
  });

  it('returns the root-first parent chain and tolerates null or missing parents', () => {
    const current = makeScene({
      id: 'scene-cellar',
      parentSceneId: 'scene-battle',
    });
    expect(
      buildSceneAncestors([world, battle, cellar], current).map(
        (scene) => scene.id,
      ),
    ).toEqual(['scene-world', 'scene-battle']);

    // Root scene: no ancestors.
    expect(
      buildSceneAncestors(
        [world, battle],
        makeScene({ id: 'scene-world', parentSceneId: null }),
      ),
    ).toEqual([]);

    // No current scene: no ancestors.
    expect(buildSceneAncestors([world, battle], null)).toEqual([]);

    // Parent id absent from the roster: the chain stops cleanly.
    expect(
      buildSceneAncestors(
        [world],
        makeScene({ id: 'scene-orphan', parentSceneId: 'scene-ghost' }),
      ),
    ).toEqual([]);
  });

  it('terminates on parent cycles instead of looping forever', () => {
    // Two-scene loop: the current scene never re-enters its own chain.
    const loopA = makeSummary({ id: 'loop-a', parentSceneId: 'loop-b' });
    const loopB = makeSummary({ id: 'loop-b', parentSceneId: 'loop-a' });
    expect(
      buildSceneAncestors(
        [loopA, loopB],
        makeScene({ id: 'loop-a', parentSceneId: 'loop-b' }),
      ).map((scene) => scene.id),
    ).toEqual(['loop-b']);

    // A scene parenting itself contributes nothing.
    const selfParent = makeSummary({
      id: 'loop-self',
      parentSceneId: 'loop-self',
    });
    expect(
      buildSceneAncestors(
        [selfParent],
        makeScene({ id: 'loop-self', parentSceneId: 'loop-self' }),
      ),
    ).toEqual([]);

    // Deeper cycle that never routes through the current scene still stops.
    const c1 = makeSummary({ id: 'c1', parentSceneId: 'c2' });
    const c2 = makeSummary({ id: 'c2', parentSceneId: 'c3' });
    const c3 = makeSummary({ id: 'c3', parentSceneId: 'c2' });
    expect(
      buildSceneAncestors(
        [c1, c2, c3],
        makeScene({ id: 'c1', parentSceneId: 'c2' }),
      ).map((scene) => scene.id),
    ).toEqual(['c3', 'c2']);
  });
});

/* --------------------------------------------------------------------------
 * CampaignWorkspace scene breadcrumb bar
 * ------------------------------------------------------------------------ */

describe('CampaignWorkspace scene breadcrumb bar', () => {
  it('renders the hierarchy, LIVE pill and grid summary, and navigates ancestor clicks', () => {
    const { sent } = renderWorkspace();

    const bar = screen.getByTestId('scene-breadcrumb-bar');
    expect(
      screen.getByRole('navigation', { name: 'Scene hierarchy' }),
    ).toBe(bar);

    // Ancestor chain renders root-first; each button opens its scene.
    expect(
      within(bar).getByRole('button', { name: 'Ashen Frontier (world)' }),
    ).toBeInTheDocument();
    const ancestor = within(bar).getByRole('button', {
      name: 'Raven Bridge (battle)',
    });
    fireEvent.click(ancestor);
    expect(sent()).toContainEqual({
      type: 'gm:watch_scene',
      sceneId: 'scene-battle',
    });

    // The current scene is the terminal breadcrumb item.
    expect(within(bar).getByText('Smuggler Cellar (battle)')).toHaveAttribute(
      'aria-current',
      'page',
    );

    // Live status pill + dimensions + square grid badge.
    expect(within(bar).getByText('LIVE FOR PLAYERS')).toHaveClass(
      'text-success',
    );
    expect(
      within(bar).queryByText('GM STAGING ONLY'),
    ).not.toBeInTheDocument();
    expect(within(bar).getByText('1600×900')).toBeInTheDocument();
    expect(within(bar).getByText('SQUARE 50px')).toBeInTheDocument();
  });

  it('flags staged scenes for the GM with dimensions and the matching grid badge', () => {
    // GM browses the cellar while the world map is live: hex grid staging.
    const hexState = makeState({
      activeSceneId: 'scene-world',
      activeScene: makeCellarScene(makeGrid({ type: 'hex_flat', cellSize: 50 })),
    });
    renderWorkspace({ state: hexState });

    let bar = screen.getByTestId('scene-breadcrumb-bar');
    expect(within(bar).getByText('GM STAGING ONLY')).toHaveClass('text-gm');
    expect(within(bar).queryByText('LIVE FOR PLAYERS')).not.toBeInTheDocument();
    expect(within(bar).getByText('1600×900')).toBeInTheDocument();
    expect(within(bar).getByText('HEX 50px')).toBeInTheDocument();
    expect(
      within(bar).getByRole('button', { name: 'Raven Bridge (battle)' }),
    ).toBeInTheDocument();
    cleanup();

    // Gridless scenes keep the breadcrumb with a GRIDLESS badge.
    const gridlessState = makeState({
      activeSceneId: 'scene-world',
      activeScene: makeCellarScene(makeGrid({ type: 'none' })),
    });
    renderWorkspace({ state: gridlessState });

    bar = screen.getByTestId('scene-breadcrumb-bar');
    expect(within(bar).getByText('GM STAGING ONLY')).toBeInTheDocument();
    expect(within(bar).getByText('GRIDLESS')).toBeInTheDocument();
    expect(within(bar).getByText('Smuggler Cellar (battle)')).toHaveAttribute(
      'aria-current',
      'page',
    );
  });
});
