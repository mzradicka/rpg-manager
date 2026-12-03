/**
 * Granular per-target visibility (spec Section 3 `visibility_rules`, Section 4
 * `GET|PUT /api/campaigns/:id/visibility...`).
 *
 * Every target row (`scenes`, `entities`, `tokens`, `drawings`, `map_pins`)
 * carries a coarse `visibility_mode` + `visible_on_display` pair, and `custom`
 * mode delegates to one `visibility_rules` row per player. This service owns
 * that table: it validates that a target really belongs to the campaign before
 * touching it, and replaces the rule set atomically.
 */

import type {
  VisibilityMode,
  VisibilityRuleDTO,
  VisibilityTargetType,
} from '@rpg-manager/shared';
import { generateId } from '../auth/crypto.js';
import {
  boolToSql,
  optionalText,
  sqlToBool,
  text,
  type Database,
  type SqlRow,
} from '../db/sqlite.js';

export const VISIBILITY_MODES: readonly VisibilityMode[] = [
  'gm_only',
  'all_players',
  'custom',
] as const;

export const VISIBILITY_TARGET_TYPES: readonly VisibilityTargetType[] = [
  'scene',
  'entity',
  'token',
  'drawing',
  'map_pin',
] as const;

interface TargetSpec {
  /** Table holding the target row. */
  table: string;
  /** `drawings` and `map_pins` are immutable apart from visibility flags. */
  hasUpdatedAt: boolean;
}

const TARGETS: Readonly<Record<VisibilityTargetType, TargetSpec>> = {
  scene: { table: 'scenes', hasUpdatedAt: true },
  entity: { table: 'entities', hasUpdatedAt: true },
  token: { table: 'tokens', hasUpdatedAt: true },
  drawing: { table: 'drawings', hasUpdatedAt: false },
  map_pin: { table: 'map_pins', hasUpdatedAt: false },
};

/** `${targetType}:${targetId}` -> `userId` -> rule. */
export type VisibilityMap = Map<string, Map<string, VisibilityRuleDTO>>;

export interface TargetVisibility {
  visibilityMode: VisibilityMode;
  visibleOnDisplay: boolean;
  rules: VisibilityRuleDTO[];
}

export interface SetTargetVisibilityInput extends TargetVisibility {
  targetType: VisibilityTargetType;
  targetId: string;
}

/** Carries the HTTP status + machine code routes should answer with. */
export class PermissionError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'PermissionError';
    this.status = status;
    this.code = code;
  }
}

export function isVisibilityTargetType(
  value: unknown,
): value is VisibilityTargetType {
  return (
    typeof value === 'string' &&
    (VISIBILITY_TARGET_TYPES as readonly string[]).includes(value)
  );
}

export function isVisibilityMode(value: unknown): value is VisibilityMode {
  return (
    typeof value === 'string' &&
    (VISIBILITY_MODES as readonly string[]).includes(value)
  );
}

/** Table for a target type; throws `400 invalid_target_type` when unknown. */
export function targetTableFor(targetType: VisibilityTargetType): string {
  const spec = TARGETS[targetType];
  if (!spec) {
    throw new PermissionError(
      400,
      'invalid_target_type',
      `Unknown visibility target type ${JSON.stringify(String(targetType))}`,
    );
  }
  return spec.table;
}

export function visibilityKey(
  targetType: VisibilityTargetType,
  targetId: string,
): string {
  return `${targetType}:${targetId}`;
}

/**
 * `true` when `targetId` is a row of the target type's table inside
 * `campaignId`. Unknown target types answer `false` rather than throwing so
 * callers can use this as a cheap guard.
 */
export function targetExistsInCampaign(
  db: Database,
  campaignId: string,
  targetType: VisibilityTargetType,
  targetId: string,
): boolean {
  const spec = TARGETS[targetType];
  if (!spec || !targetId) return false;
  return Boolean(
    db.get(`SELECT id FROM ${spec.table} WHERE id = ? AND campaign_id = ?`, targetId, campaignId),
  );
}

/**
 * Coerces an untrusted `rules` payload into `VisibilityRuleDTO[]`, rejecting
 * duplicates and users that are not part of the campaign (the FK would throw a
 * bare SQLite error otherwise, and the GM needs an actionable message).
 */
export function normalizeVisibilityRules(
  db: Database,
  campaignId: string,
  value: unknown,
): VisibilityRuleDTO[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new PermissionError(
      400,
      'invalid_visibility_rules',
      'visibility rules must be an array',
    );
  }

  const byUser = new Map<string, VisibilityRuleDTO>();
  for (const [index, raw] of value.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new PermissionError(
        400,
        'invalid_visibility_rules',
        `rules[${index}] must be an object`,
      );
    }
    const rule = raw as Record<string, unknown>;
    const userId = typeof rule.userId === 'string' ? rule.userId.trim() : '';
    if (!userId) {
      throw new PermissionError(
        400,
        'invalid_visibility_rules',
        `rules[${index}].userId must be a non-empty string`,
      );
    }
    if (byUser.has(userId)) {
      throw new PermissionError(
        400,
        'duplicate_visibility_rule',
        `rules[${index}] repeats user ${JSON.stringify(userId)}`,
      );
    }
    if (!isCampaignUser(db, campaignId, userId)) {
      throw new PermissionError(
        400,
        'unknown_campaign_user',
        'Visibility rules may only reference members of this campaign',
      );
    }
    byUser.set(userId, {
      userId,
      canView: rule.canView !== false,
      canEdit: rule.canEdit === true,
    });
  }
  return [...byUser.values()];
}

function isCampaignUser(
  db: Database,
  campaignId: string,
  userId: string,
): boolean {
  const member = db.get(
    'SELECT user_id FROM campaign_members WHERE campaign_id = ? AND user_id = ?',
    campaignId,
    userId,
  );
  if (member) return true;
  return Boolean(
    db.get('SELECT id FROM campaigns WHERE id = ? AND owner_gm_id = ?', campaignId, userId),
  );
}

/**
 * Reads a target row's current visibility state, or `null` when the target is
 * missing / foreign to the campaign.
 */
export function getTargetVisibility(
  db: Database,
  campaignId: string,
  targetType: VisibilityTargetType,
  targetId: string,
): TargetVisibility | null {
  const spec = TARGETS[targetType];
  if (!spec) {
    throw new PermissionError(
      400,
      'invalid_target_type',
      `Unknown visibility target type ${JSON.stringify(String(targetType))}`,
    );
  }
  const row = db.get(
    `SELECT visibility_mode, visible_on_display FROM ${spec.table} WHERE id = ? AND campaign_id = ?`,
    targetId,
    campaignId,
  ) as TargetRow | undefined;
  if (!row) return null;

  return {
    visibilityMode: readVisibilityMode(row),
    visibleOnDisplay: sqlToBool(row.visible_on_display),
    rules: listTargetRules(db, campaignId, targetType, targetId),
  };
}

/** Replaces a target's visibility row + rule set inside one transaction. */
export function setTargetVisibility(
  db: Database,
  campaignId: string,
  input: SetTargetVisibilityInput,
): TargetVisibility {
  const spec = TARGETS[input.targetType];
  if (!spec) {
    throw new PermissionError(
      400,
      'invalid_target_type',
      `Unknown visibility target type ${JSON.stringify(String(input.targetType))}`,
    );
  }
  if (!isVisibilityMode(input.visibilityMode)) {
    throw new PermissionError(
      400,
      'invalid_visibility_mode',
      `Unknown visibility mode ${JSON.stringify(String(input.visibilityMode))}`,
    );
  }
  if (!input.targetId) {
    throw new PermissionError(400, 'invalid_target', 'A targetId is required');
  }
  // Fail fast (before opening a transaction) on a missing/foreign target.
  if (!targetExistsInCampaign(db, campaignId, input.targetType, input.targetId)) {
    throw new PermissionError(
      404,
      'visibility_target_not_found',
      `${input.targetType} ${JSON.stringify(input.targetId)} is not part of this campaign`,
    );
  }

  const rules = normalizeVisibilityRules(db, campaignId, input.rules);

  const state: TargetVisibility = {
    visibilityMode: input.visibilityMode,
    visibleOnDisplay: input.visibleOnDisplay === true,
    // Per-user rules only exist in `custom` mode; everywhere else the answer
    // must match what is actually persisted.
    rules: input.visibilityMode === 'custom' ? rules : [],
  };

  db.transaction((trx) => {
    const now = new Date().toISOString();
    const assignment = spec.hasUpdatedAt
      ? 'SET visibility_mode = ?, visible_on_display = ?, updated_at = ?'
      : 'SET visibility_mode = ?, visible_on_display = ?';
    const params: (string | number)[] = spec.hasUpdatedAt
      ? [state.visibilityMode, boolToSql(state.visibleOnDisplay), now, input.targetId, campaignId]
      : [state.visibilityMode, boolToSql(state.visibleOnDisplay), input.targetId, campaignId];

    const updated = trx
      .prepare(`UPDATE ${spec.table} ${assignment} WHERE id = ? AND campaign_id = ?`)
      .run(...params);

    if (updated.changes === 0) {
      // The row vanished (or never belonged to this campaign) -> roll back.
      throw new PermissionError(
        404,
        'visibility_target_not_found',
        `${input.targetType} ${JSON.stringify(input.targetId)} is not part of this campaign`,
      );
    }

    trx
      .prepare(
        'DELETE FROM visibility_rules WHERE campaign_id = ? AND target_type = ? AND target_id = ?',
      )
      .run(campaignId, input.targetType, input.targetId);

    if (state.visibilityMode === 'custom' && rules.length > 0) {
      const insert = trx.prepare(
        `INSERT INTO visibility_rules
           (id, campaign_id, target_type, target_id, user_id, can_view, can_edit)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const rule of rules) {
        insert.run(
          generateId(),
          campaignId,
          input.targetType,
          input.targetId,
          rule.userId,
          boolToSql(rule.canView),
          boolToSql(rule.canEdit),
        );
      }
    }
  });

  return state;
}

/** Drops every rule attached to a target (used when the target is deleted). */
export function deleteTargetVisibility(
  db: Database,
  campaignId: string,
  targetType: VisibilityTargetType,
  targetId: string,
): void {
  db.prepare(
    'DELETE FROM visibility_rules WHERE campaign_id = ? AND target_type = ? AND target_id = ?',
  ).run(campaignId, targetType, targetId);
}

export function listTargetRules(
  db: Database,
  campaignId: string,
  targetType: VisibilityTargetType,
  targetId: string,
): VisibilityRuleDTO[] {
  return db
    .all(
      `SELECT user_id, can_view, can_edit
         FROM visibility_rules
        WHERE campaign_id = ? AND target_type = ? AND target_id = ?
        ORDER BY user_id ASC`,
      campaignId,
      targetType,
      targetId,
    )
    .map((row) => ({
      userId: text(row, 'user_id'),
      canView: sqlToBool(row.can_view),
      canEdit: sqlToBool(row.can_edit),
    }));
}

/**
 * Loads every rule of a campaign in a single query so projections can filter
 * thousands of tokens without a round-trip per row.
 */
export function loadCampaignVisibilityMap(
  db: Database,
  campaignId: string,
): VisibilityMap {
  const map: VisibilityMap = new Map();
  for (const row of db.all(
    `SELECT target_type, target_id, user_id, can_view, can_edit
       FROM visibility_rules
      WHERE campaign_id = ?
      ORDER BY target_type ASC, target_id ASC, user_id ASC`,
    campaignId,
  )) {
    const targetType = optionalText(row, 'target_type') ?? '';
    const targetId = optionalText(row, 'target_id') ?? '';
    const userId = optionalText(row, 'user_id');
    if (!userId) continue;
    const key = visibilityKey(targetType as VisibilityTargetType, targetId);
    const bucket = map.get(key);
    if (bucket) {
      bucket.set(userId, {
        userId,
        canView: sqlToBool(row.can_view),
        canEdit: sqlToBool(row.can_edit),
      });
    } else {
      map.set(
        key,
        new Map([
          [
            userId,
            {
              userId,
              canView: sqlToBool(row.can_view),
              canEdit: sqlToBool(row.can_edit),
            },
          ],
        ]),
      );
    }
  }
  return map;
}

/** The rule a viewer holds for a target, `undefined` when there is none. */
export function ruleForViewer(
  map: VisibilityMap,
  targetType: VisibilityTargetType,
  targetId: string,
  userId: string,
): VisibilityRuleDTO | undefined {
  return map.get(visibilityKey(targetType, targetId))?.get(userId);
}

type TargetRow = SqlRow & { visibility_mode?: unknown };

/** Never trusts the stored CHECK value: anything odd degrades to `gm_only`. */
export function readVisibilityMode(row: SqlRow | undefined): VisibilityMode {
  const raw = optionalText(row, 'visibility_mode');
  return isVisibilityMode(raw) ? raw : 'gm_only';
}
