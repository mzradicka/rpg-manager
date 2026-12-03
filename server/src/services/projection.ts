/**
 * Server-side visibility projection & fog-aware filtering (spec Section 4
 * "Server-Side Visibility Projection Rules" + Hard Invariant 3).
 *
 * Every REST response and WebSocket frame a Player or Table Display client
 * receives flows through here:
 *
 *  - hidden scenes / entities / tokens / drawings / pins are dropped,
 *  - `gm_notes`, `invite_code` and `display_token` never leave the process
 *    for non-GM viewers,
 *  - tokens and pins inside active fog-of-war coordinates are omitted so a
 *    fogged position can never be reconstructed from the wire format.
 *
 * `visibility_rules` rows are queried directly (one indexed scan per
 * projection) instead of importing `services/permissions.ts`, which is
 * written by a parallel task.
 */

import {
  canViewerSeeItem,
  isPointFogged,
  type CampaignMemberDTO,
  type CampaignSettings,
  type CampaignSummaryDTO,
  type DrawingDTO,
  type EntityCategory,
  type EntityDTO,
  type EntityTemplateDTO,
  type FogOperation,
  type FogState,
  type GridConfig,
  type MapPinDTO,
  type MapType,
  type ProjectedCampaignState,
  type SceneDetailDTO,
  type SceneSummaryDTO,
  type TemplateSection,
  type TokenDTO,
  type TurnTrackerState,
  type VisibilityMode,
  type VisibilityTargetType,
  type ViewerContext,
} from '@rpg-manager/shared';
import {
  DEFAULT_CAMPAIGN_SETTINGS,
  DEFAULT_FOG_STATE,
  DEFAULT_GRID_CONFIG,
  DEFAULT_TURN_TRACKER,
} from '../db/schema.js';
import {
  number as numCol,
  optionalText,
  parseJson,
  sqlToBool,
  text,
  type Database,
  type SqlRow,
} from '../db/sqlite.js';

/* --------------------------------------------------------------------------
 * Enum guards (never trust stored CHECK values)
 * ------------------------------------------------------------------------ */

const VISIBILITY_MODES: readonly VisibilityMode[] = [
  'gm_only',
  'all_players',
  'custom',
] as const;

const MAP_TYPES: readonly MapType[] = ['world', 'battle', 'theater'] as const;

const ENTITY_CATEGORIES: readonly EntityCategory[] = [
  'character',
  'npc',
  'item',
  'location',
  'faction',
  'custom',
] as const;

/** Anything odd degrades to `gm_only` (the safest default). */
export function readVisibilityModeFromRow(
  row: SqlRow | undefined,
): VisibilityMode {
  const raw = optionalText(row, 'visibility_mode');
  return (VISIBILITY_MODES as readonly string[]).includes(raw ?? '')
    ? (raw as VisibilityMode)
    : 'gm_only';
}

function readMapTypeFromRow(row: SqlRow | undefined): MapType {
  const raw = optionalText(row, 'map_type');
  return (MAP_TYPES as readonly string[]).includes(raw ?? '')
    ? (raw as MapType)
    : 'battle';
}

function readEntityCategoryFromRow(row: SqlRow | undefined): EntityCategory {
  const raw = optionalText(row, 'category');
  return (ENTITY_CATEGORIES as readonly string[]).includes(raw ?? '')
    ? (raw as EntityCategory)
    : 'custom';
}

/* --------------------------------------------------------------------------
 * Granular visibility rules (direct queries, see file header)
 * ------------------------------------------------------------------------ */

export interface ViewerRule {
  canView: boolean;
  canEdit: boolean;
}

/** `${targetType}:${targetId}` -> `userId` -> rule. */
export type VisibilityRuleIndex = Map<string, Map<string, ViewerRule>>;

export function visibilityKey(
  targetType: VisibilityTargetType,
  targetId: string,
): string {
  return `${targetType}:${targetId}`;
}

/** Loads every rule of a campaign in a single indexed scan. */
export function loadVisibilityRules(
  db: Database,
  campaignId: string,
): VisibilityRuleIndex {
  const index: VisibilityRuleIndex = new Map();
  const rows = db.all(
    `SELECT target_type, target_id, user_id, can_view, can_edit
       FROM visibility_rules
      WHERE campaign_id = ?
      ORDER BY target_id ASC, user_id ASC`,
    campaignId,
  );
  for (const row of rows) {
    const targetType = optionalText(row, 'target_type');
    const targetId = optionalText(row, 'target_id');
    const userId = optionalText(row, 'user_id');
    if (!targetType || !targetId || !userId) continue;
    const key = visibilityKey(targetType as VisibilityTargetType, targetId);
    let bucket = index.get(key);
    if (!bucket) {
      bucket = new Map();
      index.set(key, bucket);
    }
    bucket.set(userId, {
      canView: sqlToBool(row.can_view),
      canEdit: sqlToBool(row.can_edit),
    });
  }
  return index;
}

/** The rule a viewer holds for a target, `undefined` when there is none. */
export function ruleForViewer(
  index: VisibilityRuleIndex,
  targetType: VisibilityTargetType,
  targetId: string,
  viewer: ViewerContext,
): ViewerRule | undefined {
  if (viewer.kind !== 'player') return undefined;
  return index.get(visibilityKey(targetType, targetId))?.get(viewer.userId);
}

/* --------------------------------------------------------------------------
 * Row -> DTO mappers (single source of truth for the wire format)
 * ------------------------------------------------------------------------ */

export function mapSceneSummaryRow(row: SqlRow): SceneSummaryDTO {
  return {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    parentSceneId: optionalText(row, 'parent_scene_id'),
    name: text(row, 'name'),
    mapType: readMapTypeFromRow(row),
    width: numCol(row, 'width'),
    height: numCol(row, 'height'),
    backgroundColor: optionalText(row, 'background_color') ?? '#0d1117',
    backgroundAssetId: optionalText(row, 'background_asset_id'),
    visibilityMode: readVisibilityModeFromRow(row),
    visibleOnDisplay: sqlToBool(row.visible_on_display),
    sortOrder: numCol(row, 'sort_order'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

export function mapTokenRow(row: SqlRow): TokenDTO {
  return {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    sceneId: text(row, 'scene_id'),
    entityId: optionalText(row, 'entity_id'),
    ownerUserId: optionalText(row, 'owner_user_id'),
    name: text(row, 'name'),
    imageAssetId: optionalText(row, 'image_asset_id'),
    x: numCol(row, 'x'),
    y: numCol(row, 'y'),
    sizeCells: numCol(row, 'size_cells'),
    rotation: numCol(row, 'rotation'),
    color: optionalText(row, 'color') ?? '#38bdf8',
    showLabel: sqlToBool(row.show_label),
    locked: sqlToBool(row.locked),
    visibilityMode: readVisibilityModeFromRow(row),
    visibleOnDisplay: sqlToBool(row.visible_on_display),
    meta: parseJson<Record<string, unknown>>(row.meta_json, {}),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

export function mapDrawingRow(row: SqlRow): DrawingDTO {
  return {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    sceneId: text(row, 'scene_id'),
    createdByUserId: optionalText(row, 'created_by_user_id'),
    kind: readDrawingKindFromRow(row),
    data: parseJson<DrawingDTO['data']>(row.data_json, {
      stroke: '#f59e0b',
      strokeWidth: 2,
    }),
    visibilityMode: readVisibilityModeFromRow(row),
    visibleOnDisplay: sqlToBool(row.visible_on_display),
    createdAt: text(row, 'created_at'),
  };
}

function readDrawingKindFromRow(row: SqlRow | undefined): DrawingDTO['kind'] {
  const raw = optionalText(row, 'kind');
  return raw === 'freehand' ||
    raw === 'rect' ||
    raw === 'circle' ||
    raw === 'arrow' ||
    raw === 'text'
    ? raw
    : 'freehand';
}

export function mapPinRow(row: SqlRow): MapPinDTO {
  const linkType = optionalText(row, 'link_type');
  return {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    sceneId: text(row, 'scene_id'),
    x: numCol(row, 'x'),
    y: numCol(row, 'y'),
    label: text(row, 'label'),
    description: optionalText(row, 'description') ?? '',
    icon: optionalText(row, 'icon') ?? 'pin',
    color: optionalText(row, 'color') ?? '#f59e0b',
    linkType: linkType === 'scene' || linkType === 'entity' ? linkType : 'none',
    targetSceneId: optionalText(row, 'target_scene_id'),
    targetEntityId: optionalText(row, 'target_entity_id'),
    visibilityMode: readVisibilityModeFromRow(row),
    visibleOnDisplay: sqlToBool(row.visible_on_display),
    createdAt: text(row, 'created_at'),
  };
}

function mapEntityRow(row: SqlRow): EntityDTO {
  const tags = parseJson<unknown>(row.tags_json, []);
  return {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    templateId: optionalText(row, 'template_id'),
    ownerUserId: optionalText(row, 'owner_user_id'),
    name: text(row, 'name'),
    category: readEntityCategoryFromRow(row),
    portraitAssetId: optionalText(row, 'portrait_asset_id'),
    data: parseJson<Record<string, unknown>>(row.data_json, {}),
    gmNotes: optionalText(row, 'gm_notes') ?? '',
    tags: Array.isArray(tags)
      ? tags.filter((tag): tag is string => typeof tag === 'string')
      : [],
    visibilityMode: readVisibilityModeFromRow(row),
    visibleOnDisplay: sqlToBool(row.visible_on_display),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

function mapTemplateRow(row: SqlRow): EntityTemplateDTO {
  return {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    name: text(row, 'name'),
    category: readEntityCategoryFromRow(row),
    description: optionalText(row, 'description') ?? '',
    schema: parseJson<TemplateSection[]>(row.schema_json, []),
    isPreset: sqlToBool(row.is_preset),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

/* --------------------------------------------------------------------------
 * Stored-JSON coercion
 * ------------------------------------------------------------------------ */

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Structural check for one fog operation (used for stored + client JSON). */
export function isFogOperationLike(value: unknown): value is FogOperation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const op = value as Record<string, unknown>;
  if (op.mode !== 'reveal' && op.mode !== 'hide') return false;
  if (typeof op.id !== 'string' || !op.id) return false;
  switch (op.shape) {
    case 'rect':
      return (
        isFiniteNumber(op.x) &&
        isFiniteNumber(op.y) &&
        isFiniteNumber(op.width) &&
        isFiniteNumber(op.height)
      );
    case 'circle':
      return (
        isFiniteNumber(op.cx) &&
        isFiniteNumber(op.cy) &&
        isFiniteNumber(op.r) &&
        op.r >= 0
      );
    case 'polygon':
      return (
        Array.isArray(op.points) &&
        op.points.every(isFiniteNumber) &&
        op.points.length >= 6
      );
    case 'brush':
      return (
        Array.isArray(op.points) &&
        op.points.every(isFiniteNumber) &&
        op.points.length >= 2 &&
        isFiniteNumber(op.radius) &&
        op.radius >= 0
      );
    default:
      return false;
  }
}

/** Merges a (possibly partial) fog payload over the current state. */
export function sanitizeFogState(
  value: unknown,
  current: FogState,
): FogState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ...current };
  }
  const input = value as Record<string, unknown>;
  const enabled =
    typeof input.enabled === 'boolean' ? input.enabled : current.enabled;
  const defaultHidden =
    typeof input.defaultHidden === 'boolean'
      ? input.defaultHidden
      : current.defaultHidden;
  const operations = Array.isArray(input.operations)
    ? input.operations.filter(isFogOperationLike)
    : current.operations;
  return { enabled, defaultHidden, operations };
}

/** Merges a (possibly partial) grid payload over the current config. */
export function sanitizeGridConfig(
  value: unknown,
  current: GridConfig,
): GridConfig {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ...current };
  }
  const input = value as Record<string, unknown>;
  const type =
    input.type === 'none' ||
    input.type === 'square' ||
    input.type === 'hex_pointy' ||
    input.type === 'hex_flat'
      ? input.type
      : current.type;
  const cellSize =
    isFiniteNumber(input.cellSize) && input.cellSize > 0
      ? input.cellSize
      : current.cellSize;
  const opacity = isFiniteNumber(input.opacity)
    ? Math.min(1, Math.max(0, input.opacity))
    : current.opacity;
  return {
    type,
    cellSize,
    offsetX: isFiniteNumber(input.offsetX) ? input.offsetX : current.offsetX,
    offsetY: isFiniteNumber(input.offsetY) ? input.offsetY : current.offsetY,
    color: typeof input.color === 'string' ? input.color : current.color,
    opacity,
    snap: typeof input.snap === 'boolean' ? input.snap : current.snap,
    showCoordinates:
      typeof input.showCoordinates === 'boolean'
        ? input.showCoordinates
        : current.showCoordinates,
  };
}

function storedGridOf(row: SqlRow): GridConfig {
  return sanitizeGridConfig(
    parseJson<unknown>(row.grid_json, DEFAULT_GRID_CONFIG),
    DEFAULT_GRID_CONFIG,
  );
}

export function storedFogOf(row: SqlRow): FogState {
  return sanitizeFogState(
    parseJson<unknown>(row.fog_json, DEFAULT_FOG_STATE),
    DEFAULT_FOG_STATE,
  );
}

/* --------------------------------------------------------------------------
 * Turn tracker
 * ------------------------------------------------------------------------ */

/**
 * Non-GM viewers never see entries the GM marked private: a hidden tracker
 * collapses to `entries: []`, an open one drops `visibleToPlayers: false`
 * rows. GM viewers get the raw state.
 */
export function filterTurnTrackerFor(
  tracker: TurnTrackerState,
  viewer: ViewerContext,
): TurnTrackerState {
  if (viewer.kind === 'gm') return tracker;
  const hidden =
    viewer.kind === 'display' ? !tracker.visibleOnDisplay : !tracker.visibleToPlayers;
  if (hidden) return { ...tracker, entries: [] };
  return {
    ...tracker,
    entries: tracker.entries.filter((entry) => entry.visibleToPlayers),
  };
}

/* --------------------------------------------------------------------------
 * Scene lists
 * ------------------------------------------------------------------------ */

/**
 * Scene summaries the viewer may browse: GM sees all, players see scenes
 * shared with them (`canViewerSeeItem`), the display sees only the live
 * scene when it is published to the table.
 */
export function listSceneSummariesForViewer(
  db: Database,
  campaignId: string,
  viewer: ViewerContext,
): SceneSummaryDTO[] {
  const rows = db.all(
    `SELECT * FROM scenes WHERE campaign_id = ?
      ORDER BY sort_order ASC, created_at ASC, id ASC`,
    campaignId,
  );

  if (viewer.kind === 'gm') return rows.map(mapSceneSummaryRow);

  if (viewer.kind === 'display') {
    const active = activeSceneIdOf(db, campaignId);
    if (!active) return [];
    const row = rows.find((candidate) => text(candidate, 'id') === active);
    if (!row) return [];
    const summary = mapSceneSummaryRow(row);
    return summary.visibleOnDisplay || summary.visibilityMode === 'all_players'
      ? [summary]
      : [];
  }

  const rules = loadVisibilityRules(db, campaignId);
  return rows
    .map(mapSceneSummaryRow)
    .filter((scene) =>
      canViewerSeeItem(
        viewer,
        scene,
        ruleForViewer(rules, 'scene', scene.id, viewer),
      ),
    );
}

function activeSceneIdOf(db: Database, campaignId: string): string | null {
  const row = db.get(
    'SELECT active_scene_id FROM campaigns WHERE id = ?',
    campaignId,
  );
  return optionalText(row, 'active_scene_id');
}

/**
 * The live scene id the viewer is allowed to know about: the raw
 * `active_scene_id` for GMs, hidden for players / displays that cannot see
 * the scene.
 */
export function visibleActiveSceneId(
  db: Database,
  campaignId: string,
  viewer: ViewerContext,
): string | null {
  const active = activeSceneIdOf(db, campaignId);
  if (!active) return null;
  if (viewer.kind === 'gm') return active;

  const row = db.get(
    'SELECT * FROM scenes WHERE id = ? AND campaign_id = ?',
    active,
    campaignId,
  );
  if (!row) return null;
  const summary = mapSceneSummaryRow(row);

  if (viewer.kind === 'display') {
    return summary.visibleOnDisplay || summary.visibilityMode === 'all_players'
      ? active
      : null;
  }

  const rules = loadVisibilityRules(db, campaignId);
  return canViewerSeeItem(
    viewer,
    summary,
    ruleForViewer(rules, 'scene', active, viewer),
  )
    ? active
    : null;
}

/* --------------------------------------------------------------------------
 * Scene detail projection
 * ------------------------------------------------------------------------ */

/**
 * Projects one scene for a viewer, or `null` when the scene is missing or
 * hidden from them. Non-GM viewers get tokens / pins dropped when they sit
 * inside active fog-of-war so fogged coordinates never leave the server.
 */
export function projectSceneDetail(
  db: Database,
  campaignId: string,
  sceneId: string,
  viewer: ViewerContext,
): SceneDetailDTO | null {
  const scene = db.get(
    'SELECT * FROM scenes WHERE id = ? AND campaign_id = ?',
    sceneId,
    campaignId,
  );
  if (!scene) return null;

  const summary = mapSceneSummaryRow(scene);
  const grid = storedGridOf(scene);
  const fog = storedFogOf(scene);

  if (viewer.kind === 'gm') {
    return {
      ...summary,
      grid,
      fog,
      tokens: db
        .all(
          'SELECT * FROM tokens WHERE scene_id = ? ORDER BY created_at ASC, id ASC',
          sceneId,
        )
        .map(mapTokenRow),
      drawings: db
        .all(
          'SELECT * FROM drawings WHERE scene_id = ? ORDER BY created_at ASC, id ASC',
          sceneId,
        )
        .map(mapDrawingRow),
      pins: db
        .all(
          'SELECT * FROM map_pins WHERE scene_id = ? ORDER BY created_at ASC, id ASC',
          sceneId,
        )
        .map(mapPinRow),
    };
  }

  const rules =
    viewer.kind === 'player' ? loadVisibilityRules(db, campaignId) : new Map();

  if (viewer.kind === 'player') {
    if (
      !canViewerSeeItem(
        viewer,
        summary,
        ruleForViewer(rules, 'scene', sceneId, viewer),
      )
    ) {
      return null;
    }
  } else {
    // Display: only the live scene, and only when it is published to the
    // table (`visible_on_display === 1` OR shared with all players).
    if (activeSceneIdOf(db, campaignId) !== sceneId) return null;
    if (!summary.visibleOnDisplay && summary.visibilityMode !== 'all_players') {
      return null;
    }
  }

  const fogged = fog.enabled;
  const tokens = db
    .all(
      'SELECT * FROM tokens WHERE scene_id = ? ORDER BY created_at ASC, id ASC',
      sceneId,
    )
    .map(mapTokenRow)
    .filter(
      (token) =>
        canViewerSeeItem(
          viewer,
          token,
          ruleForViewer(rules, 'token', token.id, viewer),
        ) && !(fogged && isPointFogged(token.x, token.y, fog)),
    );

  const drawings = db
    .all(
      'SELECT * FROM drawings WHERE scene_id = ? ORDER BY created_at ASC, id ASC',
      sceneId,
    )
    .map(mapDrawingRow)
    .filter((drawing) =>
      canViewerSeeItem(
        viewer,
        drawing,
        ruleForViewer(rules, 'drawing', drawing.id, viewer),
      ),
    );

  const pins = db
    .all(
      'SELECT * FROM map_pins WHERE scene_id = ? ORDER BY created_at ASC, id ASC',
      sceneId,
    )
    .map(mapPinRow)
    .filter(
      (pin) =>
        canViewerSeeItem(
          viewer,
          pin,
          ruleForViewer(rules, 'map_pin', pin.id, viewer),
        ) && !(fogged && isPointFogged(pin.x, pin.y, fog)),
    );

  return { ...summary, grid, fog, tokens, drawings, pins };
}

/* --------------------------------------------------------------------------
 * Campaign state projection
 * ------------------------------------------------------------------------ */

function listEntitiesForViewer(
  db: Database,
  campaignId: string,
  viewer: ViewerContext,
): EntityDTO[] {
  const rows = db.all(
    `SELECT * FROM entities WHERE campaign_id = ?
      ORDER BY name COLLATE NOCASE ASC, created_at ASC`,
    campaignId,
  );
  const rules =
    viewer.kind === 'player' ? loadVisibilityRules(db, campaignId) : new Map();
  const out: EntityDTO[] = [];
  for (const row of rows) {
    const entity = mapEntityRow(row);
    if (
      !canViewerSeeItem(
        viewer,
        entity,
        ruleForViewer(rules, 'entity', entity.id, viewer),
      )
    ) {
      continue;
    }
    if (viewer.kind !== 'gm') {
      // Hard invariant 3: private GM notes stay on the server.
      delete entity.gmNotes;
    }
    out.push(entity);
  }
  return out;
}

function listTemplates(db: Database, campaignId: string): EntityTemplateDTO[] {
  return db
    .all(
      `SELECT * FROM entity_templates WHERE campaign_id = ?
        ORDER BY created_at ASC, name COLLATE NOCASE ASC`,
      campaignId,
    )
    .map(mapTemplateRow);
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
      role: optionalText(row, 'role') === 'gm' ? 'gm' : 'player',
      joinedAt: text(row, 'joined_at'),
    }));
}

/**
 * The full state one client needs to render: campaign summary (GM secrets
 * and private notes stripped), the scene list, the live scene detail,
 * entities, templates and — for GMs only — the member roster.
 *
 * `watchedSceneId` is the GM's staging scene: it only ever influences the
 * GM's own `activeScene` projection, never a player's or display's.
 */
export function projectCampaignState(
  db: Database,
  campaignId: string,
  viewer: ViewerContext,
  watchedSceneId?: string | null,
): ProjectedCampaignState | null {
  const campaign = db.get('SELECT * FROM campaigns WHERE id = ?', campaignId);
  if (!campaign) return null;

  const isGm = viewer.kind === 'gm';
  const activeSceneId = visibleActiveSceneId(db, campaignId, viewer);
  const rawActiveSceneId = optionalText(campaign, 'active_scene_id');

  const scenes = listSceneSummariesForViewer(db, campaignId, viewer);

  // Players and the display always see the live scene; only the GM may
  // stage a watched scene instead.
  const detailTarget = isGm
    ? (watchedSceneId ?? rawActiveSceneId)
    : rawActiveSceneId;
  const activeScene = detailTarget
    ? projectSceneDetail(db, campaignId, detailTarget, viewer)
    : null;

  const campaignSummary: CampaignSummaryDTO = {
    id: text(campaign, 'id'),
    name: text(campaign, 'name'),
    description: optionalText(campaign, 'description') ?? '',
    ownerGmId: text(campaign, 'owner_gm_id'),
    activeSceneId,
    settings: parseJson<CampaignSettings>(
      campaign.settings_json,
      DEFAULT_CAMPAIGN_SETTINGS,
    ),
    turnTracker: filterTurnTrackerFor(
      parseJson<TurnTrackerState>(
        campaign.turn_tracker_json,
        DEFAULT_TURN_TRACKER,
      ),
      viewer,
    ),
    createdAt: text(campaign, 'created_at'),
    updatedAt: text(campaign, 'updated_at'),
  };
  if (isGm) {
    campaignSummary.inviteCode = text(campaign, 'invite_code');
    campaignSummary.displayToken = text(campaign, 'display_token');
  }

  const state: ProjectedCampaignState = {
    campaign: campaignSummary,
    activeSceneId,
    watchedSceneId: isGm ? (watchedSceneId ?? null) : null,
    scenes,
    activeScene,
    entities: listEntitiesForViewer(db, campaignId, viewer),
    templates: listTemplates(db, campaignId),
    viewerRole: viewer.kind,
  };
  if (isGm) state.members = listMembers(db, campaignId);
  return state;
}
