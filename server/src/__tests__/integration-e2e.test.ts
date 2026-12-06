/**
 * Task 8 gate: full end-to-end integration through the real composed app
 * (`buildApp`) — live HTTP server on `127.0.0.1:0`, live WebSocket hub, REST
 * auth/campaign/asset/template/entity/scene/visibility routes, the SPA static
 * fallback, and the export → import ZIP round-trip (spec Sections 2, 4 and 7).
 *
 * Scenario: a GM builds a campaign with a `gm_only` staged scene whose fog
 * hides a token; a player joins and (together with a token-authenticated
 * table display) proves the server-side visibility + fog stripping; activation
 * and a fog reveal then push the token live over the wire; finally the whole
 * campaign round-trips through a ZIP with remapped ids and byte-identical
 * uploads.
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, InjectResponse } from 'fastify';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  CampaignSummaryDTO,
  EntityTemplateDTO,
  ProjectedCampaignState,
  SceneDetailDTO,
  SceneSummaryDTO,
  ServerWsMessage,
  TokenDTO,
  UserDTO,
} from '@rpg-manager/shared';
import { buildApp, type BuiltApp } from '../app.js';
import { SESSION_COOKIE_NAME } from '../auth/middleware.js';
import { number as numCol, text as textCol, type Database, type SqlRow } from '../db/sqlite.js';

/** Smallest valid PNG — the exact bytes must survive upload + ZIP travel. */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

const BOUNDARY = '----rpgManagerTask8Boundary';
const GM_SECRET = 'Morbath secretly serves the marsh mother.';
const SPA_MARKER = 'RPG-MANAGER-SPA-STUB-INDEX';

const SHEET: EntityTemplateDTO['schema'] = [
  {
    id: 'core',
    title: 'Core',
    columns: 2,
    fields: [
      { key: 'strength', label: 'Strength', type: 'number', min: 3, max: 20 },
      { key: 'hit_points', label: 'Hit Points', type: 'resource' },
    ],
  },
  {
    id: 'gear',
    title: 'Gear',
    fields: [{ key: 'inventory', label: 'Inventory', type: 'inventory' }],
  },
];

/* --------------------------------------------------------------------------
 * HTTP + multipart helpers
 * ------------------------------------------------------------------------ */

function cookieHeader(token: string | undefined): Record<string, string> {
  return token ? { cookie: `${SESSION_COOKIE_NAME}=${token}` } : {};
}

function sessionToken(response: InjectResponse): string | undefined {
  const raw = response.headers['set-cookie'] as string | string[] | undefined;
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const entry of cookies) {
    const [name, ...rest] = entry.split(';')[0].split('=');
    if (name?.trim() === SESSION_COOKIE_NAME) return rest.join('=');
  }
  return undefined;
}

function multipartBody(input: {
  filename: string;
  contentType: string;
  data: Buffer;
}): Buffer {
  return Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${input.filename}"\r\nContent-Type: ${input.contentType}\r\n\r\n`,
      'utf8',
    ),
    input.data,
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`, 'utf8'),
  ]);
}

/* --------------------------------------------------------------------------
 * WS test client (frames are queued + matched by predicates)
 * ------------------------------------------------------------------------ */

interface Waiter {
  pred: (message: ServerWsMessage) => boolean;
  resolve: (message: ServerWsMessage) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface TestClient {
  ws: WebSocket;
  history: ServerWsMessage[];
  queue: ServerWsMessage[];
  waiters: Waiter[];
  ready: Promise<void>;
}

function openSocket(
  app: FastifyInstance,
  query: string,
  cookieToken?: string,
): TestClient {
  const address = app.server.address() as { address: string; port: number };
  const host = address.address === '::' ? '127.0.0.1' : address.address;
  const ws = new WebSocket(`ws://${host}:${address.port}/ws?${query}`, {
    ...(cookieToken ? { headers: { cookie: `${SESSION_COOKIE_NAME}=${cookieToken}` } } : {}),
  });
  const client: TestClient = {
    ws,
    history: [],
    queue: [],
    waiters: [],
    ready: Promise.resolve(),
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
      const waiter = client.waiters[i]!;
      if (waiter.pred(message)) {
        client.waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
        return;
      }
    }
    client.queue.push(message);
  });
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
    return Promise.resolve(message!);
  }
  return new Promise<ServerWsMessage>((resolve, reject) => {
    const waiter: Waiter = {
      pred,
      resolve,
      reject,
      timer: setTimeout(() => undefined, 0),
    };
    waiter.timer = setTimeout(() => {
      const index = client.waiters.indexOf(waiter);
      if (index !== -1) client.waiters.splice(index, 1);
      reject(
        new Error(
          `Timed out waiting for ${label}. Recent frames: ${JSON.stringify(
            client.history.slice(-3),
          ).slice(0, 400)}`,
        ),
      );
    }, timeoutMs);
    client.waiters.push(waiter);
  });
}

function snapshotOf(message: ServerWsMessage): ProjectedCampaignState {
  expect(message.type).toBe('state:snapshot');
  return (message as Extract<ServerWsMessage, { type: 'state:snapshot' }>).state;
}

function sceneFrameOf(message: ServerWsMessage): SceneDetailDTO | null {
  return message.type === 'scene:updated' ? message.scene : null;
}

function ids(items: { id: string }[] | undefined | null): string[] {
  return (items ?? []).map((item) => item.id).sort();
}

/** Any frame payload (updated scene detail or snapshot active scene) tokens. */
function liveTokenIds(message: ServerWsMessage): string[] {
  if (message.type === 'scene:updated') {
    return message.scene ? ids(message.scene.tokens) : [];
  }
  if (message.type === 'state:snapshot') {
    return ids(message.state.activeScene?.tokens);
  }
  return [];
}

function snapshotActiveSceneId(message: ServerWsMessage): string | null | undefined {
  return message.type === 'state:snapshot'
    ? message.state.activeSceneId
    : undefined;
}

/* --------------------------------------------------------------------------
 * Shared world (one composed app for the whole scenario)
 * ------------------------------------------------------------------------ */

interface World {
  built: BuiltApp;
  app: FastifyInstance;
  db: Database;
  dataDir: string;
  distDir: string;
  uploadsRoot: string;
}

let world: World;
const sockets: TestClient[] = [];

async function http(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  options: {
    token?: string;
    payload?: unknown;
    raw?: Buffer;
    contentType?: string;
  } = {},
): Promise<InjectResponse> {
  const headers: Record<string, string> = { ...cookieHeader(options.token) };
  if (options.raw) headers['content-type'] = `multipart/form-data; boundary=${BOUNDARY}`;
  else if (options.contentType) headers['content-type'] = options.contentType;
  return world.app.inject({
    method,
    url,
    headers,
    ...(options.raw
      ? { payload: options.raw }
      : options.payload !== undefined
        ? { payload: options.payload as Record<string, unknown> }
        : {}),
  });
}

async function registerUser(
  username: string,
  role: 'gm' | 'player',
): Promise<{ user: UserDTO; token: string }> {
  const response = await http('POST', '/api/auth/register', {
    payload: { username, password: 'longenoughpw', role },
  });
  expect(response.statusCode).toBe(201);
  const body = response.json() as { user: UserDTO };
  return { user: body.user, token: sessionToken(response)! };
}

beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'rpg-manager-task8-'));
  const distDir = join(dataDir, 'client-dist');
  mkdirSync(distDir, { recursive: true });
  writeFileSync(
    join(distDir, 'index.html'),
    `<!doctype html><html><body>${SPA_MARKER}</body></html>\n`,
    'utf8',
  );

  const built = await buildApp({
    dataDir,
    clientDistDir: distDir,
    host: '127.0.0.1',
    port: 0,
    allowGmSignup: true,
    cookieSecure: false,
    maxUploadMb: 4,
    sessionSecret: 'task8-integration-secret-0123456789abcdef-0123456789ab',
  });
  await built.app.listen({ host: '127.0.0.1', port: 0 });

  world = {
    built,
    app: built.app,
    db: built.db,
    dataDir,
    distDir,
    uploadsRoot: built.config.uploadsRoot,
  };
});

afterAll(async () => {
  for (const client of sockets) {
    try {
      client.ws.terminate();
    } catch {
      /* already gone */
    }
  }
  if (world) {
    await world.app.close();
    rmSync(world.dataDir, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------------------------
 * The scenario
 * ------------------------------------------------------------------------ */

describe('integration e2e: task-8 composed application', () => {
  interface Scenario {
    gm: { user: UserDTO; token: string };
    player: { user: UserDTO; token: string };
    campaignId: string;
    inviteCode: string;
    displayToken: string;
    landingSceneId: string;
    mapAssetId: string;
    templateId: string;
    entity: { id: string; portraitAssetId: string | null };
    stagingSceneId: string;
    token: TokenDTO;
    playerClient: TestClient;
    displayClient: TestClient;
  }

  let scenario: Scenario;

  it('serves the health probe through the composed app', async () => {
    const response = await http('GET', '/api/health');
    expect(response.statusCode).toBe(200);
    // #16: /api/health now reports DB readiness (spec Section 4.5).
    expect(response.json()).toEqual({ ok: true, status: 'ready', db: 'ok' });
  });

  it('step 1: GM registers, logs in, creates a campaign, uploads a map', async () => {
    const gm = await registerUser('warden_vex', 'gm');

    const login = await http('POST', '/api/auth/login', {
      payload: { username: 'WARDEN_VEX', password: 'longenoughpw' },
    });
    expect(login.statusCode).toBe(200);
    const gmToken = sessionToken(login) ?? gm.token;
    expect(gmToken).toBeTruthy();

    const created = await http('POST', '/api/campaigns', {
      token: gmToken,
      payload: { name: 'Ashes of Alderfen', description: 'Haunted marsh one-shot' },
    });
    expect(created.statusCode).toBe(201);
    const campaign = created.json() as { campaign: CampaignSummaryDTO };
    expect(campaign.campaign.inviteCode).toMatch(/^[A-Z2-9]{8}$/);
    expect(campaign.campaign.displayToken).toBeTruthy();

    const upload = await http('POST', `/api/campaigns/${campaign.campaign.id}/assets`, {
      token: gmToken,
      raw: multipartBody({ filename: 'battlemap.png', contentType: 'image/png', data: PNG_BYTES }),
    });
    expect(upload.statusCode).toBe(201);
    const asset = upload.json() as { asset: { id: string; storageRelPath: string } };
    expect(
      Buffer.compare(
        readFileSync(join(world.uploadsRoot, asset.asset.storageRelPath)),
        PNG_BYTES,
      ),
    ).toBe(0);

    const scenes = await http('GET', `/api/campaigns/${campaign.campaign.id}/scenes`, {
      token: gmToken,
    });
    expect(scenes.statusCode).toBe(200);
    const list = (scenes.json() as { scenes: SceneSummaryDTO[] }).scenes;
    expect(list).toHaveLength(1);
    expect(list[0]!.name).toBe('Landing Scene');

    scenario = {
      gm: { user: gm.user, token: gmToken },
      // Filled in step 3; placeholders keep the type honest.
      player: { user: gm.user, token: gmToken },
      campaignId: campaign.campaign.id,
      inviteCode: campaign.campaign.inviteCode!,
      displayToken: campaign.campaign.displayToken!,
      landingSceneId: list[0]!.id,
      mapAssetId: asset.asset.id,
      templateId: '',
      entity: { id: '', portraitAssetId: null },
      stagingSceneId: '',
      token: undefined as unknown as TokenDTO,
      playerClient: undefined as unknown as TestClient,
      displayClient: undefined as unknown as TestClient,
    };
  });

  it('step 2: GM authors template + entity, stages a fogged gm_only scene with a token', async () => {
    const { gm, campaignId, mapAssetId } = scenario;

    const template = await http('POST', `/api/campaigns/${campaignId}/templates`, {
      token: gm.token,
      payload: {
        name: 'Marsh Revenant',
        category: 'character',
        description: 'Drowned noble shell',
        schema: SHEET,
      },
    });
    expect(template.statusCode).toBe(201);
    scenario.templateId = (template.json() as { template: EntityTemplateDTO }).template.id;

    const staging = await http('POST', `/api/campaigns/${campaignId}/scenes`, {
      token: gm.token,
      payload: {
        name: 'Sunken Crypt (staging)',
        mapType: 'battle',
        width: 1600,
        height: 1200,
        backgroundAssetId: mapAssetId,
        // Fog enabled with everything hidden: no reveal operations yet.
        fog: { enabled: true, defaultHidden: true, operations: [] },
        visibilityMode: 'gm_only',
        visibleOnDisplay: false,
      },
    });
    expect(staging.statusCode).toBe(201);
    scenario.stagingSceneId = (staging.json() as { scene: SceneDetailDTO }).scene.id;

    const entity = await http('POST', `/api/campaigns/${campaignId}/entities`, {
      token: gm.token,
      payload: {
        name: 'Morbath the Tide',
        category: 'character',
        templateId: scenario.templateId,
        portraitAssetId: mapAssetId,
        data: {
          strength: 16,
          hit_points: { current: 44, max: 60 },
          inventory: [{ id: 'trident', name: 'Drowned Trident', quantity: 1, weight: 4 }],
        },
        gmNotes: GM_SECRET,
        tags: ['villain', 'undead'],
        visibilityMode: 'all_players',
        visibleOnDisplay: true,
      },
    });
    expect(entity.statusCode).toBe(201);
    const createdEntity = (entity.json() as { entity: { id: string; portraitAssetId: string | null } })
      .entity;
    scenario.entity = {
      id: createdEntity.id,
      portraitAssetId: createdEntity.portraitAssetId,
    };
    expect(createdEntity.portraitAssetId).toBe(mapAssetId);

    const token = await http(
      'POST',
      `/api/campaigns/${campaignId}/scenes/${scenario.stagingSceneId}/tokens`,
      {
        token: gm.token,
        payload: {
          name: 'Morbath the Tide',
          entityId: scenario.entity.id,
          imageAssetId: mapAssetId,
          x: 480,
          y: 360,
          sizeCells: 1,
          visibilityMode: 'all_players',
          visibleOnDisplay: true,
        },
      },
    );
    expect(token.statusCode).toBe(201);
    scenario.token = (token.json() as { token: TokenDTO }).token;

    // Sanity: the GM sees the staged scene and its fogged token.
    const gmDetail = await http(
      'GET',
      `/api/campaigns/${campaignId}/scenes/${scenario.stagingSceneId}`,
      { token: gm.token },
    );
    expect(gmDetail.statusCode).toBe(200);
    const gmScene = (gmDetail.json() as { scene: SceneDetailDTO }).scene;
    expect(gmScene.fog.enabled).toBe(true);
    expect(gmScene.fog.defaultHidden).toBe(true);
    expect(ids(gmScene.tokens)).toEqual([scenario.token.id]);
  });

  it('step 3: player joins via invite code and player + display WS clients connect', async () => {
    const player = await registerUser('tim_player', 'player');
    const joined = await http('POST', '/api/campaigns/join', {
      token: player.token,
      payload: { inviteCode: scenario.inviteCode.toLowerCase() },
    });
    expect(joined.statusCode).toBe(200);
    scenario.player = player;

    scenario.playerClient = openSocket(
      world.app,
      `campaignId=${scenario.campaignId}`,
      player.token,
    );
    scenario.displayClient = openSocket(
      world.app,
      `campaignId=${scenario.campaignId}&displayToken=${scenario.displayToken}`,
    );
    sockets.push(scenario.playerClient, scenario.displayClient);
    await Promise.all([scenario.playerClient.ready, scenario.displayClient.ready]);
  });

  it('step 4: player & display never see the staged scene, its token or the GM notes', async () => {
    const playerState = snapshotOf(
      await nextMessage(
        scenario.playerClient,
        (m) => m.type === 'state:snapshot',
        'player initial snapshot',
      ),
    );
    const displayState = snapshotOf(
      await nextMessage(
        scenario.displayClient,
        (m) => m.type === 'state:snapshot',
        'display initial snapshot',
      ),
    );

    // Scenes: only the live landing scene; the gm_only staging scene is gone.
    expect(playerState.scenes.map((scene) => scene.id)).toEqual([scenario.landingSceneId]);
    expect(displayState.scenes.map((scene) => scene.id)).toEqual([scenario.landingSceneId]);
    expect(playerState.activeScene?.id).toBe(scenario.landingSceneId);
    expect(displayState.activeScene?.id).toBe(scenario.landingSceneId);

    // Entities are visible (all_players) but stripped of the private column.
    const playerEntity = playerState.entities.find((entity) => entity.id === scenario.entity.id);
    expect(playerEntity).toBeTruthy();
    expect('gmNotes' in (playerEntity ?? {})).toBe(false);

    // Nothing on the wire references the hidden ids or the GM secret.
    const blob = JSON.stringify([...scenario.playerClient.history, ...scenario.displayClient.history]);
    expect(blob).not.toContain(GM_SECRET);
    expect(blob).not.toContain(scenario.stagingSceneId);
    expect(blob).not.toContain(scenario.token.id);

    // REST agrees: the player cannot read the staged scene or hidden notes.
    const scenes = await http('GET', `/api/campaigns/${scenario.campaignId}/scenes`, {
      token: scenario.player.token,
    });
    expect((scenes.json() as { scenes: SceneSummaryDTO[] }).scenes.map((s) => s.id)).toEqual([
      scenario.landingSceneId,
    ]);
    const hidden = await http(
      'GET',
      `/api/campaigns/${scenario.campaignId}/scenes/${scenario.stagingSceneId}`,
      { token: scenario.player.token },
    );
    expect(hidden.statusCode).toBe(403);
    const entities = await http('GET', `/api/campaigns/${scenario.campaignId}/entities`, {
      token: scenario.player.token,
    });
    expect(entities.payload).not.toContain(GM_SECRET);
    const viaDisplay = await http(
      'GET',
      `/api/display/${scenario.campaignId}?token=${scenario.displayToken}`,
    );
    expect(viaDisplay.statusCode).toBe(200);
    expect(viaDisplay.payload).not.toContain(GM_SECRET);
    expect(viaDisplay.payload).not.toContain(scenario.token.id);
  });

  it('step 5: activation + fog reveal stream the live scene and token to player & display', async () => {
    const { gm, campaignId, stagingSceneId, playerClient, displayClient } = scenario;
    playerClient.queue.length = 0;
    displayClient.queue.length = 0;

    const activated = await http(
      'POST',
      `/api/campaigns/${campaignId}/scenes/${stagingSceneId}/activate`,
      { token: gm.token, payload: { publishToPlayers: true, publishToDisplay: true } },
    );
    expect(activated.statusCode).toBe(200);

    // Both viewers resync onto the newly live scene — still no token: the fog
    // (`defaultHidden: true`, zero operations) swallows the whole map.
    const isActivation = (m: ServerWsMessage) => snapshotActiveSceneId(m) === stagingSceneId;
    const playerAfterActivate = snapshotOf(
      await nextMessage(playerClient, isActivation, 'player activate snapshot'),
    );
    const displayAfterActivate = snapshotOf(
      await nextMessage(displayClient, isActivation, 'display activate snapshot'),
    );
    expect(playerAfterActivate.activeScene?.id).toBe(stagingSceneId);
    expect(playerAfterActivate.activeScene?.tokens).toEqual([]);
    expect(playerAfterActivate.scenes.map((scene) => scene.id)).toContain(stagingSceneId);
    expect(displayAfterActivate.scenes.map((scene) => scene.id)).toEqual([stagingSceneId]);
    expect(displayAfterActivate.activeScene?.tokens).toEqual([]);

    // GM punches a fog rect revealing the token at (480, 360) over REST, which
    // flows through the hub into per-viewer scene broadcasts.
    const revealed = await http(
      'PATCH',
      `/api/campaigns/${campaignId}/scenes/${stagingSceneId}`,
      {
        token: gm.token,
        payload: {
          fog: {
            enabled: true,
            defaultHidden: true,
            operations: [
              { id: 'op-e2e-reveal', mode: 'reveal', shape: 'rect', x: 380, y: 260, width: 200, height: 200 },
            ],
          },
        },
      },
    );
    expect(revealed.statusCode).toBe(200);

    const showsToken = (m: ServerWsMessage) => liveTokenIds(m).includes(scenario.token.id);
    const playerReveal = await nextMessage(playerClient, showsToken, 'player fog reveal');
    const displayReveal = await nextMessage(displayClient, showsToken, 'display fog reveal');

    const playerScene = sceneFrameOf(playerReveal);
    expect(playerScene?.id).toBe(stagingSceneId);
    const playerToken = playerScene?.tokens.find((token) => token.id === scenario.token.id);
    expect(playerToken).toMatchObject({ x: 480, y: 360, entityId: scenario.entity.id });
    expect(playerScene?.fog.operations.map((op) => op.id)).toContain('op-e2e-reveal');

    const displayScene = sceneFrameOf(displayReveal);
    expect(
      displayScene?.tokens.find((token) => token.id === scenario.token.id),
    ).toBeTruthy();

    // And the still-hidden parts of the map stay hidden from non-GMs.
    const blob = JSON.stringify([playerReveal, displayReveal]);
    expect(blob).not.toContain(GM_SECRET);
  });

  it('step 6: ZIP export → import remaps ids and preserves the campaign bit-for-bit', async () => {
    const { gm, campaignId, templateId, mapAssetId } = scenario;

    const exported = await http('GET', `/api/campaigns/${campaignId}/export`, {
      token: gm.token,
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers['content-type']).toContain('application/zip');
    expect(exported.rawPayload.subarray(0, 2).toString('ascii')).toBe('PK');

    const imported = await http('POST', '/api/campaigns/import', {
      token: gm.token,
      raw: multipartBody({ filename: 'ashes.zip', contentType: 'application/zip', data: exported.rawPayload }),
    });
    expect(imported.statusCode).toBe(201);
    const fresh = (imported.json() as { campaign: CampaignSummaryDTO & { ownerGmId: string } })
      .campaign;
    expect(fresh.id).toBeTruthy();
    expect(fresh.id).not.toBe(campaignId);
    expect(fresh.name).toBe('Ashes of Alderfen');
    expect(fresh.ownerGmId).toBe(gm.user.id);
    expect(fresh.inviteCode).not.toBe(scenario.inviteCode);
    expect(fresh.displayToken).not.toBe(scenario.displayToken);

    const db = world.db;
    const rowsOf = (table: string): SqlRow[] =>
      db.all(`SELECT * FROM ${table} WHERE campaign_id = ? ORDER BY created_at`, fresh.id);

    const sourceIds = new Set<string>([
      campaignId,
      ...db.all('SELECT id FROM entity_templates WHERE campaign_id = ?', campaignId).map((r) => textCol(r, 'id')),
      ...db.all('SELECT id FROM entities WHERE campaign_id = ?', campaignId).map((r) => textCol(r, 'id')),
      ...db.all('SELECT id FROM scenes WHERE campaign_id = ?', campaignId).map((r) => textCol(r, 'id')),
      ...db.all('SELECT id FROM tokens WHERE campaign_id = ?', campaignId).map((r) => textCol(r, 'id')),
      ...db.all('SELECT id FROM assets WHERE campaign_id = ?', campaignId).map((r) => textCol(r, 'id')),
    ]);

    const templates = rowsOf('entity_templates');
    const entities = rowsOf('entities');
    const scenes = rowsOf('scenes');
    const tokens = rowsOf('tokens');
    const assets = rowsOf('assets');
    const allNewIds = [
      fresh.id,
      ...templates.map((r) => textCol(r, 'id')),
      ...entities.map((r) => textCol(r, 'id')),
      ...scenes.map((r) => textCol(r, 'id')),
      ...tokens.map((r) => textCol(r, 'id')),
      ...assets.map((r) => textCol(r, 'id')),
    ];
    for (const id of allNewIds) {
      expect(sourceIds.has(id), `${id} must have been remapped`).toBe(false);
    }

    // Structure survives: presets + custom template, 1 entity, 2 scenes, 1 token.
    expect(templates).toHaveLength(4);
    expect(entities).toHaveLength(1);
    expect(scenes).toHaveLength(2);
    expect(tokens).toHaveLength(1);
    expect(assets).toHaveLength(1);
    expect(db.count('SELECT COUNT(*) FROM campaign_members WHERE campaign_id = ?', fresh.id)).toBe(1);

    const newTemplate = templates.find((row) => textCol(row, 'name') === 'Marsh Revenant')!;
    expect(newTemplate).toBeTruthy();
    const sourceTemplate = db.get(
      'SELECT schema_json FROM entity_templates WHERE id = ?',
      templateId,
    )!;
    expect(newTemplate.schema_json).toBe(sourceTemplate.schema_json);
    expect(textCol(newTemplate, 'category')).toBe('character');

    const newEntity = entities[0]!;
    expect(textCol(newEntity, 'gm_notes')).toBe(GM_SECRET);
    expect(String(newEntity.data_json)).toContain('Drowned Trident');
    expect(textCol(newEntity, 'template_id')).toBe(textCol(newTemplate, 'id'));
    expect(textCol(newEntity, 'visibility_mode')).toBe('all_players');

    const newStaging = scenes.find(
      (row) => textCol(row, 'name') === 'Sunken Crypt (staging)',
    )!;
    expect(newStaging).toBeTruthy();
    // Step 5 activated it with publish flags, so the scene is now public.
    expect(textCol(newStaging, 'visibility_mode')).toBe('all_players');
    expect(Number(newStaging.visible_on_display)).toBe(1);
    expect(String(newStaging.fog_json)).toContain('"enabled":true');
    expect(String(newStaging.fog_json)).toContain('op-e2e-reveal');
    const newToken = tokens[0]!;
    expect(textCol(newToken, 'scene_id')).toBe(textCol(newStaging, 'id'));
    expect(textCol(newToken, 'entity_id')).toBe(textCol(newEntity, 'id'));
    expect(numCol(newToken, 'x')).toBe(480);
    expect(numCol(newToken, 'y')).toBe(360);

    const newAsset = assets[0]!;
    const newAssetId = textCol(newAsset, 'id');
    expect(textCol(newAsset, 'storage_rel_path')).toBe(`${fresh.id}/${newAssetId}.png`);
    expect(textCol(newEntity, 'portrait_asset_id')).toBe(newAssetId);
    expect(textCol(newToken, 'image_asset_id')).toBe(newAssetId);
    expect(Number(newAsset.size_bytes)).toBe(PNG_BYTES.byteLength);
    expect(
      Buffer.compare(
        readFileSync(join(world.uploadsRoot, String(newAsset.storage_rel_path))),
        PNG_BYTES,
      ),
    ).toBe(0);

    const fetchAsset = await http('GET', `/api/assets/${newAssetId}`, { token: gm.token });
    expect(fetchAsset.statusCode).toBe(200);
    expect(Buffer.compare(fetchAsset.rawPayload, PNG_BYTES)).toBe(0);

    // The importing GM reads everything back through the normal API.
    const readBack = await http('GET', `/api/campaigns/${fresh.id}/entities`, {
      token: gm.token,
    });
    expect(readBack.statusCode).toBe(200);
    expect(readBack.payload).toContain(GM_SECRET);
    const importScenes = await http('GET', `/api/campaigns/${fresh.id}/scenes`, {
      token: gm.token,
    });
    expect(
      (importScenes.json() as { scenes: SceneSummaryDTO[] }).scenes.map((scene) => scene.name).sort(),
    ).toEqual(['Landing Scene', 'Sunken Crypt (staging)']);
    // The token survives in the imported campaign too.
    const importedTokenDetail = await http(
      'GET',
      `/api/campaigns/${fresh.id}/scenes/${textCol(newStaging, 'id')}`,
      { token: gm.token },
    );
    expect(
      ids((importedTokenDetail.json() as { scene: SceneDetailDTO }).scene.tokens),
    ).toEqual([textCol(newToken, 'id')]);

    // Source campaign is untouched by the import (and the map asset is known).
    expect(mapAssetId).toBeTruthy();
    expect(db.get('SELECT id FROM campaigns WHERE id = ?', campaignId)).toBeTruthy();
  });

  it('serves the built SPA with history-API fallback for deep links', async () => {
    for (const url of [
      '/',
      `/display/${scenario.campaignId}?token=${scenario.displayToken}`,
      `/campaigns/${scenario.campaignId}`,
    ]) {
      const response = await http('GET', url);
      expect(response.statusCode, url).toBe(200);
      expect(response.payload, url).toContain(SPA_MARKER);
      expect(String(response.headers['content-type']), url).toContain('text/html');
    }

    const apiMissing = await http('GET', '/api/definitely-not-a-route');
    expect(apiMissing.statusCode).toBe(404);
    expect(apiMissing.json()).toEqual({ error: 'not_found', message: 'Not found' });

    const wsMissing = await http('GET', '/ws?campaignId=nope');
    expect(wsMissing.statusCode).toBe(404);
    expect(wsMissing.json()).toEqual({ error: 'not_found', message: 'Not found' });

    const postMissing = await http('POST', '/api/definitely-not-a-route', {
      payload: { nope: true },
    });
    expect(postMissing.statusCode).toBe(404);
    expect(postMissing.json()).toEqual({ error: 'not_found', message: 'Not found' });
  });
});
