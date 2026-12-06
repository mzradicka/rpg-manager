/**
 * Task 35 gate tests (Issues #14 / #15 / #17): workspace resilience & wiring.
 *
 * The full `CampaignWorkspace` mounts against a scriptable `FakeWebSocket`
 * projection, a scriptable crash-on-demand `MapStage` mock and a stubbed
 * `campaignsApi`, then verifies:
 *
 *  - the `<ErrorBoundary>` around the map stage (glass fallback, `Try Again`
 *    recovery and the scene-switch `resetKey` auto-reset);
 *  - the initial `campaignsApi.get` session probe (`401` -> `auth.refresh()`
 *    with the socket parked, `403`/`404` -> the glass recovery card with
 *    `Retry` + `Back to Lobby`, and probe failures ignored once a live WS
 *    projection exists);
 *  - the WebSocket `'error'`/`'disconnected'` glass banner with its manual
 *    `Reconnect` tearing the stale link down for a fresh connection;
 *  - the `AccountModal` and `CampaignSettingsModal` wiring inside the
 *    workspace (roster refetch after member mutations, campaign deletion
 *    handing control back to the lobby route).
 */

import '@testing-library/jest-dom/vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type {
  CampaignMemberDTO,
  CampaignSummaryDTO,
  EntityDTO,
  FogState,
  GridConfig,
  ProjectedCampaignState,
  SceneDetailDTO,
  SceneSummaryDTO,
  UserDTO,
} from '@rpg-manager/shared';
import { ApiError, campaignsApi } from '../../api/client';
import { markTutorialSeen } from '../../components/TutorialModal';
import { AuthContext, type AuthContextValue } from '../../state/auth';
import { CampaignWorkspace } from '../CampaignWorkspace';

/* --------------------------------------------------------------------------
 * MapStage mock: a scriptable stand-in that can crash on demand so the
 * workspace ErrorBoundary containment is exercised end-to-end without the
 * Konva layer stack (which has its own dedicated gate suites).
 * ------------------------------------------------------------------------ */

interface MapStageMockApi {
  setThrowing(next: boolean): void;
  isThrowing(): boolean;
  mountCount(): number;
  reset(): void;
}

declare global {
  // eslint-disable-next-line no-var
  var __mapStageMock: MapStageMockApi;
}

vi.mock('../../components/map/MapStage', async () => {
  const React = await import('react');
  let throwing = false;
  let mounts = 0;

  globalThis.__mapStageMock = {
    setThrowing(next: boolean) {
      throwing = next;
    },
    isThrowing: () => throwing,
    mountCount: () => mounts,
    reset() {
      throwing = false;
      mounts = 0;
    },
  };

  function MockMapStage(props: { scene?: { id?: string } | null }) {
    mounts += 1;
    if (throwing) throw new Error('map stage exploded');
    return React.createElement('div', {
      'data-testid': 'map-stage-mock',
      'data-scene': props.scene?.id ?? 'none',
    });
  }
  MockMapStage.displayName = 'MapStageMock';

  return { MapStage: MockMapStage };
});

/* --------------------------------------------------------------------------
 * REST client stub: the campaign probe, member mutations and the Danger
 * Zone deletion never touch the network.
 * ------------------------------------------------------------------------ */

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    campaignsApi: {
      ...actual.campaignsApi,
      get: vi.fn(),
      updateMemberRole: vi.fn(),
      removeMember: vi.fn(),
      remove: vi.fn(),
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

function mapStage(): MapStageMockApi {
  return globalThis.__mapStageMock;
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

const RIANA_MEMBER: CampaignMemberDTO = {
  userId: 'user-riana',
  username: 'Riana',
  role: 'player',
  joinedAt: ISO,
};

const SABLE_MEMBER: CampaignMemberDTO = {
  userId: 'user-sable',
  username: 'Sable',
  role: 'player',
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

/* --------------------------------------------------------------------------
 * Harness
 * ------------------------------------------------------------------------ */

function authValueFor(
  user: UserDTO,
  overrides: Partial<AuthContextValue> = {},
): AuthContextValue {
  return {
    user,
    loading: false,
    error: null,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn(),
    clearError: vi.fn(),
    ...overrides,
  };
}

interface WorkspaceHarness {
  socket: FakeWebSocket;
  onBackToLobby: Mock;
}

/**
 * Mounts the workspace, stubs the tutorial flag and — unless
 * `openSocket === false` — hydrates the live projection through the fake
 * socket, exactly like the jsdom `FakeWebSocket` integration harness.
 */
function renderWorkspace(
  options: {
    state?: ProjectedCampaignState;
    auth?: AuthContextValue;
    openSocket?: boolean;
  } = {},
): WorkspaceHarness {
  const onBackToLobby: Mock = vi.fn();
  markTutorialSeen(true);
  render(
    <AuthContext.Provider value={options.auth ?? authValueFor(GM_USER)}>
      <CampaignWorkspace campaignId="campaign-1" onBackToLobby={onBackToLobby} />
    </AuthContext.Provider>,
  );

  const socket = FakeWebSocket.instances.at(-1);
  if (!socket) throw new Error('workspace did not create a campaign socket');
  if (options.openSocket !== false) {
    act(() => {
      socket.open();
      socket.receive({
        type: 'state:snapshot',
        state: options.state ?? makeState(),
      });
    });
  }
  return { socket, onBackToLobby };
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

  mapStage().reset();
  FakeWebSocket.instances = [];
  FakeResizeObserver.last = null;
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);

  // REST stubs (restoreMocks resets implementations between tests).
  vi.mocked(campaignsApi.get).mockResolvedValue({
    campaign: makeCampaign(),
    members: [GM_MEMBER],
  });
  vi.mocked(campaignsApi.updateMemberRole).mockResolvedValue({
    member: GM_MEMBER,
  });
  vi.mocked(campaignsApi.removeMember).mockResolvedValue({
    ok: true,
    id: 'user-riana',
  });
  vi.mocked(campaignsApi.remove).mockResolvedValue({
    ok: true,
    id: 'campaign-1',
  });

  // React logs every boundary-caught render error to console.error; keep the
  // gate output clean. `restoreMocks: true` (vitest config) restores the spy.
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  FakeWebSocket.instances = [];
});

/* --------------------------------------------------------------------------
 * MapStage ErrorBoundary
 * ------------------------------------------------------------------------ */

describe('CampaignWorkspace recovery', () => {
  describe('MapStage ErrorBoundary', () => {
    it('contains a crashing map stage in the glass fallback and recovers', () => {
      mapStage().setThrowing(true);
      renderWorkspace();

      expect(screen.getByText('Map stage error')).toBeInTheDocument();
      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Try Again' }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Reload Page' }),
      ).toBeInTheDocument();
      expect(screen.queryByTestId('map-stage-mock')).not.toBeInTheDocument();

      // The workspace chrome keeps working around the contained crash.
      expect(
        screen.getByRole('button', { name: 'Campaign lobby' }),
      ).toBeInTheDocument();

      mapStage().setThrowing(false);
      fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));

      expect(screen.getByTestId('map-stage-mock')).toBeInTheDocument();
      expect(screen.queryByText('Map stage error')).not.toBeInTheDocument();
    });

    it('auto-resets the boundary when the displayed scene switches', () => {
      mapStage().setThrowing(true);
      const { socket } = renderWorkspace();
      expect(screen.getByText('Map stage error')).toBeInTheDocument();

      // Fix the crash, then move to another scene: the `resetKey` change
      // clears the fallback without any manual interaction.
      mapStage().setThrowing(false);
      act(() => {
        socket.receive({
          type: 'state:snapshot',
          state: makeState({
            activeSceneId: 'scene-2',
            activeScene: makeScene({ id: 'scene-2', name: 'Ember Hollow' }),
          }),
        });
      });

      expect(screen.getByTestId('map-stage-mock')).toHaveAttribute(
        'data-scene',
        'scene-2',
      );
      expect(screen.queryByText('Map stage error')).not.toBeInTheDocument();
    });
  });

  /* ----------------------------------------------------------------------
   * Initial session & campaign probe
   * -------------------------------------------------------------------- */

  describe('initial campaign probe', () => {
    it('hands a 401 to auth.refresh() and parks the live socket', async () => {
      vi.mocked(campaignsApi.get).mockRejectedValueOnce(
        new ApiError(401, 'Authentication required.', 'unauthorized'),
      );
      const refresh = vi.fn();
      const auth = authValueFor(GM_USER, { refresh });

      renderWorkspace({ auth });

      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
      expect(campaignsApi.get).toHaveBeenCalledWith('campaign-1');

      // The opened socket is torn down and no replacement is attempted
      // while the auth layer re-establishes the session.
      const parked = FakeWebSocket.instances[0] as FakeWebSocket;
      await waitFor(() =>
        expect(parked.readyState).toBe(FakeWebSocket.CLOSED),
      );
      expect(FakeWebSocket.instances).toHaveLength(1);

      // A 401 is a session problem, not a campaign-level failure: no card.
      expect(
        screen.queryByRole('button', { name: 'Retry' }),
      ).not.toBeInTheDocument();
    });

    it('surfaces the glass recovery card on 403 with both escapes', async () => {
      vi.mocked(campaignsApi.get).mockRejectedValueOnce(
        new ApiError(403, 'Forbidden', 'forbidden'),
      );
      const { onBackToLobby } = renderWorkspace({ openSocket: false });

      const card = await screen.findByRole('alert');
      expect(card).toHaveTextContent('Campaign unavailable');
      expect(card).toHaveTextContent(/do not have access/i);
      expect(
        screen.getByRole('button', { name: 'Retry' }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Back to Lobby' }),
      ).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Back to Lobby' }));
      expect(onBackToLobby).toHaveBeenCalledTimes(1);
    });

    it('recovers from a 404 through Retry: fresh probe, socket, snapshot', async () => {
      vi.mocked(campaignsApi.get).mockRejectedValueOnce(
        new ApiError(404, 'Not found', 'not_found'),
      );
      const { socket: dead } = renderWorkspace({ openSocket: false });

      expect(await screen.findByRole('alert')).toHaveTextContent(/not found/i);
      // The link parked by the failed load is closed before the retry.
      await waitFor(() => expect(dead.readyState).toBe(FakeWebSocket.CLOSED));

      // The next probe succeeds...
      vi.mocked(campaignsApi.get).mockResolvedValueOnce({
        campaign: makeCampaign(),
        members: [GM_MEMBER],
      });
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

      // ...the card clears immediately and a fresh socket is opened.
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      const fresh = await waitFor(() => {
        const next = FakeWebSocket.instances.at(-1);
        expect(next).toBeDefined();
        expect(next).not.toBe(dead);
        return next as FakeWebSocket;
      });

      act(() => {
        fresh.open();
        fresh.receive({ type: 'state:snapshot', state: makeState() });
      });

      expect(screen.getByText('The Ashen Frontier')).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Retry' }),
      ).not.toBeInTheDocument();
    });

    it('ignores probe failures once a live WS projection exists', async () => {
      // Socket harnesses that never mock HTTP must stay green: the WS
      // snapshot already carries authority, so a late HTTP failure is a
      // no-op instead of a recovery card.
      vi.mocked(campaignsApi.get).mockRejectedValue(
        new ApiError(500, 'Internal error'),
      );
      renderWorkspace();

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(screen.getByText('The Ashen Frontier')).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Retry' }),
      ).not.toBeInTheDocument();
      expect(FakeWebSocket.instances).toHaveLength(1);
    });
  });

  /* ----------------------------------------------------------------------
   * WebSocket disconnect banner
   * -------------------------------------------------------------------- */

  describe('websocket disconnect banner', () => {
    it('shows the glass banner on link error and reconnects on demand', () => {
      const { socket } = renderWorkspace();

      // Healthy link: no banner in sight.
      expect(
        screen.queryByTestId('connection-banner'),
      ).not.toBeInTheDocument();

      act(() => {
        socket.emit('error');
      });

      const banner = screen.getByTestId('connection-banner');
      expect(banner).toHaveAttribute('role', 'status');
      expect(banner).toHaveTextContent('Link error');
      expect(
        screen.getByRole('status', { name: /connection lost/i }),
      ).toBe(banner);
      expect(
        screen.getByRole('button', { name: 'Reconnect' }),
      ).toBeInTheDocument();

      // A server error frame rides along inside the banner.
      act(() => {
        socket.receive({
          type: 'error',
          code: 'ws_error',
          message: 'session revoked',
        });
      });
      expect(banner).toHaveTextContent('ws_error: session revoked');

      fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));

      // The stale link is torn down for a fresh connection attempt and the
      // banner clears while the replacement socket is still connecting.
      const fresh = FakeWebSocket.instances.at(-1) as FakeWebSocket;
      expect(fresh).not.toBe(socket);
      expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
      expect(
        screen.queryByTestId('connection-banner'),
      ).not.toBeInTheDocument();

      act(() => {
        fresh.open();
        fresh.receive({ type: 'state:snapshot', state: makeState() });
      });
      expect(
        screen.queryByTestId('connection-banner'),
      ).not.toBeInTheDocument();
    });
  });

  /* ----------------------------------------------------------------------
   * AccountModal wiring
   * -------------------------------------------------------------------- */

  describe('account modal wiring', () => {
    it('opens from the pill dock and pins shortcuts while open', () => {
      renderWorkspace();

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      fireEvent.click(
        screen.getByRole('button', { name: 'Change password' }),
      );
      const dialog = screen.getByRole('dialog');
      expect(screen.getByText('vex-commander')).toBeInTheDocument();
      expect(screen.getByLabelText('Current password')).toBeInTheDocument();
      expect(screen.getByLabelText('New password')).toBeInTheDocument();
      expect(
        screen.getByLabelText('Confirm new password'),
      ).toBeInTheDocument();

      // Tool shortcuts stay pinned while the account modal is open.
      fireEvent.keyDown(document.body, { key: 'm' });
      expect(
        screen.queryByLabelText('Measure scale'),
      ).not.toBeInTheDocument();

      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Close account settings' }),
      );
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      // ...and resume once it is dismissed.
      fireEvent.keyDown(document.body, { key: 'm' });
      expect(screen.getByLabelText('Measure scale')).toBeInTheDocument();
    });
  });

  /* ----------------------------------------------------------------------
   * CampaignSettingsModal wiring
   * -------------------------------------------------------------------- */

  describe('campaign settings modal wiring', () => {
    it('lists live members, refetches after a role change and exits on delete', async () => {
      // Live WS roster: the owner plus one mutable player.
      const state = makeState({ members: [GM_MEMBER, RIANA_MEMBER] });
      vi.mocked(campaignsApi.updateMemberRole).mockResolvedValue({
        member: { ...RIANA_MEMBER, role: 'gm' },
      });
      // The post-mutation REST roster promotes Riana and adds Sable.
      vi.mocked(campaignsApi.get).mockResolvedValue({
        campaign: makeCampaign(),
        members: [GM_MEMBER, { ...RIANA_MEMBER, role: 'gm' }, SABLE_MEMBER],
      });

      const { onBackToLobby } = renderWorkspace({ state });

      fireEvent.click(
        screen.getByRole('button', { name: 'Campaign settings' }),
      );
      const modal = screen.getByRole('dialog');

      // The table starts from the live WS roster (owner row read-only).
      expect(within(modal).getByText('vex-commander')).toBeInTheDocument();
      expect(within(modal).getByText('Riana')).toBeInTheDocument();
      expect(within(modal).getByText('Owner GM')).toBeInTheDocument();
      expect(screen.queryByText('Sable')).not.toBeInTheDocument();

      // Promoting Riana triggers onMembersChanged -> campaignsApi.get, and
      // the fresh REST roster renders without any WS frame.
      fireEvent.click(
        within(modal).getByRole('button', { name: 'Make Co-GM' }),
      );
      await waitFor(() =>
        expect(campaignsApi.updateMemberRole).toHaveBeenCalledWith(
          'campaign-1',
          'user-riana',
          'gm',
        ),
      );
      expect(await screen.findByText('Sable')).toBeInTheDocument();

      // Danger Zone deletion hands the workspace back to the lobby route.
      fireEvent.click(
        within(modal).getByRole('button', { name: 'Delete Campaign' }),
      );
      fireEvent.click(
        within(modal).getByRole('button', { name: 'Confirm Delete Campaign' }),
      );
      await waitFor(() =>
        expect(campaignsApi.remove).toHaveBeenCalledWith('campaign-1'),
      );
      await waitFor(() => expect(onBackToLobby).toHaveBeenCalledTimes(1));
    });
  });
});
