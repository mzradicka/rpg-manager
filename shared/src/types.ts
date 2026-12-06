/**
 * Canonical data-transfer objects shared by the server, client and tests.
 *
 * Dates are ISO-8601 strings. Mutable JSON columns are exposed as typed
 * structures so every package agrees on the exact shape persisted on disk.
 */

/* --------------------------------------------------------------------------
 * Users & visibility
 * ------------------------------------------------------------------------ */

export type UserRole = 'gm' | 'player';

export interface UserDTO {
  id: string;
  username: string;
  role: UserRole;
  createdAt: string;
}

export type VisibilityMode = 'gm_only' | 'all_players' | 'custom';

export interface VisibilityRuleDTO {
  userId: string;
  canView: boolean;
  canEdit: boolean;
}

export type VisibilityTargetType =
  | 'scene'
  | 'entity'
  | 'token'
  | 'drawing'
  | 'map_pin';

/* --------------------------------------------------------------------------
 * Templates
 * ------------------------------------------------------------------------ */

export type EntityCategory =
  | 'character'
  | 'npc'
  | 'item'
  | 'location'
  | 'faction'
  | 'custom';

export type FieldType =
  | 'text'
  | 'textarea'
  | 'number'
  | 'resource'
  | 'boolean'
  | 'select'
  | 'tags'
  | 'inventory'
  | 'dice_expr';

export interface TemplateField {
  /** Stable slug, `^[a-zA-Z0-9_]+$`. */
  key: string;
  label: string;
  type: FieldType;
  /** Choices for `select` fields. */
  options?: string[];
  /** Suffix rendered after numeric values (e.g. `kg`, `m`). */
  unit?: string;
  min?: number;
  max?: number;
  placeholder?: string;
  helpText?: string;
  defaultValue?: unknown;
}

export interface TemplateSection {
  id: string;
  title: string;
  columns?: 1 | 2 | 3;
  fields: TemplateField[];
}

export interface EntityTemplateDTO {
  id: string;
  campaignId: string;
  name: string;
  category: EntityCategory;
  description: string;
  schema: TemplateSection[];
  isPreset: boolean;
  createdAt: string;
  updatedAt: string;
}

/* --------------------------------------------------------------------------
 * Entity values
 * ------------------------------------------------------------------------ */

export interface InventoryItem {
  id: string;
  name: string;
  quantity: number;
  weight?: number;
  equipped?: boolean;
  notes?: string;
}

export interface ResourceValue {
  current: number;
  max: number;
}

export interface EntityDTO {
  id: string;
  campaignId: string;
  templateId: string | null;
  ownerUserId: string | null;
  name: string;
  category: EntityCategory;
  portraitAssetId: string | null;
  data: Record<string, unknown>;
  /** Private GM-only notes. Stripped for players and displays. */
  gmNotes?: string;
  tags: string[];
  visibilityMode: VisibilityMode;
  visibleOnDisplay: boolean;
  createdAt: string;
  updatedAt: string;
}

/* --------------------------------------------------------------------------
 * Grid & fog
 * ------------------------------------------------------------------------ */

export type GridType = 'none' | 'square' | 'hex_pointy' | 'hex_flat';

export interface GridConfig {
  type: GridType;
  /** Cell width/height in pixels (hex circumradius for hex grids). */
  cellSize: number;
  offsetX: number;
  offsetY: number;
  color: string;
  /** 0..1 */
  opacity: number;
  snap: boolean;
  showCoordinates: boolean;
}

export type FogOperation =
  | {
      id: string;
      mode: 'reveal' | 'hide';
      shape: 'rect';
      x: number;
      y: number;
      width: number;
      height: number;
    }
  | {
      id: string;
      mode: 'reveal' | 'hide';
      shape: 'circle';
      cx: number;
      cy: number;
      r: number;
    }
  | {
      id: string;
      mode: 'reveal' | 'hide';
      shape: 'polygon';
      /** Flat `[x0, y0, x1, y1, ...]`. */
      points: number[];
    }
  | {
      id: string;
      mode: 'reveal' | 'hide';
      shape: 'brush';
      /** Flat `[x0, y0, x1, y1, ...]` centreline. */
      points: number[];
      radius: number;
    };

export interface FogState {
  enabled: boolean;
  defaultHidden: boolean;
  operations: FogOperation[];
}

/* --------------------------------------------------------------------------
 * Scenes
 * ------------------------------------------------------------------------ */

export type MapType = 'world' | 'battle' | 'theater';

export interface SceneSummaryDTO {
  id: string;
  campaignId: string;
  parentSceneId: string | null;
  name: string;
  mapType: MapType;
  width: number;
  height: number;
  backgroundColor: string;
  backgroundAssetId: string | null;
  visibilityMode: VisibilityMode;
  visibleOnDisplay: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface SceneDetailDTO extends SceneSummaryDTO {
  grid: GridConfig;
  fog: FogState;
  tokens: TokenDTO[];
  drawings: DrawingDTO[];
  pins: MapPinDTO[];
}

/* --------------------------------------------------------------------------
 * Tokens
 * ------------------------------------------------------------------------ */

export interface TokenDTO {
  id: string;
  campaignId: string;
  sceneId: string;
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
  createdAt: string;
  updatedAt: string;
}

export interface UpsertTokenInput {
  id?: string;
  entityId?: string | null;
  ownerUserId?: string | null;
  name: string;
  imageAssetId?: string | null;
  x: number;
  y: number;
  sizeCells?: number;
  rotation?: number;
  color?: string;
  showLabel?: boolean;
  locked?: boolean;
  visibilityMode?: VisibilityMode;
  visibleOnDisplay?: boolean;
  meta?: Record<string, unknown>;
}

/* --------------------------------------------------------------------------
 * Drawings
 * ------------------------------------------------------------------------ */

export type DrawingKind = 'freehand' | 'rect' | 'circle' | 'arrow' | 'text';

export interface DrawingData {
  /** Polyline points for `freehand` and `arrow` (flat `[x0, y0, ...]`). */
  points?: number[];
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  radius?: number;
  text?: string;
  fontSize?: number;
  stroke: string;
  strokeWidth: number;
  fill?: string;
  /** 0..1 */
  opacity?: number;
}

export interface DrawingDTO {
  id: string;
  campaignId: string;
  sceneId: string;
  createdByUserId: string | null;
  kind: DrawingKind;
  data: DrawingData;
  visibilityMode: VisibilityMode;
  visibleOnDisplay: boolean;
  createdAt: string;
}

export interface CreateDrawingInput {
  id?: string;
  kind: DrawingKind;
  data: DrawingData;
  visibilityMode?: VisibilityMode;
  visibleOnDisplay?: boolean;
}

/* --------------------------------------------------------------------------
 * Map pins
 * ------------------------------------------------------------------------ */

export type PinLinkType = 'none' | 'scene' | 'entity';

export interface MapPinDTO {
  id: string;
  campaignId: string;
  sceneId: string;
  x: number;
  y: number;
  label: string;
  description: string;
  icon: string;
  color: string;
  linkType: PinLinkType;
  targetSceneId: string | null;
  targetEntityId: string | null;
  visibilityMode: VisibilityMode;
  visibleOnDisplay: boolean;
  createdAt: string;
}

export interface UpsertPinInput {
  id?: string;
  x: number;
  y: number;
  label: string;
  description?: string;
  icon?: string;
  color?: string;
  linkType?: PinLinkType;
  targetSceneId?: string | null;
  targetEntityId?: string | null;
  visibilityMode?: VisibilityMode;
  visibleOnDisplay?: boolean;
}

/* --------------------------------------------------------------------------
 * Turn tracker & campaigns
 * ------------------------------------------------------------------------ */

export interface TurnEntry {
  id: string;
  label: string;
  initiative: number;
  entityId?: string | null;
  tokenId?: string | null;
  visibleToPlayers: boolean;
  active: boolean;
}

export interface TurnTrackerState {
  round: number;
  visibleToPlayers: boolean;
  visibleOnDisplay: boolean;
  entries: TurnEntry[];
}

export interface CampaignSettings {
  allowPlayerMapBrowse: boolean;
  allowPlayerDrawing: boolean;
}

export interface CampaignSummaryDTO {
  id: string;
  name: string;
  description: string;
  ownerGmId: string;
  activeSceneId: string | null;
  settings: CampaignSettings;
  turnTracker: TurnTrackerState;
  /** Only included for GM viewers. */
  inviteCode?: string;
  /** Only included for GM viewers. */
  displayToken?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CampaignMemberDTO {
  userId: string;
  username: string;
  role: UserRole;
  joinedAt: string;
}

/* --------------------------------------------------------------------------
 * Projected state
 * ------------------------------------------------------------------------ */

export interface ProjectedCampaignState {
  campaign: CampaignSummaryDTO;
  activeSceneId: string | null;
  watchedSceneId: string | null;
  scenes: SceneSummaryDTO[];
  activeScene: SceneDetailDTO | null;
  entities: EntityDTO[];
  templates: EntityTemplateDTO[];
  members?: CampaignMemberDTO[];
  viewerRole: 'gm' | 'player' | 'display';
}

/* --------------------------------------------------------------------------
 * WebSocket messages (Section 4 of the spec)
 * ------------------------------------------------------------------------ */

export type ClientWsMessage =
  | { type: 'ping' }
  | { type: 'gm:watch_scene'; sceneId: string | null }
  | {
      type: 'scene:activate';
      sceneId: string;
      publishToPlayers?: boolean;
      publishToDisplay?: boolean;
    }
  | { type: 'token:upsert'; sceneId: string; token: UpsertTokenInput }
  | {
      type: 'token:move';
      sceneId: string;
      tokenId: string;
      x: number;
      y: number;
    }
  | { type: 'token:delete'; sceneId: string; tokenId: string }
  | { type: 'drawing:add'; sceneId: string; drawing: CreateDrawingInput }
  | { type: 'drawing:delete'; sceneId: string; drawingId: string }
  | { type: 'pin:upsert'; sceneId: string; pin: UpsertPinInput }
  | { type: 'pin:delete'; sceneId: string; pinId: string }
  | { type: 'fog:op'; sceneId: string; operation: FogOperation }
  | {
      type: 'fog:update';
      sceneId: string;
      enabled: boolean;
      defaultHidden: boolean;
      operations?: FogOperation[];
    }
  | { type: 'turn_tracker:update'; tracker: TurnTrackerState }
  | {
      type: 'display:viewport';
      sceneId: string;
      x: number;
      y: number;
      scale: number;
    };

export type ServerWsMessage =
  | { type: 'pong' }
  | { type: 'state:snapshot'; state: ProjectedCampaignState }
  | {
      type: 'scene:updated';
      scene: SceneDetailDTO | null;
      activeSceneId: string | null;
    }
  | {
      type: 'token:moved';
      sceneId: string;
      tokenId: string;
      x: number;
      y: number;
    }
  | { type: 'turn_tracker:updated'; tracker: TurnTrackerState }
  | { type: 'entity:updated'; entityId: string }
  | {
      type: 'display:viewport';
      sceneId: string;
      x: number;
      y: number;
      scale: number;
    }
  | { type: 'error'; code: string; message: string };

/* --------------------------------------------------------------------------
 * Assets & export bundles
 * ------------------------------------------------------------------------ */

export interface AssetDTO {
  id: string;
  campaignId: string;
  uploaderUserId: string | null;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  storageRelPath: string;
  createdAt: string;
}

export interface ExportAssetDTO extends AssetDTO {
  /** Path of the binary inside the ZIP archive. */
  archivePath: string;
}

/** A scene without its child collections, which are exported separately. */
export type SceneExportDTO = Omit<
  SceneDetailDTO,
  'tokens' | 'drawings' | 'pins'
>;

export interface CampaignExportBundle {
  version: 1;
  exportedAt: string;
  campaign: CampaignSummaryDTO;
  templates: EntityTemplateDTO[];
  entities: EntityDTO[];
  scenes: SceneExportDTO[];
  tokens: TokenDTO[];
  drawings: DrawingDTO[];
  pins: MapPinDTO[];
  assets: ExportAssetDTO[];
}

/* --------------------------------------------------------------------------
 * AI Assistant (BYOK)
 * ------------------------------------------------------------------------ */

/** Saved provider configuration. The raw key never leaves the server. */
export interface AiConfigDTO {
  /** `baseUrl` + `model` present and a key stored (or a local base URL). */
  configured: boolean;
  providerName: string;
  baseUrl: string;
  model: string;
  /** `''`, `'****'`, or `${prefix}...${last4}` — never the raw key. */
  apiKeyMasked: string;
  hasApiKey: boolean;
  systemPrompt: string;
  updatedAt: string | null;
}

export interface UpdateAiConfigInput {
  providerName?: string;
  baseUrl: string;
  model: string;
  /** Omit or blank to keep saved key; pass `"clear"` or `clearApiKey: true` to clear. */
  apiKey?: string;
  clearApiKey?: boolean;
  systemPrompt?: string;
}

/** Ad-hoc probe payload; every field overrides the saved config. */
export interface AiTestRequest {
  providerName?: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

export interface AiTestResult {
  ok: boolean;
  /** Model ids when the provider answered `GET /models`. */
  models?: string[];
  /** Sanitized upstream error — never contains the API key. */
  error?: string;
}

export interface AiChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiChatRequest {
  /** 1-40 entries; `'system'` roles are rejected server-side. */
  messages: AiChatMessage[];
  /** Default `true`; `false` sends only the conversation, no campaign state. */
  includeCampaignContext?: boolean;
}

export interface AiChatUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface AiChatResponse {
  reply: string;
  model?: string;
  usage?: AiChatUsage;
}

/* --------------------------------------------------------------------------
 * Auth lifecycle & member management
 * ------------------------------------------------------------------------ */

export interface AuthStatusDTO {
  initialized: boolean;
  allowGmSignup: boolean;
  cookieSecure: boolean;
}

export interface ChangePasswordInput {
  currentPassword: string;
  newPassword: string;
}

export interface UpdateMemberRoleInput {
  role: UserRole;
}
