/**
 * ZIP export / import (spec Section 3 invariant 4, Section 7.5).
 *
 * Export bundles a whole campaign — templates, entities, the scene tree with
 * tokens/drawings/pins, and every referenced binary — into `campaign.json` +
 * `assets/<id>.<ext>` inside a ZIP. Import rebuilds that state under brand new
 * UUIDs inside one SQLite transaction, refuses any archive entry that smells
 * like path traversal, and drops `custom` visibility (the source user ids do
 * not exist here, so keeping the mode would hide everything forever).
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import JSZip from 'jszip';
import {
  type CampaignExportBundle,
  type CampaignSettings,
  type CampaignSummaryDTO,
  type DrawingDTO,
  type EntityCategory,
  type EntityDTO,
  type EntityTemplateDTO,
  type ExportAssetDTO,
  type GridConfig,
  type FogState,
  type MapPinDTO,
  type SceneExportDTO,
  type TokenDTO,
  type TurnTrackerState,
  type VisibilityMode,
} from '@rpg-manager/shared';
import {
  generateDisplayToken,
  generateId,
  generateInviteCode,
} from '../auth/crypto.js';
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
  sqlToBool,
  text,
  type Database,
  type SqlRow,
} from '../db/sqlite.js';

/** The only bundle format this build understands. */
export const SUPPORTED_BUNDLE_VERSION = 1;

export class ExportImportError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ExportImportError';
    this.status = status;
    this.code = code;
  }
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/* --------------------------------------------------------------------------
 * Path helpers
 * ------------------------------------------------------------------------ */

function uploadsDirFor(dataDir: string): string {
  return resolve(dataDir, 'uploads');
}

/**
 * `true` for archive / rel paths that try to escape the uploads root: any `..`
 * segment, a leading `/` or `\`, or a `\` anywhere (zip Slip).
 */
export function isUnsafeArchivePath(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return true;
  if (raw.startsWith('/') || raw.startsWith('\\')) return true;
  if (raw.includes('\\')) return true;
  return raw.split('/').some((segment) => segment === '..');
}

/** Resolves a stored rel path, refusing anything outside `${dataDir}/uploads`. */
function resolveAssetDiskPath(dataDir: string, storageRelPath: string): string {
  const uploadsDir = uploadsDirFor(dataDir);
  const candidate = resolve(uploadsDir, storageRelPath);
  if (candidate !== uploadsDir && !candidate.startsWith(uploadsDir + sep)) {
    throw new ExportImportError(
      400,
      'unsafe_asset_path',
      'Asset path escapes the uploads directory',
    );
  }
  return candidate;
}

function extensionFromPath(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const base = raw.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot < 0 || dot === base.length - 1) return '';
  const ext = base.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : '';
}

function extensionForAsset(asset: {
  storageRelPath?: unknown;
  archivePath?: unknown;
  mimeType?: unknown;
}): string {
  return (
    extensionFromPath(asset.storageRelPath) ||
    extensionFromPath(asset.archivePath) ||
    MIME_EXTENSIONS[String(asset.mimeType ?? '').split(';')[0].trim().toLowerCase()] ||
    'bin'
  );
}

/** Filename shown in the browser's "save as" dialog. */
function exportFilename(campaignName: string, timestamp: string): string {
  const slug = campaignName
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const stamp = timestamp.slice(0, 19).replace(/[T:]/g, '-');
  return `rpg-manager-${slug || 'campaign'}-${stamp}.zip`;
}

/* --------------------------------------------------------------------------
 * Row readers
 * ------------------------------------------------------------------------ */

function readVisibilityMode(value: unknown): VisibilityMode {
  return value === 'all_players' || value === 'custom' || value === 'gm_only'
    ? value
    : 'gm_only';
}

function mapCampaignRow(row: SqlRow): CampaignSummaryDTO {
  const campaign: CampaignSummaryDTO = {
    id: text(row, 'id'),
    name: text(row, 'name'),
    description: optionalText(row, 'description') ?? '',
    ownerGmId: text(row, 'owner_gm_id'),
    activeSceneId: optionalText(row, 'active_scene_id'),
    settings: parseJson<CampaignSettings>(row.settings_json, DEFAULT_CAMPAIGN_SETTINGS),
    turnTracker: parseJson<TurnTrackerState>(row.turn_tracker_json, DEFAULT_TURN_TRACKER),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
  campaign.inviteCode = optionalText(row, 'invite_code') ?? '';
  campaign.displayToken = optionalText(row, 'display_token') ?? '';
  return campaign;
}

function mapTemplateForExport(
  db: Database,
  campaignId: string,
): EntityTemplateDTO[] {
  return db
    .all(
      `SELECT * FROM entity_templates WHERE campaign_id = ? ORDER BY created_at ASC, name ASC`,
      campaignId,
    )
    .map((row) => ({
      id: text(row, 'id'),
      campaignId: text(row, 'campaign_id'),
      name: text(row, 'name'),
      category: String(row.category ?? 'custom') as EntityCategory,
      description: optionalText(row, 'description') ?? '',
      schema: parseJson<unknown>(row.schema_json, []) as EntityTemplateDTO['schema'],
      isPreset: sqlToBool(row.is_preset),
      createdAt: text(row, 'created_at'),
      updatedAt: text(row, 'updated_at'),
    }));
}

function mapEntityForExport(db: Database, campaignId: string): EntityDTO[] {
  return db
    .all(
      `SELECT * FROM entities WHERE campaign_id = ? ORDER BY created_at ASC, name ASC`,
      campaignId,
    )
    .map((row) => ({
      id: text(row, 'id'),
      campaignId: text(row, 'campaign_id'),
      templateId: optionalText(row, 'template_id'),
      ownerUserId: optionalText(row, 'owner_user_id'),
      name: text(row, 'name'),
      category: String(row.category ?? 'custom') as EntityDTO['category'],
      portraitAssetId: optionalText(row, 'portrait_asset_id'),
      data: parseJson<Record<string, unknown>>(row.data_json, {}),
      gmNotes: optionalText(row, 'gm_notes') ?? '',
      tags: parseJson<string[]>(row.tags_json, []).filter(
        (tag): tag is string => typeof tag === 'string',
      ),
      visibilityMode: readVisibilityMode(row.visibility_mode),
      visibleOnDisplay: sqlToBool(row.visible_on_display),
      createdAt: text(row, 'created_at'),
      updatedAt: text(row, 'updated_at'),
    }));
}

function mapSceneForExport(db: Database, campaignId: string): SceneExportDTO[] {
  return db
    .all(
      `SELECT * FROM scenes WHERE campaign_id = ? ORDER BY sort_order ASC, created_at ASC`,
      campaignId,
    )
    .map((row) => ({
      id: text(row, 'id'),
      campaignId: text(row, 'campaign_id'),
      parentSceneId: optionalText(row, 'parent_scene_id'),
      name: text(row, 'name'),
      mapType: String(row.map_type ?? 'battle') as SceneExportDTO['mapType'],
      width: Number(row.width ?? 1920),
      height: Number(row.height ?? 1080),
      backgroundColor: optionalText(row, 'background_color') ?? '#0d1117',
      backgroundAssetId: optionalText(row, 'background_asset_id'),
      grid: parseJson<GridConfig>(row.grid_json, DEFAULT_GRID_CONFIG),
      fog: parseJson<FogState>(row.fog_json, DEFAULT_FOG_STATE),
      visibilityMode: readVisibilityMode(row.visibility_mode),
      visibleOnDisplay: sqlToBool(row.visible_on_display),
      sortOrder: Number(row.sort_order ?? 0),
      createdAt: text(row, 'created_at'),
      updatedAt: text(row, 'updated_at'),
    }));
}

function mapTokenForExport(db: Database, campaignId: string): TokenDTO[] {
  return db
    .all(
      `SELECT * FROM tokens WHERE campaign_id = ? ORDER BY created_at ASC, name ASC`,
      campaignId,
    )
    .map((row) => ({
      id: text(row, 'id'),
      campaignId: text(row, 'campaign_id'),
      sceneId: text(row, 'scene_id'),
      entityId: optionalText(row, 'entity_id'),
      ownerUserId: optionalText(row, 'owner_user_id'),
      name: text(row, 'name'),
      imageAssetId: optionalText(row, 'image_asset_id'),
      x: Number(row.x ?? 0),
      y: Number(row.y ?? 0),
      sizeCells: Number(row.size_cells ?? 1),
      rotation: Number(row.rotation ?? 0),
      color: optionalText(row, 'color') ?? '#38bdf8',
      showLabel: sqlToBool(row.show_label),
      locked: sqlToBool(row.locked),
      visibilityMode: readVisibilityMode(row.visibility_mode),
      visibleOnDisplay: sqlToBool(row.visible_on_display),
      meta: parseJson<Record<string, unknown>>(row.meta_json, {}),
      createdAt: text(row, 'created_at'),
      updatedAt: text(row, 'updated_at'),
    }));
}

function mapDrawingForExport(db: Database, campaignId: string): DrawingDTO[] {
  return db
    .all(
      `SELECT * FROM drawings WHERE campaign_id = ? ORDER BY created_at ASC`,
      campaignId,
    )
    .map((row) => ({
      id: text(row, 'id'),
      campaignId: text(row, 'campaign_id'),
      sceneId: text(row, 'scene_id'),
      createdByUserId: optionalText(row, 'created_by_user_id'),
      kind: String(row.kind ?? 'freehand') as DrawingDTO['kind'],
      data: parseJson<DrawingDTO['data']>(row.data_json, {
        stroke: '#f59e0b',
        strokeWidth: 2,
      }),
      visibilityMode: readVisibilityMode(row.visibility_mode),
      visibleOnDisplay: sqlToBool(row.visible_on_display),
      createdAt: text(row, 'created_at'),
    }));
}

function mapPinForExport(db: Database, campaignId: string): MapPinDTO[] {
  return db
    .all(
      `SELECT * FROM map_pins WHERE campaign_id = ? ORDER BY created_at ASC, label ASC`,
      campaignId,
    )
    .map((row) => ({
      id: text(row, 'id'),
      campaignId: text(row, 'campaign_id'),
      sceneId: text(row, 'scene_id'),
      x: Number(row.x ?? 0),
      y: Number(row.y ?? 0),
      label: text(row, 'label'),
      description: optionalText(row, 'description') ?? '',
      icon: optionalText(row, 'icon') ?? 'pin',
      color: optionalText(row, 'color') ?? '#f59e0b',
      linkType: String(row.link_type ?? 'none') as MapPinDTO['linkType'],
      targetSceneId: optionalText(row, 'target_scene_id'),
      targetEntityId: optionalText(row, 'target_entity_id'),
      visibilityMode: readVisibilityMode(row.visibility_mode),
      visibleOnDisplay: sqlToBool(row.visible_on_display),
      createdAt: text(row, 'created_at'),
    }));
}

/* --------------------------------------------------------------------------
 * Export
 * ------------------------------------------------------------------------ */

export interface ExportedZip {
  filename: string;
  buffer: Buffer;
}

/** Builds the campaign ZIP in memory. */
export async function exportCampaignZip(
  db: Database,
  dataDir: string,
  campaignId: string,
): Promise<ExportedZip> {
  const row = db.get('SELECT * FROM campaigns WHERE id = ?', campaignId);
  if (!row) {
    throw new ExportImportError(404, 'campaign_not_found', 'Campaign not found');
  }

  const campaign = mapCampaignRow(row);
  const assets: ExportAssetDTO[] = db
    .all('SELECT * FROM assets WHERE campaign_id = ? ORDER BY created_at ASC', campaignId)
    .map((asset) => {
      const storageRelPath = text(asset, 'storage_rel_path');
      return {
        id: text(asset, 'id'),
        campaignId: text(asset, 'campaign_id'),
        uploaderUserId: optionalText(asset, 'uploader_user_id'),
        originalName: text(asset, 'original_name'),
        mimeType: text(asset, 'mime_type'),
        sizeBytes: Number(asset.size_bytes ?? 0),
        storageRelPath,
        createdAt: text(asset, 'created_at'),
        archivePath: `assets/${text(asset, 'id')}.${extensionForAsset({
          storageRelPath,
          mimeType: text(asset, 'mime_type'),
        })}`,
      };
    });

  const bundle: CampaignExportBundle = {
    version: SUPPORTED_BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    campaign,
    // Template schemas are stored verbatim; import re-validates them.
    templates: mapTemplateForExport(db, campaignId),
    entities: mapEntityForExport(db, campaignId),
    scenes: mapSceneForExport(db, campaignId),
    tokens: mapTokenForExport(db, campaignId),
    drawings: mapDrawingForExport(db, campaignId),
    pins: mapPinForExport(db, campaignId),
    assets,
  };

  const zip = new JSZip();
  zip.file('campaign.json', `${JSON.stringify(bundle, null, 2)}\n`);

  for (const asset of assets) {
    let binary: Buffer;
    try {
      binary = await readFile(resolveAssetDiskPath(dataDir, asset.storageRelPath));
    } catch {
      // Metadata-only export: the import keeps the row but has no bytes to write.
      continue;
    }
    zip.file(asset.archivePath, binary);
  }

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  return {
    filename: exportFilename(campaign.name, bundle.exportedAt),
    buffer,
  };
}

/* --------------------------------------------------------------------------
 * Import
 * ------------------------------------------------------------------------ */

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function readOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readTimestamp(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

/**
 * `custom` rules reference source user ids that do not exist on this server,
 * so it would silently hide everything: demote to `gm_only`. The two coarse
 * modes are preserved as-is.
 */
function importVisibilityMode(value: unknown): VisibilityMode {
  const mode = readVisibilityMode(value);
  return mode === 'custom' ? 'gm_only' : mode;
}

function uniqueInviteCode(db: Database): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const code = generateInviteCode();
    if (!db.get('SELECT invite_code FROM campaigns WHERE invite_code = ?', code)) {
      return code;
    }
  }
  throw new ExportImportError(
    500,
    'invite_code_exhausted',
    'Unable to allocate a unique invite code',
  );
}

function uniqueDisplayToken(db: Database): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const token = generateDisplayToken();
    if (!db.get('SELECT display_token FROM campaigns WHERE display_token = ?', token)) {
      return token;
    }
  }
  throw new ExportImportError(
    500,
    'display_token_exhausted',
    'Unable to allocate a unique display token',
  );
}

interface PlannedAsset {
  newId: string;
  extension: string;
  /** Path of the binary inside the archive, `null` when the entry is missing. */
  lookupPath: string | null;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

/** Imports a bundle under fresh ids. Returns the new campaign summary. */
export async function importCampaignZip(
  db: Database,
  dataDir: string,
  ownerGmId: string,
  zipBuffer: Buffer,
): Promise<CampaignSummaryDTO> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(zipBuffer);
  } catch {
    throw new ExportImportError(
      400,
      'invalid_zip',
      'The upload is not a readable ZIP archive',
    );
  }

  // zip-slip guard: refuse the whole archive on the first hostile entry name.
  for (const path of Object.keys(zip.files)) {
    if (isUnsafeArchivePath(path)) {
      throw new ExportImportError(
        400,
        'unsafe_archive_entry',
        `Archive entry ${JSON.stringify(path)} is not allowed`,
      );
    }
  }

  const manifest = zip.files['campaign.json'];
  if (!manifest || manifest.dir) {
    throw new ExportImportError(
      400,
      'missing_manifest',
      'The archive does not contain campaign.json',
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(await manifest.async('string'));
  } catch {
    throw new ExportImportError(400, 'invalid_manifest', 'campaign.json is not valid JSON');
  }

  const bundle = asRecord(raw);
  if (bundle.version !== SUPPORTED_BUNDLE_VERSION) {
    throw new ExportImportError(
      400,
      'unsupported_bundle_version',
      `Bundle version ${JSON.stringify(String(bundle.version))} is not supported (expected ${SUPPORTED_BUNDLE_VERSION})`,
    );
  }

  if (!db.get('SELECT id FROM users WHERE id = ?', ownerGmId)) {
    throw new ExportImportError(404, 'owner_not_found', 'Importing user no longer exists');
  }

  const source = asRecord(bundle.campaign);
  const templates = asArray<Record<string, unknown>>(bundle.templates);
  const entities = asArray<Record<string, unknown>>(bundle.entities);
  const scenes = asArray<Record<string, unknown>>(bundle.scenes);
  const tokens = asArray<Record<string, unknown>>(bundle.tokens);
  const drawings = asArray<Record<string, unknown>>(bundle.drawings);
  const pins = asArray<Record<string, unknown>>(bundle.pins);
  const assets = asArray<Record<string, unknown>>(bundle.assets);

  /* ----------------------------------------------------------------------
   * Fresh ids for everything (spec 7.5)
   * -------------------------------------------------------------------- */
  const newCampaignId = generateId();
  const templateIds = new Map<string, string>();
  const entityIds = new Map<string, string>();
  const sceneIds = new Map<string, string>();
  const tokenIds = new Map<string, string>();
  const drawingIds = new Map<string, string>();
  const pinIds = new Map<string, string>();
  const assetIds = new Map<string, string>();

  const plannedAssets: PlannedAsset[] = [];
  for (const asset of assets) {
    const oldId = readOptionalString(asset.id);
    if (!oldId) continue;
    const newId = generateId();
    assetIds.set(oldId, newId);
    const archivePath = readString(asset.archivePath);
    const extension = extensionForAsset(asset);
    const lookup =
      archivePath && !isUnsafeArchivePath(archivePath)
        ? archivePath
        : `assets/${oldId}.${extension}`;
    const entry = zip.files[lookup];
    plannedAssets.push({
      newId,
      extension,
      lookupPath: entry && !entry.dir ? lookup : null,
      originalName: readString(asset.originalName, 'asset'),
      mimeType: readString(asset.mimeType, 'application/octet-stream'),
      sizeBytes: readNumber(asset.sizeBytes, 0),
      createdAt: readTimestamp(asset.createdAt, new Date().toISOString()),
    });
  }

  for (const template of templates) {
    const oldId = readOptionalString(template.id);
    if (oldId) templateIds.set(oldId, generateId());
  }
  for (const entity of entities) {
    const oldId = readOptionalString(entity.id);
    if (oldId) entityIds.set(oldId, generateId());
  }
  for (const scene of scenes) {
    const oldId = readOptionalString(scene.id);
    if (oldId) sceneIds.set(oldId, generateId());
  }
  for (const token of tokens) {
    const oldId = readOptionalString(token.id);
    if (oldId) tokenIds.set(oldId, generateId());
  }
  for (const drawing of drawings) {
    const oldId = readOptionalString(drawing.id);
    if (oldId) drawingIds.set(oldId, generateId());
  }
  for (const pin of pins) {
    const oldId = readOptionalString(pin.id);
    if (oldId) pinIds.set(oldId, generateId());
  }

  const mapTemplateId = (value: unknown): string | null =>
    (readOptionalString(value) && templateIds.get(readString(value))) || null;
  const mapEntityId = (value: unknown): string | null =>
    (readOptionalString(value) && entityIds.get(readString(value))) || null;
  const mapSceneId = (value: unknown): string | null =>
    (readOptionalString(value) && sceneIds.get(readString(value))) || null;
  const mapTokenId = (value: unknown): string | null =>
    (readOptionalString(value) && tokenIds.get(readString(value))) || null;
  const mapAssetId = (value: unknown): string | null =>
    (readOptionalString(value) && assetIds.get(readString(value))) || null;

  const now = new Date().toISOString();
  const campaignName = readString(source.name, 'Imported Campaign').slice(0, 120) || 'Imported Campaign';
  const description = readString(source.description, '');
  const settingsSource = asRecord(source.settings);
  const settings: CampaignSettings = {
    allowPlayerMapBrowse: readBoolean(
      settingsSource.allowPlayerMapBrowse,
      DEFAULT_CAMPAIGN_SETTINGS.allowPlayerMapBrowse,
    ),
    allowPlayerDrawing: readBoolean(
      settingsSource.allowPlayerDrawing,
      DEFAULT_CAMPAIGN_SETTINGS.allowPlayerDrawing,
    ),
  };
  // Entity & token ids were all allocated above, so the turn tracker can be
  // sanitized against the fresh UUID maps: stale `cpr-*` / source ids never
  // survive the import (`null` when absent or unmatched), `round` clamps to
  // at least 1 and every entry is coerced back to the canonical shape.
  const turnTrackerSource = asRecord(source.turnTracker);
  const turnEntriesSource: unknown[] | null = Array.isArray(
    turnTrackerSource.entries,
  )
    ? turnTrackerSource.entries
    : null;
  const turnTracker: TurnTrackerState = {
    round: Math.max(
      1,
      Math.floor(readNumber(turnTrackerSource.round, DEFAULT_TURN_TRACKER.round)),
    ),
    visibleToPlayers: readBoolean(
      turnTrackerSource.visibleToPlayers,
      DEFAULT_TURN_TRACKER.visibleToPlayers,
    ),
    visibleOnDisplay: readBoolean(
      turnTrackerSource.visibleOnDisplay,
      DEFAULT_TURN_TRACKER.visibleOnDisplay,
    ),
    entries: turnEntriesSource
      ? turnEntriesSource.map((raw) => {
          const entry = asRecord(raw);
          return {
            id: readString(entry.id) || generateId(),
            label: readString(entry.label),
            initiative: readNumber(entry.initiative, 0),
            entityId: mapEntityId(entry.entityId),
            tokenId: mapTokenId(entry.tokenId),
            visibleToPlayers: readBoolean(entry.visibleToPlayers, false),
            active: readBoolean(entry.active, false),
          };
        })
      : DEFAULT_TURN_TRACKER.entries,
  };

  const inviteCode = uniqueInviteCode(db);
  const displayToken = uniqueDisplayToken(db);
  const createdAt = readTimestamp(source.createdAt, now);

  /* ----------------------------------------------------------------------
   * Binaries first, then one atomic insert pass (spec 7.5)
   * -------------------------------------------------------------------- */
  const campaignUploads = join(uploadsDirFor(dataDir), newCampaignId);
  await mkdir(campaignUploads, { recursive: true });

  const assetFiles: Array<{ asset: PlannedAsset; targetPath: string; binary: Buffer | null }> = [];
  try {
    for (const asset of plannedAssets) {
      const targetPath = join(campaignUploads, `${asset.newId}.${asset.extension}`);
      let binary: Buffer | null = null;
      if (asset.lookupPath) {
        binary = await zip.files[asset.lookupPath]!.async('nodebuffer');
      }
      if (binary) await writeFile(targetPath, binary);
      assetFiles.push({ asset, targetPath, binary });
    }

    db.transaction((trx) => {
      trx
        .prepare(
          `INSERT INTO campaigns
             (id, name, description, owner_gm_id, invite_code, display_token,
              active_scene_id, turn_tracker_json, settings_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        )
        .run(
          newCampaignId,
          campaignName,
          description,
          ownerGmId,
          inviteCode,
          displayToken,
          jsonToSql(turnTracker),
          jsonToSql(settings),
          createdAt,
          now,
        );

      trx
        .prepare(
          `INSERT INTO campaign_members (campaign_id, user_id, role, joined_at)
           VALUES (?, ?, 'gm', ?)`,
        )
        .run(newCampaignId, ownerGmId, now);

      const insertTemplate = trx.prepare(
        `INSERT INTO entity_templates
           (id, campaign_id, name, category, description, schema_json, is_preset, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const template of templates) {
        const oldId = readOptionalString(template.id);
        const newId = oldId ? templateIds.get(oldId) : undefined;
        if (!newId) continue;
        const category = readString(template.category, 'custom');
        insertTemplate.run(
          newId,
          newCampaignId,
          readString(template.name, 'Template').slice(0, 120) || 'Template',
          ['character', 'npc', 'item', 'location', 'faction', 'custom'].includes(category)
            ? category
            : 'custom',
          readString(template.description, ''),
          jsonToSql(Array.isArray(template.schema) ? template.schema : []),
          boolToSql(readBoolean(template.isPreset, false)),
          readTimestamp(template.createdAt, now),
          readTimestamp(template.updatedAt, now),
        );
      }

      const insertAsset = trx.prepare(
        `INSERT INTO assets
           (id, campaign_id, uploader_user_id, original_name, mime_type, size_bytes, storage_rel_path, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
      );
      for (const { asset, binary } of assetFiles) {
        insertAsset.run(
          asset.newId,
          newCampaignId,
          asset.originalName.slice(0, 180) || 'asset',
          asset.mimeType,
          binary !== null ? binary.byteLength : asset.sizeBytes,
          `${newCampaignId}/${asset.newId}.${asset.extension}`,
          asset.createdAt,
        );
      }

      const insertEntity = trx.prepare(
        `INSERT INTO entities
           (id, campaign_id, template_id, owner_user_id, name, category, portrait_asset_id,
            data_json, gm_notes, tags_json, visibility_mode, visible_on_display, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const entity of entities) {
        const oldId = readOptionalString(entity.id);
        const newId = oldId ? entityIds.get(oldId) : undefined;
        if (!newId) continue;
        const category = readString(entity.category, 'custom');
        const tags = Array.isArray(entity.tags)
          ? entity.tags.filter((tag): tag is string => typeof tag === 'string')
          : [];
        insertEntity.run(
          newId,
          newCampaignId,
          mapTemplateId(entity.templateId),
          readString(entity.name, 'Entity').slice(0, 200) || 'Entity',
          ['character', 'npc', 'item', 'location', 'faction', 'custom'].includes(category)
            ? category
            : 'custom',
          mapAssetId(entity.portraitAssetId),
          jsonToSql(asRecord(entity.data)),
          readString(entity.gmNotes, ''),
          jsonToSql(tags),
          importVisibilityMode(entity.visibilityMode),
          boolToSql(readBoolean(entity.visibleOnDisplay, false)),
          readTimestamp(entity.createdAt, now),
          readTimestamp(entity.updatedAt, now),
        );
      }

      // Parents can appear after children in the manifest, so insert the whole
      // tree first and wire `parent_scene_id` in a second pass.
      const insertScene = trx.prepare(
        `INSERT INTO scenes
           (id, campaign_id, parent_scene_id, name, map_type, width, height, background_color,
            background_asset_id, grid_json, fog_json, visibility_mode, visible_on_display,
            sort_order, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const sceneParents: Array<{ newId: string; parentId: string | null }> = [];
      for (const scene of scenes) {
        const oldId = readOptionalString(scene.id);
        const newId = oldId ? sceneIds.get(oldId) : undefined;
        if (!newId) continue;
        const mapType = readString(scene.mapType, 'battle');
        insertScene.run(
          newId,
          newCampaignId,
          readString(scene.name, 'Scene').slice(0, 120) || 'Scene',
          ['world', 'battle', 'theater'].includes(mapType) ? mapType : 'battle',
          readNumber(scene.width, 1920),
          readNumber(scene.height, 1080),
          readString(scene.backgroundColor, '#0d1117'),
          mapAssetId(scene.backgroundAssetId),
          jsonToSql({ ...DEFAULT_GRID_CONFIG, ...asRecord(scene.grid) }),
          jsonToSql({ ...DEFAULT_FOG_STATE, ...asRecord(scene.fog) }),
          importVisibilityMode(scene.visibilityMode),
          boolToSql(readBoolean(scene.visibleOnDisplay, false)),
          readNumber(scene.sortOrder, 0),
          readTimestamp(scene.createdAt, now),
          readTimestamp(scene.updatedAt, now),
        );
        sceneParents.push({ newId, parentId: mapSceneId(scene.parentSceneId) });
      }
      const updateSceneParent = trx.prepare(
        'UPDATE scenes SET parent_scene_id = ? WHERE id = ? AND campaign_id = ?',
      );
      for (const { newId, parentId } of sceneParents) {
        // Self-parenting is impossible; a missing parent degrades to a root.
        updateSceneParent.run(parentId && parentId !== newId ? parentId : null, newId, newCampaignId);
      }

      const insertToken = trx.prepare(
        `INSERT INTO tokens
           (id, campaign_id, scene_id, entity_id, owner_user_id, name, image_asset_id, x, y,
            size_cells, rotation, color, show_label, locked, visibility_mode, visible_on_display,
            meta_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const token of tokens) {
        const oldId = readOptionalString(token.id);
        const newId = oldId ? tokenIds.get(oldId) : undefined;
        const sceneId = mapSceneId(token.sceneId);
        if (!newId || !sceneId) continue;
        insertToken.run(
          newId,
          newCampaignId,
          sceneId,
          mapEntityId(token.entityId),
          readString(token.name, 'Token').slice(0, 120) || 'Token',
          mapAssetId(token.imageAssetId),
          readNumber(token.x, 0),
          readNumber(token.y, 0),
          readNumber(token.sizeCells, 1),
          readNumber(token.rotation, 0),
          readString(token.color, '#38bdf8'),
          boolToSql(readBoolean(token.showLabel, true)),
          boolToSql(readBoolean(token.locked, false)),
          importVisibilityMode(token.visibilityMode),
          boolToSql(readBoolean(token.visibleOnDisplay, false)),
          jsonToSql(asRecord(token.meta)),
          readTimestamp(token.createdAt, now),
          readTimestamp(token.updatedAt, now),
        );
      }

      const insertDrawing = trx.prepare(
        `INSERT INTO drawings
           (id, campaign_id, scene_id, created_by_user_id, kind, data_json,
            visibility_mode, visible_on_display, created_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      );
      for (const drawing of drawings) {
        const oldId = readOptionalString(drawing.id);
        const newId = oldId ? drawingIds.get(oldId) : undefined;
        const sceneId = mapSceneId(drawing.sceneId);
        if (!newId || !sceneId) continue;
        const kind = readString(drawing.kind, 'freehand');
        insertDrawing.run(
          newId,
          newCampaignId,
          sceneId,
          ['freehand', 'rect', 'circle', 'arrow', 'text'].includes(kind) ? kind : 'freehand',
          jsonToSql(asRecord(drawing.data)),
          importVisibilityMode(drawing.visibilityMode),
          boolToSql(readBoolean(drawing.visibleOnDisplay, true)),
          readTimestamp(drawing.createdAt, now),
        );
      }

      const insertPin = trx.prepare(
        `INSERT INTO map_pins
           (id, campaign_id, scene_id, x, y, label, description, icon, color, link_type,
            target_scene_id, target_entity_id, visibility_mode, visible_on_display, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const pin of pins) {
        const oldId = readOptionalString(pin.id);
        const newId = oldId ? pinIds.get(oldId) : undefined;
        const sceneId = mapSceneId(pin.sceneId);
        if (!newId || !sceneId) continue;
        const linkType = readString(pin.linkType, 'none');
        insertPin.run(
          newId,
          newCampaignId,
          sceneId,
          readNumber(pin.x, 0),
          readNumber(pin.y, 0),
          readString(pin.label, 'Pin').slice(0, 120) || 'Pin',
          readString(pin.description, ''),
          readString(pin.icon, 'pin').slice(0, 40),
          readString(pin.color, '#f59e0b'),
          ['none', 'scene', 'entity'].includes(linkType) ? linkType : 'none',
          mapSceneId(pin.targetSceneId),
          mapEntityId(pin.targetEntityId),
          importVisibilityMode(pin.visibilityMode),
          boolToSql(readBoolean(pin.visibleOnDisplay, false)),
          readTimestamp(pin.createdAt, now),
        );
      }

      const activeSceneId = mapSceneId(source.activeSceneId);
      if (activeSceneId) {
        trx
          .prepare('UPDATE campaigns SET active_scene_id = ? WHERE id = ?')
          .run(activeSceneId, newCampaignId);
      }
    });
  } catch (error) {
    await rm(campaignUploads, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof ExportImportError) throw error;
    throw new ExportImportError(
      500,
      'import_failed',
      `The campaign could not be imported: ${(error as Error)?.message ?? 'unknown error'}`,
    );
  }

  return {
    id: newCampaignId,
    name: campaignName,
    description,
    ownerGmId,
    activeSceneId: mapSceneId(source.activeSceneId),
    settings,
    turnTracker,
    inviteCode,
    displayToken,
    createdAt,
    updatedAt: now,
  };
}
