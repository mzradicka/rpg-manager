/**
 * Task 29 gate: campaign member role/removal hardening plus asset magic-byte
 * verification and `Content-Security-Policy: sandbox` downloads
 * (spec Sections 1 & 4.4, issues #15/#16).
 */

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance, type InjectResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CampaignMemberDTO, UserDTO } from '@rpg-manager/shared';
import { SESSION_COOKIE_NAME } from '../auth/middleware.js';
import { loadConfig, type ServerConfig } from '../config.js';
import { initSchema } from '../db/schema.js';
import { openDatabase, type Database } from '../db/sqlite.js';
import { assetRoutes, hasValidImageSignature } from '../routes/assets.js';
import { authRoutes } from '../routes/auth.js';
import { campaignRoutes } from '../routes/campaigns.js';

/* --------------------------------------------------------------------------
 * Fixtures: real magic headers for every whitelisted image family.
 * ------------------------------------------------------------------------ */

/** Smallest valid 1x1 PNG. */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

/** Real JPEG: SOI + APP0/JFIF marker block + EOI. */
const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from('JFIF\0', 'latin1'),
  Buffer.from([0x01, 0x02, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  Buffer.from([0xff, 0xd9]),
]);

/** Real GIF89a: header + logical screen descriptor + trailer. */
const GIF_BYTES = Buffer.concat([
  Buffer.from('GIF89a', 'latin1'),
  Buffer.from([0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x3b]),
]);

/** Real RIFF/WEBP container (VP8 chunk). */
const WEBP_BYTES = (() => {
  const body = Buffer.concat([
    Buffer.from('WEBP', 'latin1'),
    Buffer.from('VP8 ', 'latin1'),
    Buffer.from([0x06, 0x00, 0x00, 0x00]),
    Buffer.from([0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a, 0x01, 0x00, 0x02]),
  ]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length - 8, 0);
  return Buffer.concat([Buffer.from('RIFF', 'latin1'), size, body]);
})();

/** PE header bytes — plausible-looking "image" that must never pass. */
const FAKE_IMAGE = Buffer.concat([
  Buffer.from('MZ\u0090\u0000binary payload pretending to be art', 'latin1'),
  Buffer.from([0x00, 0x01, 0x02, 0x03]),
]);

/* --------------------------------------------------------------------------
 * Harness
 * ------------------------------------------------------------------------ */

const BOUNDARY = '----rpgManagerTask29Boundary';

function multipartBody(input: {
  filename: string;
  contentType: string;
  data: Buffer;
}): Buffer {
  const head =
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; ` +
    `filename="${input.filename}"\r\nContent-Type: ${input.contentType}\r\n\r\n`;
  const tail = `\r\n--${BOUNDARY}--\r\n`;
  return Buffer.concat([
    Buffer.from(head, 'utf8'),
    input.data,
    Buffer.from(tail, 'utf8'),
  ]);
}

function cookieHeader(token: string | undefined): Record<string, string> {
  return token ? { cookie: `${SESSION_COOKIE_NAME}=${token}` } : {};
}

function sessionToken(response: InjectResponse): string | undefined {
  const raw = response.headers['set-cookie'] as string | string[] | undefined;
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

interface UpdateEvent {
  campaignId: string;
  change: string;
  campaignName: string;
}

interface Harness {
  app: FastifyInstance;
  db: Database;
  config: ServerConfig;
  dataDir: string;
  /** Captured `onCampaignUpdated` fan-out calls. */
  events: UpdateEvent[];
  register(
    username: string,
    password: string,
    role?: 'gm' | 'player',
  ): Promise<{ response: InjectResponse; user?: UserDTO; token?: string }>;
}

async function createHarness(): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'rpg-manager-task29-'));
  const config = loadConfig({
    dataDir,
    env: {},
    allowGmSignup: false,
    sessionSecret: 'c0ffee'.repeat(16),
    maxUploadMb: 2,
  });

  const db = openDatabase(config.dbPath);
  initSchema(db);

  const events: UpdateEvent[] = [];
  const app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(multipart, {
    limits: { fileSize: config.maxUploadMb * 1024 * 1024 },
  });
  await app.register(authRoutes, { db, config });
  await app.register(campaignRoutes, {
    db,
    config,
    onCampaignUpdated: (campaignId, campaign, change) => {
      events.push({ campaignId, change, campaignName: campaign.name });
    },
  });
  await app.register(assetRoutes, { db, config });
  await app.ready();

  return {
    app,
    db,
    config,
    dataDir,
    events,
    register: async (username, password, role) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { username, password, ...(role ? { role } : {}) },
      });
      return {
        response,
        user: (response.json() as { user?: UserDTO }).user,
        token: sessionToken(response),
      };
    },
  };
}

async function destroy(harness: Harness): Promise<void> {
  await harness.app.close();
  harness.db.close();
  rmSync(harness.dataDir, { recursive: true, force: true });
}

interface CampaignFixture {
  campaignId: string;
  inviteCode: string;
}

async function createCampaign(
  harness: Harness,
  gmToken: string,
): Promise<CampaignFixture> {
  const response = await harness.app.inject({
    method: 'POST',
    url: '/api/campaigns',
    headers: cookieHeader(gmToken),
    payload: { name: 'Hardening Party' },
  });
  const payload = response.json() as {
    campaign: { id: string; inviteCode: string };
  };
  return {
    campaignId: payload.campaign.id,
    inviteCode: payload.campaign.inviteCode,
  };
}

/** Freeze `updated_at` far in the past so route-side bumps are detectable. */
function stampOldUpdatedAt(harness: Harness, campaignId: string): void {
  harness.db.run(
    'UPDATE campaigns SET updated_at = ? WHERE id = ?',
    '2000-01-01T00:00:00.000Z',
    campaignId,
  );
}

function freshUpdatedAt(harness: Harness, campaignId: string): boolean {
  const row = harness.db.get(
    'SELECT updated_at FROM campaigns WHERE id = ?',
    campaignId,
  )!;
  return String(row.updated_at) > '2000-01-01T00:00:00.000Z';
}

async function joinPlayer(
  harness: Harness,
  token: string,
  inviteCode: string,
): Promise<void> {
  const response = await harness.app.inject({
    method: 'POST',
    url: '/api/campaigns/join',
    headers: cookieHeader(token),
    payload: { inviteCode },
  });
  expect(response.statusCode).toBe(200);
}

/* --------------------------------------------------------------------------
 * PATCH /api/campaigns/:id/members/:userId
 * ------------------------------------------------------------------------ */

describe('campaign member role updates', () => {
  let harness: Harness;
  let gm: { user: UserDTO; token: string };
  let player: { user: UserDTO; token: string };
  let stranger: { user: UserDTO; token: string };
  let campaign: CampaignFixture;

  beforeEach(async () => {
    harness = await createHarness();
    const gmResult = await harness.register('gm_oka', 'longenoughpw', 'gm');
    gm = { user: gmResult.user!, token: gmResult.token! };
    const playerResult = await harness.register('tim_player', 'longenoughpw');
    player = { user: playerResult.user!, token: playerResult.token! };
    const strangerResult = await harness.register('lurker_sam', 'longenoughpw');
    stranger = { user: strangerResult.user!, token: strangerResult.token! };
    campaign = await createCampaign(harness, gm.token);
    await joinPlayer(harness, player.token, campaign.inviteCode);
  });

  afterEach(async () => {
    await destroy(harness);
  });

  const patchMember = (
    token: string | undefined,
    targetUserId: string,
    payload: Record<string, unknown>,
  ) =>
    harness.app.inject({
      method: 'PATCH',
      url: `/api/campaigns/${campaign.campaignId}/members/${targetUserId}`,
      headers: cookieHeader(token),
      payload,
    });

  it('promotes and demotes members, broadcasting members-updated', async () => {
    stampOldUpdatedAt(harness, campaign.campaignId);

    const promoted = await patchMember(gm.token, player.user.id, { role: 'gm' });
    expect(promoted.statusCode).toBe(200);
    const promotedBody = promoted.json() as { member: CampaignMemberDTO };
    expect(promotedBody.member).toEqual({
      userId: player.user.id,
      username: 'tim_player',
      role: 'gm',
      joinedAt: expect.any(String),
    });
    expect(
      harness.db.get(
        'SELECT role FROM campaign_members WHERE campaign_id = ? AND user_id = ?',
        campaign.campaignId,
        player.user.id,
      )?.role,
    ).toBe('gm');
    expect(freshUpdatedAt(harness, campaign.campaignId)).toBe(true);

    const demoted = await patchMember(gm.token, player.user.id, {
      role: 'player',
    });
    expect(demoted.statusCode).toBe(200);
    expect((demoted.json() as { member: CampaignMemberDTO }).member.role).toBe(
      'player',
    );
    expect(
      harness.db.get(
        'SELECT role FROM campaign_members WHERE campaign_id = ? AND user_id = ?',
        campaign.campaignId,
        player.user.id,
      )?.role,
    ).toBe('player');

    expect(harness.events).toHaveLength(2);
    for (const event of harness.events) {
      expect(event.change).toBe('members-updated');
      expect(event.campaignId).toBe(campaign.campaignId);
      expect(event.campaignName).toBe('Hardening Party');
    }

    // A promoted GM member can manage other members too.
    await patchMember(gm.token, player.user.id, { role: 'gm' });
    const byPromoted = await patchMember(player.token, stranger.user.id, {
      role: 'player',
    });
    // Stranger is not a member -> campaign member check passes (promoted GM),
    // but membership lookup answers 404.
    expect(byPromoted.statusCode).toBe(404);
  });

  it('forbids players from touching member roles', async () => {
    const attempt = await patchMember(player.token, player.user.id, {
      role: 'gm',
    });
    expect(attempt.statusCode).toBe(403);
    expect(
      harness.db.get(
        'SELECT role FROM campaign_members WHERE campaign_id = ? AND user_id = ?',
        campaign.campaignId,
        player.user.id,
      )?.role,
    ).toBe('player');
    expect(harness.events).toHaveLength(0);
  });

  it('never lets the campaign owner role be modified', async () => {
    const self = await patchMember(gm.token, gm.user.id, { role: 'player' });
    expect(self.statusCode).toBe(400);
    expect(self.json()).toMatchObject({ error: 'cannot_modify_owner' });

    const reaffirm = await patchMember(gm.token, gm.user.id, { role: 'gm' });
    expect(reaffirm.statusCode).toBe(400);

    expect(
      harness.db.get(
        'SELECT role FROM campaign_members WHERE campaign_id = ? AND user_id = ?',
        campaign.campaignId,
        gm.user.id,
      )?.role,
    ).toBe('gm');
    expect(harness.events).toHaveLength(0);
  });

  it('validates the role payload and unknown members', async () => {
    const badRole = await patchMember(gm.token, player.user.id, {
      role: 'admin',
    });
    expect(badRole.statusCode).toBe(400);
    expect(badRole.json()).toMatchObject({ error: 'invalid_role' });

    const missingRole = await patchMember(gm.token, player.user.id, {});
    expect(missingRole.statusCode).toBe(400);
    expect(missingRole.json()).toMatchObject({ error: 'invalid_role' });

    const unknown = await patchMember(gm.token, stranger.user.id, {
      role: 'gm',
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ error: 'member_not_found' });

    const anonymous = await patchMember(undefined, player.user.id, {
      role: 'gm',
    });
    expect(anonymous.statusCode).toBe(401);
    expect(harness.events).toHaveLength(0);
  });
});

/* --------------------------------------------------------------------------
 * DELETE /api/campaigns/:id/members/:userId
 * ------------------------------------------------------------------------ */

describe('campaign member removal', () => {
  let harness: Harness;
  let gm: { user: UserDTO; token: string };
  let player: { user: UserDTO; token: string };
  let other: { user: UserDTO; token: string };
  let campaign: CampaignFixture;

  beforeEach(async () => {
    harness = await createHarness();
    const gmResult = await harness.register('gm_oka', 'longenoughpw', 'gm');
    gm = { user: gmResult.user!, token: gmResult.token! };
    const playerResult = await harness.register('tim_player', 'longenoughpw');
    player = { user: playerResult.user!, token: playerResult.token! };
    const otherResult = await harness.register('ana_player', 'longenoughpw');
    other = { user: otherResult.user!, token: otherResult.token! };
    campaign = await createCampaign(harness, gm.token);
    await joinPlayer(harness, player.token, campaign.inviteCode);
    await joinPlayer(harness, other.token, campaign.inviteCode);
  });

  afterEach(async () => {
    await destroy(harness);
  });

  const removeMember = (token: string | undefined, targetUserId: string) =>
    harness.app.inject({
      method: 'DELETE',
      url: `/api/campaigns/${campaign.campaignId}/members/${targetUserId}`,
      headers: cookieHeader(token),
    });

  it('lets the GM remove a member and cleans up visibility rules', async () => {
    harness.db.run(
      `INSERT INTO visibility_rules
         (id, campaign_id, target_type, target_id, user_id, can_view, can_edit)
       VALUES (?, ?, 'entity', 'e-1', ?, 1, 0)`,
      'vr-1',
      campaign.campaignId,
      player.user.id,
    );
    harness.db.run(
      `INSERT INTO visibility_rules
         (id, campaign_id, target_type, target_id, user_id, can_view, can_edit)
       VALUES (?, ?, 'entity', 'e-2', ?, 1, 0)`,
      'vr-2',
      campaign.campaignId,
      other.user.id,
    );
    stampOldUpdatedAt(harness, campaign.campaignId);
    harness.events.length = 0;

    const removed = await removeMember(gm.token, player.user.id);
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ ok: true, id: player.user.id });

    expect(
      harness.db.get(
        'SELECT user_id FROM campaign_members WHERE campaign_id = ? AND user_id = ?',
        campaign.campaignId,
        player.user.id,
      ),
    ).toBeUndefined();
    expect(
      harness.db.get(
        'SELECT id FROM visibility_rules WHERE campaign_id = ? AND user_id = ?',
        campaign.campaignId,
        player.user.id,
      ),
    ).toBeUndefined();
    // The other member's rules survive.
    expect(
      harness.db.get(
        'SELECT id FROM visibility_rules WHERE campaign_id = ? AND user_id = ?',
        campaign.campaignId,
        other.user.id,
      ),
    ).toBeTruthy();
    expect(freshUpdatedAt(harness, campaign.campaignId)).toBe(true);
    expect(harness.events).toHaveLength(1);
    expect(harness.events[0]).toMatchObject({
      campaignId: campaign.campaignId,
      change: 'members-updated',
    });
  });

  it('allows a player to leave, but never to evict someone else', async () => {
    harness.events.length = 0;

    const eviction = await removeMember(player.token, other.user.id);
    expect(eviction.statusCode).toBe(403);
    expect(eviction.json()).toMatchObject({ error: 'forbidden' });

    const selfLeave = await removeMember(player.token, player.user.id);
    expect(selfLeave.statusCode).toBe(200);
    expect(selfLeave.json()).toEqual({ ok: true, id: player.user.id });
    expect(
      harness.db.get(
        'SELECT user_id FROM campaign_members WHERE campaign_id = ? AND user_id = ?',
        campaign.campaignId,
        player.user.id,
      ),
    ).toBeUndefined();
    expect(harness.events).toHaveLength(1);
    expect(harness.events[0].change).toBe('members-updated');
  });

  it('protects the campaign owner from removal', async () => {
    const selfRemove = await removeMember(gm.token, gm.user.id);
    expect(selfRemove.statusCode).toBe(400);
    expect(selfRemove.json()).toMatchObject({ error: 'cannot_remove_owner' });
    expect(
      harness.db.get(
        'SELECT user_id FROM campaign_members WHERE campaign_id = ? AND user_id = ?',
        campaign.campaignId,
        gm.user.id,
      ),
    ).toBeTruthy();
    expect(harness.events).toHaveLength(0);
  });

  it('answers 404 for non-members and 401/403 for outsiders', async () => {
    const unknown = await removeMember(gm.token, 'no-such-user');
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ error: 'member_not_found' });

    const outsider = await harness.register('lurker_sam', 'longenoughpw');
    const blocked = await removeMember(
      outsider.token,
      other.user.id,
    );
    expect(blocked.statusCode).toBe(403);

    const anonymous = await removeMember(undefined, other.user.id);
    expect(anonymous.statusCode).toBe(401);

    const missingCampaign = await harness.app.inject({
      method: 'DELETE',
      url: '/api/campaigns/ghost-campaign/members/x',
      headers: cookieHeader(gm.token),
    });
    expect(missingCampaign.statusCode).toBe(404);
    expect(missingCampaign.json()).toMatchObject({
      error: 'campaign_not_found',
    });
  });
});

/* --------------------------------------------------------------------------
 * Asset magic-byte validation + CSP sandbox downloads
 * ------------------------------------------------------------------------ */

describe('asset magic-byte validation', () => {
  it('accepts the real signatures of every whitelisted family', () => {
    expect(hasValidImageSignature('image/png', PNG_BYTES)).toBe(true);
    expect(hasValidImageSignature('image/jpeg', JPEG_BYTES)).toBe(true);
    expect(hasValidImageSignature('image/gif', GIF_BYTES)).toBe(true);
    expect(
      hasValidImageSignature(
        'image/gif',
        Buffer.from('GIF87a........', 'latin1'),
      ),
    ).toBe(true);
    expect(hasValidImageSignature('image/webp', WEBP_BYTES)).toBe(true);
  });

  it('rejects mismatched, truncated and unknown signatures', () => {
    expect(hasValidImageSignature('image/png', FAKE_IMAGE)).toBe(false);
    expect(hasValidImageSignature('image/png', GIF_BYTES)).toBe(false);
    expect(hasValidImageSignature('image/jpeg', PNG_BYTES)).toBe(false);
    expect(hasValidImageSignature('image/webp', PNG_BYTES)).toBe(false);
    // RIFF without the WEBP fourcc (an AVI container).
    expect(
      hasValidImageSignature(
        'image/webp',
        Buffer.concat([
          Buffer.from('RIFF', 'latin1'),
          Buffer.alloc(4),
          Buffer.from('AVI LIST', 'latin1'),
        ]),
      ),
    ).toBe(false);
    // RIFF cut off before byte 8.
    expect(
      hasValidImageSignature('image/webp', Buffer.from('RIFF\0\0', 'latin1')),
    ).toBe(false);
    // JPEG SOI without the third marker byte.
    expect(
      hasValidImageSignature('image/jpeg', Buffer.from([0xff, 0xd8, 0x00])),
    ).toBe(false);
    expect(hasValidImageSignature('', PNG_BYTES)).toBe(false);
    expect(
      hasValidImageSignature('application/x-msdownload', PNG_BYTES),
    ).toBe(false);
  });
});

describe('asset upload & delivery hardening', () => {
  let harness: Harness;
  let gm: { user: UserDTO; token: string };
  let campaignId: string;

  beforeEach(async () => {
    harness = await createHarness();
    const gmResult = await harness.register('gm_oka', 'longenoughpw', 'gm');
    gm = { user: gmResult.user!, token: gmResult.token! };
    campaignId = (await createCampaign(harness, gm.token)).campaignId;
  });

  afterEach(async () => {
    await destroy(harness);
  });

  const upload = (input: {
    filename: string;
    contentType: string;
    data: Buffer;
  }) =>
    harness.app.inject({
      method: 'POST',
      url: `/api/campaigns/${campaignId}/assets`,
      headers: {
        ...cookieHeader(gm.token),
        'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
      },
      payload: multipartBody({
        filename: input.filename,
        contentType: input.contentType,
        data: input.data,
      }),
    });

  it('rejects fake image bytes with 400 and leaves no DB row or file', async () => {
    for (const [mime, extension] of [
      ['image/png', 'png'],
      ['image/jpeg', 'jpg'],
      ['image/gif', 'gif'],
      ['image/webp', 'webp'],
    ] as [string, string][]) {
      const response = await upload({
        filename: `payload.${extension}`,
        contentType: mime,
        data: FAKE_IMAGE,
      });
      expect(response.statusCode, mime).toBe(400);
      expect(response.json(), mime).toMatchObject({ error: 'invalid_image' });
    }

    // Cross-family spoofs (right container, wrong MIME) also fail.
    const gifAsPng = await upload({
      filename: 'spoof.png',
      contentType: 'image/png',
      data: GIF_BYTES,
    });
    expect(gifAsPng.statusCode).toBe(400);
    expect(gifAsPng.json()).toMatchObject({ error: 'invalid_image' });

    expect(harness.db.all('SELECT id FROM assets')).toHaveLength(0);
    const uploadsDir = join(harness.config.uploadsRoot, campaignId);
    if (existsSync(uploadsDir)) {
      expect(readdirSync(uploadsDir)).toHaveLength(0);
    }
  });

  it('accepts real PNG, JPEG, GIF and WEBP magic headers', async () => {
    const cases = [
      ['real.png', 'image/png', PNG_BYTES, 'png'],
      ['real.jpg', 'image/jpeg', JPEG_BYTES, 'jpg'],
      ['real.gif', 'image/gif', GIF_BYTES, 'gif'],
      ['real.webp', 'image/webp', WEBP_BYTES, 'webp'],
    ] as [string, string, Buffer, string][];

    for (const [filename, mime, data, extension] of cases) {
      const response = await upload({ filename, contentType: mime, data });
      expect(response.statusCode, mime).toBe(201);
      const asset = (response.json() as { asset: { storageRelPath: string } })
        .asset;
      expect(asset.storageRelPath.endsWith(`.${extension}`), mime).toBe(true);
      expect(
        existsSync(join(harness.config.uploadsRoot, asset.storageRelPath)),
        mime,
      ).toBe(true);
    }
    expect(harness.db.all('SELECT id FROM assets')).toHaveLength(4);
  });

  it('serves assets with a sandbox CSP and nosniff', async () => {
    const created = await upload({
      filename: 'token.png',
      contentType: 'image/png',
      data: PNG_BYTES,
    });
    expect(created.statusCode).toBe(201);
    const assetId = (created.json() as { asset: { id: string } }).asset.id;

    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/assets/${assetId}`,
      headers: cookieHeader(gm.token),
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/png');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toBe('sandbox');
    expect(Buffer.compare(response.rawPayload, PNG_BYTES)).toBe(0);
  });
});
