/**
 * Task 5 gate: server-side projection + the real-time WebSocket hub
 * (spec Sections 3, 4 and 7).
 *
 * Spins up a genuine Fastify + `ws` server on an ephemeral port, connects
 * three simultaneous live clients (GM, Player, Table Display) and asserts
 * the security invariants end-to-end:
 *
 * 1. GM staging (`gm:watch_scene`) never leaks to players or displays.
 * 2. Fogged / `gm_only` tokens and pins are stripped from player and
 *    display projections (REST, `scene:updated` and `state:snapshot`).
 * 3. Moving a token across a fog boundary re-projects the scene instead of
 *    streaming `token:moved` with hidden coordinates.
 * 4. `scene:activate` publishes a `gm_only` scene live to everyone.
 * 5. Invalid display tokens / non-member upgrades are rejected pre-handshake.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance, type InjectResponse } from 'fastify';
import WebSocket from 'ws';
import { describe, expect, it } from 'vitest';
import type {
  ClientWsMessage,
  DrawingDTO,
  MapPinDTO,
  ProjectedCampaignState,
  SceneDetailDTO,
  SceneSummaryDTO,
  ServerWsMessage,
  TokenDTO,
} from '@rpg-manager/shared';
import { hashPassword, signSessionToken } from '../auth/crypto.js';
import { loadConfig, type ServerConfig } from '../config.js';
import { initSchema } from '../db/schema.js';
import { openDatabase, type Database } from '../db/sqlite.js';
import { sceneRoutes } from '../routes/scenes.js';
import { attachWebSocketHub, type CampaignWsHub } from '../ws/hub.js';

/* --------------------------------------------------------------------------
 * Narrowing helpers over ServerWsMessage
 * ------------------------------------------------------------------------ */

type SnapshotMessage = Extract<ServerWsMessage, { type: 'state:snapshot' }>;
type SceneUpdatedMessage = Extract<ServerWsMessage, { type: 'scene:updated' }>;
type TokenMovedMessage = Extract<ServerWsMessage, { type: 'token:moved' }>;

function snapshotOf(message: ServerWsMessage): ProjectedCampaignState {
  expect(message.type).toBe('state:snapshot');
  return (message as SnapshotMessage).state;
}

function sceneUpdateOf(message: ServerWsMessage): SceneUpdatedMessage {
  expect(message.type).toBe('scene:updated');
  return message as SceneUpdatedMessage;
}

function tokenMovedOf(message: ServerWsMessage): TokenMovedMessage {
  expect(message.type).toBe('token:moved');
  return message as TokenMovedMessage;
}

function sceneTokensOf(message: ServerWsMessage): string[] {
  return message.type === 'scene:updated'
    ? ids((message as SceneUpdatedMessage).scene?.tokens)
    : [];
}

function activeSceneIdOfSnapshot(message: ServerWsMessage): string | null {
  return message.type === 'state:snapshot'
    ? (message as SnapshotMessage).state.campaign.activeSceneId
    : null;
}

function movedTokenId(message: ServerWsMessage): string | undefined {
  return message.type === 'token:moved'
    ? (message as TokenMovedMessage).tokenId
    : undefined;
}

function ids(items: { id: string }[] | undefined | null): string[] {
  return (items ?? []).map((item) => item.id).sort();
}

/* --------------------------------------------------------------------------
 * Test client plumbing
 * ------------------------------------------------------------------------ */

interface Waiter {
  pred: (message: ServerWsMessage) => boolean;
  resolve: (message: ServerWsMessage) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface TestClient {
  ws: WebSocket;
  /** Every frame ever received (consumed or not). */
  history: ServerWsMessage[];
  /** Frames no waiter has claimed yet. */
  queue: ServerWsMessage[];
  waiters: Waiter[];
  ready: Promise<void>;
  closed: boolean;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function openSocket(
  url: string,
  options?: { headers?: Record<string, string> },
): TestClient {
  const ws = new WebSocket(url, options);
  const client: TestClient = {
    ws,
    history: [],
    queue: [],
    waiters: [],
    ready: Promise.resolve(),
    closed: false,
  };
  client.ready = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (error: Error) => reject(error));
  });
  ws.on('message', (data: unknown) => {
    let message: ServerWsMessage;
    try {
      message = JSON.parse(String(data)) as ServerWsMessage;
    } catch {
      return;
    }
    client.history.push(message);
    for (let i = 0; i < client.waiters.length; i += 1) {
      const waiter = client.waiters[i];
      if (waiter.pred(message)) {
        client.waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
        return;
      }
    }
    client.queue.push(message);
  });
  ws.on('close', () => {
    client.closed = true;
  });
  // Rejected upgrades must not surface as unhandled 'error' events.
  ws.on('error', () => undefined);
  return client;
}

function nextMessage(
  client: TestClient,
  pred: (message: ServerWsMessage) => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<ServerWsMessage> {
  const queued = client.queue.findIndex(pred);
  if (queued !== -1) {
    const [message] = client.queue.splice(queued, 1);
    return Promise.resolve(message);
  }
  return new Promise<ServerWsMessage>((resolve, reject) => {
    const waiter: Waiter = {
      pred,
      resolve,
      // Replaced immediately below; the field must exist for the closure.
      timer: setTimeout(() => undefined, 0),
    };
    waiter.timer = setTimeout(() => {
      const index = client.waiters.indexOf(waiter);
      if (index !== -1) client.waiters.splice(index, 1);
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for ${label}. Recent frames: ${JSON.stringify(
            client.history.slice(-4),
          )}`,
        ),
      );
    }, timeoutMs);
    client.waiters.push(waiter);
  });
}

function drain(client: TestClient): void {
  client.queue.length = 0;
}

async function expectSilence(client: TestClient, ms = 300): Promise<void> {
  await delay(ms);
  expect(client.queue).toEqual([]);
  expect(client.waiters).toEqual([]);
}

function sendTo(client: TestClient, message: ClientWsMessage): void {
  client.ws.send(JSON.stringify(message));
}

function closeClients(clients: TestClient[]): void {
  for (const client of clients) {
    try {
      client.ws.terminate();
    } catch {
      /* already dead */
    }
  }
}

/* --------------------------------------------------------------------------
 * World fixture
 * ------------------------------------------------------------------------ */

interface World {
  app: FastifyInstance;
  db: Database;
  config: ServerConfig;
  hub: CampaignWsHub;
  dataDir: string;
  base: string;
  campaignId: string;
  activeSceneId: string;
  hiddenSceneId: string;
  inviteCode: string;
  displayToken: string;
  gmToken: string;
  playerToken: string;
  intruderToken: string;
}

const GRID = {
  type: 'square',
  cellSize: 64,
  offsetX: 0,
  offsetY: 0,
  color: '#262f3d',
  opacity: 0.35,
  snap: true,
  showCoordinates: false,
};

/** Fog hides everything except a reveal circle around (200, 200). */
const FOG = {
  enabled: true,
  defaultHidden: true,
  operations: [
    { id: 'op-reveal', mode: 'reveal', shape: 'circle', cx: 200, cy: 200, r: 150 },
  ],
};

async function createWorld(): Promise<World> {
  const dataDir = mkdtempSync(join(tmpdir(), 'rpg-manager-task5-'));
  const config = loadConfig({
    dataDir,
    env: {},
    host: '127.0.0.1',
    port: 0,
    sessionSecret: 'task5-session-secret-0123456789abcdef',
  });

  const db = openDatabase(config.dbPath);
  initSchema(db);

  const now = '2026-06-01T00:00:00.000Z';
  const insertUser = db.prepare(
    'INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  insertUser.run('u-gm', 'gatekeeper', hashPassword('swordfish1'), 'gm', now);
  insertUser.run('u-player', 'wanderer', hashPassword('swordfish1'), 'player', now);
  insertUser.run('u-intruder', 'stranger', hashPassword('swordfish1'), 'player', now);

  db.prepare(
    `INSERT INTO campaigns
       (id, name, description, owner_gm_id, invite_code, display_token,
        active_scene_id, turn_tracker_json, settings_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'c-main',
    'Fogbound Tavern',
    'A one-shot over ale and ambushes',
    'u-gm',
    'INVFOG1',
    'display-secret-token-1',
    's-active',
    JSON.stringify({
      round: 2,
      visibleToPlayers: true,
      visibleOnDisplay: true,
      entries: [
        {
          id: 'turn-hero',
          label: 'Hero',
          initiative: 20,
          entityId: null,
          tokenId: null,
          visibleToPlayers: true,
          active: true,
        },
        {
          id: 'turn-villain',
          label: 'Sneaky Villain',
          initiative: 15,
          entityId: null,
          tokenId: null,
          visibleToPlayers: false,
          active: false,
        },
      ],
    }),
    JSON.stringify({ allowPlayerMapBrowse: false, allowPlayerDrawing: true }),
    now,
    now,
  );

  const insertMember = db.prepare(
    'INSERT INTO campaign_members (campaign_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)',
  );
  insertMember.run('c-main', 'u-gm', 'gm', now);
  insertMember.run('c-main', 'u-player', 'player', now);

  const insertEntity = db.prepare(
    `INSERT INTO entities
       (id, campaign_id, name, category, visibility_mode, visible_on_display,
        gm_notes, data_json, tags_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '{}', '[]', ?, ?)`,
  );
  insertEntity.run(
    'e-visible',
    'c-main',
    'Bartender Moro',
    'npc',
    'all_players',
    1,
    'Secretly the guild master',
    now,
    now,
  );
  insertEntity.run(
    'e-hidden',
    'c-main',
    'The Velvet Fang',
    'npc',
    'gm_only',
    0,
    'GM only notes',
    now,
    now,
  );

  db.prepare(
    `INSERT INTO entity_templates
       (id, campaign_id, name, category, description, schema_json, is_preset,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(
    'tpl-1',
    'c-main',
    'Simple Character',
    'character',
    'Test template',
    JSON.stringify([{ id: 'sec-1', title: 'Basics', fields: [] }]),
    now,
    now,
  );

  const insertScene = db.prepare(
    `INSERT INTO scenes
       (id, campaign_id, parent_scene_id, name, map_type, width, height,
        background_color, background_asset_id, grid_json, fog_json,
        visibility_mode, visible_on_display, sort_order, created_at, updated_at)
     VALUES (?, ?, NULL, ?, 'battle', 1920, 1080, '#0d1117', NULL, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertScene.run(
    's-active',
    'c-main',
    'Tavern Floor',
    JSON.stringify(GRID),
    JSON.stringify(FOG),
    'all_players',
    1,
    0,
    now,
    now,
  );
  insertScene.run(
    's-hidden',
    'c-main',
    'GM Only Plans',
    JSON.stringify(GRID),
    JSON.stringify({ enabled: false, defaultHidden: false, operations: [] }),
    'gm_only',
    0,
    1,
    now,
    now,
  );

  const app = Fastify({ logger: false });
  const hub = attachWebSocketHub(app, db, config);
  await app.register(sceneRoutes, { db, config, hub });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address() as { address: string; port: number };

  return {
    app,
    db,
    config,
    hub,
    dataDir,
    base: `ws://${address.address}:${address.port}`,
    campaignId: 'c-main',
    activeSceneId: 's-active',
    hiddenSceneId: 's-hidden',
    inviteCode: 'INVFOG1',
    displayToken: 'display-secret-token-1',
    gmToken: signSessionToken({ userId: 'u-gm', role: 'gm' }, config.sessionSecret),
    playerToken: signSessionToken(
      { userId: 'u-player', role: 'player' },
      config.sessionSecret,
    ),
    intruderToken: signSessionToken(
      { userId: 'u-intruder', role: 'player' },
      config.sessionSecret,
    ),
  };
}

async function teardown(world: World): Promise<void> {
  world.hub.close();
  await world.app.close();
  world.db.close();
  rmSync(world.dataDir, { recursive: true, force: true });
}

async function api(
  world: World,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  options: { token?: string; body?: unknown } = {},
): Promise<InjectResponse> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  return world.app.inject({
    method,
    url,
    headers,
    payload: options.body,
  });
}

async function createToken(
  world: World,
  body: Record<string, unknown>,
): Promise<TokenDTO> {
  const response = await api(
    world,
    'POST',
    `/api/campaigns/${world.campaignId}/scenes/${world.activeSceneId}/tokens`,
    { token: world.gmToken, body },
  );
  expect(response.statusCode).toBe(201);
  return (response.json() as { token: TokenDTO }).token;
}

async function createDrawing(
  world: World,
  body: Record<string, unknown>,
): Promise<DrawingDTO> {
  const response = await api(
    world,
    'POST',
    `/api/campaigns/${world.campaignId}/scenes/${world.activeSceneId}/drawings`,
    { token: world.gmToken, body },
  );
  expect(response.statusCode).toBe(201);
  return (response.json() as { drawing: DrawingDTO }).drawing;
}

async function createPin(
  world: World,
  body: Record<string, unknown>,
): Promise<MapPinDTO> {
  const response = await api(
    world,
    'POST',
    `/api/campaigns/${world.campaignId}/scenes/${world.activeSceneId}/pins`,
    { token: world.gmToken, body },
  );
  expect(response.statusCode).toBe(201);
  return (response.json() as { pin: MapPinDTO }).pin;
}

/** Connects the GM, a player and a table display, consuming initial snapshots. */
async function connectTrio(world: World): Promise<{
  gm: TestClient;
  player: TestClient;
  display: TestClient;
}> {
  const gm = openSocket(`${world.base}/ws?campaignId=${world.campaignId}`, {
    headers: { cookie: `rpg_session=${world.gmToken}` },
  });
  const player = openSocket(`${world.base}/ws?campaignId=${world.campaignId}`, {
    headers: { cookie: `rpg_session=${world.playerToken}` },
  });
  const display = openSocket(
    `${world.base}/ws?campaignId=${world.campaignId}&displayToken=${world.displayToken}`,
  );
  await Promise.all([gm.ready, player.ready, display.ready]);

  await nextMessage(gm, (m) => m.type === 'state:snapshot', 'gm initial snapshot');
  await nextMessage(
    player,
    (m) => m.type === 'state:snapshot',
    'player initial snapshot',
  );
  await nextMessage(
    display,
    (m) => m.type === 'state:snapshot',
    'display initial snapshot',
  );
  drain(gm);
  drain(player);
  drain(display);
  return { gm, player, display };
}

/* --------------------------------------------------------------------------
 * Tests
 * ------------------------------------------------------------------------ */

describe('task 5: server projection + real-time ws hub', () => {
  it('keeps a GM-staged hidden scene invisible to players and displays', async () => {
    const world = await createWorld();
    const sockets: TestClient[] = [];
    try {
      const { gm, player, display } = await connectTrio(world);
      sockets.push(gm, player, display);

      // Initial snapshots already hide the gm_only scene from both viewers.
      // (Consumed inside connectTrio; assert the fresh state via REST lists.)
      const playerScenes = (
        await api(world, 'GET', `/api/campaigns/${world.campaignId}/scenes`, {
          token: world.playerToken,
        })
      ).json() as { scenes: SceneSummaryDTO[] };
      expect(playerScenes.scenes.map((scene) => scene.id)).toEqual([
        world.activeSceneId,
      ]);

      // GM stages the hidden scene: only the GM socket is told about it.
      sendTo(gm, { type: 'gm:watch_scene', sceneId: world.hiddenSceneId });
      const staged = sceneUpdateOf(
        await nextMessage(gm, (m) => m.type === 'scene:updated', 'gm staged scene'),
      );
      expect(staged.scene?.id).toBe(world.hiddenSceneId);
      expect(staged.scene?.name).toBe('GM Only Plans');
      expect(staged.activeSceneId).toBe(world.activeSceneId);

      await expectSilence(player, 300);
      await expectSilence(display, 300);
    } finally {
      closeClients(sockets);
      await teardown(world);
    }
  });

  it('strips fogged and gm-only tokens/pins from player & display projections', async () => {
    const world = await createWorld();
    const sockets: TestClient[] = [];
    try {
      const { gm, player, display } = await connectTrio(world);
      sockets.push(gm, player, display);

      const tokenVisible = await createToken(world, {
        name: 'Visible Hero',
        x: 100,
        y: 100,
        visibilityMode: 'all_players',
        visibleOnDisplay: true,
      });
      const tokenFogged = await createToken(world, {
        name: 'Fogged Lurker',
        x: 1500,
        y: 1500,
        visibilityMode: 'all_players',
        visibleOnDisplay: true,
      });
      const tokenGmOnly = await createToken(world, {
        name: 'GM Eyeball',
        x: 100,
        y: 100,
        visibilityMode: 'gm_only',
        visibleOnDisplay: false,
      });
      const tokenCustom = await createToken(world, {
        name: 'Custom Ally',
        x: 100,
        y: 100,
        visibilityMode: 'custom',
        visibleOnDisplay: false,
      });
      // The player holds an explicit canView rule for the custom token only.
      world.db.run(
        `INSERT INTO visibility_rules
           (id, campaign_id, target_type, target_id, user_id, can_view, can_edit)
         VALUES ('vr-1', ?, 'token', ?, 'u-player', 1, 0)`,
        world.campaignId,
        tokenCustom.id,
      );

      const drawing = await createDrawing(world, {
        kind: 'rect',
        data: { x: 50, y: 50, width: 40, height: 30, stroke: '#f59e0b', strokeWidth: 3 },
      });
      const pinVisible = await createPin(world, {
        x: 100,
        y: 100,
        label: 'Notice Board',
        visibilityMode: 'all_players',
        visibleOnDisplay: true,
      });
      const pinFogged = await createPin(world, {
        x: 1500,
        y: 1500,
        label: 'Hidden Vault',
        visibilityMode: 'all_players',
        visibleOnDisplay: true,
      });

      // Every create broadcast one scene:updated per client; drain all seven
      // per viewer and keep the final (fully settled) projection.
      const isSceneFrame = (m: ServerWsMessage) =>
        m.type === 'scene:updated' &&
        (m as SceneUpdatedMessage).scene?.id === world.activeSceneId;
      let playerScene: SceneDetailDTO | null = null;
      let displayScene: SceneDetailDTO | null = null;
      let gmScene: SceneDetailDTO | null = null;
      for (let i = 0; i < 7; i += 1) {
        playerScene = sceneUpdateOf(
          await nextMessage(player, isSceneFrame, `player create frame ${i}`),
        ).scene;
        displayScene = sceneUpdateOf(
          await nextMessage(display, isSceneFrame, `display create frame ${i}`),
        ).scene;
        gmScene = sceneUpdateOf(
          await nextMessage(gm, isSceneFrame, `gm create frame ${i}`),
        ).scene;
      }
      expect(player.queue).toEqual([]);
      expect(display.queue).toEqual([]);

      // Fog + permission filtering, per viewer.
      expect(ids(playerScene?.tokens)).toEqual(
        [tokenVisible.id, tokenCustom.id].sort(),
      );
      expect(ids(playerScene?.drawings)).toEqual([drawing.id]);
      expect(ids(playerScene?.pins)).toEqual([pinVisible.id]);

      expect(ids(displayScene?.tokens)).toEqual([tokenVisible.id]);
      expect(ids(displayScene?.drawings)).toEqual([drawing.id]);
      expect(ids(displayScene?.pins)).toEqual([pinVisible.id]);

      // The GM sees everything, including fogged terrain.
      expect(ids(gmScene?.tokens)).toEqual(
        [tokenVisible.id, tokenFogged.id, tokenGmOnly.id, tokenCustom.id].sort(),
      );
      expect(ids(gmScene?.pins)).toEqual([pinVisible.id, pinFogged.id].sort());

      // REST scene detail agrees with the WS projection.
      const playerDetailResponse = await api(
        world,
        'GET',
        `/api/campaigns/${world.campaignId}/scenes/${world.activeSceneId}`,
        { token: world.playerToken },
      );
      expect(playerDetailResponse.statusCode).toBe(200);
      const playerDetail = (playerDetailResponse.json() as {
        scene: SceneDetailDTO;
      }).scene;
      expect(ids(playerDetail.tokens)).toEqual(
        [tokenVisible.id, tokenCustom.id].sort(),
      );
      expect(ids(playerDetail.pins)).toEqual([pinVisible.id]);
      expect(playerDetail.fog.enabled).toBe(true);

      // Hidden scenes: 403 for the player, 200 for the GM.
      expect(
        (
          await api(
            world,
            'GET',
            `/api/campaigns/${world.campaignId}/scenes/${world.hiddenSceneId}`,
            { token: world.playerToken },
          )
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await api(
            world,
            'GET',
            `/api/campaigns/${world.campaignId}/scenes/${world.hiddenSceneId}`,
            { token: world.gmToken },
          )
        ).statusCode,
      ).toBe(200);

      // Snapshot-level: re-activating the live scene pushes fresh state.
      sendTo(gm, {
        type: 'scene:activate',
        sceneId: world.activeSceneId,
        publishToPlayers: true,
        publishToDisplay: true,
      });
      const playerState = snapshotOf(
        await nextMessage(
          player,
          (m) => m.type === 'state:snapshot',
          'player snapshot after activate',
        ),
      );
      expect(playerState.campaign.activeSceneId).toBe(world.activeSceneId);
      expect(ids(playerState.activeScene?.tokens)).toEqual(
        [tokenVisible.id, tokenCustom.id].sort(),
      );
      expect(ids(playerState.activeScene?.pins)).toEqual([pinVisible.id]);
      expect(playerState.activeScene?.fog.enabled).toBe(true);
      expect(playerState.entities.map((entity) => entity.id)).toEqual([
        'e-visible',
      ]);
      expect(playerState.entities[0]?.gmNotes).toBeUndefined();
      expect(playerState.members).toBeUndefined();
      expect(playerState.campaign.turnTracker.entries.map((e) => e.id)).toEqual([
        'turn-hero',
      ]);

      const displayState = snapshotOf(
        await nextMessage(
          display,
          (m) => m.type === 'state:snapshot',
          'display snapshot after activate',
        ),
      );
      expect(ids(displayState.activeScene?.tokens)).toEqual([tokenVisible.id]);
      expect(ids(displayState.activeScene?.pins)).toEqual([pinVisible.id]);
      expect(displayState.entities.map((entity) => entity.id)).toEqual([
        'e-visible',
      ]);
      expect(displayState.campaign.inviteCode).toBeUndefined();
      expect(displayState.campaign.turnTracker.entries.map((e) => e.id)).toEqual([
        'turn-hero',
      ]);

      // Ownership/permission edges on the REST token endpoints.
      const owned = await api(
        world,
        'POST',
        `/api/campaigns/${world.campaignId}/scenes/${world.activeSceneId}/tokens`,
        { token: world.playerToken, body: { name: 'Player Sketch', x: 90, y: 90 } },
      );
      expect(owned.statusCode).toBe(201);
      expect((owned.json() as { token: TokenDTO }).token.ownerUserId).toBe(
        'u-player',
      );

      const notEditable = await api(
        world,
        'PUT',
        `/api/campaigns/${world.campaignId}/scenes/${world.activeSceneId}/tokens`,
        { token: world.playerToken, body: { id: tokenVisible.id, x: 1, y: 1 } },
      );
      expect(notEditable.statusCode).toBe(403);

      expect(
        (
          await api(
            world,
            'DELETE',
            `/api/campaigns/${world.campaignId}/scenes/${world.activeSceneId}/tokens/${tokenVisible.id}`,
            { token: world.playerToken },
          )
        ).statusCode,
      ).toBe(403);
    } finally {
      closeClients(sockets);
      await teardown(world);
    }
  });

  it('reprojects fog-boundary token moves and never leaks hidden coordinates', async () => {
    const world = await createWorld();
    const sockets: TestClient[] = [];
    try {
      const { gm, player, display } = await connectTrio(world);
      sockets.push(gm, player, display);

      const tokenFogged = await createToken(world, {
        name: 'Fogged Lurker',
        x: 1500,
        y: 1500,
        visibilityMode: 'all_players',
        visibleOnDisplay: true,
      });
      const tokenVisible = await createToken(world, {
        name: 'Visible Hero',
        x: 100,
        y: 100,
        visibilityMode: 'all_players',
        visibleOnDisplay: true,
      });
      const tokenGmOnly = await createToken(world, {
        name: 'GM Eyeball',
        x: 100,
        y: 100,
        visibilityMode: 'gm_only',
        visibleOnDisplay: false,
      });

      // Let the three create broadcasts settle.
      const isSceneFrame = (m: ServerWsMessage) =>
        m.type === 'scene:updated' &&
        (m as SceneUpdatedMessage).scene?.id === world.activeSceneId;
      for (let i = 0; i < 3; i += 1) {
        await nextMessage(player, isSceneFrame, `player create frame ${i}`);
        await nextMessage(display, isSceneFrame, `display create frame ${i}`);
        await nextMessage(gm, isSceneFrame, `gm create frame ${i}`);
      }
      drain(player);
      drain(display);
      drain(gm);

      // 1) Fogged -> revealed: players/displays get a full re-projection.
      sendTo(gm, {
        type: 'token:move',
        sceneId: world.activeSceneId,
        tokenId: tokenFogged.id,
        x: 120,
        y: 130,
      });
      const playerIn = sceneUpdateOf(
        await nextMessage(
          player,
          (m) => sceneTokensOf(m).includes(tokenFogged.id),
          'player fog-flip-in',
        ),
      );
      expect(
        playerIn.scene?.tokens.find((token) => token.id === tokenFogged.id),
      ).toMatchObject({ x: 120, y: 130 });
      const displayIn = sceneUpdateOf(
        await nextMessage(
          display,
          (m) => sceneTokensOf(m).includes(tokenFogged.id),
          'display fog-flip-in',
        ),
      );
      expect(
        displayIn.scene?.tokens.find((token) => token.id === tokenFogged.id),
      ).toMatchObject({ x: 120, y: 130 });
      const gmMovedIn = tokenMovedOf(
        await nextMessage(
          gm,
          (m) => movedTokenId(m) === tokenFogged.id,
          'gm move ack (in)',
        ),
      );
      expect(gmMovedIn).toMatchObject({
        sceneId: world.activeSceneId,
        x: 120,
        y: 130,
      });
      expect(
        player.history.filter((m) => movedTokenId(m) === tokenFogged.id),
      ).toEqual([]);
      expect(
        display.history.filter((m) => movedTokenId(m) === tokenFogged.id),
      ).toEqual([]);

      // 2) Revealed -> fogged: the token disappears again, still no delta.
      sendTo(gm, {
        type: 'token:move',
        sceneId: world.activeSceneId,
        tokenId: tokenFogged.id,
        x: 1500,
        y: 1500,
      });
      const playerOut = sceneUpdateOf(
        await nextMessage(
          player,
          (m) => m.type === 'scene:updated' && !sceneTokensOf(m).includes(tokenFogged.id),
          'player fog-flip-out',
        ),
      );
      expect(sceneTokensOf(playerOut).includes(tokenFogged.id)).toBe(false);
      const displayOut = sceneUpdateOf(
        await nextMessage(
          display,
          (m) => m.type === 'scene:updated' && !sceneTokensOf(m).includes(tokenFogged.id),
          'display fog-flip-out',
        ),
      );
      expect(sceneTokensOf(displayOut).includes(tokenFogged.id)).toBe(false);
      const gmMovedOut = tokenMovedOf(
        await nextMessage(
          gm,
          (m) => movedTokenId(m) === tokenFogged.id,
          'gm move ack (out)',
        ),
      );
      expect(gmMovedOut).toMatchObject({ x: 1500, y: 1500 });
      expect(
        player.history.filter((m) => movedTokenId(m) === tokenFogged.id),
      ).toEqual([]);
      expect(
        display.history.filter((m) => movedTokenId(m) === tokenFogged.id),
      ).toEqual([]);

      // 3) A plain move inside revealed space streams cheap token:moved.
      sendTo(gm, {
        type: 'token:move',
        sceneId: world.activeSceneId,
        tokenId: tokenVisible.id,
        x: 140,
        y: 150,
      });
      const playerMoved = tokenMovedOf(
        await nextMessage(
          player,
          (m) => movedTokenId(m) === tokenVisible.id,
          'player token:moved',
        ),
      );
      expect(playerMoved).toMatchObject({
        sceneId: world.activeSceneId,
        x: 140,
        y: 150,
      });
      const displayMoved = tokenMovedOf(
        await nextMessage(
          display,
          (m) => movedTokenId(m) === tokenVisible.id,
          'display token:moved',
        ),
      );
      expect(displayMoved).toMatchObject({ x: 140, y: 150 });
      await nextMessage(
        gm,
        (m) => movedTokenId(m) === tokenVisible.id,
        'gm token:moved',
      );

      // 4) A gm_only token moves without players or displays hearing anything.
      sendTo(gm, {
        type: 'token:move',
        sceneId: world.activeSceneId,
        tokenId: tokenGmOnly.id,
        x: 110,
        y: 110,
      });
      await nextMessage(
        gm,
        (m) => movedTokenId(m) === tokenGmOnly.id,
        'gm gm-only move ack',
      );
      const tokenRow = world.db.get(
        'SELECT x, y FROM tokens WHERE id = ?',
        tokenGmOnly.id,
      );
      expect(Number(tokenRow?.x)).toBe(110);
      expect(Number(tokenRow?.y)).toBe(110);
      await expectSilence(player, 300);
      await expectSilence(display, 300);
    } finally {
      closeClients(sockets);
      await teardown(world);
    }
  });

  it('publishes a gm_only scene live via scene:activate and streams snapshots', async () => {
    const world = await createWorld();
    const sockets: TestClient[] = [];
    try {
      const { gm, player, display } = await connectTrio(world);
      sockets.push(gm, player, display);

      // The GM stages a brand-new private scene over REST (which itself
      // broadcasts a snapshot to everyone).
      const created = await api(
        world,
        'POST',
        `/api/campaigns/${world.campaignId}/scenes`,
        {
          token: world.gmToken,
          body: {
            name: 'Boss Lair',
            visibilityMode: 'gm_only',
            visibleOnDisplay: false,
          },
        },
      );
      expect(created.statusCode).toBe(201);
      const lair = (created.json() as { scene: SceneDetailDTO }).scene;
      expect(lair.visibilityMode).toBe('gm_only');
      expect(lair.tokens).toEqual([]);

      await delay(150);
      drain(gm);
      drain(player);
      drain(display);

      // WS activation publishes it to players and the display at once.
      sendTo(gm, {
        type: 'scene:activate',
        sceneId: lair.id,
        publishToPlayers: true,
        publishToDisplay: true,
      });

      const playerState = snapshotOf(
        await nextMessage(
          player,
          (m) => activeSceneIdOfSnapshot(m) === lair.id,
          'player activation snapshot',
        ),
      );
      expect(playerState.activeSceneId).toBe(lair.id);
      expect(playerState.campaign.activeSceneId).toBe(lair.id);
      expect(playerState.watchedSceneId).toBeNull();
      expect(playerState.scenes.map((scene) => scene.id)).toEqual([
        world.activeSceneId,
        lair.id,
      ]);
      expect(playerState.activeScene?.id).toBe(lair.id);
      expect(playerState.viewerRole).toBe('player');
      expect(playerState.campaign.inviteCode).toBeUndefined();
      expect(playerState.campaign.displayToken).toBeUndefined();
      expect(playerState.entities.map((entity) => entity.id)).toEqual([
        'e-visible',
      ]);
      expect(playerState.entities[0]?.gmNotes).toBeUndefined();
      expect(playerState.templates.map((template) => template.id)).toEqual([
        'tpl-1',
      ]);
      expect(playerState.members).toBeUndefined();
      expect(playerState.campaign.turnTracker.entries.map((e) => e.id)).toEqual([
        'turn-hero',
      ]);

      const displayState = snapshotOf(
        await nextMessage(
          display,
          (m) => activeSceneIdOfSnapshot(m) === lair.id,
          'display activation snapshot',
        ),
      );
      expect(displayState.scenes.map((scene) => scene.id)).toEqual([lair.id]);
      expect(displayState.activeScene?.id).toBe(lair.id);
      expect(displayState.viewerRole).toBe('display');
      expect(displayState.campaign.inviteCode).toBeUndefined();
      expect(displayState.campaign.displayToken).toBeUndefined();

      const gmState = snapshotOf(
        await nextMessage(
          gm,
          (m) => activeSceneIdOfSnapshot(m) === lair.id,
          'gm activation snapshot',
        ),
      );
      expect(gmState.scenes.map((scene) => scene.id).sort()).toEqual(
        [world.activeSceneId, world.hiddenSceneId, lair.id].sort(),
      );
      expect(gmState.campaign.inviteCode).toBe(world.inviteCode);
      expect(gmState.campaign.displayToken).toBe(world.displayToken);
      expect(
        gmState.campaign.turnTracker.entries.map((e) => e.id).sort(),
      ).toEqual(['turn-hero', 'turn-villain'].sort());
      expect(gmState.members?.map((member) => member.userId).sort()).toEqual(
        ['u-gm', 'u-player'].sort(),
      );
      expect(gmState.entities.map((entity) => entity.id).sort()).toEqual(
        ['e-hidden', 'e-visible'].sort(),
      );
      expect(gmState.entities.find((entity) => entity.id === 'e-hidden')?.gmNotes).toBe(
        'GM only notes',
      );
      expect(gmState.viewerRole).toBe('gm');

      // The promotion is persisted.
      const sceneRow = world.db.get(
        'SELECT visibility_mode, visible_on_display FROM scenes WHERE id = ?',
        lair.id,
      );
      expect(sceneRow?.visibility_mode).toBe('all_players');
      expect(Number(sceneRow?.visible_on_display)).toBe(1);
      const campaignRow = world.db.get(
        'SELECT active_scene_id FROM campaigns WHERE id = ?',
        world.campaignId,
      );
      expect(campaignRow?.active_scene_id).toBe(lair.id);

      // The public display REST endpoint agrees with the WS projection.
      const displayRest = await world.app.inject({
        method: 'GET',
        url: `/api/display/${world.campaignId}?token=${world.displayToken}`,
      });
      expect(displayRest.statusCode).toBe(200);
      const displayRestState = displayRest.json() as ProjectedCampaignState;
      expect(displayRestState.activeSceneId).toBe(lair.id);
      expect(displayRestState.scenes.map((scene) => scene.id)).toEqual([lair.id]);
      expect(displayRestState.viewerRole).toBe('display');
      expect(displayRestState.campaign.inviteCode).toBeUndefined();
    } finally {
      closeClients(sockets);
      await teardown(world);
    }
  });

  it('rejects invalid display tokens, non-members and anonymous upgrades', async () => {
    const world = await createWorld();
    const sockets: TestClient[] = [];
    try {
      // Wrong display token -> 403 before the handshake completes.
      const badDisplay = openSocket(
        `${world.base}/ws?campaignId=${world.campaignId}&displayToken=definitely-wrong`,
      );
      sockets.push(badDisplay);
      await expect(badDisplay.ready).rejects.toThrow(/403/);
      expect(badDisplay.history).toEqual([]);

      // Authenticated user who never joined the campaign -> 403.
      const intruder = openSocket(
        `${world.base}/ws?campaignId=${world.campaignId}`,
        { headers: { cookie: `rpg_session=${world.intruderToken}` } },
      );
      sockets.push(intruder);
      await expect(intruder.ready).rejects.toThrow(/403/);

      // No credentials at all -> 401.
      const anonymous = openSocket(
        `${world.base}/ws?campaignId=${world.campaignId}`,
      );
      sockets.push(anonymous);
      await expect(anonymous.ready).rejects.toThrow(/401/);

      // Unknown campaign -> 404.
      const ghost = openSocket(`${world.base}/ws?campaignId=missing-campaign`, {
        headers: { cookie: `rpg_session=${world.gmToken}` },
      });
      sockets.push(ghost);
      await expect(ghost.ready).rejects.toThrow(/404/);

      // The public display REST endpoint applies the same rules.
      expect(
        (
          await world.app.inject({
            method: 'GET',
            url: `/api/display/${world.campaignId}`,
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await world.app.inject({
            method: 'GET',
            url: `/api/display/${world.campaignId}?token=definitely-wrong`,
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await world.app.inject({
            method: 'GET',
            url: `/api/display/missing-campaign?token=${world.displayToken}`,
          })
        ).statusCode,
      ).toBe(404);

      const good = await world.app.inject({
        method: 'GET',
        url: `/api/display/${world.campaignId}?displayToken=${world.displayToken}`,
      });
      expect(good.statusCode).toBe(200);
      const goodState = good.json() as ProjectedCampaignState;
      expect(goodState.viewerRole).toBe('display');
      expect(goodState.scenes.map((scene) => scene.id)).toEqual([
        world.activeSceneId,
      ]);
    } finally {
      closeClients(sockets);
      await teardown(world);
    }
  });

  it('re-projects fog ops, filters turn tracker updates and clears the live scene on delete', async () => {
    const world = await createWorld();
    const sockets: TestClient[] = [];
    try {
      const { gm, player, display } = await connectTrio(world);
      sockets.push(gm, player, display);

      // A visible token on the live scene (inside the reveal circle).
      const token = await createToken(world, {
        name: 'Revealed Scout',
        x: 200,
        y: 200,
        visibilityMode: 'all_players',
        visibleOnDisplay: true,
      });
      const isSceneFrame = (m: ServerWsMessage) =>
        m.type === 'scene:updated' &&
        (m as SceneUpdatedMessage).scene?.id === world.activeSceneId;
      await nextMessage(player, isSceneFrame, 'player token create frame');
      await nextMessage(display, isSceneFrame, 'display token create frame');
      await nextMessage(gm, isSceneFrame, 'gm token create frame');
      drain(player);
      drain(display);
      drain(gm);

      // GM covers the whole map in fog again: the token must vanish from
      // the player/display projections while the GM keeps seeing it.
      sendTo(gm, {
        type: 'fog:op',
        sceneId: world.activeSceneId,
        operation: {
          id: 'op-blanket',
          mode: 'hide',
          shape: 'rect',
          x: 0,
          y: 0,
          width: 1920,
          height: 1080,
        },
      });
      const playerFogged = sceneUpdateOf(
        await nextMessage(
          player,
          (m) => m.type === 'scene:updated' && sceneTokensOf(m).length === 0,
          'player fog:op frame',
        ),
      );
      expect(playerFogged.scene?.tokens).toEqual([]);
      const displayFogged = sceneUpdateOf(
        await nextMessage(
          display,
          (m) => m.type === 'scene:updated' && sceneTokensOf(m).length === 0,
          'display fog:op frame',
        ),
      );
      expect(displayFogged.scene?.tokens).toEqual([]);
      const gmFogged = sceneUpdateOf(
        await nextMessage(gm, isSceneFrame, 'gm fog:op frame'),
      );
      expect(ids(gmFogged.scene?.tokens)).toEqual([token.id]);
      drain(player);
      drain(display);
      drain(gm);

      // Turn tracker updates are filtered per viewer on the way out.
      sendTo(gm, {
        type: 'turn_tracker:update',
        tracker: {
          round: 3,
          visibleToPlayers: false,
          visibleOnDisplay: false,
          entries: [
            {
              id: 'turn-new',
              label: 'Fresh Combatant',
              initiative: 12,
              entityId: null,
              tokenId: null,
              visibleToPlayers: true,
              active: true,
            },
          ],
        },
      });
      const playerTracker = (
        await nextMessage(
          player,
          (m) => m.type === 'turn_tracker:updated',
          'player turn_tracker:updated',
        )
      ) as Extract<ServerWsMessage, { type: 'turn_tracker:updated' }>;
      expect(playerTracker.tracker.entries).toEqual([]);
      const displayTracker = (
        await nextMessage(
          display,
          (m) => m.type === 'turn_tracker:updated',
          'display turn_tracker:updated',
        )
      ) as Extract<ServerWsMessage, { type: 'turn_tracker:updated' }>;
      expect(displayTracker.tracker.entries).toEqual([]);
      const gmTracker = (
        await nextMessage(
          gm,
          (m) => m.type === 'turn_tracker:updated',
          'gm turn_tracker:updated',
        )
      ) as Extract<ServerWsMessage, { type: 'turn_tracker:updated' }>;
      expect(gmTracker.tracker.round).toBe(3);
      expect(gmTracker.tracker.entries.map((entry) => entry.id)).toEqual([
        'turn-new',
      ]);
      drain(player);
      drain(display);
      drain(gm);

      // Deleting the live scene clears `active_scene_id` and resyncs every
      // client with a fresh snapshot.
      const deleted = await api(
        world,
        'DELETE',
        `/api/campaigns/${world.campaignId}/scenes/${world.activeSceneId}`,
        { token: world.gmToken },
      );
      expect(deleted.statusCode).toBe(200);
      expect((deleted.json() as { ok: boolean }).ok).toBe(true);

      const playerAfterDelete = snapshotOf(
        await nextMessage(
          player,
          (m) =>
            m.type === 'state:snapshot' &&
            (m as SnapshotMessage).state.campaign.activeSceneId === null,
          'player snapshot after delete',
        ),
      );
      expect(playerAfterDelete.activeSceneId).toBeNull();
      expect(playerAfterDelete.activeScene).toBeNull();
      expect(playerAfterDelete.scenes).toEqual([]);

      const displayAfterDelete = snapshotOf(
        await nextMessage(
          display,
          (m) =>
            m.type === 'state:snapshot' &&
            (m as SnapshotMessage).state.campaign.activeSceneId === null,
          'display snapshot after delete',
        ),
      );
      expect(displayAfterDelete.activeSceneId).toBeNull();
      expect(displayAfterDelete.scenes).toEqual([]);

      const gmAfterDelete = snapshotOf(
        await nextMessage(
          gm,
          (m) =>
            m.type === 'state:snapshot' &&
            (m as SnapshotMessage).state.campaign.activeSceneId === null,
          'gm snapshot after delete',
        ),
      );
      expect(gmAfterDelete.activeSceneId).toBeNull();
      expect(gmAfterDelete.activeScene).toBeNull();
      expect(gmAfterDelete.scenes.map((scene) => scene.id)).toEqual([
        world.hiddenSceneId,
      ]);

      // Persisted effects: the active pointer is cleared, the row and its
      // children are gone.
      const campaignRow = world.db.get(
        'SELECT active_scene_id FROM campaigns WHERE id = ?',
        world.campaignId,
      );
      expect(campaignRow?.active_scene_id).toBeNull();
      expect(
        world.db.get('SELECT id FROM scenes WHERE id = ?', world.activeSceneId),
      ).toBeUndefined();
      expect(
        world.db.count('SELECT id FROM tokens WHERE scene_id = ?', world.activeSceneId),
      ).toBe(0);

      // Deleting a non-existent scene answers 404 instead.
      expect(
        (
          await api(
            world,
            'DELETE',
            `/api/campaigns/${world.campaignId}/scenes/${world.activeSceneId}`,
            { token: world.gmToken },
          )
        ).statusCode,
      ).toBe(404);
    } finally {
      closeClients(sockets);
      await teardown(world);
    }
  });
});
