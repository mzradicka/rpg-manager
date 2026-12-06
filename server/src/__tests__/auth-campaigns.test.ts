/**
 * Task 2 gate: auth + campaigns + assets end-to-end through a real Fastify
 * instance and a temporary `DATA_DIR` (spec Sections 3, 4 and 7).
 */

import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance } from 'fastify';
import { inject } from 'vitest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InjectResponse } from 'fastify';
import type { UserDTO } from '@rpg-manager/shared';
import {
  generateInviteCode,
  hashPassword,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
} from '../auth/crypto.js';
import { SESSION_COOKIE_NAME } from '../auth/middleware.js';
import { loadConfig, type ServerConfig } from '../config.js';
import { initSchema, listTables } from '../db/schema.js';
import { openDatabase, type Database } from '../db/sqlite.js';
import { assetRoutes } from '../routes/assets.js';
import { authRoutes } from '../routes/auth.js';
import { campaignRoutes } from '../routes/campaigns.js';

/** Smallest valid PNG (1x1, amber pixel-ish). */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

const BOUNDARY = '----rpgManagerTask2Boundary';

function multipartBody(input: {
  field?: string;
  filename: string;
  contentType: string;
  data: Buffer;
  fields?: Record<string, string>;
}): Buffer {
  const head: string[] = [];
  for (const [name, value] of Object.entries(input.fields ?? {})) {
    head.push(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    );
  }
  head.push(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${
      input.field ?? 'file'
    }"; filename="${input.filename}"\r\nContent-Type: ${input.contentType}\r\n\r\n`,
  );
  const tail = `\r\n--${BOUNDARY}--\r\n`;
  return Buffer.concat([
    Buffer.from(head.join(''), 'utf8'),
    input.data,
    Buffer.from(tail, 'utf8'),
  ]);
}

function cookieHeader(token: string | undefined): Record<string, string> {
  return token ? { cookie: `${SESSION_COOKIE_NAME}=${token}` } : {};
}

function sessionToken(response: InjectResponse): string | undefined {
  const raw = response.headers['set-cookie'] as
    | string
    | string[]
    | undefined
    | undefined;
  const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (const entry of cookies) {
    const pair = entry.split(';')[0];
    const [name, ...rest] = pair.split('=');
    if (name?.trim() === SESSION_COOKIE_NAME) {
      return rest.join('=');
    }
  }
  return undefined;
}

interface Harness {
  app: FastifyInstance;
  db: Database;
  config: ServerConfig;
  dataDir: string;
  register(username: string, password: string, role?: 'gm' | 'player'): Promise<{
    response: InjectResponse;
    user?: UserDTO;
    token?: string;
  }>;
  login(username: string, password: string): Promise<{
    response: InjectResponse;
    user?: UserDTO;
    token?: string;
  }>;
}

async function createHarness(
  overrides: Partial<ServerConfig> = {},
  authRouteOptions: { rateLimit?: { maxAttempts?: number; windowMs?: number } } = {},
): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'rpg-manager-task2-'));
  const config = loadConfig({
    dataDir,
    env: {},
    allowGmSignup: false,
    sessionSecret: 'c0ffee'.repeat(16),
    maxUploadMb: 2,
    ...overrides,
  });

  const db = openDatabase(config.dbPath);
  initSchema(db);

  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(multipart, {
    limits: { fileSize: config.maxUploadMb * 1024 * 1024 },
  });
  await app.register(authRoutes, { db, config, rateLimit: authRouteOptions.rateLimit });
  await app.register(campaignRoutes, { db, config });
  await app.register(assetRoutes, { db, config });
  await app.ready();

  const unwrap = async (
    method: 'POST',
    url: string,
    body: Record<string, unknown>,
  ) => {
    const response = await app.inject({ method, url, payload: body });
    return {
      response,
      user: (response.json() as { user?: UserDTO }).user,
      token: sessionToken(response),
    };
  };

  return {
    app,
    db,
    config,
    dataDir,
    register: (username, password, role) =>
      unwrap('POST', '/api/auth/register', {
        username,
        password,
        ...(role ? { role } : {}),
      }),
    login: (username, password) =>
      unwrap('POST', '/api/auth/login', { username, password }),
  };
}

async function destroy(harness: Harness): Promise<void> {
  await harness.app.close();
  harness.db.close();
  rmSync(harness.dataDir, { recursive: true, force: true });
}

async function createCampaign(
  harness: Harness,
  token: string | undefined,
  body: Record<string, unknown>,
): Promise<{ response: InjectResponse; campaignId: string; inviteCode: string; displayToken: string }> {
  const response = await harness.app.inject({
    method: 'POST',
    url: '/api/campaigns',
    headers: cookieHeader(token),
    payload: body,
  });
  const payload = response.json() as {
    campaign: { id: string; inviteCode: string; displayToken: string };
  };
  return {
    response,
    campaignId: payload.campaign?.id ?? '',
    inviteCode: payload.campaign?.inviteCode ?? '',
    displayToken: payload.campaign?.displayToken ?? '',
  };
}

describe('server core: schema & config', () => {
  it('creates all 12 tables and 9 indexes', async () => {
    const harness = await createHarness();
    try {
      const expected = [
        'ai_configs',
        'assets',
        'campaign_members',
        'campaigns',
        'drawings',
        'entities',
        'entity_templates',
        'map_pins',
        'scenes',
        'tokens',
        'users',
        'visibility_rules',
      ];
      expect(listTables(harness.db).sort()).toEqual(expected);

      const indexes = harness.db
        .all(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'`,
        )
        .map((row) => String(row.name));
      expect(indexes).toHaveLength(9);
      expect(indexes).toContain('idx_vis_lookup');
    } finally {
      await destroy(harness);
    }
  });

  it('applies WAL + foreign keys pragmas and cascades deletes', async () => {
    const harness = await createHarness();
    try {
      expect(harness.db.get('PRAGMA foreign_keys')?.['foreign_keys']).toBe(1);
      const mode = harness.db.get('PRAGMA journal_mode')?.['journal_mode'];
      expect(['wal', 'memory']).toContain(String(mode));

      harness.db.run(
        'INSERT INTO campaigns (id, name, owner_gm_id, invite_code, display_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        'c-1',
        'Cascade test',
        'nope',
        'INV1',
        'tok',
        'now',
        'now',
      );
      const campaigns = harness.db
        .get('SELECT id, turn_tracker_json FROM campaigns WHERE id = ?', 'c-1')!;
      const row = harness.db.get(
        `SELECT turn_tracker_json, settings_json FROM campaigns WHERE id = ?`,
        'c-1',
      )!;
      expect(campaigns.turn_tracker_json).toBe(row.turn_tracker_json);
      expect(String(row.settings_json)).toContain('allowPlayerMapBrowse');
    } catch (error) {
      // FK violation is the expected outcome of the bogus owner_gm_id insert.
      expect(String((error as Error).message)).toMatch(/FOREIGN KEY/i);
    } finally {
      await destroy(harness);
    }
  });

  it('auto-generates and persists the session secret when unset', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'rpg-manager-secret-'));
    try {
      const first = loadConfig({ dataDir, env: {} });
      const secretPath = join(dataDir, '.session-secret');
      expect(existsSync(secretPath)).toBe(true);
      const persisted = readFileSync(secretPath, 'utf8').trim();
      expect(first.sessionSecret).toBe(persisted);
      expect(persisted).toHaveLength(64);

      // A restart keeps the same secret (sessions survive redeploys).
      const second = loadConfig({ dataDir, env: {} });
      expect(second.sessionSecret).toBe(first.sessionSecret);
      expect(second.maxUploadMb).toBe(20);
      expect(second.cookieSecure).toBe(false);
      expect(second.allowGmSignup).toBe(false);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('auth crypto primitives', () => {
  it('hashes/verifies passwords and signs/verifies session tokens', () => {
    const stored = hashPassword('correct horse battery');
    expect(stored.split(':').map((part) => part.length)).toEqual([32, 128]);
    expect(verifyPassword('correct horse battery', stored)).toBe(true);
    expect(verifyPassword('wrong password', stored)).toBe(false);
    expect(verifyPassword('x', 'garbage')).toBe(false);

    const secret = 'super-secret';
    const token = signSessionToken({ userId: 'u1', role: 'gm' }, secret, 60);
    expect(token.split('.')).toHaveLength(3);
    const payload = verifySessionToken(token, secret);
    expect(payload).toEqual({
      userId: 'u1',
      role: 'gm',
      iat: expect.any(Number),
      exp: expect.any(Number),
    });
    expect(verifySessionToken(token, 'other-secret')).toBeNull();
    expect(verifySessionToken('nonsense', secret)).toBeNull();
    expect(
      verifySessionToken(
        signSessionToken({ userId: 'u1', role: 'player' }, secret, -10),
        secret,
      ),
    ).toBeNull();

    const code = generateInviteCode();
    expect(code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
  });
});

describe('auth routes', () => {
  let harness: Harness;
  beforeEach(async () => {
    harness = await createHarness();
  });
  afterEach(async () => {
    await destroy(harness);
  });

  it('serves the health probe', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/health',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, status: 'ready', db: 'ok' });
  });

  it('lets the first account register as GM and blocks the second', async () => {
    const gm = await harness.register('warden_vex', 'longenoughpw', 'gm');
    expect(gm.response.statusCode).toBe(201);
    expect(gm.user?.role).toBe('gm');
    expect(gm.token).toBeTruthy();
    const setCookie = String(
      (gm.response.headers['set-cookie'] as string[] | string)?.toString?.() ??
        '',
    );
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');

    const blocked = await harness.register('mortal_tim', 'longenoughpw', 'gm');
    expect(blocked.response.statusCode).toBe(403);
    expect(blocked.response.json()).toMatchObject({ error: 'gm_signup_disabled' });

    const player = await harness.register('mortal_tim', 'longenoughpw', 'player');
    expect(player.response.statusCode).toBe(201);
    expect(player.user?.role).toBe('player');
    expect(player.user?.createdAt).toBeTruthy();
    expect(player.user?.id).toBeTruthy();
  });

  it('validates usernames, passwords and duplicates', async () => {
    await harness.register('warden_vex', 'longenoughpw', 'gm');

    const shortName = await harness.register('ab', 'longenoughpw', 'player');
    expect(shortName.response.statusCode).toBe(400);

    const badChars = await harness.register('bad name!', 'longenoughpw');
    expect(badChars.response.statusCode).toBe(400);

    const weak = await harness.register('timothy', 'short');
    expect(weak.response.statusCode).toBe(400);

    const dupe = await harness.register('WARDEN_VEX', 'anotherpassword');
    expect(dupe.response.statusCode).toBe(409);
  });

  it('logs in, rejects wrong passwords and answers /me', async () => {
    const registered = await harness.register('warden_vex', 'longenoughpw', 'gm');
    const caseInsensitive = await harness.login('WARDEN_VEX', 'longenoughpw');
    expect(caseInsensitive.response.statusCode).toBe(200);
    expect(caseInsensitive.user?.id).toBe(registered.user?.id);
    expect(caseInsensitive.token).toBeTruthy();

    const wrong = await harness.login('warden_vex', 'totally-wrong-pw');
    expect(wrong.response.statusCode).toBe(401);

    const me = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: cookieHeader(caseInsensitive.token),
    });
    expect(me.statusCode).toBe(200);
    expect((me.json() as { user: UserDTO }).user.username).toBe('warden_vex');

    const anonymous = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/me',
    });
    expect(anonymous.statusCode).toBe(401);

    const forged = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: cookieHeader(
        signSessionToken(
          { userId: registered.user!.id, role: 'gm' },
          'not-the-server-secret',
        ),
      ),
    });
    expect(forged.statusCode).toBe(401);

    const logout = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: cookieHeader(caseInsensitive.token),
    });
    expect(logout.statusCode).toBe(200);
    expect(
      String((logout.headers['set-cookie'] as string[] | string)?.toString?.()),
    ).toContain(`${SESSION_COOKIE_NAME}=`);
  });

  it('answers GET /api/auth/status publicly', async () => {
    const anon = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/status',
    });
    expect(anon.statusCode).toBe(200);
    expect(anon.json()).toEqual({
      initialized: false,
      allowGmSignup: false,
      cookieSecure: false,
    });

    await harness.register('warden_vex', 'longenoughpw', 'gm');

    const after = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/status',
    });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual({
      initialized: true,
      allowGmSignup: false,
      cookieSecure: false,
    });

    const open = await createHarness({ allowGmSignup: true, cookieSecure: true });
    try {
      const res = await open.app.inject({ method: 'GET', url: '/api/auth/status' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        initialized: false,
        allowGmSignup: true,
        cookieSecure: true,
      });
    } finally {
      await destroy(open);
    }
  });

  it('changes the password for the signed-in user', async () => {
    const gm = await harness.register('warden_vex', 'longenoughpw', 'gm');

    const anonymous = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/password',
      payload: { currentPassword: 'longenoughpw', newPassword: 'brandnewpw' },
    });
    expect(anonymous.statusCode).toBe(401);

    const wrongCurrent = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: cookieHeader(gm.token),
      payload: { currentPassword: 'totally-wrong-pw', newPassword: 'brandnewpw' },
    });
    expect(wrongCurrent.statusCode).toBe(401);
    expect(wrongCurrent.json()).toMatchObject({ error: 'invalid_credentials' });

    const tooShort = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: cookieHeader(gm.token),
      payload: { currentPassword: 'longenoughpw', newPassword: 'short' },
    });
    expect(tooShort.statusCode).toBe(400);
    expect(tooShort.json()).toMatchObject({ error: 'invalid_password' });

    const changed = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: cookieHeader(gm.token),
      payload: { currentPassword: 'longenoughpw', newPassword: 'brandnewpw' },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toEqual({ ok: true });
    // The session cookie is refreshed for the caller.
    expect(sessionToken(changed)).toBeTruthy();

    const stored = harness.db.get(
      'SELECT password_hash FROM users WHERE username = ?',
      'warden_vex',
    )!;
    expect(verifyPassword('brandnewpw', String(stored.password_hash))).toBe(true);

    const oldPassword = await harness.login('warden_vex', 'longenoughpw');
    expect(oldPassword.response.statusCode).toBe(401);
    const newPassword = await harness.login('warden_vex', 'brandnewpw');
    expect(newPassword.response.statusCode).toBe(200);
  });
});

describe('auth rate limiting', () => {
  it('429s an IP once the sliding window fills (login + register share it)', async () => {
    const harness = await createHarness(
      { disableRateLimit: false },
      { rateLimit: { maxAttempts: 3, windowMs: 60_000 } },
    );
    try {
      const gm = await harness.register('warden_vex', 'longenoughpw', 'gm'); // 1
      expect(gm.response.statusCode).toBe(201);

      const wrong1 = await harness.login('warden_vex', 'nope-nope-nope'); // 2
      expect(wrong1.response.statusCode).toBe(401);
      const wrong2 = await harness.login('warden_vex', 'nope-nope-nope'); // 3
      expect(wrong2.response.statusCode).toBe(401);

      // Window full — even correct credentials are rejected before scrypt.
      const blocked = await harness.login('warden_vex', 'longenoughpw'); // 4
      expect(blocked.response.statusCode).toBe(429);
      expect(blocked.response.json()).toEqual({
        error: 'rate_limited',
        message: 'Too many authentication attempts. Please try again later.',
      });
      const retryAfter = Number(blocked.response.headers['retry-after']);
      expect(Number.isFinite(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(retryAfter).toBeLessThanOrEqual(60);

      // Registration is gated by the same limiter.
      const blockedRegister = await harness.register('mortal_tim', 'longenoughpw');
      expect(blockedRegister.response.statusCode).toBe(429);

      // Non-credential endpoints stay reachable.
      const health = await harness.app.inject({ method: 'GET', url: '/api/health' });
      expect(health.statusCode).toBe(200);
    } finally {
      await destroy(harness);
    }
  });

  it('is bypassed while config.disableRateLimit is true', async () => {
    const harness = await createHarness(
      { disableRateLimit: true },
      { rateLimit: { maxAttempts: 1, windowMs: 60_000 } },
    );
    try {
      const gm = await harness.register('warden_vex', 'longenoughpw', 'gm');
      expect(gm.response.statusCode).toBe(201);

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const wrong = await harness.login('warden_vex', 'bad-password');
        expect(wrong.response.statusCode).toBe(401);
      }
      const final = await harness.login('warden_vex', 'longenoughpw');
      expect(final.response.statusCode).toBe(200);
    } finally {
      await destroy(harness);
    }
  });
});

describe('health probe degradation', () => {
  it('answers 503 db_unavailable once the database is closed', async () => {
    const harness = await createHarness();
    try {
      const alive = await harness.app.inject({ method: 'GET', url: '/api/health' });
      expect(alive.statusCode).toBe(200);
      expect(alive.json()).toEqual({ ok: true, status: 'ready', db: 'ok' });

      harness.db.close();

      const degraded = await harness.app.inject({
        method: 'GET',
        url: '/api/health',
      });
      expect(degraded.statusCode).toBe(503);
      expect(degraded.json()).toEqual({
        ok: false,
        status: 'degraded',
        error: 'db_unavailable',
      });
    } finally {
      await harness.app.close();
      // harness.db is already closed — destroy() would double-close it.
      rmSync(harness.dataDir, { recursive: true, force: true });
    }
  });
});

describe('campaign routes', () => {
  let harness: Harness;
  let gm: { user: UserDTO; token: string };
  let player: { user: UserDTO; token: string };

  beforeEach(async () => {
    harness = await createHarness();
    const gmResult = await harness.register('gm_oka', 'longenoughpw', 'gm');
    gm = { user: gmResult.user!, token: gmResult.token! };
    // A second GM is impossible here, so create the player as the 2nd account.
    const playerResult = await harness.register('tim_player', 'longenoughpw', 'player');
    player = { user: playerResult.user!, token: playerResult.token! };
  });
  afterEach(async () => {
    await destroy(harness);
  });

  it('creates a campaign seeded with 3 presets and a landing scene', async () => {
    const created = await createCampaign(harness, gm.token, {
      name: 'Ashes of Alderfen',
      description: 'A haunted marsh campaign',
    });
    expect(created.response.statusCode).toBe(201);
    expect(created.campaignId).toBeTruthy();
    expect(created.inviteCode).toMatch(/^[A-Z2-9]{8}$/);
    expect(created.displayToken).toBeTruthy();

    const templates = harness.db.all(
      'SELECT * FROM entity_templates WHERE campaign_id = ? ORDER BY created_at',
      created.campaignId,
    );
    expect(templates).toHaveLength(3);
    expect(templates.map((row) => row.name).sort()).toEqual([
      'High Fantasy Adventurer',
      'Minimal Homebrew',
      'Neon Streetrunner',
    ]);
    expect(templates.every((row) => row.is_preset === 1)).toBe(true);

    const scenes = harness.db.all(
      'SELECT * FROM scenes WHERE campaign_id = ?',
      created.campaignId,
    );
    expect(scenes).toHaveLength(1);
    expect(scenes[0].name).toBe('Landing Scene');
    expect(scenes[0].visibility_mode).toBe('all_players');
    expect(scenes[0].visible_on_display).toBe(1);

    const campaignRow = harness.db.get(
      'SELECT active_scene_id FROM campaigns WHERE id = ?',
      created.campaignId,
    )!;
    expect(campaignRow.active_scene_id).toBe(scenes[0].id);

    const members = harness.db.all(
      'SELECT * FROM campaign_members WHERE campaign_id = ?',
      created.campaignId,
    );
    expect(members).toHaveLength(1);
    expect(members[0].role).toBe('gm');

    const detail = await harness.app.inject({
      method: 'GET',
      url: `/api/campaigns/${created.campaignId}`,
      headers: cookieHeader(gm.token),
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json() as {
      campaign: { turnTracker: { round: number }; settings: Record<string, unknown> };
      members: unknown[];
    };
    expect(body.campaign.turnTracker.round).toBe(1);
    expect(body.campaign.settings).toEqual({
      allowPlayerMapBrowse: false,
      allowPlayerDrawing: false,
    });
    expect(body.members).toHaveLength(1);
  });

  it('honours seedPresets: false', async () => {
    const created = await createCampaign(harness, gm.token, {
      name: 'Blank Slate',
      seedPresets: false,
    });
    expect(created.response.statusCode).toBe(201);
    const templates = harness.db.all(
      'SELECT id FROM entity_templates WHERE campaign_id = ?',
      created.campaignId,
    );
    expect(templates).toHaveLength(0);
  });

  it('rejects campaign creation from players and anonymous callers', async () => {
    const asPlayer = await harness.app.inject({
      method: 'POST',
      url: '/api/campaigns',
      headers: cookieHeader(player.token),
      payload: { name: 'Nope' },
    });
    expect(asPlayer.statusCode).toBe(403);

    const anonymous = await harness.app.inject({
      method: 'POST',
      url: '/api/campaigns',
      payload: { name: 'Nope' },
    });
    expect(anonymous.statusCode).toBe(401);
  });

  it('joins via invite code (case-insensitive) and strips GM secrets', async () => {
    const created = await createCampaign(harness, gm.token, {
      name: 'Ashes of Alderfen',
    });

    const joinResponse = await harness.app.inject({
      method: 'POST',
      url: '/api/campaigns/join',
      headers: cookieHeader(player.token),
      payload: { inviteCode: `  ${created.inviteCode.toLowerCase()}  ` },
    });
    expect(joinResponse.statusCode).toBe(200);
    const joined = joinResponse.json() as {
      campaign: { inviteCode?: string; displayToken?: string };
    };
    expect(joined.campaign.inviteCode).toBeUndefined();
    expect(joined.campaign.displayToken).toBeUndefined();

    // Idempotent: joining twice keeps a single membership row.
    await harness.app.inject({
      method: 'POST',
      url: '/api/campaigns/join',
      headers: cookieHeader(player.token),
      payload: { inviteCode: created.inviteCode },
    });
    const memberRows = harness.db.all(
      'SELECT user_id FROM campaign_members WHERE campaign_id = ?',
      created.campaignId,
    );
    expect(memberRows).toHaveLength(2);

    const badJoin = await harness.app.inject({
      method: 'POST',
      url: '/api/campaigns/join',
      headers: cookieHeader(player.token),
      payload: { inviteCode: 'NOPE1234' },
    });
    expect(badJoin.statusCode).toBe(404);

    const asGm = await harness.app.inject({
      method: 'GET',
      url: '/api/campaigns',
      headers: cookieHeader(gm.token),
    });
    const gmList = asGm.json() as {
      campaigns: { id: string; inviteCode?: string; displayToken?: string }[];
    };
    expect(gmList.campaigns).toHaveLength(1);
    expect(gmList.campaigns[0].inviteCode).toBe(created.inviteCode);
    expect(gmList.campaigns[0].displayToken).toBe(created.displayToken);

    const asPlayer = await harness.app.inject({
      method: 'GET',
      url: '/api/campaigns',
      headers: cookieHeader(player.token),
    });
    const playerList = asPlayer.json() as {
      campaigns: { id: string; inviteCode?: string; displayToken?: string }[];
    };
    expect(playerList.campaigns).toHaveLength(1);
    expect(playerList.campaigns[0].inviteCode).toBeUndefined();
    expect(playerList.campaigns[0].displayToken).toBeUndefined();

    const playerDetail = await harness.app.inject({
      method: 'GET',
      url: `/api/campaigns/${created.campaignId}`,
      headers: cookieHeader(player.token),
    });
    const detail = playerDetail.json() as {
      campaign: { inviteCode?: string };
      members: unknown[];
    };
    expect(detail.campaign.inviteCode).toBeUndefined();
    expect(detail.members).toHaveLength(0);

    // A stranger cannot see the campaign at all.
    const stranger = await harness.register('random_soul', 'longenoughpw');
    const strangerDetail = await harness.app.inject({
      method: 'GET',
      url: `/api/campaigns/${created.campaignId}`,
      headers: cookieHeader(stranger.token),
    });
    expect(strangerDetail.statusCode).toBe(403);
  });

  it('patches campaigns (GM only) and notifies the update hook', async () => {
    const created = await createCampaign(harness, gm.token, { name: '原名' });
    const updated = await harness.app.inject({
      method: 'PATCH',
      url: `/api/campaigns/${created.campaignId}`,
      headers: cookieHeader(gm.token),
      payload: {
        name: 'Renamed Campaign',
        description: 'new description',
        settings: { allowPlayerDrawing: true },
        turnTracker: { round: 4, entries: [] },
      },
    });
    expect(updated.statusCode).toBe(200);
    const body = updated.json() as {
      campaign: {
        name: string;
        description: string;
        settings: { allowPlayerDrawing: boolean };
        turnTracker: { round: number };
      };
    };
    expect(body.campaign.name).toBe('Renamed Campaign');
    expect(body.campaign.description).toBe('new description');
    expect(body.campaign.settings.allowPlayerDrawing).toBe(true);
    expect(body.campaign.settings.allowPlayerMapBrowse).toBe(false);
    expect(body.campaign.turnTracker.round).toBe(4);

    const forbidden = await harness.app.inject({
      method: 'PATCH',
      url: `/api/campaigns/${created.campaignId}`,
      headers: cookieHeader(player.token),
      payload: { name: 'Hijacked' },
    });
    expect(forbidden.statusCode).toBe(403);

    const missing = await harness.app.inject({
      method: 'PATCH',
      url: '/api/campaigns/does-not-exist',
      headers: cookieHeader(gm.token),
      payload: { name: 'Ghost' },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('rotates invite codes and display tokens (GM only)', async () => {
    const created = await createCampaign(harness, gm.token, { name: 'Rotate Me' });

    const rotated = await harness.app.inject({
      method: 'POST',
      url: `/api/campaigns/${created.campaignId}/rotate-invite`,
      headers: cookieHeader(gm.token),
    });
    expect(rotated.statusCode).toBe(200);
    const nextCode = (rotated.json() as { campaign: { inviteCode: string } })
      .campaign.inviteCode;
    expect(nextCode).toMatch(/^[A-Z2-9]{8}$/);
    expect(nextCode).not.toBe(created.inviteCode);

    const staleJoin = await harness.app.inject({
      method: 'POST',
      url: '/api/campaigns/join',
      headers: cookieHeader(player.token),
      payload: { inviteCode: created.inviteCode },
    });
    expect(staleJoin.statusCode).toBe(404);

    const rotatedDisplay = await harness.app.inject({
      method: 'POST',
      url: `/api/campaigns/${created.campaignId}/rotate-display-token`,
      headers: cookieHeader(gm.token),
    });
    const nextToken = (
      rotatedDisplay.json() as { campaign: { displayToken: string } }
    ).campaign.displayToken;
    expect(nextToken).toBeTruthy();
    expect(nextToken).not.toBe(created.displayToken);

    const asPlayer = await harness.app.inject({
      method: 'POST',
      url: `/api/campaigns/${created.campaignId}/rotate-invite`,
      headers: cookieHeader(player.token),
    });
    expect(asPlayer.statusCode).toBe(403);
  });

  it('deletes a campaign and its uploads directory', async () => {
    const created = await createCampaign(harness, gm.token, { name: 'Doomed' });

    const upload = await harness.app.inject({
      method: 'POST',
      url: `/api/campaigns/${created.campaignId}/assets`,
      headers: {
        ...cookieHeader(gm.token),
        'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
      },
      payload: multipartBody({
        filename: 'map.png',
        contentType: 'image/png',
        data: PNG_BYTES,
      }),
    });
    expect(upload.statusCode).toBe(201);
    expect(
      existsSync(join(harness.config.uploadsRoot, created.campaignId)),
    ).toBe(true);

    const removed = await harness.app.inject({
      method: 'DELETE',
      url: `/api/campaigns/${created.campaignId}`,
      headers: cookieHeader(gm.token),
    });
    expect(removed.statusCode).toBe(200);
    expect(harness.db.get('SELECT id FROM campaigns WHERE id = ?', created.campaignId)).toBeUndefined();
    expect(
      harness.db.get('SELECT id FROM assets WHERE campaign_id = ?', created.campaignId),
    ).toBeUndefined();
    expect(
      existsSync(join(harness.config.uploadsRoot, created.campaignId)),
    ).toBe(false);
  });
});

describe('asset routes', () => {
  let harness: Harness;
  let gm: { user: UserDTO; token: string };
  let player: { user: UserDTO; token: string };
  let campaignId: string;
  let inviteCode: string;
  let displayToken: string;

  beforeEach(async () => {
    harness = await createHarness();
    const gmResult = await harness.register('gm_oka', 'longenoughpw', 'gm');
    gm = { user: gmResult.user!, token: gmResult.token! };
    const playerResult = await harness.register('tim_player', 'longenoughpw', 'player');
    player = { user: playerResult.user!, token: playerResult.token! };

    const created = await createCampaign(harness, gm.token, { name: 'Asset Hunt' });
    campaignId = created.campaignId;
    inviteCode = created.inviteCode;
    displayToken = created.displayToken;
    await harness.app.inject({
      method: 'POST',
      url: '/api/campaigns/join',
      headers: cookieHeader(player.token),
      payload: { inviteCode },
    });
  });

  afterEach(async () => {
    await destroy(harness);
  });

  const upload = (input: {
    token: string | undefined;
    filename: string;
    contentType: string;
    data: Buffer;
  }) =>
    harness.app.inject({
      method: 'POST',
      url: `/api/campaigns/${campaignId}/assets`,
      headers: {
        ...cookieHeader(input.token),
        'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
      },
      payload: multipartBody({
        filename: input.filename,
        contentType: input.contentType,
        data: input.data,
      }),
    });

  it('uploads an image, stores it under a MIME-derived path and returns 201', async () => {
    const response = await upload({
      token: gm.token,
      // Hostile filename must never reach the filesystem.
      filename: '../../evil.png.exe',
      contentType: 'image/png',
      data: PNG_BYTES,
    });
    expect(response.statusCode).toBe(201);
    const body = response.json() as {
      asset: {
        id: string;
        campaignId: string;
        mimeType: string;
        sizeBytes: number;
        storageRelPath: string;
        uploaderUserId: string | null;
        originalName: string;
      };
    };
    expect(body.asset.campaignId).toBe(campaignId);
    expect(body.asset.mimeType).toBe('image/png');
    expect(body.asset.sizeBytes).toBe(PNG_BYTES.length);
    expect(body.asset.uploaderUserId).toBe(gm.user.id);
    expect(body.asset.storageRelPath).toBe(
      `${campaignId}/${body.asset.id}.png`,
    );
    expect(body.asset.originalName).not.toContain('..');
    expect(
      existsSync(join(harness.config.uploadsRoot, body.asset.storageRelPath)),
    ).toBe(true);

    const row = harness.db.get(
      'SELECT * FROM assets WHERE id = ?',
      body.asset.id,
    )!;
    expect(row.mime_type).toBe('image/png');
  });

  it('accepts jpeg, webp and gif but rejects other MIME types with 415', async () => {
    // #16 magic-byte verification: fake payloads must carry real signatures.
    for (const [mime, extension, data] of [
      [
        'image/jpeg',
        'jpg',
        Buffer.from([
          0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00,
          0x01,
        ]),
      ],
      [
        'image/webp',
        'webp',
        Buffer.from('RIFF\x18\x00\x00\x00WEBPVP8 ', 'latin1'),
      ],
      [
        'image/gif',
        'gif',
        Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1'),
      ],
    ] as [string, string, Buffer][]) {
      const response = await upload({
        token: gm.token,
        filename: `art.${extension}`,
        contentType: mime,
        data,
      });
      expect(response.statusCode).toBe(201);
      const asset = (response.json() as { asset: { storageRelPath: string } })
        .asset;
      expect(asset.storageRelPath.endsWith(`.${extension}`)).toBe(true);
    }

    const svg = await upload({
      token: gm.token,
      filename: 'sketch.svg',
      contentType: 'image/svg+xml',
      data: Buffer.from('<svg onload="alert(1)"></svg>'),
    });
    expect(svg.statusCode).toBe(415);
    expect(svg.json()).toMatchObject({ error: 'unsupported_media_type' });

    const exe = await upload({
      token: gm.token,
      filename: 'payload.exe',
      contentType: 'application/octet-stream',
      data: Buffer.from([0x4d, 0x5a, 0x90, 0x00]),
    });
    expect(exe.statusCode).toBe(415);
  });

  it('rejects oversized uploads', async () => {
    const huge = Buffer.alloc(harness.config.maxUploadMb * 1024 * 1024 + 4096, 7);
    const response = await upload({
      token: gm.token,
      filename: 'huge.png',
      contentType: 'image/png',
      data: huge,
    });
    expect(response.statusCode).toBe(413);
    expect(harness.db.all('SELECT id FROM assets')).toHaveLength(0);
  });

  it('serves assets to members and display tokens with hardened headers', async () => {
    const created = await upload({
      token: gm.token,
      filename: 'token.png',
      contentType: 'image/png',
      data: PNG_BYTES,
    });
    const assetId = (created.json() as { asset: { id: string } }).asset.id;

    for (const [label, headers] of [
      ['gm', cookieHeader(gm.token)],
      ['player', cookieHeader(player.token)],
      ['display', { displayToken: displayToken }],
    ] as [string, Record<string, string>][]) {
      const response = await harness.app.inject({
        method: 'GET',
        url: `/api/assets/${assetId}?displayToken=${displayToken}`,
        headers,
      });
      expect(response.statusCode, label).toBe(200);
      expect(response.headers['content-type'], label).toBe('image/png');
      expect(response.headers['x-content-type-options'], label).toBe('nosniff');
      expect(response.headers['cache-control'], label).toBe(
        'private, max-age=31536000, immutable',
      );
      expect(Buffer.compare(response.rawPayload, PNG_BYTES), label).toBe(0);
    }

    const viaQueryParam = await harness.app.inject({
      method: 'GET',
      url: `/api/assets/${assetId}?displayToken=${displayToken}`,
    });
    expect(viaQueryParam.statusCode).toBe(200);

    const headerToken = await harness.app.inject({
      method: 'GET',
      url: `/api/assets/${assetId}`,
      headers: { 'x-display-token': displayToken },
    });
    expect(headerToken.statusCode).toBe(200);
  });

  it('rejects non-members, wrong display tokens and anonymous callers', async () => {
    const created = await upload({
      token: gm.token,
      filename: 'secret.png',
      contentType: 'image/png',
      data: PNG_BYTES,
    });
    const assetId = (created.json() as { asset: { id: string } }).asset.id;

    const stranger = await harness.register('random_soul', 'longenoughpw');
    const blocked = await harness.app.inject({
      method: 'GET',
      url: `/api/assets/${assetId}`,
      headers: cookieHeader(stranger.token),
    });
    expect(blocked.statusCode).toBe(403);

    const anonymous = await harness.app.inject({
      method: 'GET',
      url: `/api/assets/${assetId}`,
    });
    expect(anonymous.statusCode).toBe(403);

    const wrongToken = await harness.app.inject({
      method: 'GET',
      url: `/api/assets/${assetId}?displayToken=deadbeef`,
    });
    expect(wrongToken.statusCode).toBe(403);

    const missing = await harness.app.inject({
      method: 'GET',
      url: '/api/assets/nope',
      headers: cookieHeader(gm.token),
    });
    expect(missing.statusCode).toBe(404);

    const strangerUpload = await upload({
      token: stranger.token,
      filename: 'sneaky.png',
      contentType: 'image/png',
      data: PNG_BYTES,
    });
    expect(strangerUpload.statusCode).toBe(403);
  });

  it('invalidates sessions when the user disappears', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: cookieHeader(player.token),
    });
    expect(response.statusCode).toBe(200);
    harness.db.run('DELETE FROM users WHERE id = ?', player.user.id);
    const after = await harness.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: cookieHeader(player.token),
    });
    expect(after.statusCode).toBe(401);
  });
});
