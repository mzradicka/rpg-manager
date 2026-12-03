/**
 * Entity CRUD + granular visibility routes (spec Section 4:
 * `GET|POST|PATCH|DELETE /api/campaigns/:id/entities...` and
 * `GET|PUT /api/campaigns/:id/visibility...`).
 *
 * Hard invariant 3 lives here: every response is filtered through
 * `canViewerSeeItem()` and `gmNotes` is deleted server-side before a non-GM
 * body leaves the process. Player edits are allowed for their own entities or
 * for entities a custom rule marked `can_edit`, and never for the GM-only
 * columns (`visibility_mode`, `visible_on_display`, `owner_user_id`, `gm_notes`).
 */

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  canViewerSeeItem,
  type EntityDTO,
  type VisibilityMode,
  type VisibilityRuleDTO,
  type VisibilityTargetType,
  type ViewerContext,
} from '@rpg-manager/shared';
import { generateId } from '../auth/crypto.js';
import {
  campaignIdFromRequest,
  requireCampaignGm,
  requireCampaignMember,
  type AuthedRequest,
} from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import {
  boolToSql,
  jsonToSql,
  optionalText,
  parseJson,
  sqlToBool,
  text,
  type Database,
  type SqlRow,
} from '../db/sqlite.js';
import {
  deleteTargetVisibility,
  getTargetVisibility,
  isVisibilityMode,
  isVisibilityTargetType,
  listTargetRules,
  loadCampaignVisibilityMap,
  PermissionError,
  readVisibilityMode,
  setTargetVisibility,
  targetExistsInCampaign,
  visibilityKey,
  type TargetVisibility,
  type VisibilityMap,
} from '../services/permissions.js';
import { isEntityCategory, templateExists } from '../services/templates.js';

export interface EntityRouteOptions {
  db: Database;
  config: ServerConfig;
  /** Fired after any entity mutation so the WS hub can broadcast `entity:updated`. */
  onEntityUpdated?: (campaignId: string, entityId: string) => void | Promise<void>;
  /** Fired after a visibility rewrite so the WS hub can resync the campaign. */
  onVisibilityUpdated?: (campaignId: string) => void | Promise<void>;
}

const MAX_NAME_LENGTH = 200;

function fail(reply: FastifyReply, status: number, error: string, message: string) {
  return reply.code(status).send({ error, message });
}

function readBody(body: unknown): Record<string, unknown> {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return {};
}

function paramOf(req: FastifyRequest, name: string): string {
  const params = (req.params ?? {}) as Record<string, unknown>;
  return typeof params[name] === 'string' ? params[name] : '';
}

function campaignIdOf(req: FastifyRequest): string {
  return req.campaignId ?? campaignIdFromRequest(req) ?? '';
}

/** `gm` sees everything, everyone else is a `player` viewer context. */
function viewerFor(req: FastifyRequest): ViewerContext {
  const user = (req as AuthedRequest).authUser;
  return req.campaignMemberRole === 'gm'
    ? { kind: 'gm', userId: user.id }
    : { kind: 'player', userId: user.id };
}

function isGmViewer(req: FastifyRequest): boolean {
  return req.campaignMemberRole === 'gm';
}

export function mapEntityRow(row: SqlRow): EntityDTO {
  const tags = parseJson<unknown>(row.tags_json, []);
  return {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    templateId: optionalText(row, 'template_id'),
    ownerUserId: optionalText(row, 'owner_user_id'),
    name: text(row, 'name'),
    category: isEntityCategory(row.category) ? row.category : 'custom',
    portraitAssetId: optionalText(row, 'portrait_asset_id'),
    data: parseJson<Record<string, unknown>>(row.data_json, {}),
    gmNotes: optionalText(row, 'gm_notes') ?? '',
    tags: Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === 'string') : [],
    visibilityMode: readVisibilityMode(row),
    visibleOnDisplay: sqlToBool(row.visible_on_display),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

/** Strips the private GM column for everyone who is not a GM. */
function projectEntity(entity: EntityDTO, isGm: boolean): EntityDTO {
  if (isGm) return entity;
  const dto = { ...entity };
  delete dto.gmNotes;
  return dto;
}

function loadEntity(
  db: Database,
  campaignId: string,
  entityId: string,
): SqlRow | undefined {
  return db.get(
    'SELECT * FROM entities WHERE id = ? AND campaign_id = ?',
    entityId,
    campaignId,
  );
}

/**
 * All entities of a campaign the viewer may see. Visibility rules are loaded
 * once per campaign instead of per row.
 */
export function listEntitiesForViewer(
  db: Database,
  campaignId: string,
  viewer: ViewerContext,
): EntityDTO[] {
  const rows = db.all(
    `SELECT * FROM entities WHERE campaign_id = ?
      ORDER BY name COLLATE NOCASE ASC, created_at ASC`,
    campaignId,
  );
  const map: VisibilityMap =
    viewer.kind === 'gm' ? new Map() : loadCampaignVisibilityMap(db, campaignId);

  const isGm = viewer.kind === 'gm';
  const out: EntityDTO[] = [];
  for (const row of rows) {
    const dto = mapEntityRow(row);
    const rule =
      viewer.kind === 'player'
        ? map.get(visibilityKey('entity', dto.id))?.get(viewer.userId)
        : undefined;
    if (!canViewerSeeItem(viewer, dto, rule)) continue;
    out.push(projectEntity(dto, isGm));
  }
  return out;
}

/* --------------------------------------------------------------------------
 * Input coercion
 * ------------------------------------------------------------------------ */

/** Local 400 signal, translated into `{ error: 'invalid_entity' }` by routes. */
class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InputError';
  }
}

function readName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) throw new InputError('Entity name is required');
  return name.slice(0, MAX_NAME_LENGTH);
}

function readData(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError('Entity data must be an object of field keys');
  }
  return value as Record<string, unknown>;
}

function readTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0)
    .slice(0, 64);
}

function readMode(value: unknown, fallback: VisibilityMode): VisibilityMode {
  return isVisibilityMode(value) ? value : fallback;
}

function readCategory(
  value: unknown,
  fallback: EntityDTO['category'],
): EntityDTO['category'] {
  if (value === undefined) return fallback;
  if (!isEntityCategory(value)) throw new InputError('Unknown entity category');
  return value;
}

/* --------------------------------------------------------------------------
 * References
 * ------------------------------------------------------------------------ */

function assertTemplateReference(
  db: Database,
  campaignId: string,
  templateId: string | null,
): void {
  if (templateId && !templateExists(db, campaignId, templateId)) {
    throw new InputError('templateId must reference a template of this campaign');
  }
}

function assertAssetReference(
  db: Database,
  campaignId: string,
  assetId: string | null,
): void {
  if (
    assetId &&
    !db.get('SELECT id FROM assets WHERE id = ? AND campaign_id = ?', assetId, campaignId)
  ) {
    throw new InputError('portraitAssetId must reference an asset of this campaign');
  }
}

function assertOwnerReference(
  db: Database,
  campaignId: string,
  userId: string | null,
): void {
  if (
    userId &&
    !db.get(
      'SELECT user_id FROM campaign_members WHERE campaign_id = ? AND user_id = ?',
      campaignId,
      userId,
    )
  ) {
    throw new InputError('ownerUserId must reference a member of this campaign');
  }
}

/** `undefined` = key absent, `null` = explicit clear, else the id. */
function readNullableId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') throw new InputError('Referenced ids must be strings');
  return value;
}

/**
 * PATCH semantics for the FK columns: absent keeps the current value, `null`
 * clears it. `enabled` is false for the columns only a GM may move.
 */
function resolveIdField(
  body: Record<string, unknown>,
  key: string,
  current: string | null,
  isGm: boolean,
): string | null {
  if (!isGm || !(key in body)) return current;
  const value = readNullableId(body[key]);
  return value === undefined ? current : value;
}

export const entityRoutes: FastifyPluginAsync<EntityRouteOptions> = async (
  app,
  { db, config, onEntityUpdated, onVisibilityUpdated },
) => {
  const secret = config.sessionSecret;

  app.get(
    '/api/campaigns/:id/entities',
    { preHandler: requireCampaignMember(db, secret) },
    async (req) => {
      const campaignId = campaignIdOf(req);
      return { entities: listEntitiesForViewer(db, campaignId, viewerFor(req)) };
    },
  );

  app.post(
    '/api/campaigns/:id/entities',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const body = readBody(req.body);

      let input: {
        name: string;
        category: EntityDTO['category'];
        templateId: string | null;
        ownerUserId: string | null;
        portraitAssetId: string | null;
        data: Record<string, unknown>;
        gmNotes: string;
        tags: string[];
        visibilityMode: VisibilityMode;
        visibleOnDisplay: boolean;
      };
      try {
        const name = readName(body.name);
        const templateId = readNullableId(body.templateId) ?? null;
        assertTemplateReference(db, campaignId, templateId);
        const portraitAssetId = readNullableId(body.portraitAssetId) ?? null;
        assertAssetReference(db, campaignId, portraitAssetId);
        const ownerUserId = readNullableId(body.ownerUserId) ?? null;
        assertOwnerReference(db, campaignId, ownerUserId);

        const templateCategory = templateId
          ? optionalText(
              db.get('SELECT category FROM entity_templates WHERE id = ?', templateId),
              'category',
            )
          : null;
        const category = isEntityCategory(body.category)
          ? body.category
          : isEntityCategory(templateCategory)
            ? templateCategory
            : 'custom';

        input = {
          name,
          category,
          templateId,
          ownerUserId,
          portraitAssetId,
          data: readData(body.data),
          gmNotes: typeof body.gmNotes === 'string' ? body.gmNotes : '',
          tags: readTags(body.tags),
          visibilityMode: readMode(body.visibilityMode, 'gm_only'),
          visibleOnDisplay: body.visibleOnDisplay === true,
        };
      } catch (error) {
        if (error instanceof InputError) {
          return fail(reply, 400, 'invalid_entity', error.message);
        }
        throw error;
      }

      const now = new Date().toISOString();
      const entityId = generateId();
      db.prepare(
        `INSERT INTO entities
           (id, campaign_id, template_id, owner_user_id, name, category, portrait_asset_id,
            data_json, gm_notes, tags_json, visibility_mode, visible_on_display, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        entityId,
        campaignId,
        input.templateId,
        input.ownerUserId,
        input.name,
        input.category,
        input.portraitAssetId,
        jsonToSql(input.data),
        input.gmNotes,
        jsonToSql(input.tags),
        input.visibilityMode,
        boolToSql(input.visibleOnDisplay),
        now,
        now,
      );

      const entity = mapEntityRow(loadEntity(db, campaignId, entityId)!);
      await onEntityUpdated?.(campaignId, entityId);
      return reply.code(201).send({ entity });
    },
  );

  app.patch(
    '/api/campaigns/:id/entities/:entityId',
    { preHandler: requireCampaignMember(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const entityId = paramOf(req, 'entityId') || paramOf(req, 'id');
      const row = loadEntity(db, campaignId, entityId);
      if (!row) {
        return fail(reply, 404, 'entity_not_found', 'Entity not found');
      }

      const current = mapEntityRow(row);
      const body = readBody(req.body);
      const isGm = isGmViewer(req);
      const userId = (req as AuthedRequest).authUser.id;

      if (!isGm) {
        const rule: VisibilityRuleDTO | undefined = listTargetRules(
          db,
          campaignId,
          'entity',
          entityId,
        ).find((candidate) => candidate.userId === userId);
        const mayEdit = current.ownerUserId === userId || rule?.canEdit === true;
        if (!mayEdit) {
          return fail(
            reply,
            403,
            'forbidden_entity',
            'Only the GM or an editor granted by a visibility rule may change this entity',
          );
        }

        // GM-only columns: reject an actual change, silently ignore the rest.
        const touchesGmOnly =
          ('visibilityMode' in body &&
            readMode(body.visibilityMode, current.visibilityMode) !== current.visibilityMode) ||
          ('gmNotes' in body &&
            (typeof body.gmNotes !== 'string' || body.gmNotes !== current.gmNotes));
        if (touchesGmOnly) {
          return fail(
            reply,
            403,
            'gm_only_field',
            'Players cannot change visibility settings or GM notes',
          );
        }
      }

      let next: EntityDTO;
      try {
        // Sheet layout + portrait are ordinary content: an editor may change them.
        const templateId = resolveIdField(body, 'templateId', current.templateId, true);
        assertTemplateReference(db, campaignId, templateId);

        const portraitAssetId = resolveIdField(
          body,
          'portraitAssetId',
          current.portraitAssetId,
          true,
        );
        assertAssetReference(db, campaignId, portraitAssetId);

        // Ownership stays a GM decision.
        const ownerUserId = resolveIdField(body, 'ownerUserId', current.ownerUserId, isGm);
        assertOwnerReference(db, campaignId, ownerUserId);

        const category = isGm
          ? readCategory(body.category, current.category)
          : current.category;

        next = {
          ...current,
          name: 'name' in body ? readName(body.name) : current.name,
          category,
          templateId,
          ownerUserId,
          portraitAssetId,
          data: 'data' in body ? readData(body.data) : current.data,
          tags: 'tags' in body ? readTags(body.tags) : current.tags,
          gmNotes: isGm
            ? typeof body.gmNotes === 'string'
              ? body.gmNotes
              : current.gmNotes
            : current.gmNotes,
          visibilityMode: isGm
            ? readMode(body.visibilityMode, current.visibilityMode)
            : current.visibilityMode,
          visibleOnDisplay: isGm
            ? body.visibleOnDisplay === undefined
              ? current.visibleOnDisplay
              : body.visibleOnDisplay === true
            : current.visibleOnDisplay,
        };
      } catch (error) {
        if (error instanceof InputError) {
          return fail(reply, 400, 'invalid_entity', error.message);
        }
        throw error;
      }

      db.prepare(
        `UPDATE entities
            SET template_id = ?, owner_user_id = ?, name = ?, category = ?, portrait_asset_id = ?,
                data_json = ?, gm_notes = ?, tags_json = ?, visibility_mode = ?,
                visible_on_display = ?, updated_at = ?
          WHERE id = ? AND campaign_id = ?`,
      ).run(
        next.templateId,
        next.ownerUserId,
        next.name,
        next.category,
        next.portraitAssetId,
        jsonToSql(next.data),
        next.gmNotes ?? '',
        jsonToSql(next.tags),
        next.visibilityMode,
        boolToSql(next.visibleOnDisplay),
        new Date().toISOString(),
        entityId,
        campaignId,
      );

      const updated = mapEntityRow(loadEntity(db, campaignId, entityId)!);
      await onEntityUpdated?.(campaignId, entityId);
      return { entity: projectEntity(updated, isGm) };
    },
  );

  app.delete(
    '/api/campaigns/:id/entities/:entityId',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const entityId = paramOf(req, 'entityId') || paramOf(req, 'id');
      if (!loadEntity(db, campaignId, entityId)) {
        return fail(reply, 404, 'entity_not_found', 'Entity not found');
      }

      db.transaction((trx) => {
        trx.prepare('DELETE FROM entities WHERE id = ? AND campaign_id = ?').run(
          entityId,
          campaignId,
        );
        // `visibility_rules.target_id` has no FK, so orphan rules go here.
        deleteTargetVisibility(trx, campaignId, 'entity', entityId);
      });

      await onEntityUpdated?.(campaignId, entityId);
      return { ok: true, id: entityId };
    },
  );

  /* ----------------------------------------------------------------------
   * Granular visibility
   * -------------------------------------------------------------------- */

  app.get(
    '/api/campaigns/:id/visibility/:targetType/:targetId',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const targetType = paramOf(req, 'targetType');
      const targetId = paramOf(req, 'targetId');
      if (!isVisibilityTargetType(targetType)) {
        return fail(reply, 400, 'invalid_target_type', 'Unknown visibility target type');
      }

      const state: TargetVisibility | null = getTargetVisibility(
        db,
        campaignId,
        targetType,
        targetId,
      );
      if (!state) {
        return fail(reply, 404, 'visibility_target_not_found', 'Visibility target not found');
      }
      return { visibility: { targetType, targetId, ...state } };
    },
  );

  app.put(
    '/api/campaigns/:id/visibility',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const body = readBody(req.body);
      const targetType = body.targetType;
      const targetId = typeof body.targetId === 'string' ? body.targetId.trim() : '';

      if (!isVisibilityTargetType(targetType)) {
        return fail(reply, 400, 'invalid_target_type', 'Unknown visibility target type');
      }
      if (!isVisibilityMode(body.visibilityMode)) {
        return fail(
          reply,
          400,
          'invalid_visibility_mode',
          'visibilityMode must be gm_only, all_players or custom',
        );
      }
      if (!targetId || !targetExistsInCampaign(db, campaignId, targetType, targetId)) {
        return fail(
          reply,
          404,
          'visibility_target_not_found',
          `${targetType} is not part of this campaign`,
        );
      }

      try {
        const state = setTargetVisibility(db, campaignId, {
          targetType: targetType as VisibilityTargetType,
          targetId,
          visibilityMode: body.visibilityMode as VisibilityMode,
          visibleOnDisplay: body.visibleOnDisplay === true,
          rules: Array.isArray(body.rules) ? body.rules : [],
        });
        await onVisibilityUpdated?.(campaignId);
        return { visibility: { targetType, targetId, ...state } };
      } catch (error) {
        if (error instanceof PermissionError) {
          return fail(reply, error.status, error.code, error.message);
        }
        throw error;
      }
    },
  );
};

/** Re-exported so the WS hub and projections can share the exact key format. */
export { visibilityKey } from '../services/permissions.js';
