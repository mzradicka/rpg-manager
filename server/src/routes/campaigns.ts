/**
 * Campaign CRUD, invite join and token rotation (spec Section 4 table).
 *
 * GM secrets (`invite_code`, `display_token`) are stripped server-side for
 * every non-GM viewer, and campaign creation seeds the three shared starter
 * templates plus an initial `Landing Scene`.
 */

import { rm } from 'node:fs/promises';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  STARTER_TEMPLATES,
  type CampaignMemberDTO,
  type CampaignSettings,
  type CampaignSummaryDTO,
  type TurnTrackerState,
  type UserRole,
} from '@rpg-manager/shared';
import {
  generateDisplayToken,
  generateId,
  generateInviteCode,
} from '../auth/crypto.js';
import {
  campaignIdFromRequest,
  getCampaignMemberRole,
  requireAuth,
  requireCampaignGm,
  requireCampaignMember,
  requireGmUser,
  type AuthedRequest,
} from '../auth/middleware.js';
import { campaignUploadDir, type ServerConfig } from '../config.js';
import { seedBundledDemoCampaign } from '../services/demoSeed.js';
import { ExportImportError } from '../services/exportImport.js';
import {
  DEFAULT_CAMPAIGN_SETTINGS,
  DEFAULT_FOG_STATE,
  DEFAULT_GRID_CONFIG,
  DEFAULT_TURN_TRACKER,
} from '../db/schema.js';
import {
  boolToSql,
  jsonToSql,
  optionalText,
  parseJson,
  text,
  type Database,
  type SqlRow,
} from '../db/sqlite.js';

export interface CampaignRouteOptions {
  db: Database;
  config: ServerConfig;
  /**
   * Optional WS fan-out hook. `task-5`/`task-8` pass a broadcaster; it is
   * called after a successful `PATCH`, rotate or delete with the campaign id
   * and its freshly projected summary.
   */
  onCampaignUpdated?: (
    campaignId: string,
    campaign: CampaignSummaryDTO,
    change:
      | 'patched'
      | 'rotated-invite'
      | 'rotated-display-token'
      | 'members-updated',
  ) => void | Promise<void>;
}

/**
 * A `campaigns` row. The list query additionally aliases the caller's role as
 * `member_role`; every other query leaves it absent. Intersected (rather than
 * an interface extending `SqlRow`) so the optional `undefined` does not clash
 * with the `SQLOutputValue` index signature.
 */
type CampaignRow = SqlRow & { member_role?: string };

function fail(reply: FastifyReply, status: number, error: string, message: string) {
  return reply.code(status).send({ error, message });
}

function readBody(body: unknown): Record<string, unknown> {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return {};
}

/** Invite codes are 8 uppercase chars; tolerate pasted casing/whitespace. */
export function normalizeInviteCode(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

function mapCampaign(
  db: Database,
  row: CampaignRow,
  viewerRole: UserRole | null,
): CampaignSummaryDTO {
  const id = text(row, 'id');
  const campaign: CampaignSummaryDTO = {
    id,
    name: text(row, 'name'),
    description: optionalText(row, 'description') ?? '',
    ownerGmId: text(row, 'owner_gm_id'),
    activeSceneId: optionalText(row, 'active_scene_id'),
    settings: parseJson<CampaignSettings>(
      row.settings_json,
      DEFAULT_CAMPAIGN_SETTINGS,
    ),
    turnTracker: parseJson<TurnTrackerState>(
      row.turn_tracker_json,
      DEFAULT_TURN_TRACKER,
    ),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };

  // Hard invariant 3: never leak GM secrets to players or displays.
  if (viewerRole === 'gm') {
    campaign.inviteCode = text(row, 'invite_code');
    campaign.displayToken = text(row, 'display_token');
  }
  return campaign;
}

function loadCampaign(db: Database, campaignId: string): CampaignRow | undefined {
  return db.get('SELECT * FROM campaigns WHERE id = ?', campaignId) as
    | CampaignRow
    | undefined;
}

function listMembers(db: Database, campaignId: string): CampaignMemberDTO[] {
  return db
    .all(
      `SELECT cm.user_id, u.username, cm.role, cm.joined_at
         FROM campaign_members cm
         JOIN users u ON u.id = cm.user_id
        WHERE cm.campaign_id = ?
        ORDER BY (cm.role = 'gm') DESC, cm.joined_at ASC`,
      campaignId,
    )
    .map((row) => ({
      userId: text(row, 'user_id'),
      username: text(row, 'username'),
      role: text(row, 'role') === 'gm' ? ('gm' as const) : ('player' as const),
      joinedAt: text(row, 'joined_at'),
    }));
}

function insertMember(
  db: Database,
  campaignId: string,
  userId: string,
  role: UserRole,
  joinedAt: string,
): void {
  db.prepare(
    `INSERT INTO campaign_members (campaign_id, user_id, role, joined_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (campaign_id, user_id) DO NOTHING`,
  ).run(campaignId, userId, role, joinedAt);
}

/** Single `CampaignMemberDTO`, `undefined` when the user is not a member. */
function loadMember(
  db: Database,
  campaignId: string,
  userId: string,
): CampaignMemberDTO | undefined {
  const row = db.get(
    `SELECT cm.user_id, u.username, cm.role, cm.joined_at
       FROM campaign_members cm
       JOIN users u ON u.id = cm.user_id
      WHERE cm.campaign_id = ? AND cm.user_id = ?`,
    campaignId,
    userId,
  );
  if (!row) return undefined;
  return {
    userId: text(row, 'user_id'),
    username: text(row, 'username'),
    role: text(row, 'role') === 'gm' ? ('gm' as const) : ('player' as const),
    joinedAt: text(row, 'joined_at'),
  };
}

/** Seeds the three shared starter templates into a campaign. */
export function seedStarterTemplates(db: Database, campaignId: string): number {
  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO entity_templates
       (id, campaign_id, name, category, description, schema_json, is_preset, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const preset of STARTER_TEMPLATES) {
    insert.run(
      generateId(),
      campaignId,
      preset.name,
      preset.category,
      preset.description,
      jsonToSql(preset.schema),
      boolToSql(preset.isPreset),
      now,
      now,
    );
  }
  return STARTER_TEMPLATES.length;
}

function createInitialScene(db: Database, campaignId: string): string {
  const now = new Date().toISOString();
  const sceneId = generateId();
  db.prepare(
    `INSERT INTO scenes
       (id, campaign_id, parent_scene_id, name, map_type, width, height,
        background_color, background_asset_id, grid_json, fog_json,
        visibility_mode, visible_on_display, sort_order, created_at, updated_at)
     VALUES (?, ?, NULL, ?, 'battle', 1920, 1080, '#0d1117', NULL, ?, ?, ?, 1, 0, ?, ?)`,
  ).run(
    sceneId,
    campaignId,
    'Landing Scene',
    jsonToSql(DEFAULT_GRID_CONFIG),
    jsonToSql(DEFAULT_FOG_STATE),
    'all_players',
    now,
    now,
  );
  db.prepare(
    'UPDATE campaigns SET active_scene_id = ?, updated_at = ? WHERE id = ?',
  ).run(sceneId, now, campaignId);
  return sceneId;
}

function uniqueInviteCode(db: Database): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const code = generateInviteCode();
    if (!db.get('SELECT invite_code FROM campaigns WHERE invite_code = ?', code)) {
      return code;
    }
  }
  throw new Error('Unable to allocate a unique invite code');
}

function uniqueDisplayToken(db: Database): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const token = generateDisplayToken();
    if (!db.get('SELECT display_token FROM campaigns WHERE display_token = ?', token)) {
      return token;
    }
  }
  throw new Error('Unable to allocate a unique display token');
}

function campaignId(req: FastifyRequest, db: Database): string | undefined {
  const id = campaignIdFromRequest(req);
  if (!id) return undefined;
  return loadCampaign(db, id) ? id : undefined;
}

/** `:userId` route param of the member endpoints. */
function userIdParam(req: FastifyRequest): string {
  const params = (req.params ?? {}) as Record<string, unknown>;
  return typeof params.userId === 'string' ? params.userId : '';
}

function sanitizeSettings(value: unknown, current: CampaignSettings): CampaignSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return current;
  const input = value as Record<string, unknown>;
  return {
    allowPlayerMapBrowse:
      typeof input.allowPlayerMapBrowse === 'boolean'
        ? input.allowPlayerMapBrowse
        : current.allowPlayerMapBrowse,
    allowPlayerDrawing:
      typeof input.allowPlayerDrawing === 'boolean'
        ? input.allowPlayerDrawing
        : current.allowPlayerDrawing,
  };
}

function sanitizeTurnTracker(
  value: unknown,
  current: TurnTrackerState,
): TurnTrackerState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return current;
  const input = value as Record<string, unknown>;
  const round =
    typeof input.round === 'number' && Number.isFinite(input.round)
      ? Math.max(1, Math.floor(input.round))
      : current.round;
  return {
    round,
    visibleToPlayers:
      typeof input.visibleToPlayers === 'boolean'
        ? input.visibleToPlayers
        : current.visibleToPlayers,
    visibleOnDisplay:
      typeof input.visibleOnDisplay === 'boolean'
        ? input.visibleOnDisplay
        : current.visibleOnDisplay,
    entries: Array.isArray(input.entries)
      ? (input.entries as TurnTrackerState['entries'])
      : current.entries,
  };
}

export const campaignRoutes: FastifyPluginAsync<CampaignRouteOptions> = async (
  app,
  { db, config, onCampaignUpdated },
) => {
  const secret = config.sessionSecret;

  app.get('/api/campaigns', { preHandler: requireAuth(db, secret) }, async (req) => {
    const user = (req as AuthedRequest).authUser;
    const rows = db.all(
      `SELECT c.*, cm.role AS member_role
         FROM campaigns c
         JOIN campaign_members cm ON cm.campaign_id = c.id
        WHERE cm.user_id = ?
        ORDER BY c.updated_at DESC`,
      user.id,
    ) as CampaignRow[];

    const campaigns = rows
      .map((row) => mapCampaign(db, row, optionalText(row, 'member_role') === 'gm' ? 'gm' : 'player'))
      .filter((campaign) => campaign.id !== undefined);

    return { campaigns };
  });

  app.post(
    '/api/campaigns',
    { preHandler: requireGmUser(db, secret) },
    async (req, reply) => {
      const user = (req as AuthedRequest).authUser;
      const body = readBody(req.body);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 120) {
        return fail(
          reply,
          400,
          'invalid_campaign',
          'Campaign name must be 1-120 characters',
        );
      }
      const description =
        typeof body.description === 'string' ? body.description.trim() : '';
      const seedPresets = body.seedPresets !== false;

      const now = new Date().toISOString();
      const campaignId = generateId();

      db.transaction(() => {
        db.prepare(
          `INSERT INTO campaigns
             (id, name, description, owner_gm_id, invite_code, display_token,
              active_scene_id, turn_tracker_json, settings_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        ).run(
          campaignId,
          name,
          description,
          user.id,
          uniqueInviteCode(db),
          uniqueDisplayToken(db),
          jsonToSql(DEFAULT_TURN_TRACKER),
          jsonToSql(DEFAULT_CAMPAIGN_SETTINGS),
          now,
          now,
        );
        insertMember(db, campaignId, user.id, 'gm', now);
        if (seedPresets) seedStarterTemplates(db, campaignId);
        createInitialScene(db, campaignId);
      });

      const row = loadCampaign(db, campaignId)!;
      return reply.code(201).send({ campaign: mapCampaign(db, row, 'gm') });
    },
  );

  app.post('/api/campaigns/join', { preHandler: requireAuth(db, secret) }, async (req, reply) => {
    const user = (req as AuthedRequest).authUser;
    const body = readBody(req.body);
    const inviteCode = normalizeInviteCode(body.inviteCode ?? body.invite_code);
    if (!inviteCode) {
      return fail(reply, 400, 'invalid_invite_code', 'An invite code is required');
    }

    const row = db.get(
      'SELECT * FROM campaigns WHERE invite_code = ?',
      inviteCode,
    ) as CampaignRow | undefined;
    if (!row) {
      return fail(reply, 404, 'campaign_not_found', 'No campaign uses that invite code');
    }

    const id = text(row, 'id');
    db.transaction(() => {
      insertMember(db, id, user.id, 'player', new Date().toISOString());
    });

    const role = getCampaignMemberRole(db, id, user.id);
    return { campaign: mapCampaign(db, row, role) };
  });

  // Issue #19: any GM can instantiate a fresh copy of the bundled
  // "Redline at Kabuki Market" demo campaign on demand.
  app.post(
    '/api/campaigns/seed-demo',
    { preHandler: requireGmUser(db, secret) },
    async (req, reply) => {
      const user = (req as AuthedRequest).authUser;
      try {
        const campaign = await seedBundledDemoCampaign(
          db,
          config,
          user.id,
          req.log,
        );
        if (!campaign) {
          return fail(
            reply,
            404,
            'demo_unavailable',
            'The bundled demo campaign is not available on this server',
          );
        }
        return reply.code(201).send({ campaign });
      } catch (error) {
        if (error instanceof ExportImportError) {
          return fail(reply, error.status, error.code, error.message);
        }
        throw error;
      }
    },
  );

  app.get(
    '/api/campaigns/:id',
    { preHandler: requireCampaignMember(db, secret) },
    async (req, reply) => {
      const id = campaignId(req, db);
      const row = id ? loadCampaign(db, id) : undefined;
      if (!id || !row) {
        return fail(reply, 404, 'campaign_not_found', 'Campaign not found');
      }

      const user = (req as AuthedRequest).authUser;
      const role =
        req.campaignMemberRole ?? getCampaignMemberRole(db, id, user.id);
      const campaign = mapCampaign(db, row, role);
      return role === 'gm'
        ? { campaign, members: listMembers(db, id) }
        : { campaign, members: [] as CampaignMemberDTO[] };
    },
  );

  app.patch(
    '/api/campaigns/:id',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const id = campaignId(req, db);
      const row = id ? loadCampaign(db, id) : undefined;
      if (!id || !row) {
        return fail(reply, 404, 'campaign_not_found', 'Campaign not found');
      }

      const body = readBody(req.body);
      const current = mapCampaign(db, row, 'gm');

      const name =
        typeof body.name === 'string' && body.name.trim()
          ? body.name.trim().slice(0, 120)
          : current.name;
      const description =
        typeof body.description === 'string' ? body.description : current.description;
      const settings = sanitizeSettings(body.settings, current.settings);
      const turnTracker = sanitizeTurnTracker(body.turnTracker, current.turnTracker);

      db.prepare(
        `UPDATE campaigns
            SET name = ?, description = ?, settings_json = ?, turn_tracker_json = ?, updated_at = ?
          WHERE id = ?`,
      ).run(
        name,
        description,
        jsonToSql(settings),
        jsonToSql(turnTracker),
        new Date().toISOString(),
        id,
      );

      const updated = mapCampaign(db, loadCampaign(db, id)!, 'gm');
      await onCampaignUpdated?.(id, updated, 'patched');
      return { campaign: updated };
    },
  );

  app.patch(
    '/api/campaigns/:id/members/:userId',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const id = campaignId(req, db);
      const row = id ? loadCampaign(db, id) : undefined;
      if (!id || !row) {
        return fail(reply, 404, 'campaign_not_found', 'Campaign not found');
      }

      const targetUserId = userIdParam(req);
      const body = readBody(req.body);
      const role = body.role;
      if (role !== 'gm' && role !== 'player') {
        return fail(
          reply,
          400,
          'invalid_role',
          "Member role must be 'gm' or 'player'",
        );
      }
      if (targetUserId === text(row, 'owner_gm_id')) {
        return fail(
          reply,
          400,
          'cannot_modify_owner',
          'The campaign owner role cannot be changed',
        );
      }
      if (!loadMember(db, id, targetUserId)) {
        return fail(reply, 404, 'member_not_found', 'Member not found in this campaign');
      }

      const now = new Date().toISOString();
      db.transaction(() => {
        db.prepare(
          'UPDATE campaign_members SET role = ? WHERE campaign_id = ? AND user_id = ?',
        ).run(role, id, targetUserId);
        db.prepare('UPDATE campaigns SET updated_at = ? WHERE id = ?').run(
          now,
          id,
        );
      });

      const member = loadMember(db, id, targetUserId)!;
      const campaign = mapCampaign(db, loadCampaign(db, id)!, 'gm');
      await onCampaignUpdated?.(id, campaign, 'members-updated');
      return { member };
    },
  );

  app.delete(
    '/api/campaigns/:id/members/:userId',
    { preHandler: requireCampaignMember(db, secret) },
    async (req, reply) => {
      const id = campaignId(req, db);
      const row = id ? loadCampaign(db, id) : undefined;
      if (!id || !row) {
        return fail(reply, 404, 'campaign_not_found', 'Campaign not found');
      }

      const user = (req as AuthedRequest).authUser;
      const callerRole =
        req.campaignMemberRole ?? getCampaignMemberRole(db, id, user.id);
      const targetUserId = userIdParam(req);

      if (callerRole !== 'gm' && targetUserId !== user.id) {
        return fail(
          reply,
          403,
          'forbidden',
          'Only a GM may remove other members',
        );
      }
      if (targetUserId === text(row, 'owner_gm_id')) {
        return fail(
          reply,
          400,
          'cannot_remove_owner',
          'The campaign owner cannot be removed',
        );
      }
      if (!loadMember(db, id, targetUserId)) {
        return fail(reply, 404, 'member_not_found', 'Member not found in this campaign');
      }

      const now = new Date().toISOString();
      db.transaction(() => {
        db.prepare(
          'DELETE FROM campaign_members WHERE campaign_id = ? AND user_id = ?',
        ).run(id, targetUserId);
        db.prepare(
          'DELETE FROM visibility_rules WHERE campaign_id = ? AND user_id = ?',
        ).run(id, targetUserId);
        db.prepare('UPDATE campaigns SET updated_at = ? WHERE id = ?').run(
          now,
          id,
        );
      });

      const campaign = mapCampaign(db, loadCampaign(db, id)!, 'gm');
      await onCampaignUpdated?.(id, campaign, 'members-updated');
      return { ok: true, id: targetUserId };
    },
  );

  app.delete(
    '/api/campaigns/:id',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const id = campaignId(req, db);
      if (!id) return fail(reply, 404, 'campaign_not_found', 'Campaign not found');

      db.transaction(() => {
        db.prepare('DELETE FROM campaign_members WHERE campaign_id = ?').run(id);
        db.prepare('DELETE FROM visibility_rules WHERE campaign_id = ?').run(id);
        db.prepare('DELETE FROM campaigns WHERE id = ?').run(id);
      });

      await rm(campaignUploadDir(config, id), {
        recursive: true,
        force: true,
      }).catch(() => undefined);

      return { ok: true, id };
    },
  );

  app.post(
    '/api/campaigns/:id/rotate-invite',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const id = campaignId(req, db);
      if (!id) return fail(reply, 404, 'campaign_not_found', 'Campaign not found');

      const code = uniqueInviteCode(db);
      db.prepare(
        'UPDATE campaigns SET invite_code = ?, updated_at = ? WHERE id = ?',
      ).run(code, new Date().toISOString(), id);

      const campaign = mapCampaign(db, loadCampaign(db, id)!, 'gm');
      await onCampaignUpdated?.(id, campaign, 'rotated-invite');
      return { campaign };
    },
  );

  app.post(
    '/api/campaigns/:id/rotate-display-token',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const id = campaignId(req, db);
      if (!id) return fail(reply, 404, 'campaign_not_found', 'Campaign not found');

      const token = uniqueDisplayToken(db);
      db.prepare(
        'UPDATE campaigns SET display_token = ?, updated_at = ? WHERE id = ?',
      ).run(token, new Date().toISOString(), id);

      const campaign = mapCampaign(db, loadCampaign(db, id)!, 'gm');
      await onCampaignUpdated?.(id, campaign, 'rotated-display-token');
      return { campaign };
    },
  );
}
