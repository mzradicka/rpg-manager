/**
 * Task 4 gate: entity templates, entities + granular visibility rules, and the
 * ZIP export/import round-trip (spec Sections 3, 4 and 7).
 *
 * Scene/token/drawing/pin routes belong to `task-5`, so this suite seeds those
 * rows directly through SQLite and exercises everything this task owns.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import Fastify, {
  type FastifyInstance,
  type LightMyRequestResponse as InjectResponse,
} from 'fastify';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  CampaignExportBundle,
  EntityDTO,
  EntityTemplateDTO,
  TemplateSection,
  UserDTO,
  VisibilityMode,
  VisibilityRuleDTO,
} from '@rpg-manager/shared';
import { generateId } from '../auth/crypto.js';
import { SESSION_COOKIE_NAME } from '../auth/middleware.js';
import { loadConfig, type ServerConfig } from '../config.js';
import { DEFAULT_FOG_STATE, DEFAULT_GRID_CONFIG, initSchema } from '../db/schema.js';
import { jsonToSql, openDatabase, type Database } from '../db/sqlite.js';
import { assetRoutes } from '../routes/assets.js';
import { authRoutes } from '../routes/auth.js';
import { campaignRoutes } from '../routes/campaigns.js';
import { entityRoutes } from '../routes/entities.js';
import { exportImportRoutes } from '../routes/exportImport.js';
import { templateRoutes } from '../routes/templates.js';
import {
  getTargetVisibility,
  loadCampaignVisibilityMap,
  PermissionError,
  setTargetVisibility,
  visibilityKey,
} from '../services/permissions.js';
import { validateTemplateSchema } from '../services/templates.js';
import {
  exportCampaignZip,
  importCampaignZip,
  isUnsafeArchivePath,
} from '../services/exportImport.js';

/** Smallest valid PNG payload (keyed by MIME, not by bytes, on upload). */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

/** A second, distinct binary so byte equality proves the right file travelled. */
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x1a, 0x00, 0x00, 0x00]),
  Buffer.from('WEBPVP8 ', 'ascii'),
  Buffer.from([0x0a, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]),
]);

const BOUNDARY = '----rpgManagerTask4Boundary';

const SHEET: TemplateSection[] = [
  {
    id: 'core',
    title: 'Core',
    columns: 2,
    fields: [
      { key: 'strength', label: 'Strength', type: 'number', min: 3, max: 20, defaultValue: 10 },
      {
        key: 'hit_points',
        label: 'Hit Points',
        type: 'resource',
        defaultValue: { current: 10, max: 10 },
      },
    ],
  },
  {
    id: 'gear',
    title: 'Gear & Allegiance',
    fields: [
      { key: 'inventory', label: 'Inventory', type: 'inventory', defaultValue: [] },
      { key: 'allegiance', label: 'Allegiance', type: 'select', options: ['Crown', 'Guild'] },
    ],
  },
];

const MORBATH_NOTES = 'Secretly serves the marsh mother; flees at half HP.';

/* --------------------------------------------------------------------------
 * Harness
 * ------------------------------------------------------------------------ */

interface Harness {
  app: FastifyInstance;
  db: Database;
  config: ServerConfig;
  dataDir: string;
  entityEvents: Array<{ campaignId: string; entityId: string }>;
  visibilityEvents: string[];
}

async function createHarness(): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'rpg-manager-task4-'));
  const config = loadConfig({
    dataDir,
    env: {},
    allowGmSignup: true,
    sessionSecret: 'task4'.repeat(13),
    maxUploadMb: 4,
  });

  const db = openDatabase(config.dbPath);
  initSchema(db);

  const entityEvents: Harness['entityEvents'] = [];
  const visibilityEvents: string[] = [];

  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(multipart, {
    limits: { fileSize: config.maxUploadMb * 1024 * 1024 },
  });
  await app.register(authRoutes, { db, config });
  await app.register(campaignRoutes, { db, config });
  await app.register(assetRoutes, { db, config });
  await app.register(templateRoutes, { db, config });
  await app.register(entityRoutes, {
    db,
    config,
    onEntityUpdated: (campaignId, entityId) => {
      entityEvents.push({ campaignId, entityId });
    },
    onVisibilityUpdated: (campaignId) => {
      visibilityEvents.push(campaignId);
    },
  });
  await app.register(exportImportRoutes, { db, config });
  await app.ready();

  return { app, db, config, dataDir, entityEvents, visibilityEvents };
}

async function destroy(harness: Harness): Promise<void> {
  await harness.app.close();
  harness.db.close();
  rmSync(harness.dataDir, { recursive: true, force: true });
}

interface Call {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
  token?: string;
  payload?: unknown;
  raw?: Buffer;
  headers?: Record<string, string>;
}

function http(harness: Harness, input: Call): Promise<InjectResponse> {
  const headers: Record<string, string> = { ...(input.headers ?? {}) };
  if (input.token) headers.cookie = `${SESSION_COOKIE_NAME}=${input.token}`;
  return harness.app.inject({
    method: input.method,
    url: input.url,
    headers,
    ...(input.raw
      ? { payload: input.raw }
      : input.payload !== undefined
        ? { payload: input.payload as Record<string, unknown> }
        : {}),
  });
}

function json<T>(response: InjectResponse): T {
  return response.json() as T;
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

async function register(
  harness: Harness,
  username: string,
  role: 'gm' | 'player',
): Promise<{ user: UserDTO; token: string }> {
  const response = await http(harness, {
    method: 'POST',
    url: '/api/auth/register',
    payload: { username, password: 'longenoughpw', role },
  });
  expect(response.statusCode).toBe(201);
  return { user: json<{ user: UserDTO }>(response).user, token: sessionToken(response)! };
}

interface CampaignFixture {
  id: string;
  inviteCode: string;
  displayToken: string;
}

async function newCampaign(
  harness: Harness,
  token: string,
  name = 'Ashes of Alderfen',
): Promise<CampaignFixture> {
  const response = await http(harness, {
    method: 'POST',
    url: '/api/campaigns',
    token,
    payload: { name, description: 'A haunted marsh campaign' },
  });
  expect(response.statusCode).toBe(201);
  return json<{ campaign: CampaignFixture }>(response).campaign;
}

async function joinCampaign(
  harness: Harness,
  token: string,
  inviteCode: string,
): Promise<void> {
  const response = await http(harness, {
    method: 'POST',
    url: '/api/campaigns/join',
    token,
    payload: { inviteCode },
  });
  expect(response.statusCode).toBe(200);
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

async function uploadAsset(
  harness: Harness,
  campaignId: string,
  token: string,
  data = PNG_BYTES,
  filename = 'portrait.png',
  contentType = 'image/png',
): Promise<string> {
  const response = await http(harness, {
    method: 'POST',
    url: `/api/campaigns/${campaignId}/assets`,
    token,
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    raw: multipartBody({ filename, contentType, data }),
  });
  expect(response.statusCode).toBe(201);
  return json<{ asset: { id: string } }>(response).asset.id;
}

async function importViaUpload(
  harness: Harness,
  token: string,
  data: Buffer,
  filename = 'bundle.zip',
  contentType = 'application/zip',
): Promise<InjectResponse> {
  return http(harness, {
    method: 'POST',
    url: '/api/campaigns/import',
    token,
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    raw: multipartBody({ filename, contentType, data }),
  });
}

async function setVisibility(
  harness: Harness,
  token: string,
  campaignId: string,
  input: {
    targetType: string;
    targetId: string;
    visibilityMode: VisibilityMode;
    visibleOnDisplay?: boolean;
    rules?: VisibilityRuleDTO[];
  },
): Promise<InjectResponse> {
  return http(harness, {
    method: 'PUT',
    url: `/api/campaigns/${campaignId}/visibility`,
    token,
    payload: { visibleOnDisplay: false, rules: [], ...input },
  });
}

/* --------------------------------------------------------------------------
 * Direct DB seeders (the scene routes belong to task-5)
 * ------------------------------------------------------------------------ */

function nowIso(): string {
  return new Date().toISOString();
}

function insertScene(
  db: Database,
  input: {
    campaignId: string;
    name: string;
    parentSceneId?: string | null;
    mapType?: 'world' | 'battle' | 'theater';
    width?: number;
    height?: number;
    backgroundAssetId?: string | null;
    grid?: Partial<GridConfigLike>;
    fog?: Partial<FogLike>;
    visibilityMode?: VisibilityMode;
    visibleOnDisplay?: boolean;
    sortOrder?: number;
  },
): string {
  const id = generateId();
  const timestamp = nowIso();
  db.prepare(
    `INSERT INTO scenes
       (id, campaign_id, parent_scene_id, name, map_type, width, height, background_color,
        background_asset_id, grid_json, fog_json, visibility_mode, visible_on_display,
        sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '#0d1117', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.campaignId,
    input.parentSceneId ?? null,
    input.name,
    input.mapType ?? 'battle',
    input.width ?? 1920,
    input.height ?? 1080,
    input.backgroundAssetId ?? null,
    jsonToSql({ ...DEFAULT_GRID_CONFIG, ...input.grid }),
    jsonToSql({ ...DEFAULT_FOG_STATE, ...input.fog }),
    input.visibilityMode ?? 'all_players',
    input.visibleOnDisplay === false ? 0 : 1,
    input.sortOrder ?? 0,
    timestamp,
    timestamp,
  );
  return id;
}

type GridConfigLike = typeof DEFAULT_GRID_CONFIG;
type FogLike = typeof DEFAULT_FOG_STATE;

function insertToken(
  db: Database,
  input: {
    campaignId: string;
    sceneId: string;
    entityId?: string | null;
    name: string;
    x: number;
    y: number;
    imageAssetId?: string | null;
    visibilityMode?: VisibilityMode;
    visibleOnDisplay?: boolean;
    locked?: boolean;
  },
): string {
  const id = generateId();
  const timestamp = nowIso();
  db.prepare(
    `INSERT INTO tokens
       (id, campaign_id, scene_id, entity_id, owner_user_id, name, image_asset_id, x, y,
        size_cells, rotation, color, show_label, locked, visibility_mode, visible_on_display,
        meta_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, 2, 90, '#f59e0b', 1, ?, ?, ?, '{"notes":"elite"}', ?, ?)`,
  ).run(
    id,
    input.campaignId,
    input.sceneId,
    input.entityId ?? null,
    input.name,
    input.imageAssetId ?? null,
    input.x,
    input.y,
    input.locked ? 1 : 0,
    input.visibilityMode ?? 'all_players',
    input.visibleOnDisplay ? 1 : 0,
    timestamp,
    timestamp,
  );
  return id;
}

function insertDrawing(
  db: Database,
  input: {
    campaignId: string;
    sceneId: string;
    kind?: 'freehand' | 'rect' | 'circle' | 'arrow' | 'text';
    data: Record<string, unknown>;
    visibilityMode?: VisibilityMode;
    visibleOnDisplay?: boolean;
  },
): string {
  const id = generateId();
  db.prepare(
    `INSERT INTO drawings
       (id, campaign_id, scene_id, created_by_user_id, kind, data_json,
        visibility_mode, visible_on_display, created_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.campaignId,
    input.sceneId,
    input.kind ?? 'rect',
    jsonToSql(input.data),
    input.visibilityMode ?? 'all_players',
    input.visibleOnDisplay === false ? 0 : 1,
    nowIso(),
  );
  return id;
}

function insertPin(
  db: Database,
  input: {
    campaignId: string;
    sceneId: string;
    x: number;
    y: number;
    label: string;
    description?: string;
    linkType?: 'none' | 'scene' | 'entity';
    targetSceneId?: string | null;
    targetEntityId?: string | null;
    visibilityMode?: VisibilityMode;
    visibleOnDisplay?: boolean;
  },
): string {
  const id = generateId();
  db.prepare(
    `INSERT INTO map_pins
       (id, campaign_id, scene_id, x, y, label, description, icon, color, link_type,
        target_scene_id, target_entity_id, visibility_mode, visible_on_display, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'portal', '#f59e0b', ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.campaignId,
    input.sceneId,
    input.x,
    input.y,
    input.label,
    input.description ?? '',
    input.linkType ?? 'none',
    input.targetSceneId ?? null,
    input.targetEntityId ?? null,
    input.visibilityMode ?? 'gm_only',
    input.visibleOnDisplay ? 1 : 0,
    nowIso(),
  );
  return id;
}

function insertStrangerUser(db: Database, username = 'stranger_soul'): string {
  const id = generateId();
  db.prepare(
    'INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(id, username, 'salt:hash', 'player', nowIso());
  return id;
}

function rowsOf(db: Database, campaignId: string, table: string): Array<Record<string, unknown>> {
  return db.all(`SELECT * FROM ${table} WHERE campaign_id = ?`, campaignId) as Array<
    Record<string, unknown>
  >;
}

function idsOf(db: Database, campaignId: string, table: string): string[] {
  return rowsOf(db, campaignId, table).map((row) => String(row.id));
}

function countOf(db: Database, campaignId: string, table: string): number {
  return db.count(`SELECT COUNT(*) FROM ${table} WHERE campaign_id = ?`, campaignId);
}

function countAll(db: Database, table: string): number {
  return db.count(`SELECT COUNT(*) FROM ${table}`);
}

/* --------------------------------------------------------------------------
 * Shared campaign fixture
 * ------------------------------------------------------------------------ */

interface RichFixture {
  harness: Harness;
  gm: { user: UserDTO; token: string };
  player: { user: UserDTO; token: string };
  campaign: CampaignFixture;
  templateId: string;
  pngAssetId: string;
  webpAssetId: string;
  hiddenEntityId: string;
  heroEntityId: string;
  worldSceneId: string;
  cryptSceneId: string;
  tokenId: string;
  drawingId: string;
  scenePinId: string;
  entityPinId: string;
}

async function createRichCampaign(): Promise<RichFixture> {
  const harness = await createHarness();
  const gm = await register(harness, 'warden_vex', 'gm');
  const player = await register(harness, 'tim_player', 'player');
  const campaign = await newCampaign(harness, gm.token);
  await joinCampaign(harness, player.token, campaign.inviteCode);

  const templateResponse = await http(harness, {
    method: 'POST',
    url: `/api/campaigns/${campaign.id}/templates`,
    token: gm.token,
    payload: {
      name: 'Marsh Revenant',
      category: 'npc',
      description: 'Drowned noble shell',
      schema: SHEET,
    },
  });
  expect(templateResponse.statusCode).toBe(201);
  const templateId = json<{ template: EntityTemplateDTO }>(templateResponse).template.id;

  const pngAssetId = await uploadAsset(harness, campaign.id, gm.token);
  const webpAssetId = await uploadAsset(
    harness,
    campaign.id,
    gm.token,
    WEBP_BYTES,
    'wastes.webp',
    'image/webp',
  );

  const hiddenCreate = await http(harness, {
    method: 'POST',
    url: `/api/campaigns/${campaign.id}/entities`,
    token: gm.token,
    payload: {
      name: 'Morbath the Tide',
      category: 'npc',
      templateId,
      portraitAssetId: pngAssetId,
      data: {
        strength: 16,
        hit_points: { current: 44, max: 60 },
        inventory: [{ id: 'trident', name: 'Drowned Trident', quantity: 1, weight: 4 }],
        allegiance: 'Guild',
      },
      gmNotes: MORBATH_NOTES,
      tags: ['villain', 'undead'],
      visibilityMode: 'gm_only',
      visibleOnDisplay: false,
    },
  });
  expect(hiddenCreate.statusCode).toBe(201);
  const hiddenEntityId = json<{ entity: EntityDTO }>(hiddenCreate).entity.id;

  const heroCreate = await http(harness, {
    method: 'POST',
    url: `/api/campaigns/${campaign.id}/entities`,
    token: gm.token,
    payload: {
      name: 'Tim the Bold',
      category: 'character',
      ownerUserId: player.user.id,
      templateId,
      data: { strength: 12, hit_points: { current: 9, max: 12 } },
      gmNotes: 'GM-only secret about the hero.',
      tags: ['pc'],
      visibilityMode: 'all_players',
      visibleOnDisplay: true,
    },
  });
  expect(heroCreate.statusCode).toBe(201);
  const heroEntityId = json<{ entity: EntityDTO }>(heroCreate).entity.id;

  const worldSceneId = insertScene(harness.db, {
    campaignId: campaign.id,
    name: 'Ashen Wastes',
    mapType: 'world',
    width: 4096,
    height: 2048,
    backgroundAssetId: webpAssetId,
    grid: { type: 'hex_pointy', cellSize: 96 },
    sortOrder: 10,
    visibilityMode: 'all_players',
  });
  const cryptSceneId = insertScene(harness.db, {
    campaignId: campaign.id,
    name: 'Sunken Crypt',
    parentSceneId: worldSceneId,
    mapType: 'battle',
    grid: { type: 'square', cellSize: 64 },
    fog: { enabled: true, defaultHidden: true },
    sortOrder: 11,
    visibilityMode: 'custom',
    visibleOnDisplay: false,
  });

  const tokenId = insertToken(harness.db, {
    campaignId: campaign.id,
    sceneId: cryptSceneId,
    entityId: heroEntityId,
    name: 'Tim (token)',
    x: 320,
    y: 192,
    imageAssetId: pngAssetId,
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
  });
  const drawingId = insertDrawing(harness.db, {
    campaignId: campaign.id,
    sceneId: cryptSceneId,
    kind: 'rect',
    data: { x: 10, y: 20, width: 30, height: 40, stroke: '#38bdf8', strokeWidth: 3 },
    visibilityMode: 'all_players',
  });
  const scenePinId = insertPin(harness.db, {
    campaignId: campaign.id,
    sceneId: worldSceneId,
    x: 1500,
    y: 900,
    label: 'Crypt Entrance',
    description: 'Stairs into the water',
    linkType: 'scene',
    targetSceneId: cryptSceneId,
    visibilityMode: 'all_players',
  });
  const entityPinId = insertPin(harness.db, {
    campaignId: campaign.id,
    sceneId: cryptSceneId,
    x: 400,
    y: 200,
    label: 'Morbath',
    linkType: 'entity',
    targetEntityId: hiddenEntityId,
    visibilityMode: 'gm_only',
  });

  harness.db.run(
    'UPDATE campaigns SET active_scene_id = ? WHERE id = ?',
    cryptSceneId,
    campaign.id,
  );

  return {
    harness,
    gm,
    player,
    campaign,
    templateId,
    pngAssetId,
    webpAssetId,
    hiddenEntityId,
    heroEntityId,
    worldSceneId,
    cryptSceneId,
    tokenId,
    drawingId,
    scenePinId,
    entityPinId,
  };
}

/* --------------------------------------------------------------------------
 * Templates
 * ------------------------------------------------------------------------ */

describe('template service: schema validation', () => {
  it('accepts canonical schemas and normalises them', () => {
    const validated = validateTemplateSchema(SHEET);
    expect(validated).toHaveLength(2);
    expect(validated[0].columns).toBe(2);
    expect(validated[0].fields.map((field) => field.key)).toEqual(['strength', 'hit_points']);
    expect(validated[1].fields.find((f) => f.key === 'allegiance')?.options).toEqual([
      'Crown',
      'Guild',
    ]);
    // Already-valid input survives a round-trip unchanged.
    expect(validateTemplateSchema(validated)).toEqual(validated);
  });

  it('rejects malformed sections, keys, field types and columns', () => {
    expect(() => validateTemplateSchema('nope')).toThrowError(/array of sections/);
    expect(() => validateTemplateSchema([null])).toThrowError(/must be an object/);
    expect(() =>
      validateTemplateSchema([{ id: '', title: 'x', fields: [] }]),
    ).toThrowError(/\.id must be a non-empty string/);
    expect(() =>
      validateTemplateSchema([{ id: 'a', title: '   ', fields: [] }]),
    ).toThrowError(/\.title must be a non-empty string/);
    expect(() =>
      validateTemplateSchema([{ id: 'a', title: 'A', columns: 4, fields: [] }]),
    ).toThrowError(/\.columns must be 1, 2 or 3/);
    expect(() => validateTemplateSchema([{ id: 'a', title: 'A' }])).toThrowError(
      /\.fields must be an array/,
    );
    expect(() =>
      validateTemplateSchema([
        { id: 'a', title: 'A', fields: [{ key: 'bad-key', label: 'x', type: 'text' }] },
      ]),
    ).toThrowError(/\.key must match/);
    expect(() =>
      validateTemplateSchema([
        { id: 'a', title: 'A', fields: [{ key: 'ok', label: 'x', type: 'vitals' }] },
      ]),
    ).toThrowError(/is not a known field type/);
    expect(() =>
      validateTemplateSchema([
        {
          id: 'a',
          title: 'A',
          fields: [
            { key: 'dupe', type: 'text' },
            { key: 'dupe', type: 'number' },
          ],
        },
      ]),
    ).toThrowError(/is duplicated/);
    expect(() =>
      validateTemplateSchema([
        { id: 'a', title: 'A', fields: [] },
        { id: 'a', title: 'B', fields: [] },
      ]),
    ).toThrowError(/sections\[1]\.id "a" is duplicated/);
    // A missing label falls back to the key instead of throwing.
    expect(
      validateTemplateSchema([
        { id: 'a', title: 'A', fields: [{ key: 'note', type: 'text' }] },
      ])[0].fields[0].label,
    ).toBe('note');
  });
});

describe('template routes', () => {
  let fixture: RichFixture;

  afterEach(async () => {
    await destroy(fixture.harness);
  });

  it('lists seeded presets to members and lets the GM update/delete', async () => {
    fixture = await createRichCampaign();
    const { harness, gm, player, campaign } = fixture;

    const asPlayer = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/templates`,
      token: player.token,
    });
    expect(asPlayer.statusCode).toBe(200);
    const listed = json<{ templates: EntityTemplateDTO[] }>(asPlayer).templates;
    // 3 starter presets + the custom template from the fixture.
    expect(listed).toHaveLength(4);
    expect(listed.filter((t) => t.isPreset)).toHaveLength(3);
    const custom = listed.find((t) => t.name === 'Marsh Revenant')!;
    expect(custom.category).toBe('npc');
    expect(custom.isPreset).toBe(false);
    expect(custom.campaignId).toBe(campaign.id);
    expect(custom.schema.map((section) => section.id)).toEqual(['core', 'gear']);

    const updated = await http(harness, {
      method: 'PATCH',
      url: `/api/campaigns/${campaign.id}/templates/${custom.id}`,
      token: gm.token,
      payload: {
        name: 'Marsh Revenant Mk II',
        category: 'custom',
        schema: [
          {
            id: 'notes',
            title: 'Notes',
            columns: 1,
            fields: [{ key: 'note', label: 'Note', type: 'textarea' }],
          },
        ],
      },
    });
    expect(updated.statusCode).toBe(200);
    const template = json<{ template: EntityTemplateDTO }>(updated).template;
    expect(template.name).toBe('Marsh Revenant Mk II');
    expect(template.category).toBe('custom');
    expect(template.schema).toHaveLength(1);
    expect(template.updatedAt >= template.createdAt).toBe(true);

    const removed = await http(harness, {
      method: 'DELETE',
      url: `/api/campaigns/${campaign.id}/templates/${custom.id}`,
      token: gm.token,
    });
    expect(removed.statusCode).toBe(200);
    expect(json<{ ok: boolean; id: string }>(removed)).toEqual({ ok: true, id: custom.id });

    // Entities keep their data but lose the template reference.
    const entityRow = harness.db.get(
      'SELECT template_id, data_json FROM entities WHERE id = ?',
      fixture.hiddenEntityId,
    )!;
    expect(entityRow.template_id).toBeNull();
    expect(String(entityRow.data_json)).toContain('hit_points');

    const afterDelete = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/templates`,
      token: gm.token,
    });
    expect(json<{ templates: EntityTemplateDTO[] }>(afterDelete).templates).toHaveLength(3);
  });

  it('enforces GM-only writes, validation errors and campaign isolation', async () => {
    fixture = await createRichCampaign();
    const { harness, gm, player, campaign } = fixture;

    const forbidden = await http(harness, {
      method: 'POST',
      url: `/api/campaigns/${campaign.id}/templates`,
      token: player.token,
      payload: { name: 'Sneaky', category: 'item', schema: SHEET },
    });
    expect(forbidden.statusCode).toBe(403);

    const anonymous = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/templates`,
    });
    expect(anonymous.statusCode).toBe(401);

    const badSchema = await http(harness, {
      method: 'POST',
      url: `/api/campaigns/${campaign.id}/templates`,
      token: gm.token,
      payload: {
        name: 'Broken',
        category: 'item',
        schema: [{ id: 'a', title: 'A', fields: [{ key: 'not a slug', type: 'text' }] }],
      },
    });
    expect(badSchema.statusCode).toBe(400);
    expect(json(badSchema)).toMatchObject({ error: 'invalid_template_schema' });
    expect(countOf(harness.db, campaign.id, 'entity_templates')).toBe(4);

    const emptyName = await http(harness, {
      method: 'POST',
      url: `/api/campaigns/${campaign.id}/templates`,
      token: gm.token,
      payload: { name: '   ', schema: SHEET },
    });
    expect(emptyName.statusCode).toBe(400);
    expect(json(emptyName)).toMatchObject({ error: 'invalid_template_name' });

    // Unknown categories degrade to `custom` instead of being refused.
    const oddCategory = await http(harness, {
      method: 'POST',
      url: `/api/campaigns/${campaign.id}/templates`,
      token: gm.token,
      payload: { name: 'Starship', category: 'starship', schema: SHEET },
    });
    expect(oddCategory.statusCode).toBe(201);
    expect(json<{ template: EntityTemplateDTO }>(oddCategory).template.category).toBe('custom');

    // Cloning copies a schema without touching the source.
    const clone = await http(harness, {
      method: 'POST',
      url: `/api/campaigns/${campaign.id}/templates`,
      token: gm.token,
      payload: { name: 'Marsh Revenant (clone)', cloneFromTemplateId: fixture.templateId },
    });
    expect(clone.statusCode).toBe(201);
    expect(json<{ template: EntityTemplateDTO }>(clone).template.schema).toEqual(
      validateTemplateSchema(SHEET),
    );

    const cloneMissing = await http(harness, {
      method: 'POST',
      url: `/api/campaigns/${campaign.id}/templates`,
      token: gm.token,
      payload: { name: 'Ghost clone', cloneFromTemplateId: 'nope' },
    });
    expect(cloneMissing.statusCode).toBe(404);

    const stranger = await register(harness, 'milo_outsider', 'gm');
    const otherCampaign = await newCampaign(harness, stranger.token, 'Other Table');

    const crossCampaignPatch = await http(harness, {
      method: 'PATCH',
      url: `/api/campaigns/${otherCampaign.id}/templates/${fixture.templateId}`,
      token: stranger.token,
      payload: { name: 'Hijacked' },
    });
    expect(crossCampaignPatch.statusCode).toBe(404);
    expect(json(crossCampaignPatch)).toMatchObject({ error: 'template_not_found' });

    const crossCampaignDelete = await http(harness, {
      method: 'DELETE',
      url: `/api/campaigns/${otherCampaign.id}/templates/${fixture.templateId}`,
      token: stranger.token,
    });
    expect(crossCampaignDelete.statusCode).toBe(404);

    const untouched = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/templates`,
      token: gm.token,
    });
    expect(
      json<{ templates: EntityTemplateDTO[] }>(untouched).templates.find(
        (t) => t.id === fixture.templateId,
      )?.name,
    ).toBe('Marsh Revenant');

    const notMember = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/templates`,
      token: stranger.token,
    });
    expect(notMember.statusCode).toBe(403);

    const missingCampaign = await http(harness, {
      method: 'GET',
      url: '/api/campaigns/does-not-exist/templates',
      token: gm.token,
    });
    expect(missingCampaign.statusCode).toBe(404);
  });
});

/* --------------------------------------------------------------------------
 * Entities & granular visibility
 * ------------------------------------------------------------------------ */

describe('entity routes', () => {
  let fixture: RichFixture;

  afterEach(async () => {
    await destroy(fixture.harness);
  });

  it('filters reads per viewer and never leaks gmNotes to players', async () => {
    fixture = await createRichCampaign();
    const { harness, gm, player, campaign, hiddenEntityId, heroEntityId } = fixture;

    const asGm = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/entities`,
      token: gm.token,
    });
    expect(asGm.statusCode).toBe(200);
    const gmEntities = json<{ entities: EntityDTO[] }>(asGm).entities;
    expect(gmEntities).toHaveLength(2);
    expect(gmEntities.find((e) => e.id === hiddenEntityId)?.gmNotes).toContain('marsh mother');
    expect(gmEntities.find((e) => e.id === heroEntityId)?.tags).toEqual(['pc']);
    expect(gmEntities.find((e) => e.id === heroEntityId)?.ownerUserId).toBe(player.user.id);

    const asPlayer = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/entities`,
      token: player.token,
    });
    expect(asPlayer.statusCode).toBe(200);
    const playerEntities = json<{ entities: EntityDTO[] }>(asPlayer).entities;
    // Only the owned/all_players hero, and without the private column.
    expect(playerEntities.map((entity) => entity.id)).toEqual([heroEntityId]);
    expect('gmNotes' in playerEntities[0]).toBe(false);
    expect(playerEntities[0].data.strength).toBe(12);
    expect(asPlayer.payload).not.toContain('gmNotes');
    expect(asPlayer.payload).not.toContain('GM-only secret about the hero.');

    // Grant read access to the hidden entity through a custom rule.
    const granted = await setVisibility(harness, gm.token, campaign.id, {
      targetType: 'entity',
      targetId: hiddenEntityId,
      visibilityMode: 'custom',
      visibleOnDisplay: false,
      rules: [{ userId: player.user.id, canView: true, canEdit: false }],
    });
    expect(granted.statusCode).toBe(200);
    expect(json<{ visibility: Record<string, unknown> }>(granted).visibility).toMatchObject({
      targetType: 'entity',
      targetId: hiddenEntityId,
      visibilityMode: 'custom',
      visibleOnDisplay: false,
    });
    expect(harness.visibilityEvents).toContain(campaign.id);

    const afterGrant = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/entities`,
      token: player.token,
    });
    const visible = json<{ entities: EntityDTO[] }>(afterGrant).entities;
    expect(visible.map((e) => e.id).sort()).toEqual([hiddenEntityId, heroEntityId].sort());
    for (const entity of visible) {
      expect('gmNotes' in entity).toBe(false);
    }
    expect(afterGrant.payload).not.toContain('gmNotes');
    expect(afterGrant.payload).not.toContain('marsh mother');

    // Revoke -> back to one visible entity, and the rule rows are gone.
    const revoked = await setVisibility(harness, gm.token, campaign.id, {
      targetType: 'entity',
      targetId: hiddenEntityId,
      visibilityMode: 'gm_only',
      rules: [{ userId: player.user.id, canView: true, canEdit: true }],
    });
    expect(revoked.statusCode).toBe(200);
    expect(json<{ visibility: { rules: unknown[] } }>(revoked).visibility.rules).toHaveLength(0);
    expect(countOf(harness.db, campaign.id, 'visibility_rules')).toBe(0);

    const afterRevoke = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/entities`,
      token: player.token,
    });
    expect(json<{ entities: EntityDTO[] }>(afterRevoke).entities).toHaveLength(1);

    const anonymous = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/entities`,
    });
    expect(anonymous.statusCode).toBe(401);

    const stranger = await register(harness, 'nadia_outsider', 'player');
    const strangerRead = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/entities`,
      token: stranger.token,
    });
    expect(strangerRead.statusCode).toBe(403);
  });

  it('creates, patches and deletes entities with GM-only guards', async () => {
    fixture = await createRichCampaign();
    const { harness, gm, player, campaign } = fixture;

    for (const payload of [
      { name: '   ' },
      { name: 'Ghost sheet', templateId: 'does-not-exist' },
      { name: 'Ghost portrait', portraitAssetId: 'nope' },
      { name: 'Ghost owner', ownerUserId: generateId() },
      { name: 'Ghost data', data: [1, 2, 3] },
    ]) {
      const invalid = await http(harness, {
        method: 'POST',
        url: `/api/campaigns/${campaign.id}/entities`,
        token: gm.token,
        payload,
      });
      expect(invalid.statusCode, payload.name).toBe(400);
      expect(json(invalid)).toMatchObject({ error: 'invalid_entity' });
    }

    const asPlayer = await http(harness, {
      method: 'POST',
      url: `/api/campaigns/${campaign.id}/entities`,
      token: player.token,
      payload: { name: 'Player made' },
    });
    expect(asPlayer.statusCode).toBe(403);

    const created = await http(harness, {
      method: 'POST',
      url: `/api/campaigns/${campaign.id}/entities`,
      token: gm.token,
      payload: {
        name: 'Rusted Key',
        category: 'item',
        data: { weight: 0.2 },
        tags: ['key', '', 42 as unknown as string],
        gmNotes: 'Opens the crypt door.',
        visibilityMode: 'all_players',
        visibleOnDisplay: true,
      },
    });
    expect(created.statusCode).toBe(201);
    const entity = json<{ entity: EntityDTO }>(created).entity;
    expect(entity.category).toBe('item');
    expect(entity.tags).toEqual(['key']);
    expect(entity.visibilityMode).toBe('all_players');
    expect(entity.visibleOnDisplay).toBe(true);
    expect(entity.gmNotes).toBe('Opens the crypt door.');
    expect(entity.ownerUserId).toBeNull();
    expect(entity.createdAt).toBeTruthy();
    expect(harness.entityEvents).toContainEqual({
      campaignId: campaign.id,
      entityId: entity.id,
    });

    const patched = await http(harness, {
      method: 'PATCH',
      url: `/api/campaigns/${campaign.id}/entities/${entity.id}`,
      token: gm.token,
      payload: {
        name: 'Rusted Key (bent)',
        data: { weight: 0.3, enchanted: false },
        gmNotes: 'Now unusable.',
        templateId: fixture.templateId,
        portraitAssetId: null,
      },
    });
    expect(patched.statusCode).toBe(200);
    const after = json<{ entity: EntityDTO }>(patched).entity;
    expect(after.name).toBe('Rusted Key (bent)');
    expect(after.data).toEqual({ weight: 0.3, enchanted: false });
    expect(after.gmNotes).toBe('Now unusable.');
    expect(after.templateId).toBe(fixture.templateId);
    expect(after.portraitAssetId).toBeNull();
    // Untouched columns survive a partial patch.
    expect(after.visibilityMode).toBe('all_players');
    expect(after.tags).toEqual(['key']);

    const badCategory = await http(harness, {
      method: 'PATCH',
      url: `/api/campaigns/${campaign.id}/entities/${entity.id}`,
      token: gm.token,
      payload: { category: 'starship' },
    });
    expect(badCategory.statusCode).toBe(400);

    const missingPatch = await http(harness, {
      method: 'PATCH',
      url: `/api/campaigns/${campaign.id}/entities/nope`,
      token: gm.token,
      payload: { name: 'Ghost' },
    });
    expect(missingPatch.statusCode).toBe(404);

    const playerDelete = await http(harness, {
      method: 'DELETE',
      url: `/api/campaigns/${campaign.id}/entities/${entity.id}`,
      token: player.token,
    });
    expect(playerDelete.statusCode).toBe(403);

    const deleted = await http(harness, {
      method: 'DELETE',
      url: `/api/campaigns/${campaign.id}/entities/${entity.id}`,
      token: gm.token,
    });
    expect(deleted.statusCode).toBe(200);
    expect(json(deleted)).toMatchObject({ ok: true, id: entity.id });
    expect(harness.db.get('SELECT id FROM entities WHERE id = ?', entity.id)).toBeUndefined();

    const again = await http(harness, {
      method: 'DELETE',
      url: `/api/campaigns/${campaign.id}/entities/${entity.id}`,
      token: gm.token,
    });
    expect(again.statusCode).toBe(404);
  });

  it('lets a canEdit player patch sheet data while blocking GM-only escalation', async () => {
    fixture = await createRichCampaign();
    const { harness, gm, player, campaign, hiddenEntityId } = fixture;

    const grant = await setVisibility(harness, gm.token, campaign.id, {
      targetType: 'entity',
      targetId: hiddenEntityId,
      visibilityMode: 'custom',
      rules: [{ userId: player.user.id, canView: true, canEdit: true }],
    });
    expect(grant.statusCode).toBe(200);

    const read = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/entities`,
      token: player.token,
    });
    const visible = json<{ entities: EntityDTO[] }>(read).entities;
    expect(visible.map((e) => e.id)).toContain(hiddenEntityId);
    for (const entity of visible) expect('gmNotes' in entity).toBe(false);

    const edit = await http(harness, {
      method: 'PATCH',
      url: `/api/campaigns/${campaign.id}/entities/${hiddenEntityId}`,
      token: player.token,
      payload: {
        data: { strength: 17, hit_points: { current: 30, max: 60 } },
        tags: ['villain', 'soaking-wet'],
        // Ignored columns for players.
        visibleOnDisplay: true,
        ownerUserId: player.user.id,
      },
    });
    expect(edit.statusCode).toBe(200);
    const edited = json<{ entity: EntityDTO }>(edit).entity;
    expect(edited.data.strength).toBe(17);
    expect(edited.tags).toEqual(['villain', 'soaking-wet']);
    expect('gmNotes' in edited).toBe(false);
    expect(edited.visibleOnDisplay).toBe(false);
    expect(edited.ownerUserId).toBeNull();
    expect(
      harness.db.get(
        'SELECT visible_on_display, owner_user_id FROM entities WHERE id = ?',
        hiddenEntityId,
      ),
    ).toMatchObject({ visible_on_display: 0, owner_user_id: null });

    const gmNotesAttack = await http(harness, {
      method: 'PATCH',
      url: `/api/campaigns/${campaign.id}/entities/${hiddenEntityId}`,
      token: player.token,
      payload: { gmNotes: 'PWNED' },
    });
    expect(gmNotesAttack.statusCode).toBe(403);
    expect(json(gmNotesAttack)).toMatchObject({ error: 'gm_only_field' });
    expect(
      harness.db.get('SELECT gm_notes FROM entities WHERE id = ?', hiddenEntityId)!.gm_notes,
    ).toBe(MORBATH_NOTES);

    const visibilityAttack = await http(harness, {
      method: 'PATCH',
      url: `/api/campaigns/${campaign.id}/entities/${hiddenEntityId}`,
      token: player.token,
      payload: { visibilityMode: 'all_players', name: 'Renamed by player' },
    });
    expect(visibilityAttack.statusCode).toBe(403);
    expect(
      harness.db.get('SELECT name, visibility_mode FROM entities WHERE id = ?', hiddenEntityId),
    ).toMatchObject({ name: 'Morbath the Tide', visibility_mode: 'custom' });

    // Echoing unchanged GM-only values is not an escalation attempt.
    const harmless = await http(harness, {
      method: 'PATCH',
      url: `/api/campaigns/${campaign.id}/entities/${hiddenEntityId}`,
      token: player.token,
      payload: { visibilityMode: 'custom', gmNotes: MORBATH_NOTES, name: 'Morbath the Tide' },
    });
    expect(harmless.statusCode).toBe(200);
    expect('gmNotes' in json<{ entity: EntityDTO }>(harmless).entity).toBe(false);

    // Losing `canEdit` also loses write access.
    const revoke = await setVisibility(harness, gm.token, campaign.id, {
      targetType: 'entity',
      targetId: hiddenEntityId,
      visibilityMode: 'custom',
      rules: [{ userId: player.user.id, canView: true, canEdit: false }],
    });
    expect(revoke.statusCode).toBe(200);
    const denied = await http(harness, {
      method: 'PATCH',
      url: `/api/campaigns/${campaign.id}/entities/${hiddenEntityId}`,
      token: player.token,
      payload: { data: { strength: 1 } },
    });
    expect(denied.statusCode).toBe(403);
    expect(json(denied)).toMatchObject({ error: 'forbidden_entity' });

    // The entity owner (without any rule) may still edit their own sheet,
    // including its layout and portrait, but never the GM-only columns.
    const ownerEdit = await http(harness, {
      method: 'PATCH',
      url: `/api/campaigns/${campaign.id}/entities/${fixture.heroEntityId}`,
      token: player.token,
      payload: {
        name: 'Tim the Braver',
        data: { strength: 13 },
        templateId: null,
        portraitAssetId: fixture.webpAssetId,
        visibleOnDisplay: false,
        ownerUserId: gm.user.id,
      },
    });
    expect(ownerEdit.statusCode).toBe(200);
    const afterOwnerEdit = json<{ entity: EntityDTO }>(ownerEdit).entity;
    expect(afterOwnerEdit.name).toBe('Tim the Braver');
    expect(afterOwnerEdit.templateId).toBeNull();
    expect(afterOwnerEdit.portraitAssetId).toBe(fixture.webpAssetId);
    expect(afterOwnerEdit.visibleOnDisplay).toBe(true);
    expect(afterOwnerEdit.ownerUserId).toBe(player.user.id);
    expect(
      harness.db.get(
        'SELECT template_id, portrait_asset_id, visible_on_display, owner_user_id FROM entities WHERE id = ?',
        fixture.heroEntityId,
      ),
    ).toMatchObject({
      template_id: null,
      portrait_asset_id: fixture.webpAssetId,
      visible_on_display: 1,
      owner_user_id: player.user.id,
    });

    // Strangers cannot edit anything even with a valid session.
    const stranger = await register(harness, 'nadia_outsider', 'player');
    const strangerEdit = await http(harness, {
      method: 'PATCH',
      url: `/api/campaigns/${campaign.id}/entities/${fixture.heroEntityId}`,
      token: stranger.token,
    });
    expect(strangerEdit.statusCode).toBe(403);
  });

  it('serves and validates the visibility endpoints', async () => {
    fixture = await createRichCampaign();
    const { harness, gm, player, campaign, hiddenEntityId, cryptSceneId, scenePinId } = fixture;

    const setup = await setVisibility(harness, gm.token, campaign.id, {
      targetType: 'entity',
      targetId: hiddenEntityId,
      visibilityMode: 'custom',
      rules: [{ userId: player.user.id, canView: true, canEdit: false }],
    });
    expect(setup.statusCode).toBe(200);

    const read = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/visibility/entity/${hiddenEntityId}`,
      token: gm.token,
    });
    expect(read.statusCode).toBe(200);
    expect(
      json<{ visibility: Record<string, unknown> }>(read).visibility,
    ).toMatchObject({
      targetType: 'entity',
      targetId: hiddenEntityId,
      visibilityMode: 'custom',
      visibleOnDisplay: false,
      rules: [{ userId: player.user.id, canView: true, canEdit: false }],
    });

    const asPlayer = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/visibility/entity/${hiddenEntityId}`,
      token: player.token,
    });
    expect(asPlayer.statusCode).toBe(403);

    const missing = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/visibility/entity/nope-not-here`,
      token: gm.token,
    });
    expect(missing.statusCode).toBe(404);

    const badType = await setVisibility(harness, gm.token, campaign.id, {
      targetType: 'spaceship',
      targetId: hiddenEntityId,
      visibilityMode: 'custom',
    });
    expect(badType.statusCode).toBe(400);
    expect(json(badType)).toMatchObject({ error: 'invalid_target_type' });

    const badMode = await setVisibility(harness, gm.token, campaign.id, {
      targetType: 'entity',
      targetId: hiddenEntityId,
      visibilityMode: 'visible_to_king' as VisibilityMode,
    });
    expect(badMode.statusCode).toBe(400);
    expect(json(badMode)).toMatchObject({ error: 'invalid_visibility_mode' });

    // A scene from another campaign is not a valid target.
    const stranger = await register(harness, 'milo_outsider', 'gm');
    const otherCampaign = await newCampaign(harness, stranger.token, 'Second Table');
    const foreignScene = insertScene(harness.db, {
      campaignId: otherCampaign.id,
      name: 'Foreign Grove',
    });
    const crossTarget = await setVisibility(harness, gm.token, campaign.id, {
      targetType: 'scene',
      targetId: foreignScene,
      visibilityMode: 'all_players',
      visibleOnDisplay: true,
    });
    expect(crossTarget.statusCode).toBe(404);
    expect(json(crossTarget)).toMatchObject({ error: 'visibility_target_not_found' });

    const strangerUser = insertStrangerUser(harness.db);
    const unknownUser = await setVisibility(harness, gm.token, campaign.id, {
      targetType: 'scene',
      targetId: cryptSceneId,
      visibilityMode: 'custom',
      visibleOnDisplay: true,
      rules: [{ userId: strangerUser, canView: true, canEdit: true }],
    });
    expect(unknownUser.statusCode).toBe(400);
    expect(json(unknownUser)).toMatchObject({ error: 'unknown_campaign_user' });
    // The rejected write left both the row and the rule table untouched.
    expect(
      harness.db.get('SELECT visibility_mode, visible_on_display FROM scenes WHERE id = ?', cryptSceneId),
    ).toMatchObject({ visibility_mode: 'custom', visible_on_display: 0 });

    // Publishing a scene to the table display through the same endpoint.
    const publish = await setVisibility(harness, gm.token, campaign.id, {
      targetType: 'scene',
      targetId: cryptSceneId,
      visibilityMode: 'all_players',
      visibleOnDisplay: true,
    });
    expect(publish.statusCode).toBe(200);
    expect(
      harness.db.get(
        'SELECT visibility_mode, visible_on_display FROM scenes WHERE id = ?',
        cryptSceneId,
      ),
    ).toMatchObject({ visibility_mode: 'all_players', visible_on_display: 1 });

    const pinState = await setVisibility(harness, gm.token, campaign.id, {
      targetType: 'map_pin',
      targetId: scenePinId,
      visibilityMode: 'custom',
      rules: [{ userId: player.user.id, canView: true, canEdit: false }],
    });
    expect(pinState.statusCode).toBe(200);
    expect(
      harness.db.all(
        `SELECT user_id, can_view, can_edit FROM visibility_rules
          WHERE campaign_id = ? AND target_type = ? AND target_id = ?`,
        campaign.id,
        'map_pin',
        scenePinId,
      ),
    ).toEqual([{ user_id: player.user.id, can_view: 1, can_edit: 0 }]);

    const tokenRead = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/visibility/token/${fixture.tokenId}`,
      token: gm.token,
    });
    expect(tokenRead.statusCode).toBe(200);
    expect(
      json<{ visibility: { visibilityMode: string } }>(tokenRead).visibility.visibilityMode,
    ).toBe('all_players');
  });

  it('drops orphan visibility rules when the entity is deleted', async () => {
    fixture = await createRichCampaign();
    const { harness, gm, player, campaign, hiddenEntityId } = fixture;

    const grant = await setVisibility(harness, gm.token, campaign.id, {
      targetType: 'entity',
      targetId: hiddenEntityId,
      visibilityMode: 'custom',
      rules: [{ userId: player.user.id, canView: true, canEdit: true }],
    });
    expect(grant.statusCode).toBe(200);
    expect(countOf(harness.db, campaign.id, 'visibility_rules')).toBe(1);

    const deleted = await http(harness, {
      method: 'DELETE',
      url: `/api/campaigns/${campaign.id}/entities/${hiddenEntityId}`,
      token: gm.token,
    });
    expect(deleted.statusCode).toBe(200);
    expect(countOf(harness.db, campaign.id, 'visibility_rules')).toBe(0);
    expect(harness.db.get('SELECT id FROM entities WHERE id = ?', hiddenEntityId)).toBeUndefined();
    // The pin that linked to it survives with a null link (FK SET NULL).
    expect(
      harness.db.get('SELECT target_entity_id FROM map_pins WHERE id = ?', fixture.entityPinId)
        ?.target_entity_id,
    ).toBeNull();
  });
});

describe('permissions service', () => {
  let fixture: RichFixture;

  afterEach(async () => {
    await destroy(fixture.harness);
  });

  it('reads, replaces and maps rules for every target table', async () => {
    fixture = await createRichCampaign();
    const { harness, campaign, player, gm } = fixture;
    const db = harness.db;

    const sceneId = insertScene(db, { campaignId: campaign.id, name: 'Toll Bridge' });
    const tokenId = insertToken(db, {
      campaignId: campaign.id,
      sceneId,
      name: 'Guard',
      x: 10,
      y: 20,
    });
    const drawingId = insertDrawing(db, {
      campaignId: campaign.id,
      sceneId,
      data: { points: [1, 2, 3, 4], stroke: '#ffffff', strokeWidth: 2 },
    });
    const pinId = insertPin(db, { campaignId: campaign.id, sceneId, x: 5, y: 6, label: 'Cache' });

    const tables: Record<string, string> = {
      scene: 'scenes',
      token: 'tokens',
      drawing: 'drawings',
      map_pin: 'map_pins',
    };

    for (const [targetType, targetId] of [
      ['scene', sceneId],
      ['token', tokenId],
      ['drawing', drawingId],
      ['map_pin', pinId],
    ] as const) {
      const state = setTargetVisibility(db, campaign.id, {
        targetType,
        targetId,
        visibilityMode: 'custom',
        visibleOnDisplay: true,
        rules: [{ userId: player.user.id, canView: true, canEdit: targetType === 'token' }],
      });
      expect(state).toEqual({
        visibilityMode: 'custom',
        visibleOnDisplay: true,
        rules: [{ userId: player.user.id, canView: true, canEdit: targetType === 'token' }],
      });
      expect(
        db.get(
          `SELECT visibility_mode, visible_on_display FROM ${tables[targetType]} WHERE id = ?`,
          targetId,
        ),
      ).toMatchObject({ visibility_mode: 'custom', visible_on_display: 1 });
      expect(getTargetVisibility(db, campaign.id, targetType, targetId)).toEqual(state);
    }

    // Replacement deletes before inserting: never a duplicate (target, user).
    setTargetVisibility(db, campaign.id, {
      targetType: 'scene',
      targetId: sceneId,
      visibilityMode: 'custom',
      visibleOnDisplay: false,
      rules: [{ userId: player.user.id, canView: false, canEdit: false }],
    });
    expect(
      db.count(
        'SELECT COUNT(*) FROM visibility_rules WHERE campaign_id = ? AND target_id = ?',
        campaign.id,
        sceneId,
      ),
    ).toBe(1);

    // Leaving `custom` clears the rule set entirely.
    setTargetVisibility(db, campaign.id, {
      targetType: 'scene',
      targetId: sceneId,
      visibilityMode: 'gm_only',
      visibleOnDisplay: false,
      rules: [{ userId: player.user.id, canView: true, canEdit: true }],
    });
    expect(
      db.count(
        'SELECT COUNT(*) FROM visibility_rules WHERE campaign_id = ? AND target_id = ?',
        campaign.id,
        sceneId,
      ),
    ).toBe(0);

    // Non-existent targets are refused, foreign targets read as `null`.
    expect(() =>
      setTargetVisibility(db, campaign.id, {
        targetType: 'entity',
        targetId: 'ghost',
        visibilityMode: 'all_players',
        visibleOnDisplay: true,
        rules: [],
      }),
    ).toThrowError(PermissionError);
    expect(getTargetVisibility(db, campaign.id, 'entity', 'ghost')).toBeNull();

    const otherCampaign = await newCampaign(harness, gm.token, 'Parallel Table');
    expect(getTargetVisibility(db, otherCampaign.id, 'scene', sceneId)).toBeNull();
    expect(() =>
      setTargetVisibility(db, otherCampaign.id, {
        targetType: 'scene',
        targetId: sceneId,
        visibilityMode: 'all_players',
        visibleOnDisplay: true,
        rules: [],
      }),
    ).toThrowError(/not part of this campaign/);

    // And a rule payload without `canView`/`canEdit` gets sane defaults.
    setTargetVisibility(db, campaign.id, {
      targetType: 'entity',
      targetId: fixture.heroEntityId,
      visibilityMode: 'custom',
      visibleOnDisplay: true,
      rules: [{ userId: player.user.id } as unknown as VisibilityRuleDTO],
    });

    const map = loadCampaignVisibilityMap(db, campaign.id);
    expect(map.has(visibilityKey('scene', sceneId))).toBe(false);
    expect(map.get(visibilityKey('token', tokenId))?.get(player.user.id)).toEqual({
      userId: player.user.id,
      canView: true,
      canEdit: true,
    });
    expect(map.get(visibilityKey('drawing', drawingId))?.get(player.user.id)?.canEdit).toBe(false);
    expect(map.get(visibilityKey('entity', fixture.heroEntityId))?.get(player.user.id)).toEqual({
      userId: player.user.id,
      canView: true,
      canEdit: false,
    });
    // Rules of another campaign never enter the map.
    expect([...map.keys()].every((key) => !key.endsWith(`:${fixture.drawingId}`) || key.startsWith('drawing:'))).toBe(
      true,
    );
  });
});

/* --------------------------------------------------------------------------
 * Export / import
 * ------------------------------------------------------------------------ */

describe('export / import', () => {
  let fixture: RichFixture;

  afterEach(async () => {
    await destroy(fixture.harness);
  });

  it('answers the export route with a downloadable ZIP', async () => {
    fixture = await createRichCampaign();
    const { harness, gm, player, campaign } = fixture;

    const response = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/export`,
      token: gm.token,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/zip');
    expect(String(response.headers['content-disposition'])).toMatch(
      /^attachment; filename="rpg-manager-ashes-of-alderfen-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.zip"$/,
    );
    expect(Number(response.headers['content-length'])).toBe(response.rawPayload.byteLength);
    expect(response.rawPayload.subarray(0, 2).toString('ascii')).toBe('PK');

    const zip = await JSZip.loadAsync(response.rawPayload);
    const bundle = JSON.parse(
      await zip.files['campaign.json']!.async('string'),
    ) as CampaignExportBundle;
    expect(bundle.version).toBe(1);
    expect(bundle.exportedAt).toBeTruthy();
    expect(bundle.campaign.id).toBe(campaign.id);
    expect(bundle.campaign.inviteCode).toBe(campaign.inviteCode);
    expect(bundle.templates).toHaveLength(4);
    expect(bundle.entities).toHaveLength(2);
    expect(bundle.scenes).toHaveLength(3); // landing + world + crypt
    expect(bundle.tokens).toHaveLength(1);
    expect(bundle.drawings).toHaveLength(1);
    expect(bundle.pins).toHaveLength(2);
    expect(bundle.assets).toHaveLength(2);
    expect(bundle.scenes.find((s) => s.name === 'Sunken Crypt')?.parentSceneId).toBe(
      fixture.worldSceneId,
    );
    expect(bundle.entities.find((e) => e.name === 'Morbath the Tide')?.gmNotes).toBe(
      MORBATH_NOTES,
    );

    const pngEntry = await zip.files[`assets/${fixture.pngAssetId}.png`]!.async('nodebuffer');
    expect(Buffer.compare(pngEntry, PNG_BYTES)).toBe(0);
    expect(bundle.assets.find((a) => a.id === fixture.pngAssetId)?.archivePath).toBe(
      `assets/${fixture.pngAssetId}.png`,
    );
    expect(bundle.assets.find((a) => a.id === fixture.webpAssetId)?.archivePath).toBe(
      `assets/${fixture.webpAssetId}.webp`,
    );

    const forbidden = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${campaign.id}/export`,
      token: player.token,
    });
    expect(forbidden.statusCode).toBe(403);

    await expect(
      exportCampaignZip(harness.db, harness.config.dataDir, 'missing-campaign'),
    ).rejects.toThrowError(/Campaign not found/);
  });

  it('round-trips a campaign with remapped ids and preserved structure', async () => {
    fixture = await createRichCampaign();
    const { harness, gm, campaign, hiddenEntityId, templateId } = fixture;

    // A `custom` target with a per-player rule -> must demote on import.
    const grant = await setVisibility(harness, gm.token, campaign.id, {
      targetType: 'entity',
      targetId: hiddenEntityId,
      visibilityMode: 'custom',
      rules: [{ userId: fixture.player.user.id, canView: true, canEdit: true }],
    });
    expect(grant.statusCode).toBe(200);

    await http(harness, {
      method: 'PATCH',
      url: `/api/campaigns/${campaign.id}`,
      token: gm.token,
      payload: { settings: { allowPlayerDrawing: true }, turnTracker: { round: 7 } },
    });

    const { filename, buffer } = await exportCampaignZip(
      harness.db,
      harness.config.dataDir,
      campaign.id,
    );
    expect(filename.endsWith('.zip')).toBe(true);

    const response = await importViaUpload(harness, gm.token, buffer);
    expect(response.statusCode).toBe(201);
    const imported = json<{
      campaign: {
        id: string;
        name: string;
        ownerGmId: string;
        activeSceneId: string | null;
        inviteCode: string;
        displayToken: string;
        settings: { allowPlayerDrawing: boolean };
        turnTracker: { round: number };
      };
    }>(response).campaign;

    const db = harness.db;
    expect(imported.id).not.toBe(campaign.id);
    expect(imported.name).toBe('Ashes of Alderfen');
    expect(imported.ownerGmId).toBe(gm.user.id);
    expect(imported.inviteCode).not.toBe(campaign.inviteCode);
    expect(imported.inviteCode).toMatch(/^[A-Z2-9]{8}$/);
    expect(imported.displayToken).not.toBe(campaign.displayToken);
    expect(imported.settings).toEqual({
      allowPlayerMapBrowse: false,
      allowPlayerDrawing: true,
    });
    expect(imported.turnTracker.round).toBe(7);

    // Fresh ids everywhere.
    const sourceIds = new Set<string>([
      campaign.id,
      ...idsOf(db, campaign.id, 'entity_templates'),
      ...idsOf(db, campaign.id, 'entities'),
      ...idsOf(db, campaign.id, 'scenes'),
      ...idsOf(db, campaign.id, 'tokens'),
      ...idsOf(db, campaign.id, 'drawings'),
      ...idsOf(db, campaign.id, 'map_pins'),
      ...idsOf(db, campaign.id, 'assets'),
    ]);
    const targetIds = [
      imported.id,
      ...idsOf(db, imported.id, 'entity_templates'),
      ...idsOf(db, imported.id, 'entities'),
      ...idsOf(db, imported.id, 'scenes'),
      ...idsOf(db, imported.id, 'tokens'),
      ...idsOf(db, imported.id, 'drawings'),
      ...idsOf(db, imported.id, 'map_pins'),
      ...idsOf(db, imported.id, 'assets'),
    ];
    expect(targetIds.length).toBeGreaterThan(15);
    for (const id of targetIds) {
      expect(sourceIds.has(id), `${id} must have been remapped`).toBe(false);
    }

    expect(countOf(db, imported.id, 'entity_templates')).toBe(4);
    expect(countOf(db, imported.id, 'entities')).toBe(2);
    expect(countOf(db, imported.id, 'scenes')).toBe(3);
    expect(countOf(db, imported.id, 'tokens')).toBe(1);
    expect(countOf(db, imported.id, 'drawings')).toBe(1);
    expect(countOf(db, imported.id, 'map_pins')).toBe(2);
    expect(countOf(db, imported.id, 'assets')).toBe(2);
    expect(countOf(db, imported.id, 'campaign_members')).toBe(1);

    // Custom templates survive byte-for-byte (schemas were user data).
    const sourceTemplates = new Map(
      rowsOf(db, campaign.id, 'entity_templates').map(
        (row) => [String(row.name), row] as const,
      ),
    );
    for (const row of rowsOf(db, imported.id, 'entity_templates')) {
      const source = sourceTemplates.get(String(row.name))!;
      expect(row.schema_json).toBe(source.schema_json);
      expect(row.category).toBe(source.category);
      expect(row.is_preset).toBe(source.is_preset);
      expect(row.description).toBe(source.description);
    }

    // Scene hierarchy is rebuilt under the new ids.
    const sceneRows = rowsOf(db, imported.id, 'scenes');
    const newWorld = sceneRows.find((row) => row.name === 'Ashen Wastes')!;
    const newCrypt = sceneRows.find((row) => row.name === 'Sunken Crypt')!;
    expect(newCrypt.parent_scene_id).toBe(newWorld.id);
    expect(String(newCrypt.parent_scene_id)).not.toBe(fixture.worldSceneId);
    expect(newWorld.map_type).toBe('world');
    expect(Number(newWorld.width)).toBe(4096);
    expect(String(newWorld.grid_json)).toContain('hex_pointy');
    expect(String(newCrypt.fog_json)).toContain('"enabled":true');
    expect(imported.activeSceneId).toBe(newCrypt.id);
    // `custom` demotes to `gm_only`, coarse modes are preserved.
    expect(newCrypt.visibility_mode).toBe('gm_only');
    expect(newWorld.visibility_mode).toBe('all_players');

    const newWebp = String(
      (rowsOf(db, imported.id, 'assets').find(
        (row) => row.mime_type === 'image/webp',
      ) ?? { id: '' }).id,
    );
    expect(newWebp).toBeTruthy();
    expect(newWorld.background_asset_id).toBe(newWebp);

    const entityRows = rowsOf(db, imported.id, 'entities');
    const newMorbath = entityRows.find((row) => row.name === 'Morbath the Tide')!;
    const newTim = entityRows.find((row) => row.name === 'Tim the Bold')!;
    expect(newMorbath.visibility_mode).toBe('gm_only');
    expect(newMorbath.owner_user_id).toBeNull();
    expect(newTim.visibility_mode).toBe('all_players');
    // Source user ids do not exist here, so owner links are dropped.
    expect(newTim.owner_user_id).toBeNull();
    expect(newTim.visible_on_display).toBe(1);
    expect(String(newMorbath.gm_notes)).toContain('marsh mother');
    expect(newMorbath.tags_json).toBe('["villain","undead"]');
    expect(String(newMorbath.data_json)).toContain('Drowned Trident');
    expect(newMorbath.data_json).toBe(
      harness.db.get('SELECT data_json FROM entities WHERE id = ?', hiddenEntityId)!.data_json,
    );
    const newTemplate = String(
      (rowsOf(db, imported.id, 'entity_templates').find(
        (row) => row.name === 'Marsh Revenant',
      ) ?? { id: '' }).id,
    );
    expect(newTemplate).toBeTruthy();
    expect(newTemplate).not.toBe(templateId);
    expect(newMorbath.template_id).toBe(newTemplate);
    const newPng = String(
      (
        rowsOf(db, imported.id, 'assets').find((row) => row.mime_type === 'image/png') ?? {
          id: '',
        }
      ).id,
    );
    expect(newPng).toBeTruthy();
    expect(newMorbath.portrait_asset_id).toBe(newPng);

    const tokenRow = rowsOf(db, imported.id, 'tokens')[0];
    expect(tokenRow.scene_id).toBe(newCrypt.id);
    expect(tokenRow.entity_id).toBe(newTim.id);
    expect(tokenRow.image_asset_id).toBe(newPng);
    expect(Number(tokenRow.x)).toBe(320);
    expect(Number(tokenRow.size_cells)).toBe(2);
    expect(String(tokenRow.meta_json)).toContain('elite');

    const pinToScene = rowsOf(db, imported.id, 'map_pins').find(
      (row) => row.label === 'Crypt Entrance',
    )!;
    expect(pinToScene.scene_id).toBe(newWorld.id);
    expect(pinToScene.target_scene_id).toBe(newCrypt.id);
    const pinToEntity = rowsOf(db, imported.id, 'map_pins').find(
      (row) => row.label === 'Morbath',
    )!;
    expect(pinToEntity.target_entity_id).toBe(newMorbath.id);
    expect(pinToEntity.visibility_mode).toBe('gm_only');

    const drawingRow = rowsOf(db, imported.id, 'drawings')[0];
    expect(drawingRow.scene_id).toBe(newCrypt.id);
    expect(drawingRow.kind).toBe('rect');
    expect(String(drawingRow.data_json)).toContain('"strokeWidth":3');

    // Rules pointed at source users -> nothing is carried over.
    expect(countOf(db, imported.id, 'visibility_rules')).toBe(0);

    // Binaries land inside the new campaign folder, byte-identical.
    const assetRow = db.get('SELECT * FROM assets WHERE id = ?', newPng)!;
    expect(assetRow.storage_rel_path).toBe(`${imported.id}/${newPng}.png`);
    expect(assetRow.campaign_id).toBe(imported.id);
    expect(assetRow.uploader_user_id).toBeNull();
    expect(Number(assetRow.size_bytes)).toBe(PNG_BYTES.byteLength);
    expect(
      Buffer.compare(
        readFileSync(join(harness.config.uploadsRoot, String(assetRow.storage_rel_path))),
        PNG_BYTES,
      ),
    ).toBe(0);
    expect(
      Buffer.compare(
        readFileSync(join(harness.config.uploadsRoot, imported.id, `${newWebp}.webp`)),
        WEBP_BYTES,
      ),
    ).toBe(0);
    expect(existsSync(join(harness.config.uploadsRoot, imported.id))).toBe(true);

    // The importing GM reads everything back through the API.
    const entities = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${imported.id}/entities`,
      token: gm.token,
    });
    const importedEntities = json<{ entities: EntityDTO[] }>(entities).entities;
    expect(importedEntities).toHaveLength(2);
    expect(
      importedEntities.find((e) => e.id === String(newMorbath.id))?.gmNotes,
    ).toContain('marsh mother');
    expect(importedEntities.find((e) => e.id === String(newMorbath.id))?.templateId).toBe(
      newTemplate,
    );

    const assetFetch = await http(harness, {
      method: 'GET',
      url: `/api/assets/${newPng}`,
      token: gm.token,
    });
    expect(assetFetch.statusCode).toBe(200);
    expect(assetFetch.headers['content-type']).toBe('image/png');
    expect(Buffer.compare(assetFetch.rawPayload, PNG_BYTES)).toBe(0);

    const templates = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${imported.id}/templates`,
      token: gm.token,
    });
    expect(
      json<{ templates: EntityTemplateDTO[] }>(templates).templates.find(
        (t) => t.name === 'Marsh Revenant',
      )?.schema,
    ).toEqual(validateTemplateSchema(SHEET));

    // The source campaign is untouched by the import.
    expect(countOf(db, campaign.id, 'entities')).toBe(2);
    expect(
      db.get('SELECT visibility_mode FROM entities WHERE id = ?', hiddenEntityId)?.visibility_mode,
    ).toBe('custom');
    expect(countOf(db, campaign.id, 'visibility_rules')).toBe(1);
    expect(
      Buffer.compare(
        readFileSync(join(harness.config.uploadsRoot, campaign.id, `${fixture.pngAssetId}.png`)),
        PNG_BYTES,
      ),
    ).toBe(0);
  });

  it('imports a bundle whose asset binaries are missing', async () => {
    fixture = await createRichCampaign();
    const { harness, gm, campaign } = fixture;

    const exported = await exportCampaignZip(harness.db, harness.config.dataDir, campaign.id);
    const zip = await JSZip.loadAsync(exported.buffer);
    const bundle = JSON.parse(
      await zip.files['campaign.json']!.async('string'),
    ) as CampaignExportBundle;
    zip.remove(`assets/${fixture.pngAssetId}.png`);
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const response = await importViaUpload(harness, gm.token, buffer);
    expect(response.statusCode).toBe(201);
    const importedId = json<{ campaign: { id: string } }>(response).campaign.id;
    expect(countOf(harness.db, importedId, 'assets')).toBe(2);

    // The metadata row exists but no stray file was written.
    const pngRow = rowsOf(harness.db, importedId, 'assets').find(
      (row) => row.mime_type === 'image/png',
    )!;
    expect(existsSync(join(harness.config.uploadsRoot, String(pngRow.storage_rel_path)))).toBe(
      false,
    );
    const readBack = await http(harness, {
      method: 'GET',
      url: `/api/assets/${String(pngRow.id)}`,
      token: gm.token,
    });
    expect(readBack.statusCode).toBe(404);
    expect(bundle.version).toBe(1);
  });

  it('imports through the service and validates the importing user', async () => {
    fixture = await createRichCampaign();
    const { harness, gm, campaign } = fixture;
    const { buffer } = await exportCampaignZip(
      harness.db,
      harness.config.dataDir,
      campaign.id,
    );

    const summary = await importCampaignZip(
      harness.db,
      harness.config.dataDir,
      gm.user.id,
      buffer,
    );
    expect(summary.id).not.toBe(campaign.id);
    expect(summary.name).toBe('Ashes of Alderfen');
    expect(summary.ownerGmId).toBe(gm.user.id);
    expect(summary.inviteCode).toMatch(/^[A-Z2-9]{8}$/);
    expect(summary.displayToken).toMatch(/^[0-9a-f]{32}$/);
    expect(summary.turnTracker.entries).toEqual([]);
    expect(summary.settings).toEqual({
      allowPlayerMapBrowse: false,
      allowPlayerDrawing: false,
    });

    const detail = await http(harness, {
      method: 'GET',
      url: `/api/campaigns/${summary.id}`,
      token: gm.token,
    });
    expect(detail.statusCode).toBe(200);
    expect(countOf(harness.db, summary.id, 'campaign_members')).toBe(1);

    // A vanished importer is refused before anything is written.
    const before = countAll(harness.db, 'campaigns');
    await expect(
      importCampaignZip(harness.db, harness.config.dataDir, generateId(), buffer),
    ).rejects.toThrowError(/Importing user no longer exists/);
    expect(countAll(harness.db, 'campaigns')).toBe(before);
  });

  it('refuses hostile or malformed archives', async () => {
    fixture = await createRichCampaign();
    const { harness, gm, player } = fixture;

    // zip-slip: names containing `\` or starting with `/` are rejected up front.
    const slip = new JSZip();
    slip.file('campaign.json', JSON.stringify({ version: 1 }));
    slip.file('..\\evil.txt', 'boom');
    slip.file('/abs/evil.txt', 'boom');
    const slipBuffer = await slip.generateAsync({ type: 'nodebuffer' });

    const slipResponse = await importViaUpload(harness, gm.token, slipBuffer);
    expect(slipResponse.statusCode).toBe(400);
    expect(json(slipResponse)).toMatchObject({ error: 'unsafe_archive_entry' });
    expect(existsSync(join(harness.dataDir, 'evil.txt'))).toBe(false);
    expect(existsSync(join(harness.config.uploadsRoot, 'evil.txt'))).toBe(false);

    // A hostile `archivePath` inside the manifest is ignored, never followed.
    const escaped = await exportCampaignZip(harness.db, harness.config.dataDir, fixture.campaign.id);
    const escapedZip = await JSZip.loadAsync(escaped.buffer);
    const escapedBundle = JSON.parse(
      await escapedZip.files['campaign.json']!.async('string'),
    ) as CampaignExportBundle;
    escapedBundle.assets = escapedBundle.assets.map((asset) => ({
      ...asset,
      archivePath: '../../../../etc/passwd',
    }));
    escapedZip.file('campaign.json', JSON.stringify(escapedBundle));
    const escapedResponse = await importViaUpload(
      harness,
      gm.token,
      await escapedZip.generateAsync({ type: 'nodebuffer' }),
    );
    expect(escapedResponse.statusCode).toBe(201);
    const escapedId = json<{ campaign: { id: string } }>(escapedResponse).campaign.id;
    // Binaries are still written below uploads/<newCampaignId>, never outside.
    expect(readdirSync(join(harness.config.uploadsRoot, escapedId))).toHaveLength(2);
    expect(existsSync(join(harness.dataDir, 'passwd'))).toBe(false);

    const noManifest = new JSZip();
    noManifest.file('README.txt', 'hi');
    const missingResponse = await importViaUpload(
      harness,
      gm.token,
      await noManifest.generateAsync({ type: 'nodebuffer' }),
    );
    expect(missingResponse.statusCode).toBe(400);
    expect(json(missingResponse)).toMatchObject({ error: 'missing_manifest' });

    const wrongVersion = new JSZip();
    wrongVersion.file('campaign.json', JSON.stringify({ version: 99 }));
    const versionResponse = await importViaUpload(
      harness,
      gm.token,
      await wrongVersion.generateAsync({ type: 'nodebuffer' }),
    );
    expect(versionResponse.statusCode).toBe(400);
    expect(json(versionResponse)).toMatchObject({ error: 'unsupported_bundle_version' });

    const garbage = await importViaUpload(
      harness,
      gm.token,
      Buffer.from('this is definitely not a zip archive'),
    );
    expect(garbage.statusCode).toBe(400);
    expect(json(garbage)).toMatchObject({ error: 'invalid_zip' });

    const notAZip = await importViaUpload(
      harness,
      gm.token,
      Buffer.from('plain text'),
      'notes.txt',
      'text/plain',
    );
    expect(notAZip.statusCode).toBe(400);
    expect(json(notAZip)).toMatchObject({ error: 'expected_zip' });

    const empty = await importViaUpload(harness, gm.token, Buffer.alloc(0), 'bundle.zip');
    expect(empty.statusCode).toBe(400);
    expect(json(empty)).toMatchObject({ error: 'empty_file' });

    const notMultipart = await http(harness, {
      method: 'POST',
      url: '/api/campaigns/import',
      token: gm.token,
      payload: { nope: true },
    });
    expect(notMultipart.statusCode).toBe(400);
    expect(json(notMultipart)).toMatchObject({ error: 'expected_multipart' });

    const denied = await importViaUpload(harness, player.token, slipBuffer);
    expect(denied.statusCode).toBe(403);

    expect(isUnsafeArchivePath('../x.txt')).toBe(true);
    expect(isUnsafeArchivePath('a/../b.txt')).toBe(true);
    expect(isUnsafeArchivePath('/etc/passwd')).toBe(true);
    expect(isUnsafeArchivePath('assets\\token.png')).toBe(true);
    expect(isUnsafeArchivePath('')).toBe(true);
    expect(isUnsafeArchivePath('campaign.json')).toBe(false);
    expect(isUnsafeArchivePath('assets/1234.png')).toBe(false);
  });
});
