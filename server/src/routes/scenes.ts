/**
 * Scene, token, drawing, pin, fog and table-display REST routes
 * (spec Section 4).
 *
 * Responses are always produced by the projection service, and every
 * mutation fans out through the optional `hub` broadcaster so REST callers
 * and connected WebSocket clients converge on the same state.
 */

import type {
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
} from 'fastify';
import type {
  SceneSummaryDTO,
  ViewerContext,
} from '@rpg-manager/shared';
import { generateId } from '../auth/crypto.js';
import {
  campaignIdFromRequest,
  DISPLAY_TOKEN_HEADER,
  matchesDisplayToken,
  requireCampaignGm,
  requireCampaignMember,
  type AuthedRequest,
} from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import { DEFAULT_GRID_CONFIG } from '../db/schema.js';
import {
  boolToSql,
  jsonToSql,
  optionalText,
  parseJson,
  type Database,
  type SqlParam,
  type SqlRow,
} from '../db/sqlite.js';
import {
  activateScene,
  campaignAllowsPlayerDrawing,
  isDrawingKind,
  isMapType,
  isPinLinkType,
  isVisibilityMode,
  isValidFogOperation,
  loadPlayerVisibilityRules,
  maxSceneSortOrder,
  normalizeDrawingData,
  normalizeFogState,
  normalizeGridConfig,
  projectCampaignState,
  projectSceneDetail,
  toCampaignDto,
  toDrawingDto,
  toPinDto,
  toTokenDto,
} from '../services/projection.js';
import type { CampaignWsBroadcaster } from '../ws/hub.js';

export interface SceneRouteOptions {
  db: Database;
  config: ServerConfig;
  /**
   * Optional WS fan-out. When present, REST mutations trigger broadcasts so
   * connected GM / player / display sockets resync immediately.
   */
  hub?: CampaignWsBroadcaster;
}

/* --------------------------------------------------------------------------
 * Small helpers
 * ------------------------------------------------------------------------ */

function fail(
  reply: FastifyReply,
  status: number,
  error: string,
  message: string,
) {
  return reply.code(status).send({ error, message });
}

function readBody(body: unknown): Record<string, unknown> {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return {};
}

function paramsOf(req: FastifyRequest): Record<string, unknown> {
  return (req.params ?? {}) as Record<string, unknown>;
}

function paramString(req: FastifyRequest, name: string): string {
  const value = paramsOf(req)[name];
  return typeof value === 'string' ? value : '';
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Positive integer or `null` when explicitly invalid. */
function dimensionOf(value: unknown, fallback: number): number | null {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.max(1, Math.floor(value));
}

/** Viewer context derived from the campaign guards. */
function viewerOf(req: FastifyRequest): ViewerContext | null {
  const user = (req as AuthedRequest).authUser;
  if (!user) return null;
  return req.campaignMemberRole === 'gm'
    ? { kind: 'gm', userId: user.id }
    : { kind: 'player', userId: user.id };
}

function loadSceneRow(
  db: Database,
  campaignId: string,
  sceneId: string,
): SqlRow | undefined {
  return db.get(
    'SELECT * FROM scenes WHERE id = ? AND campaign_id = ?',
    sceneId,
    campaignId,
  );
}

function loadCampaignRow(db: Database, campaignId: string): SqlRow | undefined {
  return db.get('SELECT * FROM campaigns WHERE id = ?', campaignId);
}

/* --------------------------------------------------------------------------
 * Routes
 * ------------------------------------------------------------------------ */

export const sceneRoutes: FastifyPluginAsync<SceneRouteOptions> = async (
  app,
  opts,
) => {
  const { db, config, hub } = opts;
  const secret = config.sessionSecret;

  const broadcastSnapshot = (campaignId: string): void => {
    hub?.broadcastCampaignSnapshot(campaignId);
  };
  const broadcastScene = (campaignId: string, sceneId: string): void => {
    hub?.broadcastSceneUpdated(campaignId, sceneId);
  };

  /* -- projected reads ---------------------------------------------------- */

  app.get(
    '/api/campaigns/:id/scenes',
    { preHandler: requireCampaignMember(db, secret) },
    async (req, reply) => {
      const viewer = viewerOf(req);
      const campaignId = campaignIdFromRequest(req);
      if (!viewer || !campaignId) {
        return fail(reply, 403, 'not_a_member', 'You are not a member of this campaign');
      }
      const state = projectCampaignState(db, campaignId, viewer);
      return { scenes: (state?.scenes ?? []) as SceneSummaryDTO[] };
    },
  );

  app.get(
    '/api/campaigns/:id/scenes/:sceneId',
    { preHandler: requireCampaignMember(db, secret) },
    async (req, reply) => {
      const viewer = viewerOf(req);
      const campaignId = campaignIdFromRequest(req);
      const sceneId = paramString(req, 'sceneId');
      const scene =
        viewer && campaignId
          ? projectSceneDetail(db, campaignId, sceneId, viewer)
          : null;
      // Hidden (or missing) scenes answer 403 so players cannot probe ids.
      if (!scene) {
        return fail(reply, 403, 'scene_hidden', 'That scene is not visible to you');
      }
      return { scene };
    },
  );

  /* -- scene lifecycle ------------------------------------------------------ */

  app.post(
    '/api/campaigns/:id/scenes',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdFromRequest(req);
      if (!campaignId) {
        return fail(reply, 404, 'campaign_not_found', 'Campaign not found');
      }
      const viewer = viewerOf(req);
      if (!viewer) {
        return fail(reply, 401, 'unauthorized', 'Authentication required');
      }
      const body = readBody(req.body);

      const name =
        typeof body.name === 'string' && body.name.trim()
          ? body.name.trim().slice(0, 120)
          : 'New Scene';
      const mapType = isMapType(body.mapType) ? body.mapType : 'battle';

      const width = dimensionOf(body.width, 1920);
      const height = dimensionOf(body.height, 1080);
      if (width === null || height === null) {
        return fail(reply, 400, 'invalid_scene', 'width/height must be positive integers');
      }

      const backgroundColor =
        typeof body.backgroundColor === 'string' && body.backgroundColor
          ? body.backgroundColor.slice(0, 32)
          : '#0d1117';

      let parentSceneId: string | null = null;
      if (typeof body.parentSceneId === 'string' && body.parentSceneId !== '') {
        if (!loadSceneRow(db, campaignId, body.parentSceneId)) {
          return fail(
            reply,
            400,
            'invalid_parent_scene',
            'parentSceneId does not reference a scene in this campaign',
          );
        }
        parentSceneId = body.parentSceneId;
      }

      let backgroundAssetId: string | null = null;
      if (
        typeof body.backgroundAssetId === 'string' &&
        body.backgroundAssetId !== ''
      ) {
        const asset = db.get(
          'SELECT id FROM assets WHERE id = ? AND campaign_id = ?',
          body.backgroundAssetId,
          campaignId,
        );
        if (!asset) {
          return fail(
            reply,
            400,
            'invalid_background_asset',
            'backgroundAssetId does not reference an asset in this campaign',
          );
        }
        backgroundAssetId = body.backgroundAssetId;
      }

      const grid = normalizeGridConfig(body.grid);
      const fog = normalizeFogState(body.fog);
      const visibilityMode = isVisibilityMode(body.visibilityMode)
        ? body.visibilityMode
        : 'gm_only';
      const visibleOnDisplay = body.visibleOnDisplay === true;
      const sortOrder =
        typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder)
          ? Math.floor(body.sortOrder)
          : maxSceneSortOrder(db, campaignId) + 1;

      const sceneId = generateId();
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO scenes
           (id, campaign_id, parent_scene_id, name, map_type, width, height,
            background_color, background_asset_id, grid_json, fog_json,
            visibility_mode, visible_on_display, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        sceneId,
        campaignId,
        parentSceneId,
        name,
        mapType,
        width,
        height,
        backgroundColor,
        backgroundAssetId,
        jsonToSql(grid),
        jsonToSql(fog),
        visibilityMode,
        boolToSql(visibleOnDisplay),
        sortOrder,
        now,
        now,
      );

      broadcastSnapshot(campaignId);
      return reply
        .code(201)
        .send({ scene: projectSceneDetail(db, campaignId, sceneId, viewer) });
    },
  );

  app.patch(
    '/api/campaigns/:id/scenes/:sceneId',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdFromRequest(req);
      const sceneId = paramString(req, 'sceneId');
      const sceneRow =
        campaignId ? loadSceneRow(db, campaignId, sceneId) : undefined;
      if (!campaignId || !sceneRow) {
        return fail(reply, 404, 'scene_not_found', 'Scene not found');
      }
      const viewer = viewerOf(req);
      if (!viewer) {
        return fail(reply, 401, 'unauthorized', 'Authentication required');
      }

      const body = readBody(req.body);
      const updates: string[] = [];
      const params: SqlParam[] = [];

      if (typeof body.name === 'string' && body.name.trim()) {
        updates.push('name = ?');
        params.push(body.name.trim().slice(0, 120));
      }
      if (isMapType(body.mapType)) {
        updates.push('map_type = ?');
        params.push(body.mapType);
      }
      if (body.width !== undefined) {
        const width = dimensionOf(body.width, 0);
        if (width === null) {
          return fail(reply, 400, 'invalid_scene', 'width must be a positive integer');
        }
        updates.push('width = ?');
        params.push(width);
      }
      if (body.height !== undefined) {
        const height = dimensionOf(body.height, 0);
        if (height === null) {
          return fail(reply, 400, 'invalid_scene', 'height must be a positive integer');
        }
        updates.push('height = ?');
        params.push(height);
      }
      if (typeof body.backgroundColor === 'string' && body.backgroundColor) {
        updates.push('background_color = ?');
        params.push(body.backgroundColor.slice(0, 32));
      }
      if (body.parentSceneId !== undefined) {
        if (body.parentSceneId === null) {
          updates.push('parent_scene_id = NULL');
        } else if (
          typeof body.parentSceneId === 'string' &&
          body.parentSceneId !== '' &&
          loadSceneRow(db, campaignId, body.parentSceneId)
        ) {
          updates.push('parent_scene_id = ?');
          params.push(body.parentSceneId);
        } else {
          return fail(
            reply,
            400,
            'invalid_parent_scene',
            'parentSceneId does not reference a scene in this campaign',
          );
        }
      }
      if (body.backgroundAssetId !== undefined) {
        if (body.backgroundAssetId === null) {
          updates.push('background_asset_id = NULL');
        } else if (
          typeof body.backgroundAssetId === 'string' &&
          db.get(
            'SELECT id FROM assets WHERE id = ? AND campaign_id = ?',
            body.backgroundAssetId,
            campaignId,
          )
        ) {
          updates.push('background_asset_id = ?');
          params.push(body.backgroundAssetId);
        } else {
          return fail(
            reply,
            400,
            'invalid_background_asset',
            'backgroundAssetId does not reference an asset in this campaign',
          );
        }
      }
      if (body.grid !== undefined) {
        if (!body.grid || typeof body.grid !== 'object' || Array.isArray(body.grid)) {
          return fail(reply, 400, 'invalid_grid', 'grid must be an object');
        }
        const current = normalizeGridConfig(
          parseJson<unknown>(sceneRow.grid_json, DEFAULT_GRID_CONFIG),
        );
        updates.push('grid_json = ?');
        params.push(
          jsonToSql(
            normalizeGridConfig({
              ...current,
              ...(body.grid as Record<string, unknown>),
            }),
          ),
        );
      }
      if (body.fog !== undefined) {
        if (!body.fog || typeof body.fog !== 'object' || Array.isArray(body.fog)) {
          return fail(reply, 400, 'invalid_fog', 'fog must be an object');
        }
        const raw = body.fog as Record<string, unknown>;
        if (
          typeof raw.enabled !== 'boolean' ||
          typeof raw.defaultHidden !== 'boolean' ||
          (raw.operations !== undefined && !Array.isArray(raw.operations))
        ) {
          return fail(
            reply,
            400,
            'invalid_fog',
            'fog.enabled and fog.defaultHidden are required booleans',
          );
        }
        updates.push('fog_json = ?');
        params.push(jsonToSql(normalizeFogState(body.fog)));
      }
      if (isVisibilityMode(body.visibilityMode)) {
        updates.push('visibility_mode = ?');
        params.push(body.visibilityMode);
      }
      if (typeof body.visibleOnDisplay === 'boolean') {
        updates.push('visible_on_display = ?');
        params.push(boolToSql(body.visibleOnDisplay));
      }
      if (typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder)) {
        updates.push('sort_order = ?');
        params.push(Math.floor(body.sortOrder));
      }

      if (updates.length > 0) {
        updates.push('updated_at = ?');
        params.push(new Date().toISOString());
        db.prepare(`UPDATE scenes SET ${updates.join(', ')} WHERE id = ?`).run(
          ...params,
          sceneId,
        );
      }

      broadcastScene(campaignId, sceneId);
      broadcastSnapshot(campaignId);
      return { scene: projectSceneDetail(db, campaignId, sceneId, viewer) };
    },
  );

  app.post(
    '/api/campaigns/:id/scenes/:sceneId/activate',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdFromRequest(req);
      const sceneId = paramString(req, 'sceneId');
      if (!campaignId || !loadSceneRow(db, campaignId, sceneId)) {
        return fail(reply, 404, 'scene_not_found', 'Scene not found');
      }
      const body = readBody(req.body);
      const publishToPlayers = body.publishToPlayers !== false;
      const publishToDisplay = body.publishToDisplay !== false;

      activateScene(db, campaignId, sceneId, publishToPlayers, publishToDisplay);
      broadcastSnapshot(campaignId);

      const viewer = viewerOf(req);
      const campaignRow = loadCampaignRow(db, campaignId);
      return {
        campaign: campaignRow
          ? toCampaignDto(campaignRow, { includeSecrets: true })
          : undefined,
        scene: viewer
          ? projectSceneDetail(db, campaignId, sceneId, viewer)
          : null,
        activeSceneId: sceneId,
      };
    },
  );

  app.delete(
    '/api/campaigns/:id/scenes/:sceneId',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdFromRequest(req);
      const sceneId = paramString(req, 'sceneId');
      if (!campaignId || !loadSceneRow(db, campaignId, sceneId)) {
        return fail(reply, 404, 'scene_not_found', 'Scene not found');
      }

      const now = new Date().toISOString();
      db.transaction(() => {
        const campaignRow = loadCampaignRow(db, campaignId);
        if (campaignRow && optionalText(campaignRow, 'active_scene_id') === sceneId) {
          db.prepare(
            'UPDATE campaigns SET active_scene_id = NULL, updated_at = ? WHERE id = ?',
          ).run(now, campaignId);
        }
        db.prepare('DELETE FROM scenes WHERE id = ?').run(sceneId);
      });

      broadcastSnapshot(campaignId);
      return { ok: true, id: sceneId };
    },
  );

  /* -- tokens --------------------------------------------------------------- */

  const upsertToken = async (req: FastifyRequest, reply: FastifyReply) => {
    const campaignId = campaignIdFromRequest(req);
    const sceneId = paramString(req, 'sceneId');
    if (!campaignId || !loadSceneRow(db, campaignId, sceneId)) {
      return fail(reply, 404, 'scene_not_found', 'Scene not found');
    }
    const user = (req as AuthedRequest).authUser;
    const isGm = req.campaignMemberRole === 'gm';

    const body = readBody(req.body);
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
    const x = numberOrUndefined(body.x);
    const y = numberOrUndefined(body.y);
    const tokenId = typeof body.id === 'string' && body.id !== '' ? body.id : null;

    if (tokenId) {
      const existing = db.get(
        'SELECT * FROM tokens WHERE id = ? AND scene_id = ?',
        tokenId,
        sceneId,
      );
      if (!existing) {
        return fail(reply, 404, 'token_not_found', 'Token not found');
      }
      if (!isGm) {
        const owned = optionalText(existing, 'owner_user_id') === user.id;
        const canEdit = loadPlayerVisibilityRules(db, campaignId, user.id).canEdit(
          'token',
          tokenId,
        );
        if (!owned && !canEdit) {
          return fail(reply, 403, 'not_token_editor', 'You cannot edit this token');
        }
      }

      const updates: string[] = [];
      const params: SqlParam[] = [];
      if (name !== '') {
        updates.push('name = ?');
        params.push(name);
      }
      if (x !== undefined) {
        updates.push('x = ?');
        params.push(x);
      }
      if (y !== undefined) {
        updates.push('y = ?');
        params.push(y);
      }
      if (
        typeof body.sizeCells === 'number' &&
        Number.isFinite(body.sizeCells) &&
        body.sizeCells > 0
      ) {
        updates.push('size_cells = ?');
        params.push(body.sizeCells);
      }
      if (typeof body.rotation === 'number' && Number.isFinite(body.rotation)) {
        updates.push('rotation = ?');
        params.push(body.rotation);
      }
      if (typeof body.color === 'string' && body.color !== '') {
        updates.push('color = ?');
        params.push(body.color.slice(0, 32));
      }
      if (typeof body.showLabel === 'boolean') {
        updates.push('show_label = ?');
        params.push(boolToSql(body.showLabel));
      }
      if (typeof body.locked === 'boolean') {
        updates.push('locked = ?');
        params.push(boolToSql(body.locked));
      }
      if (body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta)) {
        updates.push('meta_json = ?');
        params.push(jsonToSql(body.meta));
      }
      if (body.entityId === null || typeof body.entityId === 'string') {
        updates.push('entity_id = ?');
        params.push(body.entityId);
      }
      if (body.imageAssetId === null || typeof body.imageAssetId === 'string') {
        updates.push('image_asset_id = ?');
        params.push(body.imageAssetId);
      }
      if (isGm) {
        // Only the GM may change a token's exposure or ownership.
        if (isVisibilityMode(body.visibilityMode)) {
          updates.push('visibility_mode = ?');
          params.push(body.visibilityMode);
        }
        if (typeof body.visibleOnDisplay === 'boolean') {
          updates.push('visible_on_display = ?');
          params.push(boolToSql(body.visibleOnDisplay));
        }
        if (body.ownerUserId === null || typeof body.ownerUserId === 'string') {
          updates.push('owner_user_id = ?');
          params.push(body.ownerUserId);
        }
      }
      updates.push('updated_at = ?');
      params.push(new Date().toISOString());
      db.prepare(`UPDATE tokens SET ${updates.join(', ')} WHERE id = ?`).run(
        ...params,
        tokenId,
      );

      broadcastScene(campaignId, sceneId);
      const row = db.get('SELECT * FROM tokens WHERE id = ?', tokenId);
      return { token: row ? toTokenDto(row) : null };
    }

    if (name === '') {
      return fail(reply, 400, 'invalid_token', 'A token name is required');
    }
    if (x === undefined || y === undefined) {
      return fail(reply, 400, 'invalid_token', 'Token x and y are required');
    }

    const id = generateId();
    // Players always own what they create; a GM may attribute ownership.
    const ownerUserId = isGm
      ? typeof body.ownerUserId === 'string' && body.ownerUserId !== ''
        ? body.ownerUserId
        : null
      : user.id;
    const visibilityMode =
      isGm && isVisibilityMode(body.visibilityMode)
        ? body.visibilityMode
        : 'gm_only';
    const visibleOnDisplay = isGm && body.visibleOnDisplay === true;
    const now = new Date().toISOString();

    db.prepare(
      `INSERT INTO tokens
         (id, campaign_id, scene_id, entity_id, owner_user_id, name,
          image_asset_id, x, y, size_cells, rotation, color, show_label, locked,
          visibility_mode, visible_on_display, meta_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      campaignId,
      sceneId,
      typeof body.entityId === 'string' && body.entityId !== '' ? body.entityId : null,
      ownerUserId,
      name,
      typeof body.imageAssetId === 'string' && body.imageAssetId !== ''
        ? body.imageAssetId
        : null,
      x,
      y,
      typeof body.sizeCells === 'number' &&
        Number.isFinite(body.sizeCells) &&
        body.sizeCells > 0
        ? body.sizeCells
        : 1,
      typeof body.rotation === 'number' && Number.isFinite(body.rotation)
        ? body.rotation
        : 0,
      typeof body.color === 'string' && body.color !== ''
        ? body.color.slice(0, 32)
        : '#38bdf8',
      boolToSql(body.showLabel !== false),
      boolToSql(body.locked === true),
      visibilityMode,
      boolToSql(visibleOnDisplay),
      jsonToSql(
        body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta)
          ? body.meta
          : {},
      ),
      now,
      now,
    );

    broadcastScene(campaignId, sceneId);
    const row = db.get('SELECT * FROM tokens WHERE id = ?', id);
    return reply.code(201).send({ token: row ? toTokenDto(row) : null });
  };

  app.post(
    '/api/campaigns/:id/scenes/:sceneId/tokens',
    { preHandler: requireCampaignMember(db, secret) },
    upsertToken,
  );
  app.put(
    '/api/campaigns/:id/scenes/:sceneId/tokens',
    { preHandler: requireCampaignMember(db, secret) },
    upsertToken,
  );

  app.delete(
    '/api/campaigns/:id/scenes/:sceneId/tokens/:tokenId',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdFromRequest(req);
      const sceneId = paramString(req, 'sceneId');
      const tokenId = paramString(req, 'tokenId');
      if (!campaignId || !loadSceneRow(db, campaignId, sceneId)) {
        return fail(reply, 404, 'scene_not_found', 'Scene not found');
      }
      const result = db.run(
        'DELETE FROM tokens WHERE id = ? AND scene_id = ?',
        tokenId,
        sceneId,
      );
      if (result.changes === 0) {
        return fail(reply, 404, 'token_not_found', 'Token not found');
      }
      broadcastScene(campaignId, sceneId);
      return { ok: true, id: tokenId };
    },
  );

  /* -- drawings ------------------------------------------------------------- */

  app.post(
    '/api/campaigns/:id/scenes/:sceneId/drawings',
    { preHandler: requireCampaignMember(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdFromRequest(req);
      const sceneId = paramString(req, 'sceneId');
      if (!campaignId || !loadSceneRow(db, campaignId, sceneId)) {
        return fail(reply, 404, 'scene_not_found', 'Scene not found');
      }
      const user = (req as AuthedRequest).authUser;
      const isGm = req.campaignMemberRole === 'gm';
      if (!isGm && !campaignAllowsPlayerDrawing(db, campaignId)) {
        return fail(reply, 403, 'drawing_disabled', 'Player drawing is disabled');
      }

      const body = readBody(req.body);
      if (!isDrawingKind(body.kind)) {
        return fail(reply, 400, 'invalid_drawing', 'kind must be a drawing kind');
      }
      const data = normalizeDrawingData(body.data);
      if (!data) {
        return fail(reply, 400, 'invalid_drawing', 'data.stroke is required');
      }

      const id = generateId();
      db.prepare(
        `INSERT INTO drawings
           (id, campaign_id, scene_id, created_by_user_id, kind, data_json,
            visibility_mode, visible_on_display, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        campaignId,
        sceneId,
        user.id,
        body.kind,
        jsonToSql(data),
        isGm && isVisibilityMode(body.visibilityMode)
          ? body.visibilityMode
          : 'all_players',
        boolToSql(isGm ? body.visibleOnDisplay !== false : true),
        new Date().toISOString(),
      );

      broadcastScene(campaignId, sceneId);
      const row = db.get('SELECT * FROM drawings WHERE id = ?', id);
      return reply.code(201).send({ drawing: row ? toDrawingDto(row) : null });
    },
  );

  app.delete(
    '/api/campaigns/:id/scenes/:sceneId/drawings/:drawingId',
    { preHandler: requireCampaignMember(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdFromRequest(req);
      const sceneId = paramString(req, 'sceneId');
      const drawingId = paramString(req, 'drawingId');
      if (!campaignId || !loadSceneRow(db, campaignId, sceneId)) {
        return fail(reply, 404, 'scene_not_found', 'Scene not found');
      }
      const user = (req as AuthedRequest).authUser;
      const row = db.get(
        'SELECT * FROM drawings WHERE id = ? AND scene_id = ?',
        drawingId,
        sceneId,
      );
      if (!row) {
        return fail(reply, 404, 'drawing_not_found', 'Drawing not found');
      }
      if (
        req.campaignMemberRole !== 'gm' &&
        optionalText(row, 'created_by_user_id') !== user.id
      ) {
        return fail(
          reply,
          403,
          'not_drawing_creator',
          'Only the GM or the drawing creator may delete it',
        );
      }
      db.run('DELETE FROM drawings WHERE id = ?', drawingId);
      broadcastScene(campaignId, sceneId);
      return { ok: true, id: drawingId };
    },
  );

  /* -- pins ----------------------------------------------------------------- */

  const upsertPin = async (req: FastifyRequest, reply: FastifyReply) => {
    const campaignId = campaignIdFromRequest(req);
    const sceneId = paramString(req, 'sceneId');
    if (!campaignId || !loadSceneRow(db, campaignId, sceneId)) {
      return fail(reply, 404, 'scene_not_found', 'Scene not found');
    }

    const body = readBody(req.body);
    const x = numberOrUndefined(body.x);
    const y = numberOrUndefined(body.y);
    const label =
      typeof body.label === 'string' ? body.label.trim().slice(0, 120) : '';
    const pinId = typeof body.id === 'string' && body.id !== '' ? body.id : null;

    if (pinId) {
      const existing = db.get(
        'SELECT * FROM map_pins WHERE id = ? AND scene_id = ?',
        pinId,
        sceneId,
      );
      if (!existing) {
        return fail(reply, 404, 'pin_not_found', 'Pin not found');
      }
      const updates: string[] = [];
      const params: SqlParam[] = [];
      if (x !== undefined) {
        updates.push('x = ?');
        params.push(x);
      }
      if (y !== undefined) {
        updates.push('y = ?');
        params.push(y);
      }
      if (label !== '') {
        updates.push('label = ?');
        params.push(label);
      }
      if (typeof body.description === 'string') {
        updates.push('description = ?');
        params.push(body.description.slice(0, 2000));
      }
      if (typeof body.icon === 'string' && body.icon !== '') {
        updates.push('icon = ?');
        params.push(body.icon.slice(0, 64));
      }
      if (typeof body.color === 'string' && body.color !== '') {
        updates.push('color = ?');
        params.push(body.color.slice(0, 32));
      }
      if (isPinLinkType(body.linkType)) {
        updates.push('link_type = ?');
        params.push(body.linkType);
      }
      if (body.targetSceneId === null || typeof body.targetSceneId === 'string') {
        if (
          typeof body.targetSceneId === 'string' &&
          body.targetSceneId !== '' &&
          !loadSceneRow(db, campaignId, body.targetSceneId)
        ) {
          return fail(
            reply,
            400,
            'invalid_pin_target',
            'targetSceneId does not reference a scene in this campaign',
          );
        }
        updates.push('target_scene_id = ?');
        params.push(body.targetSceneId);
      }
      if (body.targetEntityId === null || typeof body.targetEntityId === 'string') {
        if (
          typeof body.targetEntityId === 'string' &&
          body.targetEntityId !== '' &&
          !db.get(
            'SELECT id FROM entities WHERE id = ? AND campaign_id = ?',
            body.targetEntityId,
            campaignId,
          )
        ) {
          return fail(
            reply,
            400,
            'invalid_pin_target',
            'targetEntityId does not reference an entity in this campaign',
          );
        }
        updates.push('target_entity_id = ?');
        params.push(body.targetEntityId);
      }
      if (isVisibilityMode(body.visibilityMode)) {
        updates.push('visibility_mode = ?');
        params.push(body.visibilityMode);
      }
      if (typeof body.visibleOnDisplay === 'boolean') {
        updates.push('visible_on_display = ?');
        params.push(boolToSql(body.visibleOnDisplay));
      }
      if (updates.length > 0) {
        db.prepare(`UPDATE map_pins SET ${updates.join(', ')} WHERE id = ?`).run(
          ...params,
          pinId,
        );
      }
      broadcastScene(campaignId, sceneId);
      const row = db.get('SELECT * FROM map_pins WHERE id = ?', pinId);
      return { pin: row ? toPinDto(row) : null };
    }

    if (x === undefined || y === undefined) {
      return fail(reply, 400, 'invalid_pin', 'Pin x and y are required');
    }
    if (label === '') {
      return fail(reply, 400, 'invalid_pin', 'A pin label is required');
    }
    if (typeof body.targetSceneId === 'string' && body.targetSceneId !== '') {
      if (!loadSceneRow(db, campaignId, body.targetSceneId)) {
        return fail(
          reply,
          400,
          'invalid_pin_target',
          'targetSceneId does not reference a scene in this campaign',
        );
      }
    }
    if (typeof body.targetEntityId === 'string' && body.targetEntityId !== '') {
      if (
        !db.get(
          'SELECT id FROM entities WHERE id = ? AND campaign_id = ?',
          body.targetEntityId,
          campaignId,
        )
      ) {
        return fail(
          reply,
          400,
          'invalid_pin_target',
          'targetEntityId does not reference an entity in this campaign',
        );
      }
    }

    const id = generateId();
    db.prepare(
      `INSERT INTO map_pins
         (id, campaign_id, scene_id, x, y, label, description, icon, color,
          link_type, target_scene_id, target_entity_id, visibility_mode,
          visible_on_display, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      campaignId,
      sceneId,
      x,
      y,
      label,
      typeof body.description === 'string' ? body.description.slice(0, 2000) : '',
      typeof body.icon === 'string' && body.icon !== ''
        ? body.icon.slice(0, 64)
        : 'pin',
      typeof body.color === 'string' && body.color !== ''
        ? body.color.slice(0, 32)
        : '#f59e0b',
      isPinLinkType(body.linkType) ? body.linkType : 'none',
      typeof body.targetSceneId === 'string' && body.targetSceneId !== ''
        ? body.targetSceneId
        : null,
      typeof body.targetEntityId === 'string' && body.targetEntityId !== ''
        ? body.targetEntityId
        : null,
      isVisibilityMode(body.visibilityMode) ? body.visibilityMode : 'gm_only',
      boolToSql(body.visibleOnDisplay === true),
      new Date().toISOString(),
    );

    broadcastScene(campaignId, sceneId);
    const row = db.get('SELECT * FROM map_pins WHERE id = ?', id);
    return reply.code(201).send({ pin: row ? toPinDto(row) : null });
  };

  app.post(
    '/api/campaigns/:id/scenes/:sceneId/pins',
    { preHandler: requireCampaignGm(db, secret) },
    upsertPin,
  );
  app.put(
    '/api/campaigns/:id/scenes/:sceneId/pins',
    { preHandler: requireCampaignGm(db, secret) },
    upsertPin,
  );

  app.delete(
    '/api/campaigns/:id/scenes/:sceneId/pins/:pinId',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdFromRequest(req);
      const sceneId = paramString(req, 'sceneId');
      const pinId = paramString(req, 'pinId');
      if (!campaignId || !loadSceneRow(db, campaignId, sceneId)) {
        return fail(reply, 404, 'scene_not_found', 'Scene not found');
      }
      const result = db.run(
        'DELETE FROM map_pins WHERE id = ? AND scene_id = ?',
        pinId,
        sceneId,
      );
      if (result.changes === 0) {
        return fail(reply, 404, 'pin_not_found', 'Pin not found');
      }
      broadcastScene(campaignId, sceneId);
      return { ok: true, id: pinId };
    },
  );

  /* -- fog ------------------------------------------------------------------- */

  app.put(
    '/api/campaigns/:id/scenes/:sceneId/fog',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdFromRequest(req);
      const sceneId = paramString(req, 'sceneId');
      const sceneRow =
        campaignId ? loadSceneRow(db, campaignId, sceneId) : undefined;
      if (!campaignId || !sceneRow) {
        return fail(reply, 404, 'scene_not_found', 'Scene not found');
      }
      const viewer = viewerOf(req);
      if (!viewer) {
        return fail(reply, 401, 'unauthorized', 'Authentication required');
      }

      const body = readBody(req.body);
      const raw =
        body.fog && typeof body.fog === 'object' && !Array.isArray(body.fog)
          ? body.fog
          : body;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return fail(reply, 400, 'invalid_fog', 'A FogState body is required');
      }
      const record = raw as Record<string, unknown>;
      if (
        typeof record.enabled !== 'boolean' ||
        typeof record.defaultHidden !== 'boolean'
      ) {
        return fail(
          reply,
          400,
          'invalid_fog',
          'enabled and defaultHidden are required booleans',
        );
      }
      if (record.operations !== undefined && !Array.isArray(record.operations)) {
        return fail(reply, 400, 'invalid_fog', 'operations must be an array');
      }
      if (
        Array.isArray(record.operations) &&
        !record.operations.every(isValidFogOperation)
      ) {
        return fail(reply, 400, 'invalid_fog', 'operations contains an invalid entry');
      }

      const fog = normalizeFogState(raw);
      db.prepare('UPDATE scenes SET fog_json = ?, updated_at = ? WHERE id = ?').run(
        jsonToSql(fog),
        new Date().toISOString(),
        sceneId,
      );
      broadcastScene(campaignId, sceneId);
      return { scene: projectSceneDetail(db, campaignId, sceneId, viewer) };
    },
  );

  /* -- table display ---------------------------------------------------------- */

  app.get('/api/display/:campaignId', async (req, reply) => {
    const params = (req.params ?? {}) as Record<string, unknown>;
    const campaignId =
      typeof params.campaignId === 'string' ? params.campaignId : '';
    const query = (req.query ?? {}) as Record<string, unknown>;
    const headerValue = req.headers[DISPLAY_TOKEN_HEADER];
    const headerToken = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    const token =
      typeof query.token === 'string' && query.token !== ''
        ? query.token
        : typeof query.displayToken === 'string' && query.displayToken !== ''
          ? query.displayToken
          : typeof headerToken === 'string' && headerToken !== ''
            ? headerToken
            : undefined;

    if (!campaignId || !loadCampaignRow(db, campaignId)) {
      return fail(reply, 404, 'campaign_not_found', 'Campaign not found');
    }
    if (token === undefined) {
      return fail(reply, 401, 'display_token_required', 'A display token is required');
    }
    if (!matchesDisplayToken(db, campaignId, token)) {
      return fail(reply, 403, 'invalid_display_token', 'That display token is not valid');
    }

    // The JSON body is the projected state itself (no wrapper).
    const state = projectCampaignState(db, campaignId, {
      kind: 'display',
      campaignId,
    });
    if (!state) {
      return fail(reply, 404, 'campaign_not_found', 'Campaign not found');
    }
    return state;
  });
};
