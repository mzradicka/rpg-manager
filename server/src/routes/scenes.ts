/**
 * Scene CRUD, activation, fog and the token/drawing/pin convenience
 * endpoints (spec Section 4) — plus the mutation core the WebSocket hub
 * reuses so REST and WS enforce exactly the same authorization rules.
 *
 * Hard invariant 3 applies to every read: scene lists and details flow
 * through `services/projection.ts`, which drops hidden scenes, fogged
 * tokens/pins and GM-only state for non-GM viewers.
 */

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import {
  type CampaignSettings,
  type DrawingDTO,
  type FogOperation,
  type FogState,
  type MapPinDTO,
  type MapType,
  type ProjectedCampaignState,
  type TokenDTO,
  type TurnEntry,
  type TurnTrackerState,
  type VisibilityMode,
  type VisibilityTargetType,
  type ViewerContext,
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
import {
  DEFAULT_CAMPAIGN_SETTINGS,
  DEFAULT_FOG_STATE,
  DEFAULT_GRID_CONFIG,
} from '../db/schema.js';
import {
  boolToSql,
  jsonToSql,
  number as numCol,
  optionalText,
  parseJson,
  sqlToBool,
  text,
  type Database,
  type SqlRow,
} from '../db/sqlite.js';
import {
  isFogOperationLike,
  listSceneSummariesForViewer,
  mapDrawingRow,
  mapPinRow,
  mapTokenRow,
  projectCampaignState,
  projectSceneDetail,
  readVisibilityModeFromRow,
  sanitizeFogState,
  sanitizeGridConfig,
  storedFogOf,
} from '../services/projection.js';
import type { CampaignWsBroadcaster } from '../ws/hub.js';

/* --------------------------------------------------------------------------
 * Route options & shared error type
 * ------------------------------------------------------------------------ */

export interface SceneRouteOptions {
  db: Database;
  config: ServerConfig;
  /**
   * WebSocket fan-out hook. When the app wires the hub, REST mutations
   * broadcast `state:snapshot` / `scene:updated` frames so every connected
   * GM, player and table display stays in sync.
   */
  hub?: CampaignWsBroadcaster;
}

/** Carries the HTTP status + machine code routes and the hub translate. */
export class SceneActionError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'SceneActionError';
    this.status = status;
    this.code = code;
  }
}

/** Who is performing a mutation (REST guard or WS viewer context). */
export interface SceneCaller {
  userId: string;
  isGm: boolean;
}

/* --------------------------------------------------------------------------
 * Small helpers
 * ------------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function fail(reply: FastifyReply, status: number, error: string, message: string) {
  return reply.code(status).send({ error, message });
}

function readBody(body: unknown): Record<string, unknown> {
  return isRecord(body) ? body : {};
}

function paramOf(req: FastifyRequest, name: string): string {
  const params = (req.params ?? {}) as Record<string, unknown>;
  return typeof params[name] === 'string' ? (params[name] as string) : '';
}

function campaignIdOf(req: FastifyRequest): string {
  return req.campaignId ?? campaignIdFromRequest(req) ?? '';
}

function viewerFromRequest(req: FastifyRequest): ViewerContext {
  const user = (req as AuthedRequest).authUser;
  return req.campaignMemberRole === 'gm'
    ? { kind: 'gm', userId: user.id }
    : { kind: 'player', userId: user.id };
}

function sendActionError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof SceneActionError) {
    return reply
      .code(error.status)
      .send({ error: error.code, message: error.message });
  }
  throw error;
}

/* --------------------------------------------------------------------------
 * Loaders
 * ------------------------------------------------------------------------ */

export function loadSceneRow(
  db: Database,
  campaignId: string,
  sceneId: string,
): SqlRow | undefined {
  if (!sceneId) return undefined;
  return db.get(
    'SELECT * FROM scenes WHERE id = ? AND campaign_id = ?',
    sceneId,
    campaignId,
  );
}

function requireScene(db: Database, campaignId: string, sceneId: string): SqlRow {
  const row = loadSceneRow(db, campaignId, sceneId);
  if (!row) {
    throw new SceneActionError(404, 'scene_not_found', 'Scene not found in this campaign');
  }
  return row;
}

export function sceneFogOf(scene: SqlRow): FogState {
  return storedFogOf(scene);
}

export function hasEditRule(
  db: Database,
  campaignId: string,
  targetType: VisibilityTargetType,
  targetId: string,
  userId: string,
): boolean {
  if (!targetId) return false;
  const row = db.get(
    `SELECT can_edit FROM visibility_rules
      WHERE campaign_id = ? AND target_type = ? AND target_id = ? AND user_id = ?`,
    campaignId,
    targetType,
    targetId,
    userId,
  );
  return row ? sqlToBool(row.can_edit) : false;
}

export function campaignSettingsOf(
  db: Database,
  campaignId: string,
): CampaignSettings {
  const row = db.get('SELECT settings_json FROM campaigns WHERE id = ?', campaignId);
  return parseJson<CampaignSettings>(row?.settings_json, DEFAULT_CAMPAIGN_SETTINGS);
}

/* --------------------------------------------------------------------------
 * Input coercion
 * ------------------------------------------------------------------------ */

function requireFinite(value: unknown, label: string): number {
  if (!isFiniteNumber(value)) {
    throw new SceneActionError(400, 'invalid_payload', `${label} must be a finite number`);
  }
  return value;
}

function readFinite(
  value: unknown,
  label: string,
  fallback: number | undefined,
): number {
  if (value === undefined) {
    if (fallback === undefined) {
      throw new SceneActionError(400, 'invalid_payload', `${label} is required`);
    }
    return fallback;
  }
  return requireFinite(value, label);
}

function readBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readShortString(
  value: unknown,
  fallback: string,
  label: string,
  max = 32,
): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new SceneActionError(
      400,
      'invalid_payload',
      `${label} must be a 1-${max} character string`,
    );
  }
  return value;
}

function readRequiredName(value: unknown, label: string, max = 200): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) {
    throw new SceneActionError(400, 'invalid_payload', `${label} is required`);
  }
  return name.slice(0, max);
}

/** `undefined` = key absent, `null`/`''` = explicit clear, else the id. */
function readNullableId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new SceneActionError(400, 'invalid_reference', 'Referenced ids must be strings');
  }
  return value;
}

function assertRefExists(
  db: Database,
  campaignId: string,
  table: 'scenes' | 'assets' | 'entities',
  id: string,
  label: string,
): void {
  if (!db.get(`SELECT id FROM ${table} WHERE id = ? AND campaign_id = ?`, id, campaignId)) {
    throw new SceneActionError(400, 'invalid_reference', `${label} must reference this campaign`);
  }
}

function resolveRef(
  db: Database,
  campaignId: string,
  table: 'scenes' | 'assets' | 'entities',
  value: unknown,
  current: string | null,
  label: string,
): string | null {
  const parsed = readNullableId(value);
  if (parsed === undefined) return current;
  if (parsed) assertRefExists(db, campaignId, table, parsed, label);
  return parsed;
}

function readVisibilityModeInput(
  value: unknown,
  fallback: VisibilityMode,
): VisibilityMode {
  if (value === undefined) return fallback;
  if (value === 'gm_only' || value === 'all_players' || value === 'custom') {
    return value;
  }
  throw new SceneActionError(
    400,
    'invalid_visibility_mode',
    'visibilityMode must be gm_only, all_players or custom',
  );
}

/* --------------------------------------------------------------------------
 * Tokens (shared with the WS hub)
 * ------------------------------------------------------------------------ */

interface TokenWriteValues {
  id: string;
  entityId: string | null;
  ownerUserId: string | null;
  name: string;
  imageAssetId: string | null;
  x: number;
  y: number;
  sizeCells: number;
  rotation: number;
  color: string;
  showLabel: boolean;
  locked: boolean;
  visibilityMode: VisibilityMode;
  visibleOnDisplay: boolean;
  meta: Record<string, unknown>;
}

function readMeta(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) {
    throw new SceneActionError(400, 'invalid_token', 'token meta must be an object');
  }
  return value;
}

function coerceTokenInput(
  db: Database,
  campaignId: string,
  input: Record<string, unknown>,
  current: SqlRow | null,
  caller: SceneCaller,
): TokenWriteValues {
  const has = (key: string): boolean => Object.hasOwn(input, key);

  const currentVisibility = current ? readVisibilityModeFromRow(current) : 'gm_only';
  const currentDisplay = current ? sqlToBool(current.visible_on_display) : false;
  const currentOwner = current ? optionalText(current, 'owner_user_id') : null;

  const name = readRequiredName(input.name, 'Token name');
  const x = readFinite(input.x, 'token.x', current ? numCol(current, 'x') : undefined);
  const y = readFinite(input.y, 'token.y', current ? numCol(current, 'y') : undefined);
  const sizeCells = Math.max(
    0.1,
    readFinite(input.sizeCells, 'token.sizeCells', current ? numCol(current, 'size_cells') : 1),
  );
  const rotation = readFinite(
    input.rotation,
    'token.rotation',
    current ? numCol(current, 'rotation') : 0,
  );
  const color = readShortString(
    input.color,
    current ? text(current, 'color') : '#38bdf8',
    'token.color',
  );
  const showLabel = readBool(input.showLabel, current ? sqlToBool(current.show_label) : true);
  const locked = readBool(input.locked, current ? sqlToBool(current.locked) : false);
  const meta = has('meta')
    ? readMeta(input.meta)
    : current
      ? parseJson<Record<string, unknown>>(current.meta_json, {})
      : {};

  const entityId = resolveRef(
    db,
    campaignId,
    'entities',
    input.entityId,
    current ? optionalText(current, 'entity_id') : null,
    'entityId',
  );
  const imageAssetId = resolveRef(
    db,
    campaignId,
    'assets',
    input.imageAssetId,
    current ? optionalText(current, 'image_asset_id') : null,
    'imageAssetId',
  );

  // GM-only columns: players never get to change visibility, table display
  // publication or ownership; tokens they create themselves are shared with
  // all players instead.
  let visibilityMode = currentVisibility;
  let visibleOnDisplay = currentDisplay;
  let ownerUserId = currentOwner;
  if (caller.isGm) {
    if (has('visibilityMode')) {
      visibilityMode = readVisibilityModeInput(input.visibilityMode, currentVisibility);
    }
    if (has('visibleOnDisplay')) {
      visibleOnDisplay = input.visibleOnDisplay === true;
    }
    if (has('ownerUserId')) {
      const parsed = readNullableId(input.ownerUserId);
      ownerUserId = parsed === undefined ? currentOwner : parsed;
      if (ownerUserId) {
        const member = db.get(
          'SELECT user_id FROM campaign_members WHERE campaign_id = ? AND user_id = ?',
          campaignId,
          ownerUserId,
        );
        if (!member) {
          throw new SceneActionError(
            400,
            'invalid_reference',
            'ownerUserId must reference a member of this campaign',
          );
        }
      }
    }
  } else if (!current) {
    visibilityMode = 'all_players';
    visibleOnDisplay = false;
    ownerUserId = caller.userId;
  } else if (
    (has('visibilityMode') &&
      readVisibilityModeInput(input.visibilityMode, currentVisibility) !==
        currentVisibility) ||
    (has('visibleOnDisplay') &&
      (input.visibleOnDisplay === true) !== currentDisplay) ||
    (has('ownerUserId') &&
      (readNullableId(input.ownerUserId) ?? currentOwner) !== currentOwner)
  ) {
    throw new SceneActionError(
      403,
      'gm_only_field',
      'Players cannot change token visibility or ownership',
    );
  }

  return {
    id: current
      ? text(current, 'id')
      : typeof input.id === 'string' && input.id
        ? input.id
        : generateId(),
    entityId,
    ownerUserId,
    name,
    imageAssetId,
    x,
    y,
    sizeCells,
    rotation,
    color,
    showLabel,
    locked,
    visibilityMode,
    visibleOnDisplay,
    meta,
  };
}

/**
 * Creates or updates a token. GMs are unrestricted; players may only edit
 * their own tokens (or ones a custom rule marked `can_edit`) on scenes they
 * can actually see.
 */
export interface TokenUpsertResult {
  token: TokenDTO;
  /** `true` when a new row was inserted, `false` for an update. */
  created: boolean;
}

export function upsertSceneToken(
  db: Database,
  campaignId: string,
  sceneId: string,
  caller: SceneCaller,
  input: unknown,
): TokenUpsertResult {
  requireScene(db, campaignId, sceneId);
  if (!isRecord(input)) {
    throw new SceneActionError(400, 'invalid_token', 'Token payload must be an object');
  }
  if (!caller.isGm) {
    const visibleScene = projectSceneDetail(db, campaignId, sceneId, {
      kind: 'player',
      userId: caller.userId,
    });
    if (!visibleScene) {
      throw new SceneActionError(403, 'scene_hidden', 'This scene is not visible to you');
    }
  }

  const requestedId = typeof input.id === 'string' && input.id ? input.id : '';
  let current: SqlRow | undefined;
  if (requestedId) {
    current = db.get(
      'SELECT * FROM tokens WHERE id = ? AND campaign_id = ?',
      requestedId,
      campaignId,
    );
    if (current && optionalText(current, 'scene_id') !== sceneId) {
      throw new SceneActionError(
        409,
        'token_exists',
        'That token id already belongs to another scene',
      );
    }
    if (!current && db.get('SELECT id FROM tokens WHERE id = ?', requestedId)) {
      throw new SceneActionError(409, 'token_exists', 'That token id is already in use');
    }
    if (current && !caller.isGm) {
      const owner = optionalText(current, 'owner_user_id');
      if (
        owner !== caller.userId &&
        !hasEditRule(db, campaignId, 'token', requestedId, caller.userId)
      ) {
        throw new SceneActionError(
          403,
          'forbidden_token',
          'Only the GM or an editor granted by a visibility rule may change this token',
        );
      }
    }
  }

  const values = coerceTokenInput(db, campaignId, input, current ?? null, caller);
  const now = new Date().toISOString();
  if (current) {
    db.prepare(
      `UPDATE tokens
          SET entity_id = ?, owner_user_id = ?, name = ?, image_asset_id = ?, x = ?, y = ?,
              size_cells = ?, rotation = ?, color = ?, show_label = ?, locked = ?,
              visibility_mode = ?, visible_on_display = ?, meta_json = ?, updated_at = ?
        WHERE id = ? AND campaign_id = ?`,
    ).run(
      values.entityId,
      values.ownerUserId,
      values.name,
      values.imageAssetId,
      values.x,
      values.y,
      values.sizeCells,
      values.rotation,
      values.color,
      boolToSql(values.showLabel),
      boolToSql(values.locked),
      values.visibilityMode,
      boolToSql(values.visibleOnDisplay),
      jsonToSql(values.meta),
      now,
      values.id,
      campaignId,
    );
  } else {
    db.prepare(
      `INSERT INTO tokens
         (id, campaign_id, scene_id, entity_id, owner_user_id, name, image_asset_id,
          x, y, size_cells, rotation, color, show_label, locked, visibility_mode,
          visible_on_display, meta_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      values.id,
      campaignId,
      sceneId,
      values.entityId,
      values.ownerUserId,
      values.name,
      values.imageAssetId,
      values.x,
      values.y,
      values.sizeCells,
      values.rotation,
      values.color,
      boolToSql(values.showLabel),
      boolToSql(values.locked),
      values.visibilityMode,
      boolToSql(values.visibleOnDisplay),
      jsonToSql(values.meta),
      now,
      now,
    );
  }

  const row = db.get(
    'SELECT * FROM tokens WHERE id = ? AND campaign_id = ?',
    values.id,
    campaignId,
  )!;
  return { token: mapTokenRow(row), created: !current };
}

export function deleteSceneToken(
  db: Database,
  campaignId: string,
  sceneId: string,
  tokenId: string,
): void {
  const row = db.get(
    'SELECT id FROM tokens WHERE id = ? AND scene_id = ? AND campaign_id = ?',
    tokenId,
    sceneId,
    campaignId,
  );
  if (!row) {
    throw new SceneActionError(404, 'token_not_found', 'Token not found in this scene');
  }
  db.transaction((trx) => {
    trx.prepare('DELETE FROM tokens WHERE id = ?').run(tokenId);
    trx
      .prepare(
        `DELETE FROM visibility_rules
          WHERE campaign_id = ? AND target_type = 'token' AND target_id = ?`,
      )
      .run(campaignId, tokenId);
  });
}

/* --------------------------------------------------------------------------
 * Drawings (shared with the WS hub)
 * ------------------------------------------------------------------------ */

function readDrawingKind(value: unknown): DrawingDTO['kind'] {
  if (
    value === 'freehand' ||
    value === 'rect' ||
    value === 'circle' ||
    value === 'arrow' ||
    value === 'text'
  ) {
    return value;
  }
  throw new SceneActionError(400, 'invalid_drawing', 'Unknown drawing kind');
}

function readDrawingData(value: unknown): DrawingDTO['data'] {
  if (!isRecord(value)) {
    throw new SceneActionError(400, 'invalid_drawing', 'drawing data must be an object');
  }
  const data: DrawingDTO['data'] = {
    stroke: readShortString(value.stroke, '#f59e0b', 'drawing stroke', 32),
    strokeWidth: Math.max(
      0.1,
      readFinite(value.strokeWidth, 'drawing strokeWidth', 2),
    ),
  };
  if (Array.isArray(value.points)) {
    if (!value.points.every(isFiniteNumber)) {
      throw new SceneActionError(400, 'invalid_drawing', 'drawing points must be numbers');
    }
    data.points = value.points.slice(0, 20000);
  }
  if (isFiniteNumber(value.x)) data.x = value.x;
  if (isFiniteNumber(value.y)) data.y = value.y;
  if (isFiniteNumber(value.width)) data.width = value.width;
  if (isFiniteNumber(value.height)) data.height = value.height;
  if (isFiniteNumber(value.radius)) data.radius = value.radius;
  if (typeof value.text === 'string') data.text = value.text.slice(0, 2000);
  if (isFiniteNumber(value.fontSize)) data.fontSize = value.fontSize;
  if (isFiniteNumber(value.opacity)) {
    data.opacity = Math.min(1, Math.max(0, value.opacity));
  }
  if (typeof value.fill === 'string' && value.fill.length <= 32) data.fill = value.fill;
  return data;
}

/**
 * Adds a drawing. GMs may annotate freely; players only when the GM enabled
 * `allowPlayerDrawing`, and their strokes are always shared with the whole
 * table.
 */
export function addSceneDrawing(
  db: Database,
  campaignId: string,
  sceneId: string,
  caller: SceneCaller,
  input: unknown,
): DrawingDTO {
  requireScene(db, campaignId, sceneId);
  if (!caller.isGm) {
    if (!campaignSettingsOf(db, campaignId).allowPlayerDrawing) {
      throw new SceneActionError(
        403,
        'player_drawing_disabled',
        'The GM has not enabled player drawing for this campaign',
      );
    }
    const visibleScene = projectSceneDetail(db, campaignId, sceneId, {
      kind: 'player',
      userId: caller.userId,
    });
    if (!visibleScene) {
      throw new SceneActionError(403, 'scene_hidden', 'This scene is not visible to you');
    }
  }
  if (!isRecord(input)) {
    throw new SceneActionError(400, 'invalid_drawing', 'Drawing payload must be an object');
  }

  const kind = readDrawingKind(input.kind);
  const data = readDrawingData(input.data);
  const visibilityMode = caller.isGm
    ? readVisibilityModeInput(input.visibilityMode, 'all_players')
    : 'all_players';
  const visibleOnDisplay = caller.isGm ? readBool(input.visibleOnDisplay, true) : true;

  const drawingId = typeof input.id === 'string' && input.id ? input.id : generateId();
  if (db.get('SELECT id FROM drawings WHERE id = ?', drawingId)) {
    throw new SceneActionError(409, 'drawing_exists', 'That drawing id is already in use');
  }

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO drawings
       (id, campaign_id, scene_id, created_by_user_id, kind, data_json,
        visibility_mode, visible_on_display, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    drawingId,
    campaignId,
    sceneId,
    caller.userId,
    kind,
    jsonToSql(data),
    visibilityMode,
    boolToSql(visibleOnDisplay),
    now,
  );

  const row = db.get(
    'SELECT * FROM drawings WHERE id = ? AND campaign_id = ?',
    drawingId,
    campaignId,
  )!;
  return mapDrawingRow(row);
}

export function deleteSceneDrawing(
  db: Database,
  campaignId: string,
  sceneId: string,
  drawingId: string,
  caller: SceneCaller,
): void {
  const row = db.get(
    'SELECT * FROM drawings WHERE id = ? AND scene_id = ? AND campaign_id = ?',
    drawingId,
    sceneId,
    campaignId,
  );
  if (!row) {
    throw new SceneActionError(404, 'drawing_not_found', 'Drawing not found in this scene');
  }
  if (!caller.isGm && optionalText(row, 'created_by_user_id') !== caller.userId) {
    throw new SceneActionError(
      403,
      'forbidden_drawing',
      'Only the GM or the creator may delete this drawing',
    );
  }
  db.transaction((trx) => {
    trx.prepare('DELETE FROM drawings WHERE id = ?').run(drawingId);
    trx
      .prepare(
        `DELETE FROM visibility_rules
          WHERE campaign_id = ? AND target_type = 'drawing' AND target_id = ?`,
      )
      .run(campaignId, drawingId);
  });
}

/* --------------------------------------------------------------------------
 * Map pins (GM only; shared with the WS hub)
 * ------------------------------------------------------------------------ */

interface PinWriteValues {
  id: string;
  x: number;
  y: number;
  label: string;
  description: string;
  icon: string;
  color: string;
  linkType: MapPinDTO['linkType'];
  targetSceneId: string | null;
  targetEntityId: string | null;
  visibilityMode: VisibilityMode;
  visibleOnDisplay: boolean;
}

function readLinkType(value: unknown, fallback: MapPinDTO['linkType']): MapPinDTO['linkType'] {
  if (value === undefined) return fallback;
  if (value === 'none' || value === 'scene' || value === 'entity') return value;
  throw new SceneActionError(400, 'invalid_pin', 'linkType must be none, scene or entity');
}

function readPinDescription(input: Record<string, unknown>, current: SqlRow | null): string {
  if (input.description === undefined) {
    return current ? optionalText(current, 'description') ?? '' : '';
  }
  if (typeof input.description !== 'string') {
    throw new SceneActionError(400, 'invalid_pin', 'Pin description must be a string');
  }
  return input.description.slice(0, 2000);
}

function coercePinInput(
  db: Database,
  campaignId: string,
  input: Record<string, unknown>,
  current: SqlRow | null,
): PinWriteValues {
  const targetSceneId = resolveRef(
    db,
    campaignId,
    'scenes',
    input.targetSceneId,
    current ? optionalText(current, 'target_scene_id') : null,
    'targetSceneId',
  );
  const targetEntityId = resolveRef(
    db,
    campaignId,
    'entities',
    input.targetEntityId,
    current ? optionalText(current, 'target_entity_id') : null,
    'targetEntityId',
  );

  return {
    id: current
      ? text(current, 'id')
      : typeof input.id === 'string' && input.id
        ? input.id
        : generateId(),
    x: requireFinite(input.x, 'pin.x'),
    y: requireFinite(input.y, 'pin.y'),
    label: readRequiredName(input.label, 'Pin label', 200),
    description: readPinDescription(input, current),
    icon: readShortString(
      input.icon,
      current ? optionalText(current, 'icon') ?? 'pin' : 'pin',
      'pin icon',
    ),
    color: readShortString(
      input.color,
      current ? optionalText(current, 'color') ?? '#f59e0b' : '#f59e0b',
      'pin color',
    ),
    linkType: readLinkType(
      input.linkType,
      current ? readLinkType(optionalText(current, 'link_type'), 'none') : 'none',
    ),
    targetSceneId,
    targetEntityId,
    visibilityMode: readVisibilityModeInput(
      input.visibilityMode,
      current ? readVisibilityModeFromRow(current) : 'gm_only',
    ),
    visibleOnDisplay: readBool(
      input.visibleOnDisplay,
      current ? sqlToBool(current.visible_on_display) : false,
    ),
  };
}

export function upsertScenePin(
  db: Database,
  campaignId: string,
  sceneId: string,
  input: unknown,
): MapPinDTO {
  requireScene(db, campaignId, sceneId);
  if (!isRecord(input)) {
    throw new SceneActionError(400, 'invalid_pin', 'Pin payload must be an object');
  }

  const requestedId = typeof input.id === 'string' && input.id ? input.id : '';
  let current: SqlRow | undefined;
  if (requestedId) {
    current = db.get(
      'SELECT * FROM map_pins WHERE id = ? AND campaign_id = ?',
      requestedId,
      campaignId,
    );
    if (current && optionalText(current, 'scene_id') !== sceneId) {
      throw new SceneActionError(
        409,
        'pin_exists',
        'That pin id already belongs to another scene',
      );
    }
    if (!current && db.get('SELECT id FROM map_pins WHERE id = ?', requestedId)) {
      throw new SceneActionError(409, 'pin_exists', 'That pin id is already in use');
    }
  }

  const values = coercePinInput(db, campaignId, input, current ?? null);
  if (current) {
    db.prepare(
      `UPDATE map_pins
          SET x = ?, y = ?, label = ?, description = ?, icon = ?, color = ?,
              link_type = ?, target_scene_id = ?, target_entity_id = ?,
              visibility_mode = ?, visible_on_display = ?
        WHERE id = ? AND campaign_id = ?`,
    ).run(
      values.x,
      values.y,
      values.label,
      values.description,
      values.icon,
      values.color,
      values.linkType,
      values.targetSceneId,
      values.targetEntityId,
      values.visibilityMode,
      boolToSql(values.visibleOnDisplay),
      values.id,
      campaignId,
    );
  } else {
    db.prepare(
      `INSERT INTO map_pins
         (id, campaign_id, scene_id, x, y, label, description, icon, color,
          link_type, target_scene_id, target_entity_id, visibility_mode,
          visible_on_display, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      values.id,
      campaignId,
      sceneId,
      values.x,
      values.y,
      values.label,
      values.description,
      values.icon,
      values.color,
      values.linkType,
      values.targetSceneId,
      values.targetEntityId,
      values.visibilityMode,
      boolToSql(values.visibleOnDisplay),
      new Date().toISOString(),
    );
  }

  const row = db.get(
    'SELECT * FROM map_pins WHERE id = ? AND campaign_id = ?',
    values.id,
    campaignId,
  )!;
  return mapPinRow(row);
}

export function deleteScenePin(
  db: Database,
  campaignId: string,
  sceneId: string,
  pinId: string,
): void {
  const row = db.get(
    'SELECT id FROM map_pins WHERE id = ? AND scene_id = ? AND campaign_id = ?',
    pinId,
    sceneId,
    campaignId,
  );
  if (!row) {
    throw new SceneActionError(404, 'pin_not_found', 'Pin not found in this scene');
  }
  db.transaction((trx) => {
    trx.prepare('DELETE FROM map_pins WHERE id = ?').run(pinId);
    trx
      .prepare(
        `DELETE FROM visibility_rules
          WHERE campaign_id = ? AND target_type = 'map_pin' AND target_id = ?`,
      )
      .run(campaignId, pinId);
  });
}

/* --------------------------------------------------------------------------
 * Fog (shared with the WS hub)
 * ------------------------------------------------------------------------ */

/** Appends one fog operation (a brush stroke / reveal shape) to a scene. */
export function applySceneFogOperation(
  db: Database,
  campaignId: string,
  sceneId: string,
  operation: unknown,
): void {
  const scene = requireScene(db, campaignId, sceneId);
  if (!isFogOperationLike(operation)) {
    throw new SceneActionError(
      400,
      'invalid_fog_operation',
      'operation must be a rect/circle/polygon/brush fog operation',
    );
  }
  const fog = sceneFogOf(scene);
  const operations: FogOperation[] = [...fog.operations, operation];
  db.prepare(
    'UPDATE scenes SET fog_json = ?, updated_at = ? WHERE id = ? AND campaign_id = ?',
  ).run(
    jsonToSql({ ...fog, operations }),
    new Date().toISOString(),
    sceneId,
    campaignId,
  );
}

/** Replaces a scene's fog state; absent fields keep their current values. */
export function setSceneFog(
  db: Database,
  campaignId: string,
  sceneId: string,
  value: unknown,
): void {
  const scene = requireScene(db, campaignId, sceneId);
  const fog = sanitizeFogState(value, sceneFogOf(scene));
  db.prepare(
    'UPDATE scenes SET fog_json = ?, updated_at = ? WHERE id = ? AND campaign_id = ?',
  ).run(jsonToSql(fog), new Date().toISOString(), sceneId, campaignId);
}

/* --------------------------------------------------------------------------
 * Activation (shared with the WS hub)
 * ------------------------------------------------------------------------ */

export interface ActivateSceneOptions {
  publishToPlayers?: boolean;
  publishToDisplay?: boolean;
}

/**
 * Sets the campaign's live scene. `publishToPlayers` promotes a `gm_only`
 * scene to `all_players`; `publishToDisplay` publishes it to the table.
 * Both default to `true`.
 */
export function activateSceneRow(
  db: Database,
  campaignId: string,
  sceneId: string,
  options: ActivateSceneOptions,
): void {
  const scene = requireScene(db, campaignId, sceneId);
  const publishToPlayers = options.publishToPlayers !== false;
  const publishToDisplay = options.publishToDisplay !== false;
  const now = new Date().toISOString();

  db.transaction(() => {
    const sets: string[] = [];
    const params: (string | number)[] = [];
    if (publishToPlayers && readVisibilityModeFromRow(scene) === 'gm_only') {
      sets.push('visibility_mode = ?');
      params.push('all_players');
    }
    if (publishToDisplay && !sqlToBool(scene.visible_on_display)) {
      sets.push('visible_on_display = ?');
      params.push(1);
    }
    if (sets.length > 0) {
      sets.push('updated_at = ?');
      params.push(now);
      db.prepare(
        `UPDATE scenes SET ${sets.join(', ')} WHERE id = ? AND campaign_id = ?`,
      ).run(...params, sceneId, campaignId);
    }
    db.prepare(
      'UPDATE campaigns SET active_scene_id = ?, updated_at = ? WHERE id = ?',
    ).run(sceneId, now, campaignId);
  });
}

/* --------------------------------------------------------------------------
 * Turn tracker coercion (used by the hub; the REST campaign PATCH owns its
 * own sanitizer)
 * ------------------------------------------------------------------------ */

export function coerceTurnEntry(value: unknown): TurnEntry | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || !value.id) return null;
  if (typeof value.label !== 'string') return null;
  if (!isFiniteNumber(value.initiative)) return null;
  if (typeof value.visibleToPlayers !== 'boolean') return null;
  if (typeof value.active !== 'boolean') return null;
  const entityId = readNullableId(value.entityId);
  const tokenId = readNullableId(value.tokenId);
  if (entityId === undefined || tokenId === undefined) return null;
  return {
    id: value.id,
    label: value.label.slice(0, 200),
    initiative: value.initiative,
    entityId,
    tokenId,
    visibleToPlayers: value.visibleToPlayers,
    active: value.active,
  };
}

export function coerceTurnTracker(
  value: unknown,
  current: TurnTrackerState,
): TurnTrackerState {
  if (!isRecord(value)) {
    throw new SceneActionError(400, 'invalid_turn_tracker', 'tracker must be an object');
  }
  const round = isFiniteNumber(value.round)
    ? Math.max(1, Math.floor(value.round))
    : current.round;
  const entries = Array.isArray(value.entries)
    ? value.entries
        .map(coerceTurnEntry)
        .filter((entry): entry is TurnEntry => entry !== null)
        .slice(0, 200)
    : current.entries;
  return {
    round,
    visibleToPlayers: readBool(value.visibleToPlayers, current.visibleToPlayers),
    visibleOnDisplay: readBool(value.visibleOnDisplay, current.visibleOnDisplay),
    entries,
  };
}

/* --------------------------------------------------------------------------
 * Scene create / update / delete (REST only — the WS protocol has no scene
 * CRUD messages)
 * ------------------------------------------------------------------------ */

function readSceneName(value: unknown, fallback: string): string {
  const name = typeof value === 'string' ? value.trim() : '';
  return (name || fallback).slice(0, 120);
}

function readMapType(value: unknown, fallback: MapType): MapType {
  if (value === undefined) return fallback;
  if (value === 'world' || value === 'battle' || value === 'theater') return value;
  throw new SceneActionError(400, 'invalid_scene', 'mapType must be world, battle or theater');
}

function readDimension(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (!isFiniteNumber(value) || value <= 0 || value > 100_000) {
    throw new SceneActionError(400, 'invalid_scene', 'Scene dimensions must be positive numbers');
  }
  return Math.round(value);
}

function nextSortOrder(db: Database, campaignId: string): number {
  const row = db.get(
    'SELECT COALESCE(MAX(sort_order), -1) AS next FROM scenes WHERE campaign_id = ?',
    campaignId,
  );
  return numCol(row, 'next') + 1;
}

function createScene(db: Database, campaignId: string, body: Record<string, unknown>): string {
  const name = readSceneName(body.name, 'New Scene');
  const parentSceneId = readNullableId(body.parentSceneId) ?? null;
  if (parentSceneId) assertRefExists(db, campaignId, 'scenes', parentSceneId, 'parentSceneId');
  const mapType = readMapType(body.mapType, 'battle');
  const width = readDimension(body.width, 1920);
  const height = readDimension(body.height, 1080);
  const backgroundColor = readShortString(body.backgroundColor, '#0d1117', 'backgroundColor');
  const backgroundAssetId = resolveRef(
    db,
    campaignId,
    'assets',
    body.backgroundAssetId,
    null,
    'backgroundAssetId',
  );
  const grid = sanitizeGridConfig(body.grid, DEFAULT_GRID_CONFIG);
  const fog = sanitizeFogState(body.fog, DEFAULT_FOG_STATE);
  const visibilityMode = readVisibilityModeInput(body.visibilityMode, 'gm_only');
  const visibleOnDisplay = body.visibleOnDisplay === true;
  const sortOrder = isFiniteNumber(body.sortOrder)
    ? body.sortOrder
    : nextSortOrder(db, campaignId);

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
  return sceneId;
}

function updateScene(
  db: Database,
  campaignId: string,
  sceneId: string,
  body: Record<string, unknown>,
): void {
  const scene = requireScene(db, campaignId, sceneId);
  const has = (key: string): boolean => Object.hasOwn(body, key);

  const parentSceneId = readNullableId(body.parentSceneId);
  if (parentSceneId !== undefined && parentSceneId !== null) {
    if (parentSceneId === sceneId) {
      throw new SceneActionError(400, 'invalid_scene', 'A scene cannot be its own parent');
    }
    assertRefExists(db, campaignId, 'scenes', parentSceneId, 'parentSceneId');
  }

  db.prepare(
    `UPDATE scenes
        SET parent_scene_id = ?, name = ?, map_type = ?, width = ?, height = ?,
            background_color = ?, background_asset_id = ?, grid_json = ?, fog_json = ?,
            visibility_mode = ?, visible_on_display = ?, sort_order = ?, updated_at = ?
      WHERE id = ? AND campaign_id = ?`,
  ).run(
    has('parentSceneId') ? parentSceneId ?? null : optionalText(scene, 'parent_scene_id'),
    has('name')
      ? readSceneName(body.name, text(scene, 'name'))
      : text(scene, 'name'),
    has('mapType')
      ? readMapType(body.mapType, readMapType(optionalText(scene, 'map_type'), 'battle'))
      : readMapType(optionalText(scene, 'map_type'), 'battle'),
    has('width')
      ? readDimension(body.width, numCol(scene, 'width'))
      : numCol(scene, 'width'),
    has('height')
      ? readDimension(body.height, numCol(scene, 'height'))
      : numCol(scene, 'height'),
    has('backgroundColor')
      ? readShortString(
          body.backgroundColor,
          optionalText(scene, 'background_color') ?? '#0d1117',
          'backgroundColor',
        )
      : optionalText(scene, 'background_color') ?? '#0d1117',
    has('backgroundAssetId')
      ? resolveRef(db, campaignId, 'assets', body.backgroundAssetId, null, 'backgroundAssetId')
      : optionalText(scene, 'background_asset_id'),
    has('grid')
      ? jsonToSql(sanitizeGridConfig(body.grid, sanitizeGridConfig(scene.grid_json, DEFAULT_GRID_CONFIG)))
      : scene.grid_json,
    has('fog')
      ? jsonToSql(sanitizeFogState(body.fog, sceneFogOf(scene)))
      : scene.fog_json,
    has('visibilityMode')
      ? readVisibilityModeInput(body.visibilityMode, readVisibilityModeFromRow(scene))
      : readVisibilityModeFromRow(scene),
    has('visibleOnDisplay')
      ? boolToSql(body.visibleOnDisplay === true)
      : sqlToBool(scene.visible_on_display)
        ? 1
        : 0,
    has('sortOrder') && isFiniteNumber(body.sortOrder)
      ? body.sortOrder
      : numCol(scene, 'sort_order'),
    new Date().toISOString(),
    sceneId,
    campaignId,
  );
}

function deleteScene(db: Database, campaignId: string, sceneId: string): void {
  if (!loadSceneRow(db, campaignId, sceneId)) {
    throw new SceneActionError(404, 'scene_not_found', 'Scene not found in this campaign');
  }
  db.transaction((trx) => {
    // Orphaned `visibility_rules` rows have no FK — clean them before the
    // cascade wipes the child rows the sub-selects depend on.
    trx
      .prepare(
        `DELETE FROM visibility_rules
          WHERE campaign_id = ? AND target_type = 'scene' AND target_id = ?`,
      )
      .run(campaignId, sceneId);
    for (const [targetType, table] of [
      ['token', 'tokens'],
      ['drawing', 'drawings'],
      ['map_pin', 'map_pins'],
    ] as const) {
      trx
        .prepare(
          `DELETE FROM visibility_rules
            WHERE campaign_id = ? AND target_type = ? AND target_id IN
              (SELECT id FROM ${table} WHERE scene_id = ?)`,
        )
        .run(campaignId, targetType, sceneId);
    }
    trx
      .prepare(
        'UPDATE campaigns SET active_scene_id = NULL, updated_at = ? WHERE id = ? AND active_scene_id = ?',
      )
      .run(new Date().toISOString(), campaignId, sceneId);
    trx.prepare('DELETE FROM scenes WHERE id = ? AND campaign_id = ?').run(sceneId, campaignId);
  });
}

/* --------------------------------------------------------------------------
 * REST routes
 * ------------------------------------------------------------------------ */

export const sceneRoutes: FastifyPluginAsync<SceneRouteOptions> = async (
  app,
  { db, config, hub },
) => {
  const secret = config.sessionSecret;

  const broadcastSnapshot = (campaignId: string): void => {
    try {
      hub?.broadcastCampaignSnapshot(campaignId);
    } catch {
      /* broadcasting must never break the REST response */
    }
  };
  const broadcastScene = (campaignId: string, sceneId: string): void => {
    try {
      hub?.broadcastSceneUpdated(campaignId, sceneId);
    } catch {
      /* ignore */
    }
  };

  const gmViewer = (req: FastifyRequest): ViewerContext => ({
    kind: 'gm',
    userId: (req as AuthedRequest).authUser.id,
  });

  /* -- Scene lists & details ------------------------------------------- */

  app.get(
    '/api/campaigns/:id/scenes',
    { preHandler: requireCampaignMember(db, secret) },
    async (req) => {
      const campaignId = campaignIdOf(req);
      return { scenes: listSceneSummariesForViewer(db, campaignId, viewerFromRequest(req)) };
    },
  );

  app.get(
    '/api/campaigns/:id/scenes/:sceneId',
    { preHandler: requireCampaignMember(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const sceneId = paramOf(req, 'sceneId');
      if (!loadSceneRow(db, campaignId, sceneId)) {
        return fail(reply, 404, 'scene_not_found', 'Scene not found');
      }
      const scene = projectSceneDetail(db, campaignId, sceneId, viewerFromRequest(req));
      if (!scene) {
        return fail(reply, 403, 'scene_hidden', 'This scene is not visible to you');
      }
      return { scene };
    },
  );

  /* -- Scene lifecycle -------------------------------------------------- */

  app.post(
    '/api/campaigns/:id/scenes',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      try {
        const sceneId = createScene(db, campaignId, readBody(req.body));
        const scene = projectSceneDetail(db, campaignId, sceneId, gmViewer(req));
        broadcastSnapshot(campaignId);
        return reply.code(201).send({ scene });
      } catch (error) {
        return sendActionError(reply, error);
      }
    },
  );

  app.patch(
    '/api/campaigns/:id/scenes/:sceneId',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const sceneId = paramOf(req, 'sceneId');
      try {
        updateScene(db, campaignId, sceneId, readBody(req.body));
        const scene = projectSceneDetail(db, campaignId, sceneId, gmViewer(req))!;
        broadcastScene(campaignId, sceneId);
        broadcastSnapshot(campaignId);
        return { scene };
      } catch (error) {
        return sendActionError(reply, error);
      }
    },
  );

  app.post(
    '/api/campaigns/:id/scenes/:sceneId/activate',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const sceneId = paramOf(req, 'sceneId');
      const body = readBody(req.body);
      try {
        activateSceneRow(db, campaignId, sceneId, {
          publishToPlayers: body.publishToPlayers !== false,
          publishToDisplay: body.publishToDisplay !== false,
        });
        const scene = projectSceneDetail(db, campaignId, sceneId, gmViewer(req));
        broadcastSnapshot(campaignId);
        return { scene, activeSceneId: sceneId };
      } catch (error) {
        return sendActionError(reply, error);
      }
    },
  );

  app.delete(
    '/api/campaigns/:id/scenes/:sceneId',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const sceneId = paramOf(req, 'sceneId');
      try {
        deleteScene(db, campaignId, sceneId);
        broadcastSnapshot(campaignId);
        return { ok: true, id: sceneId };
      } catch (error) {
        return sendActionError(reply, error);
      }
    },
  );

  /* -- Tokens ------------------------------------------------------------ */

  const upsertTokenHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    const campaignId = campaignIdOf(req);
    const sceneId = paramOf(req, 'sceneId');
    const caller: SceneCaller = {
      userId: (req as AuthedRequest).authUser.id,
      isGm: req.campaignMemberRole === 'gm',
    };
    try {
      const { token, created } = upsertSceneToken(
        db,
        campaignId,
        sceneId,
        caller,
        req.body,
      );
      broadcastScene(campaignId, sceneId);
      if (created) reply.code(201);
      return { token };
    } catch (error) {
      return sendActionError(reply, error);
    }
  };

  app.route({
    method: ['POST', 'PUT'],
    url: '/api/campaigns/:id/scenes/:sceneId/tokens',
    preHandler: requireCampaignMember(db, secret),
    handler: upsertTokenHandler,
  });

  app.delete(
    '/api/campaigns/:id/scenes/:sceneId/tokens/:tokenId',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const sceneId = paramOf(req, 'sceneId');
      const tokenId = paramOf(req, 'tokenId');
      try {
        deleteSceneToken(db, campaignId, sceneId, tokenId);
        broadcastScene(campaignId, sceneId);
        return { ok: true, id: tokenId };
      } catch (error) {
        return sendActionError(reply, error);
      }
    },
  );

  /* -- Drawings ----------------------------------------------------------- */

  app.post(
    '/api/campaigns/:id/scenes/:sceneId/drawings',
    { preHandler: requireCampaignMember(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const sceneId = paramOf(req, 'sceneId');
      const caller: SceneCaller = {
        userId: (req as AuthedRequest).authUser.id,
        isGm: req.campaignMemberRole === 'gm',
      };
      try {
        const drawing = addSceneDrawing(db, campaignId, sceneId, caller, req.body);
        broadcastScene(campaignId, sceneId);
        return reply.code(201).send({ drawing });
      } catch (error) {
        return sendActionError(reply, error);
      }
    },
  );

  app.delete(
    '/api/campaigns/:id/scenes/:sceneId/drawings/:drawingId',
    { preHandler: requireCampaignMember(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const sceneId = paramOf(req, 'sceneId');
      const drawingId = paramOf(req, 'drawingId');
      const caller: SceneCaller = {
        userId: (req as AuthedRequest).authUser.id,
        isGm: req.campaignMemberRole === 'gm',
      };
      try {
        deleteSceneDrawing(db, campaignId, sceneId, drawingId, caller);
        broadcastScene(campaignId, sceneId);
        return { ok: true, id: drawingId };
      } catch (error) {
        return sendActionError(reply, error);
      }
    },
  );

  /* -- Map pins ----------------------------------------------------------- */

  const upsertPinHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    const campaignId = campaignIdOf(req);
    const sceneId = paramOf(req, 'sceneId');
    try {
      const pin = upsertScenePin(db, campaignId, sceneId, req.body);
      broadcastScene(campaignId, sceneId);
      return reply.code(201).send({ pin });
    } catch (error) {
      return sendActionError(reply, error);
    }
  };

  app.route({
    method: ['POST', 'PUT'],
    url: '/api/campaigns/:id/scenes/:sceneId/pins',
    preHandler: requireCampaignGm(db, secret),
    handler: upsertPinHandler,
  });

  app.delete(
    '/api/campaigns/:id/scenes/:sceneId/pins/:pinId',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const sceneId = paramOf(req, 'sceneId');
      const pinId = paramOf(req, 'pinId');
      try {
        deleteScenePin(db, campaignId, sceneId, pinId);
        broadcastScene(campaignId, sceneId);
        return { ok: true, id: pinId };
      } catch (error) {
        return sendActionError(reply, error);
      }
    },
  );

  /* -- Fog ---------------------------------------------------------------- */

  app.put(
    '/api/campaigns/:id/scenes/:sceneId/fog',
    { preHandler: requireCampaignGm(db, secret) },
    async (req, reply) => {
      const campaignId = campaignIdOf(req);
      const sceneId = paramOf(req, 'sceneId');
      const body = readBody(req.body);
      try {
        // Accepts either `{ fog: FogState }` or the FogState directly.
        const fog = body.fog !== undefined ? body.fog : body;
        setSceneFog(db, campaignId, sceneId, fog);
        const scene = projectSceneDetail(db, campaignId, sceneId, gmViewer(req))!;
        broadcastScene(campaignId, sceneId);
        broadcastSnapshot(campaignId);
        return { scene };
      } catch (error) {
        return sendActionError(reply, error);
      }
    },
  );

  /* -- Table display bootstrap (public, token-authenticated) ------------- */

  app.get('/api/display/:campaignId', async (req, reply) => {
    const campaignId = paramOf(req, 'campaignId');
    const query = (req.query ?? {}) as Record<string, unknown>;
    const rawHeader = req.headers[DISPLAY_TOKEN_HEADER];
    const headerToken = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const token =
      (typeof query.displayToken === 'string' && query.displayToken) ||
      (typeof query.token === 'string' && query.token) ||
      (typeof headerToken === 'string' ? headerToken : '') ||
      '';

    if (!db.get('SELECT id FROM campaigns WHERE id = ?', campaignId)) {
      return fail(reply, 404, 'campaign_not_found', 'Campaign not found');
    }
    if (!token) {
      return fail(reply, 401, 'display_token_required', 'A display token is required');
    }
    if (!matchesDisplayToken(db, campaignId, token)) {
      return fail(reply, 403, 'invalid_display_token', 'Invalid display token');
    }

    const state: ProjectedCampaignState | null = projectCampaignState(db, campaignId, {
      kind: 'display',
      campaignId,
    });
    if (!state) {
      return fail(reply, 404, 'campaign_not_found', 'Campaign not found');
    }
    return reply.send(state);
  });
};
