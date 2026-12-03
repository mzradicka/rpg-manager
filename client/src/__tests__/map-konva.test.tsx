/**
 * Konva map engine, WebSocket hook and table display tests (task-7 gate).
 *
 * `react-konva` is mocked into lightweight `<div data-testid="konva-*">`
 * components that record every prop into a registry, so layer props
 * (`listening`, `opacity`, `draggable`, composite ops, geometry), the
 * 0.55-vs-1 fog opacity rule, `snapToGrid` drag behaviour, the staging
 * banner and the display's zero-GM-controls invariant are all verifiable
 * deterministically under jsdom. The WebSocket hook is exercised through a
 * scriptable `FakeWebSocket` global.
 */

import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type {
  CampaignSummaryDTO,
  ClientWsMessage,
  DrawingData,
  DrawingDTO,
  EntityDTO,
  FogOperation,
  FogState,
  GridConfig,
  MapPinDTO,
  ProjectedCampaignState,
  SceneDetailDTO,
  SceneSummaryDTO,
  TokenDTO,
} from '@rpg-manager/shared';
import { entitiesApi } from '../api/client';
import {
  useCampaignSocket,
  type UseCampaignSocketOptions,
  type UseCampaignSocketResult,
} from '../hooks/useCampaignSocket';
import { DrawingLayer } from '../components/map/DrawingLayer';
import { FogLayer } from '../components/map/FogLayer';
import { GridLayer } from '../components/map/GridLayer';
import { MapStage, clampMapScale } from '../components/map/MapStage';
import { MapToolbar, type MapToolbarProps } from '../components/map/MapToolbar';
import { PinLayer } from '../components/map/PinLayer';
import { SceneTreePanel } from '../components/map/SceneTreePanel';
import { TokenLayer } from '../components/map/TokenLayer';
import { TableDisplayPage } from '../pages/TableDisplayPage';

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
          // Lowercase so React treats these as plain custom attributes.
          domProps[`data-${key.toLowerCase()}`] = String(value);
        }
      }
      // Konva <Text text="..."> is surfaced as DOM text for getByText.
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
 * API client mock: only `entitiesApi.list` is stubbed (hook refetch path)
 * ------------------------------------------------------------------------ */

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    entitiesApi: {
      ...actual.entitiesApi,
      list: vi.fn() as unknown as typeof actual.entitiesApi.list,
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

function makeDrawing(
  overrides: Partial<DrawingDTO> & { data?: DrawingData } = {},
): DrawingDTO {
  return {
    id: 'drawing-1',
    campaignId: 'campaign-1',
    sceneId: 'scene-1',
    createdByUserId: 'user-1',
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
      entries: [
        {
          id: 'entry-1',
          label: 'Kaelen Vos',
          initiative: 15,
          entityId: null,
          tokenId: 'token-1',
          visibleToPlayers: true,
          active: true,
        },
      ],
    },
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
    ownerUserId: null,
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

function makeState(
  overrides: Partial<ProjectedCampaignState> = {},
): ProjectedCampaignState {
  return {
    campaign: makeCampaign(),
    activeSceneId: 'scene-1',
    watchedSceneId: null,
    scenes: [],
    activeScene: makeScene({ tokens: [makeToken()] }),
    entities: [],
    templates: [],
    viewerRole: 'gm',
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

/* --------------------------------------------------------------------------
 * Shared harness
 * ------------------------------------------------------------------------ */

let latestSocket: UseCampaignSocketResult | undefined;

function SocketProbe({ options }: { options: UseCampaignSocketOptions }) {
  latestSocket = useCampaignSocket(options);
  return null;
}

beforeEach(() => {
  konva().reset();
  FakeWebSocket.instances = [];
  FakeResizeObserver.last = null;
  latestSocket = undefined;
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  cleanup();
  konva().reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeWebSocket.instances = [];
  latestSocket = undefined;
});

/* --------------------------------------------------------------------------
 * useCampaignSocket
 * ------------------------------------------------------------------------ */

describe('useCampaignSocket', () => {
  it('connects to /ws with campaignId plus displayToken when present', () => {
    render(<SocketProbe options={{ campaignId: 'campaign-1' }} />);

    expect(FakeWebSocket.instances).toHaveLength(1);
    const plain = FakeWebSocket.instances[0] as FakeWebSocket;
    expect(plain.url).toMatch(/^wss?:\/\/[^/]+\/ws\?/);
    expect(plain.url).toContain('campaignId=campaign-1');
    expect(plain.url).not.toContain('displayToken=');

    cleanup();
    FakeWebSocket.instances = [];

    render(
      <SocketProbe
        options={{ campaignId: 'campaign-1', displayToken: 'tok-42' }}
      />,
    );
    expect(FakeWebSocket.instances).toHaveLength(1);
    const display = FakeWebSocket.instances[0] as FakeWebSocket;
    expect(display.url).toContain('campaignId=campaign-1');
    expect(display.url).toContain('displayToken=tok-42');
  });

  it('stays disconnected when disabled', () => {
    render(
      <SocketProbe options={{ campaignId: 'campaign-1', enabled: false }} />,
    );

    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(latestSocket?.status).toBe('disconnected');
  });

  it('applies authoritative snapshots and live update frames', () => {
    const state = makeState();
    render(<SocketProbe options={{ campaignId: 'campaign-1' }} />);
    const socket = FakeWebSocket.instances[0] as FakeWebSocket;

    act(() => {
      socket.open();
      socket.receive({ type: 'state:snapshot', state });
    });

    expect(latestSocket?.status).toBe('connected');
    // Frames arrive as JSON text, so the stored state is a deep clone.
    expect(latestSocket?.state).toEqual(state);
    expect(latestSocket?.viewedScene?.id).toBe('scene-1');

    act(() => {
      socket.receive({
        type: 'token:moved',
        sceneId: 'scene-1',
        tokenId: 'token-1',
        x: 625,
        y: 425,
      });
    });
    expect(latestSocket?.viewedScene?.tokens[0]).toMatchObject({
      id: 'token-1',
      x: 625,
      y: 425,
    });
    expect(latestSocket?.state?.activeScene?.tokens[0]).toMatchObject({
      x: 625,
      y: 425,
    });

    act(() => {
      socket.receive({
        type: 'turn_tracker:updated',
        tracker: {
          round: 3,
          visibleToPlayers: true,
          visibleOnDisplay: true,
          entries: [],
        },
      });
    });
    expect(latestSocket?.state?.campaign.turnTracker.round).toBe(3);

    act(() => {
      socket.receive({
        type: 'display:viewport',
        sceneId: 'scene-1',
        x: 12,
        y: 24,
        scale: 1.5,
      });
    });
    expect(latestSocket?.displayViewport).toEqual({
      sceneId: 'scene-1',
      x: 12,
      y: 24,
      scale: 1.5,
    });

    act(() => {
      socket.receive({
        type: 'scene:updated',
        scene: makeScene({ id: 'scene-9', name: 'Cellar' }),
        activeSceneId: 'scene-9',
      });
    });
    expect(latestSocket?.viewedScene?.id).toBe('scene-9');

    act(() => {
      socket.receive({ type: 'error', code: 'forbidden', message: 'Nope' });
    });
    expect(latestSocket?.lastError).toContain('forbidden');
    expect(latestSocket?.lastError).toContain('Nope');
  });

  it('dispatches typed client messages and optimistically moves tokens', () => {
    render(<SocketProbe options={{ campaignId: 'campaign-1' }} />);
    const socket = FakeWebSocket.instances[0] as FakeWebSocket;

    act(() => {
      socket.open();
      socket.receive({ type: 'state:snapshot', state: makeState() });
    });

    act(() => {
      latestSocket?.watchScene('scene-2');
      latestSocket?.activateScene('scene-2');
      latestSocket?.upsertToken('scene-1', { name: 'Orc Grunt', x: 10, y: 10 });
      latestSocket?.deleteToken('scene-1', 'token-1');
      latestSocket?.addDrawing('scene-1', {
        kind: 'rect',
        data: { x: 1, y: 2, width: 30, height: 40, stroke: '#fff', strokeWidth: 2 },
      });
      latestSocket?.deleteDrawing('scene-1', 'drawing-1');
      latestSocket?.upsertPin('scene-1', { x: 5, y: 6, label: 'Camp' });
      latestSocket?.deletePin('scene-1', 'pin-1');
      latestSocket?.sendFogOp('scene-1', {
        id: 'fog-op-1',
        mode: 'reveal',
        shape: 'circle',
        cx: 5,
        cy: 5,
        r: 10,
      });
      latestSocket?.updateFog('scene-1', true, true);
      latestSocket?.updateTurnTracker({
        round: 2,
        visibleToPlayers: true,
        visibleOnDisplay: false,
        entries: [],
      });
      latestSocket?.syncDisplayViewport('scene-1', 8, 9, 2);
      latestSocket?.moveToken('scene-1', 'token-1', 100, 200);
    });

    const sent = socket.sent.map(
      (raw) => JSON.parse(raw) as ClientWsMessage,
    );

    expect(sent).toContainEqual({ type: 'gm:watch_scene', sceneId: 'scene-2' });
    expect(sent).toContainEqual({ type: 'scene:activate', sceneId: 'scene-2' });
    expect(sent).toContainEqual({
      type: 'token:upsert',
      sceneId: 'scene-1',
      token: { name: 'Orc Grunt', x: 10, y: 10 },
    });
    expect(sent).toContainEqual({
      type: 'token:delete',
      sceneId: 'scene-1',
      tokenId: 'token-1',
    });
    expect(sent).toContainEqual({
      type: 'drawing:add',
      sceneId: 'scene-1',
      drawing: {
        kind: 'rect',
        data: { x: 1, y: 2, width: 30, height: 40, stroke: '#fff', strokeWidth: 2 },
      },
    });
    expect(sent).toContainEqual({
      type: 'drawing:delete',
      sceneId: 'scene-1',
      drawingId: 'drawing-1',
    });
    expect(sent).toContainEqual({
      type: 'pin:upsert',
      sceneId: 'scene-1',
      pin: { x: 5, y: 6, label: 'Camp' },
    });
    expect(sent).toContainEqual({
      type: 'pin:delete',
      sceneId: 'scene-1',
      pinId: 'pin-1',
    });
    expect(sent).toContainEqual({
      type: 'fog:op',
      sceneId: 'scene-1',
      operation: { id: 'fog-op-1', mode: 'reveal', shape: 'circle', cx: 5, cy: 5, r: 10 },
    });
    expect(sent).toContainEqual({
      type: 'fog:update',
      sceneId: 'scene-1',
      enabled: true,
      defaultHidden: true,
    });
    expect(sent).toContainEqual({
      type: 'turn_tracker:update',
      tracker: {
        round: 2,
        visibleToPlayers: true,
        visibleOnDisplay: false,
        entries: [],
      },
    });
    expect(sent).toContainEqual({
      type: 'display:viewport',
      sceneId: 'scene-1',
      x: 8,
      y: 9,
      scale: 2,
    });
    expect(sent).toContainEqual({
      type: 'token:move',
      sceneId: 'scene-1',
      tokenId: 'token-1',
      x: 100,
      y: 200,
    });

    // Optimistic move applied locally while awaiting the server echo.
    expect(latestSocket?.viewedScene?.tokens[0]).toMatchObject({
      id: 'token-1',
      x: 100,
      y: 200,
    });
  });

  it('flags transport errors and reconnects with capped exponential backoff', () => {
    vi.useFakeTimers();
    render(<SocketProbe options={{ campaignId: 'campaign-1' }} />);
    const first = FakeWebSocket.instances[0] as FakeWebSocket;

    act(() => {
      first.emit('error');
    });
    expect(latestSocket?.status).toBe('error');

    act(() => {
      first.emit('close');
    });
    expect(latestSocket?.status).toBe('reconnecting');

    // 1s -> 2s -> 4s -> 8s -> capped 15s
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    act(() => {
      (FakeWebSocket.instances[1] as FakeWebSocket).emit('close');
    });

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(FakeWebSocket.instances).toHaveLength(3);
    act(() => {
      (FakeWebSocket.instances[2] as FakeWebSocket).emit('close');
    });

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(FakeWebSocket.instances).toHaveLength(4);
    act(() => {
      (FakeWebSocket.instances[3] as FakeWebSocket).emit('close');
    });

    act(() => {
      vi.advanceTimersByTime(8000);
    });
    expect(FakeWebSocket.instances).toHaveLength(5);
    act(() => {
      (FakeWebSocket.instances[4] as FakeWebSocket).emit('close');
    });

    // 1000 * 2^4 === 16000 is capped to 15000.
    act(() => {
      vi.advanceTimersByTime(14999);
    });
    expect(FakeWebSocket.instances).toHaveLength(5);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(FakeWebSocket.instances).toHaveLength(6);
  });

  it('re-sends the GM staging watch after a reconnect', () => {
    vi.useFakeTimers();
    render(<SocketProbe options={{ campaignId: 'campaign-1' }} />);
    const first = FakeWebSocket.instances[0] as FakeWebSocket;

    act(() => {
      first.open();
      latestSocket?.watchScene('scene-staging');
    });
    const firstSent = first.sent.map(
      (raw) => JSON.parse(raw) as ClientWsMessage,
    );
    expect(firstSent).toContainEqual({
      type: 'gm:watch_scene',
      sceneId: 'scene-staging',
    });

    act(() => {
      first.emit('close');
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });

    const second = FakeWebSocket.instances[1] as FakeWebSocket;
    act(() => {
      second.open();
    });
    const secondSent = second.sent.map(
      (raw) => JSON.parse(raw) as ClientWsMessage,
    );
    expect(secondSent).toContainEqual({
      type: 'gm:watch_scene',
      sceneId: 'scene-staging',
    });
  });

  it('invokes the lightweight entity refresh callback', () => {
    const onEntityUpdated = vi.fn();
    render(
      <SocketProbe
        options={{ campaignId: 'campaign-1', onEntityUpdated }}
      />,
    );
    const socket = FakeWebSocket.instances[0] as FakeWebSocket;

    act(() => {
      socket.open();
      socket.receive({ type: 'state:snapshot', state: makeState() });
    });
    act(() => {
      socket.receive({ type: 'entity:updated', entityId: 'entity-9' });
    });

    expect(onEntityUpdated).toHaveBeenCalledWith('entity-9');
    expect(latestSocket?.entityRevision).toBe(1);
    expect(entitiesApi.list).not.toHaveBeenCalled();
  });

  it('refetches the entity list on entity:updated without a callback', async () => {
    const entity = makeEntity();
    vi.mocked(entitiesApi.list).mockResolvedValue({ entities: [entity] });

    render(<SocketProbe options={{ campaignId: 'campaign-1' }} />);
    const socket = FakeWebSocket.instances[0] as FakeWebSocket;

    act(() => {
      socket.open();
      socket.receive({
        type: 'state:snapshot',
        state: makeState({ entities: [] }),
      });
    });

    await act(async () => {
      socket.receive({ type: 'entity:updated', entityId: entity.id });
    });

    expect(entitiesApi.list).toHaveBeenCalledWith('campaign-1');
    expect(latestSocket?.state?.entities).toEqual([entity]);
    expect(latestSocket?.entityRevision).toBe(1);
  });
});

/* --------------------------------------------------------------------------
 * FogLayer
 * ------------------------------------------------------------------------ */

describe('FogLayer', () => {
  const fog: FogState = makeFog({
    defaultHidden: true,
    operations: [
      { id: 'op-rect', mode: 'reveal', shape: 'rect', x: 10, y: 20, width: 100, height: 80 },
      { id: 'op-circle', mode: 'hide', shape: 'circle', cx: 40, cy: 40, r: 30 },
      { id: 'op-brush', mode: 'reveal', shape: 'brush', points: [10, 10, 90, 90], radius: 12 },
      { id: 'op-poly', mode: 'reveal', shape: 'polygon', points: [0, 0, 50, 0, 25, 40] },
    ],
  });

  it('renders GM fog at 0.55 opacity with composite-op replay', () => {
    render(
      <FogLayer fog={fog} sceneWidth={800} sceneHeight={600} isGm />,
    );

    const layer = konva().last('Layer');
    expect(layer?.name).toBe('fog');
    expect(layer?.listening).toBe(false);
    expect(layer?.opacity).toBe(0.55);

    const rects = konva().props('Rect');
    expect(rects[0]).toMatchObject({
      x: 0,
      y: 0,
      width: 800,
      height: 600,
      fill: '#080a0e',
    });
    expect(rects[1]).toMatchObject({
      x: 10,
      y: 20,
      width: 100,
      height: 80,
      fill: '#080a0e',
      globalCompositeOperation: 'destination-out',
    });

    const circles = konva().props('Circle');
    expect(circles[0]).toMatchObject({
      x: 40,
      y: 40,
      radius: 30,
      fill: '#080a0e',
      globalCompositeOperation: 'source-over',
    });

    const lines = konva().props('Line');
    expect(lines[0]).toMatchObject({
      points: [10, 10, 90, 90],
      stroke: '#080a0e',
      strokeWidth: 24,
      lineCap: 'round',
      globalCompositeOperation: 'destination-out',
    });
    expect(lines[1]).toMatchObject({
      closed: true,
      fill: '#080a0e',
      globalCompositeOperation: 'destination-out',
    });
  });

  it('renders fully opaque fog for players and table displays', () => {
    render(
      <FogLayer fog={fog} sceneWidth={800} sceneHeight={600} isGm={false} />,
    );
    expect(konva().last('Layer')?.opacity).toBe(1);
  });

  it('renders nothing when fog is disabled', () => {
    const { container } = render(
      <FogLayer
        fog={makeFog({ enabled: false })}
        sceneWidth={800}
        sceneHeight={600}
        isGm
      />,
    );
    expect(container.childElementCount).toBe(0);
    expect(konva().props('Layer')).toHaveLength(0);
  });
});

/* --------------------------------------------------------------------------
 * GridLayer
 * ------------------------------------------------------------------------ */

describe('GridLayer', () => {
  it('draws a batched non-listening grid shape', () => {
    render(
      <GridLayer
        grid={makeGrid({ type: 'square' })}
        sceneWidth={1000}
        sceneHeight={500}
        stageScale={1}
      />,
    );

    const layer = konva().last('Layer');
    expect(layer?.listening).toBe(false);
    expect(layer?.name).toBe('grid');

    const shape = konva().last('Shape');
    expect(typeof shape?.sceneFunc).toBe('function');
    expect(shape?.stroke).toBe('#334052');
    expect(shape?.opacity).toBe(0.5);
    expect(konva().props('Text')).toHaveLength(0);
  });

  it('shows coordinate labels only at stageScale >= 0.45', () => {
    const grid = makeGrid({
      type: 'square',
      cellSize: 250,
      showCoordinates: true,
    });
    const { rerender } = render(
      <GridLayer
        grid={grid}
        sceneWidth={1000}
        sceneHeight={500}
        stageScale={0.3}
      />,
    );
    expect(konva().props('Text')).toHaveLength(0);

    rerender(
      <GridLayer
        grid={grid}
        sceneWidth={1000}
        sceneHeight={500}
        stageScale={0.5}
      />,
    );
    expect(konva().props('Text')).toHaveLength(8);
    expect(screen.getByText('A1')).toBeInTheDocument();
    expect(screen.getByText('D2')).toBeInTheDocument();
  });

  it('draws hex grids and skips the layer entirely for none', () => {
    render(
      <GridLayer
        grid={makeGrid({ type: 'hex_pointy' })}
        sceneWidth={1000}
        sceneHeight={500}
        stageScale={1}
      />,
    );
    expect(konva().last('Layer')?.name).toBe('grid');
    expect(typeof konva().last('Shape')?.sceneFunc).toBe('function');

    cleanup();
    konva().reset();

    render(
      <GridLayer
        grid={makeGrid({ type: 'none' })}
        sceneWidth={1000}
        sceneHeight={500}
        stageScale={1}
      />,
    );
    expect(konva().props('Layer')).toHaveLength(0);
  });
});

/* --------------------------------------------------------------------------
 * TokenLayer
 * ------------------------------------------------------------------------ */

describe('TokenLayer', () => {
  const grid = makeGrid({ type: 'square', cellSize: 50, snap: true });

  it('drags only for the GM or owning players with unlocked tokens', () => {
    const tokens = [
      makeToken({ id: 't-gm', ownerUserId: null, locked: true }),
      makeToken({ id: 't-owned', ownerUserId: 'user-1', locked: false }),
      makeToken({ id: 't-foreign', ownerUserId: 'user-2', locked: false }),
      makeToken({ id: 't-locked', ownerUserId: 'user-1', locked: true }),
    ];

    render(
      <TokenLayer
        tokens={tokens}
        grid={grid}
        isGm={false}
        currentUserId="user-1"
        tool="select"
        onMoveToken={vi.fn()}
      />,
    );
    const groups = konva().props('Group');
    const dragState = (id: string) =>
      groups.find((group) => group.id === `token-${id}`)?.draggable;

    expect(dragState('t-gm')).toBe(false);
    expect(dragState('t-owned')).toBe(true);
    expect(dragState('t-foreign')).toBe(false);
    expect(dragState('t-locked')).toBe(false);

    cleanup();
    konva().reset();

    render(
      <TokenLayer
        tokens={tokens}
        grid={grid}
        isGm
        currentUserId="user-1"
        tool="select"
        onMoveToken={vi.fn()}
      />,
    );
    const gmGroups = konva().props('Group');
    for (const token of tokens) {
      expect(
        gmGroups.find((group) => group.id === `token-${token.id}`)?.draggable,
      ).toBe(true);
    }

    cleanup();
    konva().reset();

    render(
      <TokenLayer
        tokens={tokens}
        grid={grid}
        isGm={false}
        currentUserId="user-1"
        tool="select"
        readOnly
        onMoveToken={vi.fn()}
      />,
    );
    const roGroups = konva().props('Group');
    for (const token of tokens) {
      expect(
        roGroups.find((group) => group.id === `token-${token.id}`)?.draggable,
      ).toBe(false);
    }
  });

  it('snaps drag ends to grid cell centres before reporting the move', () => {
    const onMoveToken = vi.fn();
    render(
      <TokenLayer
        tokens={[makeToken({ id: 'token-1' })]}
        grid={grid}
        isGm
        currentUserId="user-1"
        tool="select"
        onMoveToken={onMoveToken}
      />,
    );

    const group = konva()
      .props('Group')
      .find((entry) => entry.id === 'token-token-1');
    expect(typeof group?.onDragEnd).toBe('function');

    const node = {
      x: vi.fn(() => 623),
      y: vi.fn(() => 441),
      position: vi.fn(),
    };
    act(() => {
      (group?.onDragEnd as (event: unknown) => void)({ target: node });
    });

    // 623,441 lands in square cell (12, 8) -> centre (625, 425).
    expect(onMoveToken).toHaveBeenCalledWith('token-1', 625, 425);
    expect(node.position).toHaveBeenCalledWith({ x: 625, y: 425 });
  });

  it('passes raw coordinates through when snapping is off or gridless', () => {
    const cases = [
      makeGrid({ type: 'square', cellSize: 50, snap: false }),
      makeGrid({ type: 'none', cellSize: 50, snap: true }),
    ];

    for (const gridCase of cases) {
      cleanup();
      konva().reset();

      const onMoveToken = vi.fn();
      render(
        <TokenLayer
          tokens={[makeToken({ id: 'token-1' })]}
          grid={gridCase}
          isGm
          currentUserId="user-1"
          tool="select"
          onMoveToken={onMoveToken}
        />,
      );
      const group = konva()
        .props('Group')
        .find((entry) => entry.id === 'token-token-1');
      const node = {
        x: vi.fn(() => 623),
        y: vi.fn(() => 441),
        position: vi.fn(),
      };
      act(() => {
        (group?.onDragEnd as (event: unknown) => void)({ target: node });
      });
      expect(onMoveToken).toHaveBeenCalledWith('token-1', 623, 441);
    }
  });

  it('renders colour + initials fallback when no token image is available', () => {
    render(
      <TokenLayer
        tokens={[
          makeToken({
            id: 't-fallback',
            name: 'Kaelen Vos',
            color: '#38bdf8',
            imageAssetId: null,
          }),
        ]}
        grid={grid}
        isGm={false}
        tool="select"
      />,
    );

    expect(screen.getByText('KV')).toBeInTheDocument();
    expect(konva().props('Image')).toHaveLength(0);
    expect(konva().props('Circle')[0]).toMatchObject({
      radius: 25,
      fill: '#38bdf8',
    });
  });
});

/* --------------------------------------------------------------------------
 * PinLayer
 * ------------------------------------------------------------------------ */

describe('PinLayer', () => {
  it('routes pin clicks by link type and renders label pills', () => {
    const onOpenScene = vi.fn();
    const onOpenEntity = vi.fn();
    const onSelectPin = vi.fn();
    const pins = [
      makePin({
        id: 'pin-scene',
        label: 'Gate North',
        linkType: 'scene',
        targetSceneId: 'scene-2',
      }),
      makePin({
        id: 'pin-entity',
        label: 'Old Altar',
        linkType: 'entity',
        targetEntityId: 'entity-1',
      }),
      makePin({ id: 'pin-plain', label: 'Camp', linkType: 'none' }),
    ];

    render(
      <PinLayer
        pins={pins}
        isGm
        tool="select"
        onOpenScene={onOpenScene}
        onOpenEntity={onOpenEntity}
        onSelectPin={onSelectPin}
      />,
    );

    expect(screen.getByText('Gate North')).toBeInTheDocument();

    const groups = konva().props('Group');
    const click = (id: string) => {
      const group = groups.find((entry) => entry.id === `pin-${id}`);
      (group?.onClick as (event: unknown) => void)({});
    };

    click('pin-scene');
    expect(onOpenScene).toHaveBeenCalledWith(pins[0]);
    expect(onOpenEntity).not.toHaveBeenCalled();

    click('pin-entity');
    expect(onOpenEntity).toHaveBeenCalledWith(pins[1]);

    click('pin-plain');
    expect(onSelectPin).toHaveBeenCalledWith(pins[2]);
  });
});

/* --------------------------------------------------------------------------
 * DrawingLayer
 * ------------------------------------------------------------------------ */

describe('DrawingLayer', () => {
  it('renders every drawing kind with the matching primitive', () => {
    const drawings = [
      makeDrawing({ id: 'd-free', kind: 'freehand' }),
      makeDrawing({
        id: 'd-rect',
        kind: 'rect',
        data: { x: 5, y: 6, width: 40, height: 30, stroke: '#fff', strokeWidth: 2 },
      }),
      makeDrawing({
        id: 'd-circle',
        kind: 'circle',
        data: { x: 100, y: 100, radius: 25, stroke: '#fff', strokeWidth: 2 },
      }),
      makeDrawing({
        id: 'd-arrow',
        kind: 'arrow',
        data: { points: [0, 0, 80, 40], stroke: '#fff', strokeWidth: 2 },
      }),
      makeDrawing({
        id: 'd-text',
        kind: 'text',
        data: { x: 3, y: 4, text: 'Loot here', stroke: '#fbbf24', strokeWidth: 1 },
      }),
    ];

    render(<DrawingLayer drawings={drawings} tool="select" isGm />);

    expect(konva().props('Line')[0]).toMatchObject({
      points: [0, 0, 10, 10],
      stroke: '#f59e0b',
    });
    expect(konva().props('Rect')[0]).toMatchObject({
      x: 5,
      y: 6,
      width: 40,
      height: 30,
    });
    expect(konva().props('Circle')[0]).toMatchObject({
      x: 100,
      y: 100,
      radius: 25,
    });
    expect(konva().props('Arrow')[0]).toMatchObject({
      points: [0, 0, 80, 40],
    });
    expect(screen.getByText('Loot here')).toBeInTheDocument();
  });

  it('renders the dashed live drag preview', () => {
    render(
      <DrawingLayer
        drawings={[]}
        tool="draw_rect"
        isGm
        preview={{
          kind: 'rect',
          data: { x: 10, y: 20, width: 30, height: 40, stroke: '#fff', strokeWidth: 2, fill: 'transparent' },
        }}
      />,
    );
    const preview = konva().props('Rect')[0];
    expect(preview).toMatchObject({ x: 10, y: 20, width: 30, height: 40 });
    expect(preview?.dash).toEqual([6, 4]);
    expect(konva().last('Layer')?.listening).toBe(false);
  });

  it('erases drawings via click only when the viewer is permitted', () => {
    const onDeleteDrawing = vi.fn();
    const own = makeDrawing({ id: 'd-own', createdByUserId: 'user-1' });
    const foreign = makeDrawing({ id: 'd-foreign', createdByUserId: 'user-9' });

    const { rerender } = render(
      <DrawingLayer
        drawings={[own, foreign]}
        tool="erase"
        isGm={false}
        currentUserId="user-1"
        onDeleteDrawing={onDeleteDrawing}
      />,
    );

    const lines = konva().props('Line');
    const ownLine = lines.find((entry) => entry.id === 'd-own');
    const foreignLine = lines.find((entry) => entry.id === 'd-foreign');
    expect(typeof ownLine?.onClick).toBe('function');
    expect(foreignLine?.onClick).toBeUndefined();

    act(() => {
      (ownLine?.onClick as (event: unknown) => void)({});
    });
    expect(onDeleteDrawing).toHaveBeenCalledWith('d-own');
    expect(onDeleteDrawing).toHaveBeenCalledTimes(1);

    // GMs may erase any drawing (registry accumulates: use the last render's
    // entry for each id).
    rerender(
      <DrawingLayer
        drawings={[own, foreign]}
        tool="erase"
        isGm
        currentUserId="user-1"
        onDeleteDrawing={onDeleteDrawing}
      />,
    );
    const gmLines = konva()
      .props('Line')
      .filter((entry) => entry.id === 'd-foreign');
    expect(gmLines.at(-1)?.onClick).toBeTypeOf('function');
    expect(
      konva()
        .props('Line')
        .filter((entry) => entry.id === 'd-own')
        .at(-1)?.onClick,
    ).toBeTypeOf('function');
  });
});

/* --------------------------------------------------------------------------
 * MapToolbar
 * ------------------------------------------------------------------------ */

describe('MapToolbar', () => {
  function toolbarProps(
    overrides: Partial<MapToolbarProps> = {},
  ): MapToolbarProps {
    return {
      isGm: true,
      canDraw: false,
      tool: 'select',
      onToolChange: vi.fn(),
      scene: makeScene(),
      activeSceneId: 'scene-1',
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

  it('shows the amber staging banner and pushes the scene live', () => {
    const onActivateScene = vi.fn();
    render(
      <MapToolbar
        {...toolbarProps({
          scene: makeScene({ id: 'scene-staging', name: 'Cellar Brawl' }),
          activeSceneId: 'scene-live',
          onActivateScene,
        })}
      />,
    );

    expect(screen.getByText('STAGING VIEW')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Push Scene Live' }));
    expect(onActivateScene).toHaveBeenCalledWith('scene-staging');
  });

  it('hides the staging banner when the scene is already live', () => {
    render(<MapToolbar {...toolbarProps()} />);
    expect(screen.queryByText('STAGING VIEW')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Push Scene Live' }),
    ).not.toBeInTheDocument();
  });

  it('keeps GM-only tooling away from players', () => {
    render(<MapToolbar {...toolbarProps({ isGm: false, canDraw: true })} />);

    expect(screen.queryByTitle('Fog: reveal brush')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Fog: hide rect')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Fog: reveal polygon')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Place map pin')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Grid settings')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Sync display viewport')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Reset all hidden')).not.toBeInTheDocument();
    expect(screen.queryByText('STAGING VIEW')).not.toBeInTheDocument();

    expect(screen.getByTitle('Select tool')).toBeInTheDocument();
    expect(screen.getByTitle('Pan tool')).toBeInTheDocument();
    expect(screen.getByTitle('Freehand draw')).toBeInTheDocument();
    expect(screen.getByTitle('Erase drawing')).toBeInTheDocument();
    expect(screen.getByTitle('Fit view')).toBeInTheDocument();
  });

  it('switches tools and only shows the brush radius for fog brushes', () => {
    const onToolChange = vi.fn();
    const { rerender } = render(
      <MapToolbar {...toolbarProps({ onToolChange })} />,
    );

    expect(screen.queryByLabelText('Fog brush radius')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTitle('Fog: reveal brush'));
    expect(onToolChange).toHaveBeenCalledWith('fog_reveal_brush');

    rerender(
      <MapToolbar
        {...toolbarProps({
          tool: 'fog_hide_brush',
          fogBrushRadius: 65,
          onFogBrushRadiusChange: (px) => onToolChange(`radius:${px}`),
        })}
      />,
    );
    const slider = screen.getByLabelText('Fog brush radius');
    expect(slider).toBeInTheDocument();
    fireEvent.change(slider, { target: { value: '90' } });
    expect(onToolChange).toHaveBeenCalledWith('radius:90');

    expect(screen.getByTitle('Fog: hide brush')).toBeInTheDocument();
    expect(screen.getByTitle('Toggle fog of war')).toBeInTheDocument();
    expect(screen.getByTitle('Reset all hidden')).toBeInTheDocument();
  });

  it('shows the color and stroke pickers while drawing', () => {
    const { rerender } = render(
      <MapToolbar {...toolbarProps({ tool: 'draw_freehand' })} />,
    );
    expect(screen.getByLabelText('Draw color')).toBeInTheDocument();
    expect(screen.getByLabelText('Stroke width')).toBeInTheDocument();

    rerender(<MapToolbar {...toolbarProps({ tool: 'select' })} />);
    expect(screen.queryByLabelText('Draw color')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Stroke width')).not.toBeInTheDocument();
  });

  it('edits grid settings from the GM popover', () => {
    const onGridChange = vi.fn();
    render(
      <MapToolbar
        {...toolbarProps({
          scene: makeScene({
            grid: makeGrid({ type: 'square', cellSize: 50, showCoordinates: false }),
          }),
          onGridChange,
        })}
      />,
    );

    fireEvent.click(screen.getByTitle('Grid settings'));
    fireEvent.change(screen.getByLabelText('Grid type'), {
      target: { value: 'hex_pointy' },
    });
    expect(onGridChange).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'hex_pointy', cellSize: 50 }),
    );

    fireEvent.click(screen.getByLabelText('Grid coordinates'));
    expect(onGridChange).toHaveBeenCalledWith(
      expect.objectContaining({ showCoordinates: true }),
    );
  });

  it('fires fit view and sync display viewport actions', () => {
    const onFitView = vi.fn();
    const onSyncDisplayViewport = vi.fn();
    render(
      <MapToolbar
        {...toolbarProps({ onFitView, onSyncDisplayViewport })}
      />,
    );

    fireEvent.click(screen.getByTitle('Fit view'));
    expect(onFitView).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTitle('Sync display viewport'));
    expect(onSyncDisplayViewport).toHaveBeenCalledTimes(1);
  });
});

/* --------------------------------------------------------------------------
 * SceneTreePanel
 * ------------------------------------------------------------------------ */

describe('SceneTreePanel', () => {
  const treeScenes: SceneSummaryDTO[] = [
    makeSummary({
      id: 'scene-world',
      name: 'Ashen Frontier',
      mapType: 'world',
      visibilityMode: 'all_players',
      sortOrder: 0,
    }),
    makeSummary({
      id: 'scene-battle',
      name: 'Raven Bridge',
      mapType: 'battle',
      parentSceneId: 'scene-world',
      sortOrder: 1,
    }),
    makeSummary({
      id: 'scene-cellar',
      name: 'Smuggler Cellar',
      mapType: 'battle',
      parentSceneId: 'scene-battle',
      sortOrder: 0,
    }),
    makeSummary({
      id: 'scene-theater',
      name: 'Court Intro',
      mapType: 'theater',
      visibilityMode: 'all_players',
      visibleOnDisplay: true,
      sortOrder: 2,
    }),
  ];

  function treeProps(
    overrides: Partial<Parameters<typeof SceneTreePanel>[0]> = {},
  ) {
    return {
      campaignId: 'campaign-1',
      scenes: treeScenes,
      activeSceneId: 'scene-battle',
      selectedSceneId: 'scene-battle',
      isGm: true,
      onSelectScene: vi.fn(),
      onActivateScene: vi.fn(),
      onDeleteScene: vi.fn(),
      onOpenVisibility: vi.fn(),
      onCreateScene: vi.fn(),
      ...overrides,
    };
  }

  it('renders the hierarchy with badges and a live indicator', () => {
    render(<SceneTreePanel {...treeProps()} />);

    expect(screen.getByText('Ashen Frontier')).toBeInTheDocument();
    expect(screen.getByText('Smuggler Cellar')).toBeInTheDocument();
    expect(screen.getByText('WORLD')).toBeInTheDocument();
    expect(screen.getByText('THEATER')).toBeInTheDocument();
    expect(screen.getAllByText('BATTLE')).toHaveLength(2);
    expect(screen.getByText('LIVE')).toBeInTheDocument();
    expect(screen.getByText('TV')).toBeInTheDocument();

    const cellar = screen.getByText('Smuggler Cellar').closest('li');
    expect(cellar?.dataset.depth).toBe('2');
    const battle = screen.getByText('Raven Bridge').closest('li');
    expect(battle?.dataset.depth).toBe('1');
    const world = screen.getByText('Ashen Frontier').closest('li');
    expect(world?.dataset.depth).toBe('0');
  });

  it('supports GM push-live, visibility and a two-step delete', () => {
    const props = treeProps();
    render(<SceneTreePanel {...props} />);

    const cellar = screen
      .getByText('Smuggler Cellar')
      .closest('li') as HTMLElement;

    fireEvent.click(within(cellar).getByTitle('Push scene live'));
    expect(props.onActivateScene).toHaveBeenCalledWith('scene-cellar');

    fireEvent.click(within(cellar).getByTitle(/visibility/i));
    expect(props.onOpenVisibility).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'scene-cellar' }),
    );

    fireEvent.click(within(cellar).getByTitle('Delete scene'));
    expect(props.onDeleteScene).not.toHaveBeenCalled();

    fireEvent.click(within(cellar).getByTitle('Confirm delete scene'));
    expect(props.onDeleteScene).toHaveBeenCalledWith('scene-cellar');
  });

  it('creates scenes from the inline GM form', async () => {
    const onCreateScene = vi.fn().mockResolvedValue(undefined);
    render(<SceneTreePanel {...treeProps({ onCreateScene })} />);

    fireEvent.click(screen.getByRole('button', { name: /new scene/i }));
    fireEvent.change(screen.getByLabelText('Scene name'), {
      target: { value: 'Frozen Pass' },
    });
    fireEvent.change(screen.getByLabelText('Parent scene'), {
      target: { value: 'scene-world' },
    });
    fireEvent.change(screen.getByLabelText('Map type'), {
      target: { value: 'battle' },
    });
    fireEvent.change(screen.getByLabelText('Scene width'), {
      target: { value: '1200' },
    });
    fireEvent.change(screen.getByLabelText('Scene height'), {
      target: { value: '900' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create scene' }));

    await act(async () => {
      // Flush the async create handler (upload-free path resolves immediately).
    });

    expect(onCreateScene).toHaveBeenCalledWith({
      name: 'Frozen Pass',
      parentSceneId: 'scene-world',
      mapType: 'battle',
      width: 1200,
      height: 900,
      backgroundAssetId: null,
    });

    // The inline form resets and closes after a successful create.
    expect(screen.queryByLabelText('Scene name')).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Create scene' }),
    ).not.toBeInTheDocument();
  });

  it('hides GM-only actions from players but keeps scene browsing', () => {
    const props = treeProps({ isGm: false });
    render(<SceneTreePanel {...props} />);

    expect(
      screen.queryByRole('button', { name: /new scene/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByTitle(/push scene live/i)).not.toBeInTheDocument();
    expect(screen.queryByTitle(/delete scene/i)).not.toBeInTheDocument();
    expect(screen.queryByTitle(/visibility/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Raven Bridge'));
    expect(props.onSelectScene).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'scene-battle' }),
    );
  });
});

/* --------------------------------------------------------------------------
 * MapStage
 * ------------------------------------------------------------------------ */

describe('MapStage', () => {
  const scene = makeScene({
    tokens: [makeToken()],
    drawings: [makeDrawing()],
    pins: [makePin()],
    grid: makeGrid({ type: 'square' }),
    fog: makeFog({ enabled: true, defaultHidden: true }),
  });

  it('stacks the spec layer order and is fully inert when read-only', () => {
    render(
      <MapStage scene={scene} isGm={false} readOnly displayToken="tok" />,
    );

    const stage = konva().last('Stage');
    expect(stage?.listening).toBe(false);
    expect(stage?.draggable).toBe(false);

    const names = konva()
      .props('Layer')
      .map((layer) => layer.name as string);
    expect(names).toEqual([
      'background',
      'grid',
      'drawings',
      'pins',
      'tokens',
      'fog',
    ]);

    const fogLayer = konva()
      .props('Layer')
      .find((layer) => layer.name === 'fog');
    expect(fogLayer?.opacity).toBe(1);
    expect(fogLayer?.listening).toBe(false);

    const tokenGroups = konva()
      .props('Group')
      .filter((group) => typeof group.id === 'string' && group.id.startsWith('token-'));
    expect(tokenGroups.length).toBeGreaterThan(0);
    for (const group of tokenGroups) {
      expect(group.draggable).toBe(false);
    }
  });

  it('keeps the stage interactive for the GM with 0.55 fog opacity', () => {
    render(<MapStage scene={scene} isGm tool="select" currentUserId="user-1" />);

    const stage = konva().last('Stage');
    expect(stage?.listening).toBe(true);

    const fogLayer = konva()
      .props('Layer')
      .find((layer) => layer.name === 'fog');
    expect(fogLayer?.opacity).toBe(0.55);
  });

  it('applies a GM-synced forced viewport verbatim', () => {
    render(
      <MapStage
        scene={scene}
        isGm={false}
        readOnly
        forcedViewport={{ sceneId: 'scene-1', x: 12, y: -8, scale: 1.75 }}
      />,
    );
    expect(konva().last('Stage')).toMatchObject({
      x: 12,
      y: -8,
      scaleX: 1.75,
      scaleY: 1.75,
    });
  });

  it('fits the scene into the measured container and reports the viewport', () => {
    const onViewportChange = vi.fn();
    render(
      <MapStage
        scene={makeScene({ width: 1600, height: 900 })}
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
    expect(konva().last('Stage')).toMatchObject({
      x: expectedX,
      y: expectedY,
      scaleX: expectedScale,
      scaleY: expectedScale,
    });
  });

  it('clamps zoom to the 0.15..4.0 range', () => {
    expect(clampMapScale(0.01)).toBe(0.15);
    expect(clampMapScale(5)).toBe(4);
    expect(clampMapScale(2)).toBe(2);
    expect(clampMapScale(Number.NaN)).toBe(1);
  });
});

/* --------------------------------------------------------------------------
 * TableDisplayPage
 * ------------------------------------------------------------------------ */

describe('TableDisplayPage', () => {
  function displayProps(
    overrides: {
      campaignId?: string;
      displayToken?: string;
      initialState?: ProjectedCampaignState | null;
    } = {},
  ) {
    return {
      campaignId: 'campaign-1',
      displayToken: 'tok-42',
      initialState: makeState(),
      ...overrides,
    };
  }

  it('renders a read-only stage with zero GM controls', () => {
    render(<TableDisplayPage {...displayProps()} />);

    // STRICT INVARIANT: no buttons, no toolbars, no staging/push/sync UI.
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('toolbar')).toBeNull();
    expect(screen.queryByText('STAGING VIEW')).toBeNull();
    expect(screen.queryByText(/push scene live/i)).toBeNull();
    expect(screen.queryByTitle('Sync display viewport')).toBeNull();
    expect(screen.queryByTitle('Select tool')).toBeNull();
    expect(screen.queryByTitle('Fog: reveal brush')).toBeNull();
    expect(screen.queryByText(/awaiting active scene from gm/i)).toBeNull();

    const stage = konva().last('Stage');
    expect(stage?.listening).toBe(false);

    const fogLayer = konva()
      .props('Layer')
      .find((layer) => layer.name === 'fog');
    expect(fogLayer?.opacity).toBe(1);

    // Subtle scene title badge + clean turn tracker overlay + status dot.
    expect(screen.getByText('Raven Bridge')).toBeInTheDocument();
    expect(screen.getByLabelText('Turn tracker')).toBeInTheDocument();
    expect(screen.getByText('Round 1')).toBeInTheDocument();
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('shows the standby screen when no scene is published', () => {
    render(
      <TableDisplayPage
        {...displayProps({
          initialState: makeState({ activeScene: null, activeSceneId: null }),
        })}
      />,
    );

    expect(
      screen.getByText(/awaiting active scene from gm/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(konva().props('Stage')).toHaveLength(0);
  });

  it('shows the standby screen when the live scene is hidden from display', () => {
    render(
      <TableDisplayPage
        {...displayProps({
          initialState: makeState({
            activeScene: makeScene({
              visibleOnDisplay: false,
              visibilityMode: 'gm_only',
            }),
          }),
        })}
      />,
    );

    expect(
      screen.getByText(/awaiting active scene from gm/i),
    ).toBeInTheDocument();
    expect(konva().props('Stage')).toHaveLength(0);
  });

  it('hides the turn tracker overlay when the display opt is off', () => {
    render(
      <TableDisplayPage
        {...displayProps({
          initialState: makeState({
            campaign: makeCampaign({
              turnTracker: {
                round: 1,
                visibleToPlayers: true,
                visibleOnDisplay: false,
                entries: [],
              },
            }),
          }),
        })}
      />,
    );

    expect(screen.queryByLabelText('Turn tracker')).toBeNull();
    expect(screen.getByRole('status')).toBeInTheDocument();
  });
});
