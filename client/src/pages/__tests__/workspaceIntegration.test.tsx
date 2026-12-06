/**
 * Task 25 workspace integration tests.
 *
 * The full `CampaignWorkspace` mounts against a scriptable `FakeWebSocket`
 * campaign snapshot, a prop-recording `react-konva` mock and a stubbed REST
 * client, then verifies: the collapsible right glass inspector drawer with
 * its Party / Scenes / Turns / AI segmented tabs plus the bottom visual
 * scene filmstrip, reversible map mutations through the undo/redo stack
 * (including the `Ctrl+Z` / `Ctrl+Y` / `V` / `H` / `M` shortcuts), the
 * GM token quick bar, HTML5 entity drops spawning UUID-keyed tokens, and the
 * first-run tutorial behaviour.
 */

import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type {
  CampaignMemberDTO,
  CampaignSummaryDTO,
  ClientWsMessage,
  DrawingDTO,
  EntityDTO,
  FogState,
  GridConfig,
  MapPinDTO,
  ProjectedCampaignState,
  SceneDetailDTO,
  SceneSummaryDTO,
  TokenDTO,
  UserDTO,
} from '@rpg-manager/shared';
import { aiApi, entitiesApi, scenesApi } from '../../api/client';
import {
  hasSeenTutorial,
  markTutorialSeen,
} from '../../components/TutorialModal';
import { AuthContext, type AuthContextValue } from '../../state/auth';
import { CampaignWorkspace } from '../CampaignWorkspace';

/* --------------------------------------------------------------------------
 * react-konva mock: prop-recording <div data-testid="konva-*"> primitives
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
 * REST client stub: AI + entity + token routes never touch the network
 * ------------------------------------------------------------------------ */

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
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

/** Latest recorded Konva Group props for a token id. */
function tokenGroupProps(tokenId: string): MockProps | undefined {
  return konva()
    .props('Group')
    .filter((props) => props.id === `token-${tokenId}`)
    .at(-1);
}

/* --------------------------------------------------------------------------
 * DTO fixtures
 * ------------------------------------------------------------------------ */

const ISO = '2026-01-01T00:00:00.000Z';
const UUIDISH =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|local-[a-z0-9]+)$/i;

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
    fog: makeFog(),
    tokens: [makeToken()],
    drawings: [makeDrawing()],
    pins: [makePin()],
    ...overrides,
  };
}

function makeToken(overrides: Partial<TokenDTO> = {}): TokenDTO {
  return {
    id: 'token-1',
    campaignId: 'campaign-1',
    sceneId: 'scene-1',
    entityId: 'entity-1',
    ownerUserId: 'user-1',
    name: 'Kaelen Vos',
    imageAssetId: null,
    x: 30,
    y: 40,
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

function makeDrawing(overrides: Partial<DrawingDTO> = {}): DrawingDTO {
  return {
    id: 'drawing-1',
    campaignId: 'campaign-1',
    sceneId: 'scene-1',
    createdByUserId: 'user-gm',
    kind: 'freehand',
    data: { points: [0, 0, 10, 10], stroke: '#f59e0b', strokeWidth: 3 },
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
    createdAt: ISO,
    ...overrides,
  };
}

function makePin(overrides: Partial<MapPinDTO> = {}): MapPinDTO {
  return {
    id: 'pin-1',
    campaignId: 'campaign-1',
    sceneId: 'scene-1',
    x: 100,
    y: 120,
    label: 'Ruined Gate',
    description: '',
    icon: 'pin',
    color: '#f59e0b',
    linkType: 'none',
    targetSceneId: null,
    targetEntityId: null,
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
    createdAt: ISO,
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
    activeSceneId: 'scene-1',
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
    gmNotes: '',
    tags: [],
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function makeSummary(
  overrides: Partial<SceneSummaryDTO> = {},
): SceneSummaryDTO {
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
    ...overrides,
  };
}

function makeState(
  overrides: Partial<ProjectedCampaignState> = {},
): ProjectedCampaignState {
  return {
    campaign: makeCampaign(),
    activeSceneId: 'scene-1',
    watchedSceneId: null,
    scenes: [makeSummary()],
    activeScene: makeScene(),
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
 * Mounts the workspace, stubs the tutorial flag (unless `tutorialSeen` is
 * `false`) and hydrates the live projection through the fake socket.
 */
function renderWorkspace(
  options: { tutorialSeen?: boolean; state?: ProjectedCampaignState } = {},
): { socket: FakeWebSocket; sent: () => ClientWsMessage[] } {
  markTutorialSeen(options.tutorialSeen !== false);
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

/** Click-selects a map token through the recorded Konva handler. */
function selectToken(tokenId: string): void {
  const group = tokenGroupProps(tokenId);
  expect(typeof group?.onClick).toBe('function');
  act(() => {
    (group?.onClick as (event: unknown) => void)({ cancelBubble: true });
  });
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
  vi.mocked(entitiesApi.list).mockResolvedValue({ entities: [makeEntity()] });
  vi.mocked(entitiesApi.create).mockResolvedValue({
    entity: makeEntity({ id: 'entity-new', name: 'Oracle' }),
  });
  vi.mocked(scenesApi.upsertToken).mockResolvedValue({
    token: makeToken(),
  });
});

afterEach(() => {
  cleanup();
  konva().reset();
  vi.unstubAllGlobals();
  FakeWebSocket.instances = [];
});

/* --------------------------------------------------------------------------
 * Collapsible inspector drawer, segmented tabs & scene filmstrip
 * ------------------------------------------------------------------------ */

describe('CampaignWorkspace integration', () => {
  it('drives the drawer tabs, collapse toggle and the scene filmstrip', async () => {
    const emberHollow = makeSummary({
      id: 'scene-2',
      name: 'Ember Hollow',
      sortOrder: 1,
    });
    const { sent } = renderWorkspace({
      state: makeState({ scenes: [makeSummary(), emberHollow] }),
    });

    // The drawer starts open on the Party tab with the live roster.
    expect(screen.getByTestId('inspector-drawer')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Party' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByLabelText('Search entities')).toBeInTheDocument();

    // Scenes swaps in the hierarchical tree with its New Scene trigger.
    fireEvent.click(screen.getByRole('tab', { name: 'Scenes' }));
    expect(screen.getByRole('button', { name: /new scene/i })).toBeInTheDocument();
    expect(screen.queryByLabelText('Search entities')).not.toBeInTheDocument();

    // Turns swaps in the initiative tracker.
    fireEvent.click(screen.getByRole('tab', { name: 'Turns' }));
    expect(
      screen.getByRole('heading', { name: 'Turn Tracker' }),
    ).toBeInTheDocument();

    // AI swaps in the unconfigured BYOK assistant...
    fireEvent.click(screen.getByRole('tab', { name: 'AI' }));
    expect(
      await screen.findByText(/AI Co-GM is not configured/i),
    ).toBeInTheDocument();

    // ...and Party restores the roster.
    fireEvent.click(screen.getByRole('tab', { name: 'Party' }));
    expect(screen.getByLabelText('Search entities')).toBeInTheDocument();
    expect(
      screen.queryByText(/AI Co-GM is not configured/i),
    ).not.toBeInTheDocument();

    // Collapsing the drawer parks a single expand pill; expanding restores
    // the drawer with the Party tab still selected.
    fireEvent.click(
      screen.getByRole('button', { name: 'Collapse inspector drawer' }),
    );
    expect(screen.queryByTestId('inspector-drawer')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Party' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Search entities')).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Expand inspector drawer' }),
    );
    expect(screen.getByTestId('inspector-drawer')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Party' })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // The bottom filmstrip lists the campaign scenes as ordered thumbnail
    // pills (sortOrder then name) with the GM quick-create trigger last.
    const filmstrip = screen.getByTestId('scene-filmstrip');
    expect(
      screen.getByRole('navigation', { name: 'Scene filmstrip' }),
    ).toBe(filmstrip);
    expect(
      within(filmstrip)
        .getAllByRole('button')
        .map((pill) => pill.getAttribute('aria-label')),
    ).toEqual(['Raven Bridge', 'Ember Hollow', 'Quick create scene']);

    // Clicking a pill switches the GM's staged scene over the socket.
    fireEvent.click(
      within(filmstrip).getByRole('button', { name: 'Ember Hollow' }),
    );
    expect(sent()).toContainEqual({
      type: 'gm:watch_scene',
      sceneId: 'scene-2',
    });

    // The GM `+` pill opens the drawer on Scenes with a fresh form.
    fireEvent.click(
      within(filmstrip).getByRole('button', { name: 'Quick create scene' }),
    );
    expect(screen.getByRole('tab', { name: 'Scenes' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(await screen.findByLabelText('Scene name')).toBeInTheDocument();
  });

  /* ----------------------------------------------------------------------
   * Undo / redo + keyboard shortcuts
   * -------------------------------------------------------------------- */

  it('records token moves and replays them with Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z', () => {
    const { sent } = renderWorkspace();

    // Nothing to undo or redo on a fresh workspace.
    expect(screen.getByRole('button', { name: 'Undo (Ctrl+Z)' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Redo (Ctrl+Y)' })).toBeDisabled();

    // Drag the token through the Konva layer: 623,441 snaps to cell (625,425).
    const group = tokenGroupProps('token-1');
    expect(typeof group?.onDragEnd).toBe('function');
    act(() => {
      (group?.onDragEnd as (event: unknown) => void)({
        target: { x: () => 623, y: () => 441, position: vi.fn() },
      });
    });
    expect(sent().at(-1)).toMatchObject({
      type: 'token:move',
      sceneId: 'scene-1',
      tokenId: 'token-1',
      x: 625,
      y: 425,
    });
    expect(screen.getByRole('button', { name: 'Undo (Ctrl+Z)' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Redo (Ctrl+Y)' })).toBeDisabled();

    // Ctrl+Z walks the move back to the pre-drag position.
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(sent().at(-1)).toMatchObject({
      type: 'token:move',
      tokenId: 'token-1',
      x: 30,
      y: 40,
    });
    expect(screen.getByRole('button', { name: 'Redo (Ctrl+Y)' })).toBeEnabled();

    // Ctrl+Y replays the drag...
    fireEvent.keyDown(document.body, { key: 'y', ctrlKey: true });
    expect(sent().at(-1)).toMatchObject({
      type: 'token:move',
      tokenId: 'token-1',
      x: 625,
      y: 425,
    });

    // ...and Ctrl+Shift+Z is the alternate redo chord.
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(sent().at(-1)).toMatchObject({ x: 30, y: 40 });
    fireEvent.keyDown(document.body, { key: 'Z', ctrlKey: true, shiftKey: true });
    expect(sent().at(-1)).toMatchObject({
      type: 'token:move',
      tokenId: 'token-1',
      x: 625,
      y: 425,
    });
  });

  it('switches tools with V / H / M and ignores shortcuts while typing', () => {
    const { sent } = renderWorkspace();

    // H -> pan tool makes the stage draggable.
    fireEvent.keyDown(document.body, { key: 'h' });
    expect(konva().last('Stage')).toMatchObject({ draggable: true });

    // V -> back to select (no panning).
    fireEvent.keyDown(document.body, { key: 'v' });
    expect(konva().last('Stage')).toMatchObject({ draggable: false });

    // M -> measure tool surfaces the scale picker in the toolbar.
    fireEvent.keyDown(document.body, { key: 'm' });
    expect(screen.getByLabelText('Measure scale')).toBeInTheDocument();

    // Typing in the roster search must never steal tool focus.
    const search = screen.getByLabelText('Search entities');
    fireEvent.keyDown(search, { key: 'v' });
    fireEvent.keyDown(search, { key: 'h' });
    expect(screen.getByLabelText('Measure scale')).toBeInTheDocument();
    expect(konva().last('Stage')).toMatchObject({ draggable: false });

    // Ctrl+C and other chords stay with the browser (no tool change).
    fireEvent.keyDown(document.body, { key: 'c', ctrlKey: true });
    expect(screen.getByLabelText('Measure scale')).toBeInTheDocument();
    expect(sent().filter((msg) => msg.type === 'token:move')).toHaveLength(0);
  });

  it('makes fog reveal-all undoable through the toolbar', () => {
    const { sent } = renderWorkspace();

    fireEvent.click(screen.getByRole('button', { name: /fog controls/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Reveal all fog' }));
    expect(sent().at(-1)).toEqual({
      type: 'fog:update',
      sceneId: 'scene-1',
      enabled: true,
      defaultHidden: false,
      operations: [],
    });

    // Undo restores the fully hidden pre-reveal fog state.
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(sent().at(-1)).toEqual({
      type: 'fog:update',
      sceneId: 'scene-1',
      enabled: true,
      defaultHidden: true,
      operations: [],
    });
  });

  /* ----------------------------------------------------------------------
   * Selected-token quick bar
   * -------------------------------------------------------------------- */

  it('drives the token quick bar: scale, rotate, sheet, undoable delete', async () => {
    const { sent } = renderWorkspace();
    selectToken('token-1');

    const bar = screen.getByTestId('token-quick-bar');
    expect(bar).toHaveTextContent('Kaelen Vos');

    // Scale patches the token over REST with the exact id.
    fireEvent.click(within(bar).getByRole('button', { name: 'Scale 2x' }));
    expect(scenesApi.upsertToken).toHaveBeenCalledWith(
      'campaign-1',
      'scene-1',
      expect.objectContaining({ id: 'token-1', name: 'Kaelen Vos', sizeCells: 2 }),
    );

    // Rotate adds 45 degrees.
    fireEvent.click(within(bar).getByRole('button', { name: 'Rotate 45 degrees' }));
    expect(scenesApi.upsertToken).toHaveBeenLastCalledWith(
      'campaign-1',
      'scene-1',
      expect.objectContaining({ id: 'token-1', rotation: 45 }),
    );

    // Open Sheet resolves the token's linked entity.
    fireEvent.click(within(bar).getByRole('button', { name: 'Open entity sheet' }));
    expect(
      await screen.findByRole('dialog', { name: /kaelen vos/i }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close entity sheet' }));

    // Escape clears the selection instead of deleting anything.
    expect(screen.getByTestId('token-quick-bar')).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByTestId('token-quick-bar')).not.toBeInTheDocument();
    expect(sent().filter((msg) => msg.type === 'token:delete')).toHaveLength(0);

    // The Delete key removes the token as an undoable command.
    selectToken('token-1');
    fireEvent.keyDown(document.body, { key: 'Delete' });
    expect(sent().at(-1)).toEqual({
      type: 'token:delete',
      sceneId: 'scene-1',
      tokenId: 'token-1',
    });
    expect(screen.queryByTestId('token-quick-bar')).not.toBeInTheDocument();

    // Undo restores the exact token payload (all fields intact).
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(sent().at(-1)).toMatchObject({
      type: 'token:upsert',
      sceneId: 'scene-1',
      token: {
        id: 'token-1',
        name: 'Kaelen Vos',
        entityId: 'entity-1',
        x: 30,
        y: 40,
        sizeCells: 1,
        rotation: 0,
        locked: false,
        visibilityMode: 'all_players',
        visibleOnDisplay: true,
      },
    });
  });

  /* ----------------------------------------------------------------------
   * Entity drag & drop
   * -------------------------------------------------------------------- */

  it('spawns an undoable UUID-keyed token when an entity is dropped on the map', () => {
    const { sent } = renderWorkspace();

    // The map stage container hosts the HTML5 drop handler.
    const stageHost = screen.getByTestId('konva-Stage')
      .parentElement as HTMLElement;

    const payload = JSON.stringify({
      entityId: 'entity-1',
      name: 'Kaelen Vos',
      portraitAssetId: null,
      ownerUserId: 'user-1',
    });
    const dataTransfer = {
      getData: vi.fn(
        (mime: string) =>
          mime === 'application/x-rpg-entity' ? payload : '',
      ),
    };
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
    Object.defineProperty(event, 'clientX', { value: 300 });
    Object.defineProperty(event, 'clientY', { value: 200 });
    fireEvent(stageHost, event);

    // Client coords map into world space and snap to the 50px cell grid:
    // (300, 200) -> cell centre (325, 225).
    const upsert = sent().find((msg) => msg.type === 'token:upsert');
    expect(upsert).toMatchObject({
      type: 'token:upsert',
      sceneId: 'scene-1',
      token: {
        id: expect.stringMatching(UUIDISH),
        entityId: 'entity-1',
        name: 'Kaelen Vos',
        x: 325,
        y: 225,
        sizeCells: 1,
        visibilityMode: 'all_players',
      },
    });
    expect(screen.getByRole('button', { name: 'Undo (Ctrl+Z)' })).toBeEnabled();

    // Undo removes the exact spawned id; redo re-creates it verbatim.
    const createdId = (upsert?.token as { id: string }).id;
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(sent().at(-1)).toEqual({
      type: 'token:delete',
      sceneId: 'scene-1',
      tokenId: createdId,
    });
    fireEvent.keyDown(document.body, { key: 'y', ctrlKey: true });
    expect(sent().at(-1)).toMatchObject({
      type: 'token:upsert',
      sceneId: 'scene-1',
      token: { id: createdId, x: 325, y: 225 },
    });
  });

  /* ----------------------------------------------------------------------
   * Top bar actions
   * -------------------------------------------------------------------- */

  it('exposes the dice roller, invite copy, table display and AI settings actions', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const windowOpen = vi
      .spyOn(window, 'open')
      .mockImplementation(() => null as unknown as Window);

    try {
      renderWorkspace();

      // Dice roller popover opens straight from the utility bar.
      fireEvent.click(screen.getByRole('button', { name: 'Dice roller' }));
      expect(
        screen.getByRole('dialog', { name: /dice roller panel/i }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Close dice roller' }));

      // Invite copies the GM-only code to the clipboard.
      fireEvent.click(screen.getByRole('button', { name: 'Copy invite code' }));
      expect(await screen.findByText('Copied')).toBeInTheDocument();
      expect(writeText).toHaveBeenCalledWith('ASHEN42');

      // Table display opens in a new tab with the campaign token.
      fireEvent.click(screen.getByRole('button', { name: 'Open table display' }));
      expect(windowOpen).toHaveBeenCalledWith(
        `${window.location.origin}/display/campaign-1?token=display-token-42`,
        '_blank',
        'noopener,noreferrer',
      );

      // AI settings opens the BYOK provider modal.
      fireEvent.click(screen.getByRole('button', { name: 'AI settings' }));
      expect(
        await screen.findByRole('heading', { name: 'Provider Settings' }),
      ).toBeInTheDocument();
      expect(aiApi.getConfig).toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Close AI settings' }));
      expect(
        screen.queryByRole('heading', { name: 'Provider Settings' }),
      ).not.toBeInTheDocument();
    } finally {
      windowOpen.mockRestore();
    }
  });

  /* ----------------------------------------------------------------------
   * Tutorial
   * -------------------------------------------------------------------- */

  it('auto-opens the tutorial on first visit and reopens it on demand', () => {
    expect(hasSeenTutorial()).toBe(false);
    renderWorkspace({ tutorialSeen: false });

    // First visit: the field manual opens by itself.
    expect(
      screen.getByRole('heading', { name: 'Table Tutorial' }),
    ).toBeInTheDocument();

    // Dismissing it records the seen flag.
    fireEvent.click(screen.getByRole('button', { name: /close tutorial/i }));
    expect(hasSeenTutorial()).toBe(true);
    expect(
      screen.queryByRole('heading', { name: 'Table Tutorial' }),
    ).not.toBeInTheDocument();

    // The utility-bar trigger reopens it at any time.
    fireEvent.click(screen.getByRole('button', { name: 'Tutorial' }));
    expect(
      screen.getByRole('heading', { name: 'Table Tutorial' }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /close tutorial/i }));

    // ...and so does the `?` shortcut.
    fireEvent.keyDown(document.body, { key: '?' });
    expect(
      screen.getByRole('heading', { name: 'Table Tutorial' }),
    ).toBeInTheDocument();
  });

  it('skips the automatic tutorial once the seen flag is stored', () => {
    renderWorkspace(); // marks the tutorial as seen by default
    expect(hasSeenTutorial()).toBe(true);
    expect(
      screen.queryByRole('heading', { name: 'Table Tutorial' }),
    ).not.toBeInTheDocument();
  });
});
