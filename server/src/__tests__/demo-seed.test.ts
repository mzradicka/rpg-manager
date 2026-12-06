/**
 * Task 37 gate (issue #19): the bundled "Redline at Kabuki Market" archive,
 * the `importCampaignZip` turnTracker UUID remap, `seedBundledDemoCampaign`,
 * the first-GM `AUTO_SEED_DEMO` hook, strict GM / player / table-display
 * projections, and `POST /api/campaigns/seed-demo`.
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import Fastify, {
  type FastifyInstance,
  type LightMyRequestResponse as InjectResponse,
} from 'fastify';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  CampaignExportBundle,
  CampaignSummaryDTO,
  UserDTO,
  ViewerContext,
} from '@rpg-manager/shared';
import { isPointFogged } from '@rpg-manager/shared';
import { generateId } from '../auth/crypto.js';
import { SESSION_COOKIE_NAME } from '../auth/middleware.js';
import { loadConfig, type ServerConfig } from '../config.js';
import { initSchema } from '../db/schema.js';
import { openDatabase, type Database, type SqlRow } from '../db/sqlite.js';
import { hasValidImageSignature } from '../routes/assets.js';
import { authRoutes } from '../routes/auth.js';
import { campaignRoutes } from '../routes/campaigns.js';
import { seedBundledDemoCampaign } from '../services/demoSeed.js';
import {
  ExportImportError,
  importCampaignZip,
} from '../services/exportImport.js';
import { projectCampaignState, storedFogOf } from '../services/projection.js';

const HERE = dirname(fileURLToPath(import.meta.url)); // server/src/__tests__
const BUNDLED_ZIP = resolve(HERE, '..', '..', 'bundled', 'cyberpunk-red-starter.zip');
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CREW_NAMES = ['Vex "ZeroCool"', 'Brick', 'Doc Nova', 'Kestrel'];

/* --------------------------------------------------------------------------
 * Harness
 * ------------------------------------------------------------------------ */

interface Harness {
  app: FastifyInstance;
  db: Database;
  config: ServerConfig;
  dataDir: string;
}

async function createHarness(
  overrides: Partial<ServerConfig> = {},
): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'rpg-manager-task37-'));
  const config = loadConfig({
    dataDir,
    env: {},
    allowGmSignup: true,
    sessionSecret: 'task37'.repeat(11),
    // Tests never seed implicitly unless a case opts back in.
    autoSeedDemo: false,
    bundledDemoPath: BUNDLED_ZIP,
    ...overrides,
  });

  const db = openDatabase(config.dbPath);
  initSchema(db);

  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(authRoutes, { db, config });
  await app.register(campaignRoutes, { db, config });
  await app.ready();

  return { app, db, config, dataDir };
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
  headers?: Record<string, string>;
}

function http(harness: Harness, input: Call): Promise<InjectResponse> {
  const headers: Record<string, string> = { ...(input.headers ?? {}) };
  if (input.token) headers.cookie = `${SESSION_COOKIE_NAME}=${input.token}`;
  return harness.app.inject({
    method: input.method,
    url: input.url,
    headers,
    ...(input.payload !== undefined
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
  return {
    user: json<{ user: UserDTO }>(response).user,
    token: sessionToken(response)!,
  };
}

/** Direct user row for service-level calls that skip HTTP registration. */
function insertUserRow(
  db: Database,
  username: string,
  role: 'gm' | 'player',
): string {
  const id = generateId();
  db.prepare(
    'INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(id, username, 'salt:hash', role, new Date().toISOString());
  return id;
}

/** Adds a `campaign_members` row without going through the join route. */
function addMember(
  db: Database,
  campaignId: string,
  userId: string,
  role: 'gm' | 'player',
): void {
  db.prepare(
    `INSERT INTO campaign_members (campaign_id, user_id, role, joined_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (campaign_id, user_id) DO NOTHING`,
  ).run(campaignId, userId, role, new Date().toISOString());
}

/** Seeds the bundled demo for a freshly registered GM through the API. */
async function gmWithSeededDemo(
  harness: Harness,
): Promise<{ gm: { user: UserDTO; token: string }; campaign: CampaignSummaryDTO }> {
  const gm = await register(harness, 'kabuki_gm', 'gm');
  const response = await http(harness, {
    method: 'POST',
    url: '/api/campaigns/seed-demo',
    token: gm.token,
  });
  expect(response.statusCode).toBe(201);
  return {
    gm,
    campaign: json<{ campaign: CampaignSummaryDTO }>(response).campaign,
  };
}

function rowsOf(db: Database, campaignId: string, table: string): SqlRow[] {
  return db.all(`SELECT * FROM ${table} WHERE campaign_id = ?`, campaignId);
}

function countAll(db: Database, table: string): number {
  return db.count(`SELECT COUNT(*) FROM ${table}`);
}

/* --------------------------------------------------------------------------
 * The bundled archive itself
 * ------------------------------------------------------------------------ */

describe('bundled cyberpunk-red-starter.zip', () => {
  it('is a real ZIP whose nine assets all carry valid PNG signatures', async () => {
    expect(existsSync(BUNDLED_ZIP)).toBe(true);
    const buffer = readFileSync(BUNDLED_ZIP);
    expect(buffer.byteLength).toBeGreaterThanOrEqual(100_000);
    expect(buffer.byteLength).toBeLessThanOrEqual(400_000);
    expect(buffer.subarray(0, 2).toString('ascii')).toBe('PK');

    const zip = await JSZip.loadAsync(buffer);
    const bundle = JSON.parse(
      await zip.files['campaign.json']!.async('string'),
    ) as CampaignExportBundle;
    expect(bundle.version).toBe(1);
    expect(bundle.campaign.name).toBe('Redline at Kabuki Market');
    expect(bundle.assets).toHaveLength(9);

    const paths = new Set<string>();
    for (const asset of bundle.assets) {
      expect(asset.mimeType).toBe('image/png');
      const bytes = await zip.files[asset.archivePath]!.async('nodebuffer');
      paths.add(asset.archivePath);
      // Magic prefix accepted by the upload route's own validator ...
      expect(
        hasValidImageSignature('image/png', new Uint8Array(bytes.subarray(0, 8))),
        asset.archivePath,
      ).toBe(true);
      // ... plus the structural chunks a real PNG encoder must emit.
      expect(bytes.subarray(12, 16).toString('ascii'), asset.archivePath).toBe('IHDR');
      expect(bytes.subarray(-8, -4).toString('ascii'), asset.archivePath).toBe('IEND');
    }
    expect(paths.size).toBe(9);
  });
});

/* --------------------------------------------------------------------------
 * importCampaignZip: structure + turnTracker UUID remap
 * ------------------------------------------------------------------------ */

describe('importCampaignZip turnTracker remapping', () => {
  let harness: Harness;

  afterEach(async () => {
    if (harness) await destroy(harness);
    harness = undefined as unknown as Harness;
  });

  async function importBundle(): Promise<{
    gmId: string;
    campaign: CampaignSummaryDTO;
  }> {
    harness = await createHarness();
    const gmId = insertUserRow(harness.db, 'service_gm', 'gm');
    const campaign = await importCampaignZip(
      harness.db,
      harness.config.dataDir,
      gmId,
      readFileSync(BUNDLED_ZIP),
    );
    return { gmId, campaign };
  }

  it('rebuilds the campaign under fresh UUIDs with the bundle intact', async () => {
    const { gmId, campaign } = await importBundle();
    const db = harness.db;

    expect(campaign.name).toBe('Redline at Kabuki Market');
    expect(campaign.id).toMatch(UUID_PATTERN);
    expect(campaign.ownerGmId).toBe(gmId);
    expect(campaign.inviteCode).toMatch(/^[A-Z2-9]{8}$/);
    expect(campaign.displayToken).toMatch(/^[0-9a-f]{32}$/);
    expect(campaign.settings).toEqual({
      allowPlayerMapBrowse: true,
      allowPlayerDrawing: false,
    });

    expect(rowsOf(db, campaign.id, 'entity_templates')).toHaveLength(5);
    expect(rowsOf(db, campaign.id, 'entities')).toHaveLength(6);
    expect(rowsOf(db, campaign.id, 'scenes')).toHaveLength(3);
    expect(rowsOf(db, campaign.id, 'tokens')).toHaveLength(6);
    expect(rowsOf(db, campaign.id, 'map_pins')).toHaveLength(2);
    expect(rowsOf(db, campaign.id, 'assets')).toHaveLength(9);
    expect(rowsOf(db, campaign.id, 'campaign_members')).toHaveLength(1);

    // The scene hierarchy is rebuilt under the new ids.
    const scenes = new Map(
      rowsOf(db, campaign.id, 'scenes').map((row) => [String(row.name), row]),
    );
    const kabuki = scenes.get('Kabuki Sector')!;
    const alleyway = scenes.get('Afterlife Alleyway Ambush')!;
    const vault = scenes.get('Kiroshi Sub-Basement Vault')!;
    expect(String(alleyway.parent_scene_id)).toBe(String(kabuki.id));
    expect(String(vault.parent_scene_id)).toBe(String(kabuki.id));
    expect(kabuki.map_type).toBe('world');
    expect(alleyway.visibility_mode).toBe('all_players');
    expect(vault.visibility_mode).toBe('gm_only');
    expect(Number(vault.visible_on_display)).toBe(0);
    expect(campaign.activeSceneId).toBe(String(alleyway.id));
    expect(campaign.activeSceneId).not.toBe('cpr-scene-alleyway');

    // No `cpr-*` source id survives the import anywhere.
    for (const table of [
      'entity_templates',
      'entities',
      'scenes',
      'tokens',
      'map_pins',
      'assets',
    ]) {
      for (const row of rowsOf(db, campaign.id, table)) {
        expect(String(row.id), `${table} ${String(row.id)}`).toMatch(UUID_PATTERN);
      }
    }

    // Every bundled binary landed under the new campaign folder, PNG-valid.
    for (const asset of rowsOf(db, campaign.id, 'assets')) {
      const onDisk = join(harness.config.uploadsRoot, String(asset.storage_rel_path));
      expect(existsSync(onDisk), String(asset.original_name)).toBe(true);
      const header = readFileSync(onDisk).subarray(0, 8);
      expect(
        hasValidImageSignature('image/png', new Uint8Array(header)),
        String(asset.original_name),
      ).toBe(true);
    }
  });

  it('remaps turnTracker entityId/tokenId to the freshly minted UUIDs', async () => {
    const { campaign } = await importBundle();
    const db = harness.db;

    expect(campaign.turnTracker.round).toBe(1);
    const entries = campaign.turnTracker.entries;
    expect(entries).toHaveLength(6);

    const entities = new Map(
      rowsOf(db, campaign.id, 'entities').map((row) => [String(row.name), String(row.id)]),
    );
    const tokens = new Map(
      rowsOf(db, campaign.id, 'tokens').map((row) => [String(row.name), row]),
    );

    for (const entry of entries) {
      // Stale bundle ids are gone; both references are new UUIDs ...
      expect(entry.entityId, entry.label).toMatch(UUID_PATTERN);
      expect(entry.tokenId, entry.label).toMatch(UUID_PATTERN);
      // ... and they resolve to the imported rows the label names.
      expect(entities.get(entry.label), entry.label).toBe(entry.entityId);
      const token = tokens.get(entry.label)!;
      expect(String(token.id)).toBe(entry.tokenId);
      expect(String(token.entity_id)).toBe(entry.entityId);
    }

    // The stored JSON matches the returned summary (single remapped state).
    const stored = db.get(
      'SELECT turn_tracker_json FROM campaigns WHERE id = ?',
      campaign.id,
    )!;
    expect(String(stored.turn_tracker_json)).not.toContain('cpr-ent-');
    expect(String(stored.turn_tracker_json)).not.toContain('cpr-tok-');
  });

  it('clamps the round and nulls unmatched / malformed turn references', async () => {
    harness = await createHarness();
    const gmId = insertUserRow(harness.db, 'broken_gm', 'gm');

    const zip = new JSZip();
    zip.file(
      'campaign.json',
      JSON.stringify({
        version: 1,
        campaign: {
          name: 'Broken Tracker',
          turnTracker: {
            round: -4,
            entries: [
              {
                id: 'ghost',
                label: 'Ghost Runner',
                initiative: 'not-a-number',
                entityId: 'entity-that-was-not-exported',
                tokenId: 'token-that-was-not-exported',
                visibleToPlayers: 'yes',
                active: 1,
              },
              'not-even-an-object',
            ],
          },
        },
        templates: [],
        entities: [{ id: 'real-entity', name: 'Solo', category: 'npc' }],
        scenes: [],
        tokens: [],
        drawings: [],
        pins: [],
        assets: [],
      }),
    );

    const summary = await importCampaignZip(
      harness.db,
      harness.config.dataDir,
      gmId,
      await zip.generateAsync({ type: 'nodebuffer' }),
    );

    expect(summary.turnTracker.round).toBe(1); // clamped from -4
    const [ghost, blank] = summary.turnTracker.entries;
    expect(ghost.id).toBe('ghost');
    expect(ghost.entityId).toBeNull(); // unmatched -> null, never the stale id
    expect(ghost.tokenId).toBeNull();
    expect(ghost.initiative).toBe(0);
    expect(ghost.visibleToPlayers).toBe(false);
    expect(ghost.active).toBe(false);
    // Junk entries degrade to a clean (freshly keyed) row instead of throwing.
    expect(blank.id).toMatch(UUID_PATTERN);
    expect(blank.label).toBe('');
    expect(blank.entityId).toBeNull();

    // Non-array entries fall back to the default (empty) tracker.
    const emptyZip = new JSZip();
    emptyZip.file(
      'campaign.json',
      JSON.stringify({
        version: 1,
        campaign: { name: 'No Entries', turnTracker: { round: 2, entries: 'nope' } },
        templates: [],
        entities: [],
        scenes: [],
        tokens: [],
        drawings: [],
        pins: [],
        assets: [],
      }),
    );
    const second = await importCampaignZip(
      harness.db,
      harness.config.dataDir,
      gmId,
      await emptyZip.generateAsync({ type: 'nodebuffer' }),
    );
    expect(second.turnTracker.round).toBe(2);
    expect(second.turnTracker.entries).toEqual([]);
  });
});

/* --------------------------------------------------------------------------
 * seedBundledDemoCampaign service
 * ------------------------------------------------------------------------ */

describe('seedBundledDemoCampaign', () => {
  let harness: Harness;

  afterEach(async () => {
    if (harness) await destroy(harness);
    harness = undefined as unknown as Harness;
  });

  it('returns the imported campaign for a GM through the service', async () => {
    harness = await createHarness();
    const gmId = insertUserRow(harness.db, 'service_gm', 'gm');
    const campaign = await seedBundledDemoCampaign(harness.db, harness.config, gmId);
    expect(campaign).not.toBeNull();
    expect(campaign!.name).toBe('Redline at Kabuki Market');
    expect(countAll(harness.db, 'campaigns')).toBe(1);
  });

  it('answers null (with a warning) when the bundle is missing', async () => {
    harness = await createHarness();
    const gmId = insertUserRow(harness.db, 'service_gm', 'gm');
    const warnings: unknown[][] = [];
    const logger = { warn: (...args: unknown[]) => warnings.push(args) };

    const missing = await seedBundledDemoCampaign(
      harness.db,
      { ...harness.config, bundledDemoPath: join(harness.dataDir, 'does-not-exist.zip') },
      gmId,
      logger,
    );
    expect(missing).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings[0])).toContain('does-not-exist.zip');

    // An explicitly empty path is treated as "nothing to seed" as well.
    await expect(
      seedBundledDemoCampaign(
        harness.db,
        { ...harness.config, bundledDemoPath: '' },
        gmId,
        logger,
      ),
    ).resolves.toBeNull();
    expect(warnings).toHaveLength(2);
    expect(countAll(harness.db, 'campaigns')).toBe(0);
  });

  it('propagates ExportImportError for a corrupt bundle', async () => {
    harness = await createHarness();
    const gmId = insertUserRow(harness.db, 'service_gm', 'gm');
    const corrupt = join(harness.dataDir, 'corrupt.zip');
    writeFileSync(corrupt, Buffer.from('this is not a zip archive'));

    await expect(
      seedBundledDemoCampaign(
        harness.db,
        { ...harness.config, bundledDemoPath: corrupt },
        gmId,
      ),
    ).rejects.toBeInstanceOf(ExportImportError);
    expect(countAll(harness.db, 'campaigns')).toBe(0);
  });
});

/* --------------------------------------------------------------------------
 * Projection invariants (spec Section 1 invariant 2)
 * ------------------------------------------------------------------------ */

describe('demo campaign viewer projections', () => {
  let harness: Harness;
  let gm: { user: UserDTO; token: string };
  let campaign: CampaignSummaryDTO;
  let playerId: string;

  afterEach(async () => {
    if (harness) await destroy(harness);
    harness = undefined as unknown as Harness;
  });

  async function fixture(): Promise<void> {
    harness = await createHarness();
    const seeded = await gmWithSeededDemo(harness);
    gm = seeded.gm;
    campaign = seeded.campaign;
    playerId = insertUserRow(harness.db, 'kabuki_player', 'player');
    addMember(harness.db, campaign.id, playerId, 'player');
  }

  function alleywayFog() {
    const row = harness.db.get(
      `SELECT s.* FROM scenes s
        JOIN campaigns c ON c.active_scene_id = s.id
       WHERE c.id = ?`,
      campaign.id,
    )!;
    return storedFogOf(row);
  }

  it('shows the GM everything: vault, GM entities and all six tokens', async () => {
    await fixture();
    const state = projectCampaignState(harness.db, campaign.id, {
      kind: 'gm',
      userId: gm.user.id,
    })!;

    expect(state.scenes.map((scene) => scene.name).sort()).toEqual([
      'Afterlife Alleyway Ambush',
      'Kabuki Sector',
      'Kiroshi Sub-Basement Vault',
    ]);
    expect(state.entities.map((entity) => entity.name).sort()).toEqual(
      [...CREW_NAMES, 'Arasaka K-9 Unit', 'Chromejaw Razor'].sort(),
    );
    expect(state.activeScene).not.toBeNull();
    expect(state.activeScene!.name).toBe('Afterlife Alleyway Ambush');
    expect(state.activeScene!.tokens).toHaveLength(5); // crew + fogged Chromejaw
    expect(state.campaign.turnTracker.entries).toHaveLength(6);
    expect(state.campaign.inviteCode).toBe(campaign.inviteCode);
    expect(state.campaign.displayToken).toBe(campaign.displayToken);
    expect(state.members!.map((member) => member.role).sort()).toEqual(['gm', 'player']);

    // Vault scene + Arasaka K-9 are GM-only extras.
    const vault = state.scenes.find((scene) => scene.name === 'Kiroshi Sub-Basement Vault')!;
    const vaultTokens = harness.db.all(
      'SELECT name FROM tokens WHERE scene_id = ?',
      vault.id,
    );
    expect(vaultTokens.map((row) => String(row.name))).toEqual(['Arasaka K-9 Unit']);
  });

  it('hides the vault, Chromejaw and every gmNotes from players', async () => {
    await fixture();
    const viewer: ViewerContext = { kind: 'player', userId: playerId };
    const state = projectCampaignState(harness.db, campaign.id, viewer)!;
    const wire = JSON.stringify(state);

    // `Kiroshi Sub-Basement Vault` never reaches a player.
    expect(state.scenes.map((scene) => scene.name)).not.toContain(
      'Kiroshi Sub-Basement Vault',
    );
    expect(state.entities.map((entity) => entity.name).sort()).toEqual(
      [...CREW_NAMES].sort(),
    );
    expect(wire).not.toContain('Kiroshi Sub-Basement Vault');
    expect(wire).not.toContain('Chromejaw Razor');
    expect(wire).not.toContain('Arasaka K-9 Unit');
    expect(wire).not.toContain('Loader Bay 3'); // Chromejaw gmNotes
    expect(wire).not.toContain('respawn');       // Doc Nova gmNotes
    expect(wire).not.toContain('gmNotes');
    expect(wire).not.toContain(campaign.inviteCode!);
    expect(wire).not.toContain(campaign.displayToken!);

    // Crew tokens stand in the revealed alleyway entrance; Chromejaw is fogged.
    const alleyway = state.activeScene!;
    expect(alleyway.name).toBe('Afterlife Alleyway Ambush');
    expect(alleyway.tokens).toHaveLength(4);
    expect(alleyway.tokens.map((token) => token.name).sort()).toEqual(
      [...CREW_NAMES].sort(),
    );
    const fog = alleywayFog();
    for (const token of alleyway.tokens) {
      expect(isPointFogged(token.x, token.y, fog)).toBe(false);
    }

    // The hidden loading-bay position is provably inside the active fog.
    const chromejawToken = harness.db.get(
      'SELECT x, y FROM tokens WHERE campaign_id = ? AND name = ?',
      campaign.id,
      'Chromejaw Razor',
    )!;
    expect(isPointFogged(Number(chromejawToken.x), Number(chromejawToken.y), fog)).toBe(
      true,
    );

    // Players only get the public half of the round-1 initiative.
    expect(state.campaign.turnTracker.entries.map((entry) => entry.label).sort()).toEqual(
      [...CREW_NAMES].sort(),
    );
  });

  it('mirrors the fog-filtered alleyway to the table display TV', async () => {
    await fixture();
    const state = projectCampaignState(harness.db, campaign.id, {
      kind: 'display',
      campaignId: campaign.id,
    })!;
    const wire = JSON.stringify(state);

    // Display sees only the live, published scene -- never the vault.
    expect(state.scenes.map((scene) => scene.name)).toEqual([
      'Afterlife Alleyway Ambush',
    ]);
    expect(wire).not.toContain('Kiroshi Sub-Basement');
    expect(wire).not.toContain('Chromejaw');
    expect(wire).not.toContain('Arasaka');
    expect(wire).not.toContain('gmNotes');
    expect(wire).not.toContain(campaign.inviteCode!);
    expect(wire).not.toContain(campaign.displayToken!);

    expect(state.activeScene!.tokens.map((token) => token.name).sort()).toEqual(
      [...CREW_NAMES].sort(),
    );
    // Private initiative rows are dropped; the crew order survives.
    expect(state.campaign.turnTracker.entries.map((entry) => entry.label).sort()).toEqual(
      [...CREW_NAMES].sort(),
    );
  });

  it('reveals Chromejaw to players once the loading bay fog is pushed back', async () => {
    await fixture();
    const row = harness.db.get(
      `SELECT s.* FROM scenes s
        JOIN campaigns c ON c.active_scene_id = s.id
       WHERE c.id = ?`,
      campaign.id,
    )!;
    const fog = storedFogOf(row);
    fog.operations = [
      ...fog.operations,
      {
        id: 'reveal-loading-bay',
        mode: 'reveal',
        shape: 'rect',
        x: 1000,
        y: 350,
        width: 300,
        height: 200,
      },
    ];
    harness.db.run('UPDATE scenes SET fog_json = ? WHERE id = ?', JSON.stringify(fog), row.id);

    const viewer: ViewerContext = { kind: 'player', userId: playerId };
    const state = projectCampaignState(harness.db, campaign.id, viewer)!;
    const names = state.activeScene!.tokens.map((token) => token.name);
    expect(names).toContain('Chromejaw Razor'); // all_players token, fog now open
    expect(names).toHaveLength(5);
    // The gm_only entity sheet stays private even after the fog lifts.
    expect(state.entities.map((entity) => entity.name)).not.toContain('Chromejaw Razor');
  });
});

/* --------------------------------------------------------------------------
 * AUTO_SEED_DEMO on the very first GM registration
 * ------------------------------------------------------------------------ */

describe('auto-seed on first GM registration', () => {
  let harness: Harness;

  afterEach(async () => {
    if (harness) await destroy(harness);
    harness = undefined as unknown as Harness;
  });

  async function campaignsOf(token: string): Promise<CampaignSummaryDTO[]> {
    const response = await http(harness, {
      method: 'GET',
      url: '/api/campaigns',
      token,
    });
    expect(response.statusCode).toBe(200);
    return json<{ campaigns: CampaignSummaryDTO[] }>(response).campaigns;
  }

  it('seeds the demo campaign for the very first GM', async () => {
    harness = await createHarness({ autoSeedDemo: true });
    const gm = await register(harness, 'night_city_boss', 'gm');
    // Registration answers 201 { user } -- and now owns a playable demo run.
    const campaigns = await campaignsOf(gm.token);
    expect(campaigns).toHaveLength(1);
    expect(campaigns[0].name).toBe('Redline at Kabuki Market');
    expect(campaigns[0].ownerGmId).toBe(gm.user.id);
    expect(campaigns[0].turnTracker.entries).toHaveLength(6);
    expect(countAll(harness.db, 'campaigns')).toBe(1);
  });

  it('still registers (201) when the bundle is missing or corrupt', async () => {
    harness = await createHarness({
      autoSeedDemo: true,
      bundledDemoPath: join(tmpdir(), 'rpg-manager-task37-stripped', 'starter.zip'),
    });
    const first = await register(harness, 'offline_gm', 'gm');
    expect(first.user.role).toBe('gm');
    expect(await campaignsOf(first.token)).toHaveLength(0);
    await destroy(harness);

    harness = await createHarness({ autoSeedDemo: true });
    const corrupt = join(harness.dataDir, 'corrupt.zip');
    writeFileSync(corrupt, Buffer.from('definitely not a zip'));
    harness.config.bundledDemoPath = corrupt;
    const second = await register(harness, 'corrupt_gm', 'gm');
    expect(second.user.role).toBe('gm');
    expect(await campaignsOf(second.token)).toHaveLength(0);
    expect(countAll(harness.db, 'campaigns')).toBe(0);
  });

  it('skips the seed for a first-player signup and later GMs', async () => {
    harness = await createHarness({ autoSeedDemo: true });
    const player = await register(harness, 'solo_runner', 'player');
    expect(player.user.role).toBe('player');
    expect(await campaignsOf(player.token)).toHaveLength(0);

    // Second user asking for GM: not the bootstrap account -> no demo copy.
    const gm = await register(harness, 'late_gm', 'gm');
    expect(gm.user.role).toBe('gm');
    expect(await campaignsOf(gm.token)).toHaveLength(0);
    expect(countAll(harness.db, 'campaigns')).toBe(0);
  });
});

/* --------------------------------------------------------------------------
 * POST /api/campaigns/seed-demo
 * ------------------------------------------------------------------------ */

describe('POST /api/campaigns/seed-demo', () => {
  let harness: Harness;

  afterEach(async () => {
    if (harness) await destroy(harness);
    harness = undefined as unknown as Harness;
  });

  it('hands every GM a fresh copy of the demo campaign', async () => {
    harness = await createHarness(); // autoSeedDemo false on purpose
    const gm = await register(harness, 'table_one_gm', 'gm');

    const first = await http(harness, {
      method: 'POST',
      url: '/api/campaigns/seed-demo',
      token: gm.token,
    });
    expect(first.statusCode).toBe(201);
    const campaign = json<{ campaign: CampaignSummaryDTO }>(first).campaign;
    expect(campaign.name).toBe('Redline at Kabuki Market');
    expect(campaign.ownerGmId).toBe(gm.user.id);
    expect(campaign.turnTracker.entries).toHaveLength(6);

    // A second GM on the same server instantiates their own independent copy.
    const otherGm = await register(harness, 'table_two_gm', 'gm');
    const second = await http(harness, {
      method: 'POST',
      url: '/api/campaigns/seed-demo',
      token: otherGm.token,
    });
    expect(second.statusCode).toBe(201);
    const other = json<{ campaign: CampaignSummaryDTO }>(second).campaign;
    expect(other.id).not.toBe(campaign.id);
    expect(other.inviteCode).not.toBe(campaign.inviteCode);
    expect(countAll(harness.db, 'campaigns')).toBe(2);
  });

  it('refuses players (403) and anonymous callers (401)', async () => {
    harness = await createHarness();
    await register(harness, 'primary_gm', 'gm');
    const player = await register(harness, 'street_samurai', 'player');

    const asPlayer = await http(harness, {
      method: 'POST',
      url: '/api/campaigns/seed-demo',
      token: player.token,
    });
    expect(asPlayer.statusCode).toBe(403);
    expect(json(asPlayer)).toMatchObject({ error: 'gm_only' });

    const asAnon = await http(harness, {
      method: 'POST',
      url: '/api/campaigns/seed-demo',
    });
    expect(asAnon.statusCode).toBe(401);
    expect(json(asAnon)).toMatchObject({ error: 'unauthorized' });
    expect(countAll(harness.db, 'campaigns')).toBe(0);
  });

  it('answers 404 demo_unavailable when the bundle is missing', async () => {
    harness = await createHarness({
      bundledDemoPath: resolve(HERE, '..', '..', 'bundled', 'definitely-stripped.zip'),
    });
    const gm = await register(harness, 'hungry_gm', 'gm');
    const absent = await http(harness, {
      method: 'POST',
      url: '/api/campaigns/seed-demo',
      token: gm.token,
    });
    expect(absent.statusCode).toBe(404);
    expect(json(absent)).toMatchObject({ error: 'demo_unavailable' });
    expect(countAll(harness.db, 'campaigns')).toBe(0);
  });

  it('translates corrupt bundles into clean service errors', async () => {
    harness = await createHarness();
    const gm = await register(harness, 'patient_gm', 'gm');
    const corrupt = join(harness.dataDir, 'broken.zip');
    writeFileSync(corrupt, Buffer.from('%PDF-1.4 this is not a campaign'));
    harness.config.bundledDemoPath = corrupt;

    const response = await http(harness, {
      method: 'POST',
      url: '/api/campaigns/seed-demo',
      token: gm.token,
    });
    expect(response.statusCode).toBe(400);
    expect(json(response)).toMatchObject({ error: 'invalid_zip' });
    expect(countAll(harness.db, 'campaigns')).toBe(0);
  });
});

/* --------------------------------------------------------------------------
 * Config contracts
 * ------------------------------------------------------------------------ */

describe('server config: demo seeding defaults', () => {
  it('defaults autoSeedDemo off in test and bundledDemoPath to the repo bundle', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'rpg-manager-task37-config-'));
    try {
      const testEnv = loadConfig({ dataDir, env: { NODE_ENV: 'test' } });
      expect(testEnv.autoSeedDemo).toBe(false);
      expect(testEnv.bundledDemoPath).toBe(
        resolve(HERE, '..', '..', 'bundled', 'cyberpunk-red-starter.zip'),
      );
      expect(existsSync(testEnv.bundledDemoPath)).toBe(true);

      const prod = loadConfig({ dataDir, env: { NODE_ENV: 'production' } });
      expect(prod.autoSeedDemo).toBe(true);

      const forced = loadConfig({
        dataDir,
        env: { NODE_ENV: 'production', AUTO_SEED_DEMO: 'false' },
      });
      expect(forced.autoSeedDemo).toBe(false);

      const enabledInTests = loadConfig({
        dataDir,
        env: { NODE_ENV: 'test', AUTO_SEED_DEMO: '1' },
      });
      expect(enabledInTests.autoSeedDemo).toBe(true);

      const relocated = loadConfig({
        dataDir,
        env: { BUNDLED_DEMO_PATH: 'fixtures/other.zip' },
      });
      expect(relocated.bundledDemoPath).toBe(resolve(process.cwd(), 'fixtures/other.zip'));

      // Explicit options beat the environment.
      const overridden = loadConfig({
        dataDir,
        env: { AUTO_SEED_DEMO: 'true', BUNDLED_DEMO_PATH: '/env/path.zip' },
        autoSeedDemo: false,
        bundledDemoPath: '/option/path.zip',
      });
      expect(overridden.autoSeedDemo).toBe(false);
      expect(overridden.bundledDemoPath).toBe('/option/path.zip');
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
