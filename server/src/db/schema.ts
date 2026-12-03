/**
 * SQLite DDL (spec Section 3): 12 tables + 9 indexes, created idempotently so
 * booting against an existing `${DATA_DIR}/rpg-manager.db` is a no-op.
 */

import type {
  CampaignSettings,
  FogState,
  GridConfig,
  TurnTrackerState,
} from '@rpg-manager/shared';
import type { Database } from './sqlite.js';

export const SCHEMA_VERSION = 1;

export const DEFAULT_TURN_TRACKER: TurnTrackerState = {
  round: 1,
  visibleToPlayers: true,
  visibleOnDisplay: true,
  entries: [],
};

export const DEFAULT_CAMPAIGN_SETTINGS: CampaignSettings = {
  allowPlayerMapBrowse: false,
  allowPlayerDrawing: false,
};

export const DEFAULT_GRID_CONFIG: GridConfig = {
  type: 'square',
  cellSize: 64,
  offsetX: 0,
  offsetY: 0,
  color: '#262f3d',
  opacity: 0.35,
  snap: true,
  showCoordinates: false,
};

export const DEFAULT_FOG_STATE: FogState = {
  enabled: false,
  defaultHidden: true,
  operations: [],
};

const TABLES = [
  `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL, -- "<32-byte-hex-salt>:<64-byte-hex-scrypt>"
  role TEXT NOT NULL CHECK(role IN ('gm', 'player')),
  created_at TEXT NOT NULL
);
`,
  `
CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  owner_gm_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invite_code TEXT NOT NULL UNIQUE,
  display_token TEXT NOT NULL UNIQUE,
  active_scene_id TEXT, -- nullable; cleared on scene delete in route logic
  turn_tracker_json TEXT NOT NULL DEFAULT '{"round":1,"visibleToPlayers":true,"visibleOnDisplay":true,"entries":[]}',
  settings_json TEXT NOT NULL DEFAULT '{"allowPlayerMapBrowse":false,"allowPlayerDrawing":false}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  `
CREATE TABLE IF NOT EXISTS campaign_members (
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('gm', 'player')),
  joined_at TEXT NOT NULL,
  PRIMARY KEY (campaign_id, user_id)
);
`,
  `
CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  uploader_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  storage_rel_path TEXT NOT NULL, -- "<campaignId>/<assetId>.<ext>"
  created_at TEXT NOT NULL
);
`,
  `
CREATE TABLE IF NOT EXISTS entity_templates (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK(category IN ('character','npc','item','location','faction','custom')),
  description TEXT NOT NULL DEFAULT '',
  schema_json TEXT NOT NULL, -- TemplateSection[]
  is_preset INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  `
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  template_id TEXT REFERENCES entity_templates(id) ON DELETE SET NULL,
  owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK(category IN ('character','npc','item','location','faction','custom')),
  portrait_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
  data_json TEXT NOT NULL DEFAULT '{}', -- Record<fieldKey, unknown>
  gm_notes TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]', -- string[]
  visibility_mode TEXT NOT NULL DEFAULT 'gm_only' CHECK(visibility_mode IN ('gm_only','all_players','custom')),
  visible_on_display INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  `
CREATE TABLE IF NOT EXISTS scenes (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  parent_scene_id TEXT REFERENCES scenes(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  map_type TEXT NOT NULL DEFAULT 'battle' CHECK(map_type IN ('world','battle','theater')),
  width INTEGER NOT NULL DEFAULT 1920,
  height INTEGER NOT NULL DEFAULT 1080,
  background_color TEXT NOT NULL DEFAULT '#0d1117',
  background_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
  grid_json TEXT NOT NULL, -- GridConfig
  fog_json TEXT NOT NULL,  -- FogState
  visibility_mode TEXT NOT NULL DEFAULT 'gm_only' CHECK(visibility_mode IN ('gm_only','all_players','custom')),
  visible_on_display INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  `
CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  scene_id TEXT NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
  entity_id TEXT REFERENCES entities(id) ON DELETE SET NULL,
  owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  image_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
  x REAL NOT NULL,
  y REAL NOT NULL,
  size_cells REAL NOT NULL DEFAULT 1,
  rotation REAL NOT NULL DEFAULT 0,
  color TEXT NOT NULL DEFAULT '#38bdf8',
  show_label INTEGER NOT NULL DEFAULT 1,
  locked INTEGER NOT NULL DEFAULT 0,
  visibility_mode TEXT NOT NULL DEFAULT 'gm_only' CHECK(visibility_mode IN ('gm_only','all_players','custom')),
  visible_on_display INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  `
CREATE TABLE IF NOT EXISTS drawings (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  scene_id TEXT NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK(kind IN ('freehand','rect','circle','arrow','text')),
  data_json TEXT NOT NULL, -- DrawingGeometry
  visibility_mode TEXT NOT NULL DEFAULT 'all_players' CHECK(visibility_mode IN ('gm_only','all_players','custom')),
  visible_on_display INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
`,
  `
CREATE TABLE IF NOT EXISTS map_pins (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  scene_id TEXT NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
  x REAL NOT NULL,
  y REAL NOT NULL,
  label TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT 'pin',
  color TEXT NOT NULL DEFAULT '#f59e0b',
  link_type TEXT NOT NULL DEFAULT 'none' CHECK(link_type IN ('none','scene','entity')),
  target_scene_id TEXT REFERENCES scenes(id) ON DELETE SET NULL,
  target_entity_id TEXT REFERENCES entities(id) ON DELETE SET NULL,
  visibility_mode TEXT NOT NULL DEFAULT 'gm_only' CHECK(visibility_mode IN ('gm_only','all_players','custom')),
  visible_on_display INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
`,
  `
CREATE TABLE IF NOT EXISTS visibility_rules (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK(target_type IN ('scene','entity','token','drawing','map_pin')),
  target_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  can_view INTEGER NOT NULL DEFAULT 1,
  can_edit INTEGER NOT NULL DEFAULT 0,
  UNIQUE(target_type, target_id, user_id)
);
`,
  `
CREATE TABLE IF NOT EXISTS ai_configs (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  provider_name TEXT NOT NULL DEFAULT 'OpenAI',
  base_url TEXT NOT NULL DEFAULT 'https://api.openai.com/v1',
  api_key TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT 'gpt-4o-mini',
  system_prompt TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
`,
];

const INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_members_user ON campaign_members(user_id);',
  'CREATE INDEX IF NOT EXISTS idx_assets_campaign ON assets(campaign_id);',
  'CREATE INDEX IF NOT EXISTS idx_templates_campaign ON entity_templates(campaign_id);',
  'CREATE INDEX IF NOT EXISTS idx_entities_campaign ON entities(campaign_id);',
  'CREATE INDEX IF NOT EXISTS idx_scenes_campaign ON scenes(campaign_id, sort_order);',
  'CREATE INDEX IF NOT EXISTS idx_tokens_scene ON tokens(scene_id);',
  'CREATE INDEX IF NOT EXISTS idx_drawings_scene ON drawings(scene_id);',
  'CREATE INDEX IF NOT EXISTS idx_pins_scene ON map_pins(scene_id);',
  'CREATE INDEX IF NOT EXISTS idx_vis_lookup ON visibility_rules(campaign_id, target_type, target_id);',
];

/** Creates every table and index. Safe to call on every boot. */
export function initSchema(db: Database): void {
  db.transaction(() => {
    for (const ddl of [...TABLES, ...INDEXES]) {
      db.exec(ddl);
    }
  });
}

/** Names of all user tables, handy for tests and diagnostics. */
export function listTables(db: Database): string[] {
  return db
    .all(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    )
    .map((row) => String(row.name));
}
