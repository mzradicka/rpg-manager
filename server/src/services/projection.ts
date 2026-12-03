/**
 * Server-side state projection (spec Section 4, "Server-Side Visibility
 * Projection Rules").
 *
 * Every byte a Player or Table Display client receives is funnelled through
 * this module: REST handlers and the WebSocket hub serialise only what
 * `projectSceneDetail` / `projectCampaignState` hand back, so hidden scenes
 * (`gm_only`), private `gm_notes`, `invite_code` / `display_token` and
 * tokens / pins parked inside active fog-of-war coordinates are stripped
 * before anything leaves the process.
 *
 * `visibility_rules` are queried inline on purpose — this module must not
 * depend on a permissions service owned by a parallel task.
 */

import { randomUUID } from 'node:crypto';
import { canViewerSeeItem, isPointFogged } from '@rpg-manager/shared';
import type {
  CampaignMemberDTO,
  CampaignSettings,
  CampaignSummaryDTO,
  DrawingData,
  DrawingDTO,
  DrawingKind,
  EntityCategory,
  EntityDTO,
  EntityTemplateDTO,
  FogOperation,
  FogState,
  GridConfig,
  MapPinDTO,
  MapType,
  PinLinkType,
  ProjectedCampaignState,
  SceneDetailDTO,
  SceneSummaryDTO,
  TemplateSection,
  TokenDTO,
  TurnEntry,
  TurnTrackerState,
  VisibilityMode,
  VisibilityTargetType,
} from '@rpg-manager/shared';
import type { ViewerContext } from '@rpg-manager/shared';
import {
  DEFAULT_CAMPAIGN_SETTINGS,
  DEFAULT_FOG_STATE,
  DEFAULT_GRID_CONFIG,
  DEFAULT_TURN_TRACKER,
} from '../db/schema.js';
import {
  number as sqlNumber,
  optionalNumber,
  optionalText,
  parseJson,
  sqlToBool,
  text,
  type Database,
  type SqlRow,
} from '../db/sqlite.js';

/* --------------------------------------------------------------------------
 * Enum guards (schema CHECK columns are trusted, JSON payloads are not)
 * ------------------------------------------------------------------------ */

const VISIBILITY_MODES: ReadonlySet<string> = new Set([
  'gm_only',
  'all_players',
  'custom',
]);
const MAP_TYPES: ReadonlySet<string> = new Set(['world', 'battle', 'theater']);
const GRID_TYPES: ReadonlySet<string> = new Set([
  'none',
  'square',
  'hex_pointy',
  'hex_flat',
]);
const ENTITY_CATEGORIES: ReadonlySet<string> = new Set([
  'character',
  'npc',
  'item',
  'location',
  'faction',
  'custom',
]);
const DRAWING_KINDS: ReadonlySet<string> = new Set([
  'freehand',
  'rect',
  'circle',
  'arrow',
  'text',
]);
const PIN_LINK_TYPES: ReadonlySet<string> = new Set(['none', 'scene', 'entity']);

export function isVisibilityMode(value: unknown): value is VisibilityMode {
  return typeof value === 'string' && VISIBILITY_MODES.has(value);
}

export function isMapType(value: unknown): value is MapType {
  return typeof value === 'string' && MAP_TYPES.has(value);
}

export function isDrawingKind(value: unknown): value is DrawingKind {
  return typeof value === 'string' && DRAWING_KINDS.has(value);
}

export function isPinLinkType(value: unknown): value is PinLinkType {
  return typeof value === 'string' && PIN_LINK_TYPES.has(value);
}

export function coerceVisibilityMode(
  value: string | null | undefined,
): VisibilityMode {
  return isVisibilityMode(value) ? value : 'gm_only';
}

export function coerceMapType(value: string | null | undefined): MapType {
  return isMapType(value) ? value : 'battle';
}

function coerceEntityCategory(
  value: string | null | undefined,
): EntityCategory {
  return typeof value === 'string' && ENTITY_CATEGORIES.has(value)
    ? (value as EntityCategory)
    : 'custom';
}

/* --------------------------------------------------------------------------
 * Small value helpers
 * ------------------------------------------------------------------------ */

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function finiteOr(value: unknown, fallback: number): number {
  return finite(value) ?? fallback;
}

function isFiniteNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))
  );
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/* --------------------------------------------------------------------------
 * JSON column normalizers (defensive against corrupt blobs / payloads)
 * ------------------------------------------------------------------------ */

export function isValidFogOperation(value: unknown): value is FogOperation {
  const op = asObject(value);
  if (op.mode !== 'reveal' && op.mode !== 'hide') return false;
  switch (op.shape) {
    case 'rect':
      return (
        finite(op.x) !== null &&
        finite(op.y) !== null &&
        finite(op.width) !== null &&
        finite(op.height) !== null
      );
    case 'circle':
      return (
        finite(op.cx) !== null &&
        finite(op.cy) !== null &&
        finite(op.r) !== null
      );
    case 'polygon':
      return isFiniteNumberArray(op.points) && op.points.length >= 6;
    case 'brush':
      return (
        isFiniteNumberArray(op.points) &&
        finite(op.points[0]) !== null &&
        finite(op.radius) !== null
      );
    default:
      return false;
  }
}

/**
 * Parses a `fog_json` column or client payload. Invalid operations are
 * dropped (never thrown) and missing ids are generated so clients can key
 * undo/redo stacks on them.
 */
export function normalizeFogState(value: unknown): FogState {
  const raw = asObject(value);
  const operations: FogOperation[] = [];
  if (Array.isArray(raw.operations)) {
    for (const candidate of raw.operations) {
      if (!isValidFogOperation(candidate)) continue;
      const operation = { ...(candidate as FogOperation) };
      if (typeof operation.id !== 'string' || operation.id === '') {
        operation.id = randomUUID();
      }
      operations.push(operation);
    }
  }
  return {
    enabled: raw.enabled === true,
    defaultHidden: raw.defaultHidden === true,
    operations,
  };
}

export function normalizeGridConfig(value: unknown): GridConfig {
  const raw = asObject(value);
  const fallback = DEFAULT_GRID_CONFIG;
  return {
    type:
      typeof raw.type === 'string' && GRID_TYPES.has(raw.type)
        ? (raw.type as GridConfig['type'])
        : fallback.type,
    cellSize: finiteOr(raw.cellSize, fallback.cellSize),
    offsetX: finiteOr(raw.offsetX, fallback.offsetX),
    offsetY: finiteOr(raw.offsetY, fallback.offsetY),
    color:
      typeof raw.color === 'string' && raw.color
        ? raw.color.slice(0, 32)
        : fallback.color,
    opacity: Math.min(1, Math.max(0, finiteOr(raw.opacity, fallback.opacity))),
    snap: raw.snap === undefined ? fallback.snap : raw.snap === true,
    showCoordinates:
      raw.showCoordinates === undefined
        ? fallback.showCoordinates
        : raw.showCoordinates === true,
  };
}

export function normalizeCampaignSettings(value: unknown): CampaignSettings {
  const raw = asObject(value);
  return {
    allowPlayerMapBrowse: raw.allowPlayerMapBrowse === true,
    allowPlayerDrawing: raw.allowPlayerDrawing === true,
  };
}

function coerceTurnEntry(value: unknown): TurnEntry | null {
  const raw = asObject(value);
  if (typeof raw.id !== 'string' || raw.id === '') return null;
  return {
    id: raw.id,
    label: typeof raw.label === 'string' ? raw.label.slice(0, 120) : '',
    initiative: finiteOr(raw.initiative, 0),
    entityId: typeof raw.entityId === 'string' && raw.entityId ? raw.entityId : null,
    tokenId: typeof raw.tokenId === 'string' && raw.tokenId ? raw.tokenId : null,
    visibleToPlayers: raw.visibleToPlayers === true,
    active: raw.active === true,
  };
}

/** Sanitises a `turn_tracker_json` column or a `turn_tracker:update` payload. */
export function normalizeTurnTracker(value: unknown): TurnTrackerState {
  const raw = asObject(value);
  const round = finite(raw.round);
  const entries: TurnEntry[] = [];
  if (Array.isArray(raw.entries)) {
    for (const candidate of raw.entries) {
      const entry = coerceTurnEntry(candidate);
      if (entry) entries.push(entry);
    }
  }
  return {
    round: round !== null ? Math.max(1, Math.floor(round)) : 1,
    visibleToPlayers:
      raw.visibleToPlayers === undefined ? true : raw.visibleToPlayers === true,
    visibleOnDisplay:
      raw.visibleOnDisplay === undefined ? true : raw.visibleOnDisplay === true,
    entries,
  };
}

/**
 * Validates/whitelists a `DrawingData` payload. Returns `null` when the
 * mandatory `stroke` is missing — callers translate that into a 4xx/error.
 */
export function normalizeDrawingData(value: unknown): DrawingData | null {
  const raw = asObject(value);
  const stroke = typeof raw.stroke === 'string' ? raw.stroke.slice(0, 32) : '';
  if (!stroke) return null;

  const data: DrawingData = {
    stroke,
    strokeWidth: Math.max(
      0,
      typeof raw.strokeWidth === 'number' && Number.isFinite(raw.strokeWidth)
        ? raw.strokeWidth
        : 2,
    ),
  };
  if (isFiniteNumberArray(raw.points) && raw.points.length >= 2) {
    data.points = raw.points;
  }
  for (const key of [
    'x',
    'y',
    'width',
    'height',
    'radius',
    'fontSize',
  ] as const) {
    const numeric = finite(raw[key]);
    if (numeric !== null) data[key] = numeric;
  }
  if (typeof raw.text === 'string') data.text = raw.text.slice(0, 500);
  if (typeof raw.fill === 'string') data.fill = raw.fill.slice(0, 32);
  const opacity = finite(raw.opacity);
  if (opacity !== null) data.opacity = Math.min(1, Math.max(0, opacity));
  return data;
}

/* --------------------------------------------------------------------------
 * Row -> DTO mappers
 * ------------------------------------------------------------------------ */

export function toSceneSummaryDto(row: SqlRow): SceneSummaryDTO {
  return {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    parentSceneId: optionalText(row, 'parent_scene_id'),
    name: text(row, 'name'),
    mapType: coerceMapType(optionalText(row, 'map_type')),
    width: sqlNumber(row, 'width'),
    height: sqlNumber(row, 'height'),
    backgroundColor: text(row, 'background_color'),
    backgroundAssetId: optionalText(row, 'background_asset_id'),
    visibilityMode: coerceVisibilityMode(optionalText(row, 'visibility_mode')),
    visibleOnDisplay: sqlToBool(row.visible_on_display),
    sortOrder: sqlNumber(row, 'sort_order'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

export function toTokenDto(row: SqlRow): TokenDTO {
  return {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    sceneId: text(row, 'scene_id'),
    entityId: optionalText(row, 'entity_id'),
    ownerUserId: optionalText(row, 'owner_user_id'),
    name: text(row, 'name'),
    imageAssetId: optionalText(row, 'image_asset_id'),
    x: sqlNumber(row, 'x'),
    y: sqlNumber(row, 'y'),
    sizeCells: sqlNumber(row, 'size_cells'),
    rotation: sqlNumber(row, 'rotation'),
    color: text(row, 'color'),
    showLabel: sqlToBool(row.show_label),
    locked: sqlToBool(row.locked),
    visibilityMode: coerceVisibilityMode(optionalText(row, 'visibility_mode')),
    visibleOnDisplay: sqlToBool(row.visible_on_display),
    meta: parseJson<Record<string, unknown>>(row.meta_json, {}),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

export function toDrawingDto(row: SqlRow): DrawingDTO {
  return {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    sceneId: text(row, 'scene_id'),
    createdByUserId: optionalText(row, 'created_by_user_id'),
    kind: (typeof row.kind === 'string' && DRAWING_KINDS.has(String(row.kind))
      ? row.kind
      : 'freehand') as DrawingKind,
    data: parseJson<DrawingData>(row.data_json, { stroke: '#f59e0b', strokeWidth: 2 }),
    visibilityMode: coerceVisibilityMode(optionalText(row, 'visibility_mode')),
    visibleOnDisplay: sqlToBool(row.visible_on_display),
    createdAt: text(row, 'created_at'),
  };
}

export function toPinDto(row: SqlRow): MapPinDTO {
  return {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    sceneId: text(row, 'scene_id'),
    x: sqlNumber(row, 'x'),
    y: sqlNumber(row, 'y'),
    label: text(row, 'label'),
    description: optionalText(row, 'description') ?? '',
    icon: optionalText(row, 'icon') ?? 'pin',
    color: optionalText(row, 'color') ?? '#f59e0b',
    linkType:
      typeof row.link_type === 'string' && PIN_LINK_TYPES.has(String(row.link_type))
        ? (row.link_type as PinLinkType)
        : 'none',
    targetSceneId: optionalText(row, 'target_scene_id'),
    targetEntityId: optionalText(row, 'target_entity_id'),
    visibilityMode: coerceVisibilityMode(optionalText(row, 'visibility_mode')),
    visibleOnDisplay: sqlToBool(row.visible_on_display),
    createdAt: text(row, 'created_at'),
  };
}

export function toEntityDto(
  row: SqlRow,
  options: { includeGmNotes: boolean },
): EntityDTO {
  const dto: EntityDTO = {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    templateId: optionalText(row, 'template_id'),
    ownerUserId: optionalText(row, 'owner_user_id'),
    name: text(row, 'name'),
    category: coerceEntityCategory(optionalText(row, 'category')),
    portraitAssetId: optionalText(row, 'portrait_asset_id'),
    data: parseJson<Record<string, unknown>>(row.data_json, {}),
    tags: parseJson<string[]>(row.tags_json, []).filter(
      (tag) => typeof tag === 'string',
    ),
    visibilityMode: coerceVisibilityMode(optionalText(row, 'visibility_mode')),
    visibleOnDisplay: sqlToBool(row.visible_on_display),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
  // Hard invariant 3: `gm_notes` never leave the process for non-GM viewers.
  if (options.includeGmNotes) {
    dto.gmNotes = optionalText(row, 'gm_notes') ?? '';
  }
  return dto;
}

export function toTemplateDto(row: SqlRow): EntityTemplateDTO {
  const schema = parseJson<unknown>(row.schema_json, []);
  return {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    name: text(row, 'name'),
    category: coerceEntityCategory(optionalText(row, 'category')),
    description: optionalText(row, 'description') ?? '',
    schema: Array.isArray(schema)
      ? (schema.filter(
          (section) => section && typeof section === 'object' && !Array.isArray(section),
        ) as TemplateSection[])
      : [],
    isPreset: sqlToBool(row.is_preset),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

export function toCampaignDto(
  row: SqlRow,
  options: { includeSecrets: boolean },
): CampaignSummaryDTO {
  const dto: CampaignSummaryDTO = {
    id: text(row, 'id'),
    name: text(row, 'name'),
    description: optionalText(row, 'description') ?? '',
    ownerGmId: text(row, 'owner_gm_id'),
    activeSceneId: optionalText(row, 'active_scene_id'),
    settings: normalizeCampaignSettings(
      parseJson<unknown>(row.settings_json, DEFAULT_CAMPAIGN_SETTINGS),
    ),
    turnTracker: normalizeTurnTracker(
      parseJson<unknown>(row.turn_tracker_json, DEFAULT_TURN_TRACKER),
    ),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
  if (options.includeSecrets) {
    dto.inviteCode = text(row, 'invite_code');
    dto.displayToken = text(row, 'display_token');
  }
  return dto;
}

/* --------------------------------------------------------------------------
 * Visibility rules (queried inline — no permissions-service import)
 * ------------------------------------------------------------------------ */

export interface PlayerVisibilityRules {
  canView(targetType: VisibilityTargetType, targetId: string): boolean;
  canEdit(targetType: VisibilityTargetType, targetId: string): boolean;
}

const NO_RULES: PlayerVisibilityRules = {
  canView: () => false,
  canEdit: () => false,
};

/** Loads every visibility rule a player holds inside one campaign. */
export function loadPlayerVisibilityRules(
  db: Database,
  campaignId: string,
  userId: string,
): PlayerVisibilityRules {
  const rows = db.all(
    `SELECT target_type, target_id, can_view, can_edit
       FROM visibility_rules
      WHERE campaign_id = ? AND user_id = ?`,
    campaignId,
    userId,
  );
  const canView = new Map<string, boolean>();
  const canEdit = new Map<string, boolean>();
  for (const row of rows) {
    const key = `${text(row, 'target_type')}:${text(row, 'target_id')}`;
    canView.set(key, sqlToBool(row.can_view));
    canEdit.set(key, sqlToBool(row.can_edit));
  }
  return {
    canView: (targetType, targetId) =>
      canView.get(`${targetType}:${targetId}`) === true,
    canEdit: (targetType, targetId) =>
      canEdit.get(`${targetType}:${targetId}`) === true,
  };
}

function rulesForViewer(
  db: Database,
  campaignId: string,
  viewer: ViewerContext,
): PlayerVisibilityRules {
  // GM and display viewers ignore custom rules entirely.
  if (viewer.kind !== 'player') return NO_RULES;
  return loadPlayerVisibilityRules(db, campaignId, viewer.userId);
}

/* --------------------------------------------------------------------------
 * Turn tracker projection
 * ------------------------------------------------------------------------ */

/**
 * Non-GM viewers only see the tracker when its visibility flag allows it,
 * and only entries marked `visibleToPlayers`.
 */
export function projectTurnTrackerForViewer(
  tracker: TurnTrackerState,
  viewer: ViewerContext,
): TurnTrackerState {
  if (viewer.kind === 'gm') return tracker;
  const allowed =
    viewer.kind === 'player'
      ? tracker.visibleToPlayers === true
      : tracker.visibleOnDisplay === true;
  if (!allowed) return { ...tracker, entries: [] };
  return {
    ...tracker,
    entries: tracker.entries.filter(
      (entry) => entry.visibleToPlayers === true,
    ),
  };
}

/* --------------------------------------------------------------------------
 * Scene projection
 * ------------------------------------------------------------------------ */

/**
 * Projects one scene for a viewer, or `null` when the scene does not exist
 * or is hidden from them:
 *
 * - GM: sees everything.
 * - Player: `canViewerSeeItem` over the scene row (`all_players`, `custom`
 *   with a `canView` rule).
 * - Display: ONLY the campaign's active scene, and only when
 *   `visible_on_display === 1` OR `visibility_mode === 'all_players'`.
 *
 * For player/display viewers with fog enabled, tokens and pins whose
 * coordinates satisfy `isPointFogged` are omitted entirely.
 */
export function projectSceneDetail(
  db: Database,
  campaignId: string,
  sceneId: string,
  viewer: ViewerContext,
): SceneDetailDTO | null {
  const sceneRow = db.get(
    'SELECT * FROM scenes WHERE id = ? AND campaign_id = ?',
    sceneId,
    campaignId,
  );
  if (!sceneRow) return null;

  const scene = toSceneSummaryDto(sceneRow);
  const rules = rulesForViewer(db, campaignId, viewer);

  if (viewer.kind === 'player') {
    const visible = canViewerSeeItem(viewer, scene, {
      canView: rules.canView('scene', scene.id),
    });
    if (!visible) return null;
  } else if (viewer.kind === 'display') {
    const campaignRow = db.get(
      'SELECT active_scene_id FROM campaigns WHERE id = ?',
      campaignId,
    );
    const activeSceneId = campaignRow
      ? optionalText(campaignRow, 'active_scene_id')
      : null;
    if (activeSceneId !== scene.id) return null;
    if (!scene.visibleOnDisplay && scene.visibilityMode !== 'all_players') {
      return null;
    }
  }

  const grid = normalizeGridConfig(
    parseJson<unknown>(sceneRow.grid_json, DEFAULT_GRID_CONFIG),
  );
  const fog = normalizeFogState(
    parseJson<unknown>(sceneRow.fog_json, DEFAULT_FOG_STATE),
  );
  // Hard invariant 3: fog only conceals tokens/pins from non-GM viewers.
  const applyFog = viewer.kind !== 'gm' && fog.enabled;

  const tokens: TokenDTO[] = db
    .all(
      'SELECT * FROM tokens WHERE scene_id = ? ORDER BY created_at ASC, rowid ASC',
      sceneId,
    )
    .map(toTokenDto)
    .filter((token) => {
      const visible = canViewerSeeItem(viewer, token, {
        canView: rules.canView('token', token.id),
      });
      if (!visible) return false;
      return !(applyFog && isPointFogged(token.x, token.y, fog));
    });

  const drawings: DrawingDTO[] = db
    .all(
      'SELECT * FROM drawings WHERE scene_id = ? ORDER BY created_at ASC, rowid ASC',
      sceneId,
    )
    .map(toDrawingDto)
    .filter((drawing) =>
      canViewerSeeItem(viewer, drawing, {
        canView: rules.canView('drawing', drawing.id),
      }),
    );

  const pins: MapPinDTO[] = db
    .all(
      'SELECT * FROM map_pins WHERE scene_id = ? ORDER BY created_at ASC, rowid ASC',
      sceneId,
    )
    .map(toPinDto)
    .filter((pin) => {
      const visible = canViewerSeeItem(viewer, pin, {
        canView: rules.canView('map_pin', pin.id),
      });
      if (!visible) return false;
      return !(applyFog && isPointFogged(pin.x, pin.y, fog));
    });

  return { ...scene, grid, fog, tokens, drawings, pins };
}

/* --------------------------------------------------------------------------
 * Campaign state projection
 * ------------------------------------------------------------------------ */

function listMembers(db: Database, campaignId: string): CampaignMemberDTO[] {
  return db
    .all(
      `SELECT cm.user_id, cm.role, cm.joined_at, u.username
         FROM campaign_members cm
         JOIN users u ON u.id = cm.user_id
        WHERE cm.campaign_id = ?
        ORDER BY (cm.role = 'gm') DESC, cm.joined_at ASC, u.username ASC`,
      campaignId,
    )
    .map((row) => ({
      userId: text(row, 'user_id'),
      username: text(row, 'username'),
      role: optionalText(row, 'role') === 'gm' ? 'gm' : 'player',
      joinedAt: text(row, 'joined_at'),
    }));
}

/**
 * Projects the full campaign state for a viewer:
 *
 * - `inviteCode` / `displayToken` are only included for GM viewers.
 * - The scene list: GM sees all; players see scenes passing
 *   `canViewerSeeItem`; displays see only the active scene (when live and
 *   display-visible).
 * - `activeScene`: GM gets their staged `watchedSceneId ?? activeSceneId`;
 *   players/displays always get `campaign.activeSceneId` (never the GM's
 *   staged scene).
 * - Entities are permission-filtered and `gmNotes`-stripped for non-GMs;
 *   turn tracker entries follow `projectTurnTrackerForViewer`.
 * - `members` is only included for GM viewers.
 */
export function projectCampaignState(
  db: Database,
  campaignId: string,
  viewer: ViewerContext,
  watchedSceneId?: string | null,
): ProjectedCampaignState | null {
  const campaignRow = db.get('SELECT * FROM campaigns WHERE id = ?', campaignId);
  if (!campaignRow) return null;

  const rules = rulesForViewer(db, campaignId, viewer);
  const campaign = toCampaignDto(campaignRow, {
    includeSecrets: viewer.kind === 'gm',
  });
  campaign.turnTracker = projectTurnTrackerForViewer(
    campaign.turnTracker,
    viewer,
  );

  const activeSceneId = campaign.activeSceneId;
  const allScenes = db
    .all(
      'SELECT * FROM scenes WHERE campaign_id = ? ORDER BY sort_order ASC, created_at ASC, rowid ASC',
      campaignId,
    )
    .map(toSceneSummaryDto);

  let scenes: SceneSummaryDTO[];
  if (viewer.kind === 'gm') {
    scenes = allScenes;
  } else if (viewer.kind === 'player') {
    scenes = allScenes.filter((scene) =>
      canViewerSeeItem(viewer, scene, {
        canView: rules.canView('scene', scene.id),
      }),
    );
  } else {
    const active = allScenes.find((scene) => scene.id === activeSceneId);
    scenes =
      active && (active.visibleOnDisplay || active.visibilityMode === 'all_players')
        ? [active]
        : [];
  }

  const resolvedWatchedSceneId =
    viewer.kind === 'gm' ? (watchedSceneId ?? null) : null;
  const activeSceneTarget =
    viewer.kind === 'gm' ? (watchedSceneId ?? activeSceneId) : activeSceneId;
  const activeScene = activeSceneTarget
    ? projectSceneDetail(db, campaignId, activeSceneTarget, viewer)
    : null;

  const entities = db
    .all(
      'SELECT * FROM entities WHERE campaign_id = ? ORDER BY created_at ASC, rowid ASC',
      campaignId,
    )
    .map((row) => toEntityDto(row, { includeGmNotes: viewer.kind === 'gm' }))
    .filter((entity) =>
      canViewerSeeItem(viewer, entity, {
        canView: rules.canView('entity', entity.id),
      }),
    );

  const templates = db
    .all(
      'SELECT * FROM entity_templates WHERE campaign_id = ? ORDER BY created_at ASC, rowid ASC',
      campaignId,
    )
    .map(toTemplateDto);

  const state: ProjectedCampaignState = {
    campaign,
    activeSceneId,
    watchedSceneId: resolvedWatchedSceneId,
    scenes,
    activeScene,
    entities,
    templates,
    viewerRole: viewer.kind,
  };
  if (viewer.kind === 'gm') {
    state.members = listMembers(db, campaignId);
  }
  return state;
}

/* --------------------------------------------------------------------------
 * Shared mutators used by both the REST routes and the WS hub
 * ------------------------------------------------------------------------ */

/**
 * Activates a scene: sets `campaigns.active_scene_id`, optionally promotes a
 * `'gm_only'` scene to `'all_players'` and/or marks it display-visible.
 * Returns `false` when the scene does not belong to the campaign.
 */
export function activateScene(
  db: Database,
  campaignId: string,
  sceneId: string,
  publishToPlayers = true,
  publishToDisplay = true,
): boolean {
  const scene = db.get(
    'SELECT id, visibility_mode FROM scenes WHERE id = ? AND campaign_id = ?',
    sceneId,
    campaignId,
  );
  if (!scene) return false;

  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(
      'UPDATE campaigns SET active_scene_id = ?, updated_at = ? WHERE id = ?',
    ).run(sceneId, now, campaignId);
    if (publishToPlayers && optionalText(scene, 'visibility_mode') === 'gm_only') {
      db.prepare(
        "UPDATE scenes SET visibility_mode = 'all_players', updated_at = ? WHERE id = ?",
      ).run(now, sceneId);
    }
    if (publishToDisplay) {
      db.prepare(
        'UPDATE scenes SET visible_on_display = 1, updated_at = ? WHERE id = ?',
      ).run(now, sceneId);
    }
  });
  return true;
}

/** `true` when the campaign's settings allow players to draw. */
export function campaignAllowsPlayerDrawing(
  db: Database,
  campaignId: string,
): boolean {
  const row = db.get(
    'SELECT settings_json FROM campaigns WHERE id = ?',
    campaignId,
  );
  if (!row) return false;
  return normalizeCampaignSettings(
    parseJson<unknown>(row.settings_json, DEFAULT_CAMPAIGN_SETTINGS),
  ).allowPlayerDrawing;
}

/** Highest `sort_order` currently used inside a campaign. */
export function maxSceneSortOrder(db: Database, campaignId: string): number {
  const row = db.get(
    'SELECT MAX(sort_order) AS max_sort FROM scenes WHERE campaign_id = ?',
    campaignId,
  );
  return optionalNumber(row, 'max_sort') ?? 0;
}
