/**
 * Typed REST client for the rpg-manager API (spec Section 4).
 *
 * Every request is cookie-authenticated (`credentials: 'include'`); the server
 * owns session state in the httpOnly `rpg_session` cookie. Responses are
 * normalised into the canonical DTOs exported by `@rpg-manager/shared`.
 */

import type {
  AiChatRequest,
  AiChatResponse,
  AiConfigDTO,
  AiTestRequest,
  AiTestResult,
  AssetDTO,
  AuthStatusDTO,
  CampaignMemberDTO,
  CampaignSettings,
  CampaignSummaryDTO,
  ChangePasswordInput,
  CreateDrawingInput,
  DrawingDTO,
  EntityCategory,
  EntityDTO,
  EntityTemplateDTO,
  FogState,
  GridConfig,
  MapPinDTO,
  MapType,
  ProjectedCampaignState,
  SceneDetailDTO,
  SceneSummaryDTO,
  TemplateSection,
  TokenDTO,
  TurnTrackerState,
  UpdateAiConfigInput,
  UpdateMemberRoleInput,
  UpsertPinInput,
  UpsertTokenInput,
  UserDTO,
  UserRole,
  VisibilityMode,
  VisibilityRuleDTO,
  VisibilityTargetType,
} from '@rpg-manager/shared';

/* --------------------------------------------------------------------------
 * Transport
 * ------------------------------------------------------------------------ */

/** Browser-relative API root. Vite proxies this to the Fastify server. */
export const API_BASE = '/api';

/** Normalised API failure carrying the server's status/code/message. */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

interface ErrorBody {
  error?: unknown;
  message?: unknown;
}

function endpoint(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  if (path.startsWith(`${API_BASE}/`) || path === API_BASE) return path;
  return `${API_BASE}${path.startsWith('/') ? '' : '/'}${path}`;
}

async function toApiError(response: Response): Promise<ApiError> {
  let body: ErrorBody | null = null;
  try {
    const raw = await response.text();
    if (raw) body = JSON.parse(raw) as ErrorBody;
  } catch {
    body = null;
  }

  const code =
    typeof body?.error === 'string' && body.error.length > 0
      ? body.error
      : undefined;
  const message =
    typeof body?.message === 'string' && body.message.length > 0
      ? body.message
      : `Request failed with status ${response.status}`;

  return new ApiError(response.status, message, code);
}

/**
 * Low-level fetch wrapper. JSON bodies are encoded automatically; `FormData`
 * is passed through untouched so the browser can set the multipart boundary.
 */
export async function apiRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  const body = init.body;

  if (
    body !== undefined &&
    body !== null &&
    !(body instanceof FormData) &&
    typeof body === 'string' &&
    !headers.has('Content-Type')
  ) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(endpoint(path), {
    credentials: 'include',
    ...init,
    headers,
  });

  if (!response.ok) {
    throw await toApiError(response);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const raw = await response.text();
  if (!raw) return undefined as T;
  return JSON.parse(raw) as T;
}

/** JSON convenience wrapper used by every RPC-shaped endpoint below. */
function jsonRequest<T>(
  path: string,
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  body?: unknown,
): Promise<T> {
  return apiRequest<T>(path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

/* --------------------------------------------------------------------------
 * Shared request/response contracts
 * ------------------------------------------------------------------------ */

export interface UserResponse {
  user: UserDTO;
}

export interface RegisterInput {
  username: string;
  password: string;
  role?: UserRole;
}

export interface LoginInput {
  username: string;
  password: string;
}

export interface CreateCampaignInput {
  name: string;
  description?: string;
  seedPresets?: boolean;
}

export interface UpdateCampaignInput {
  name?: string;
  description?: string;
  settings?: Partial<CampaignSettings>;
  turnTracker?: Partial<TurnTrackerState>;
}

export interface CampaignListResponse {
  campaigns: CampaignSummaryDTO[];
}

export interface CampaignResponse {
  campaign: CampaignSummaryDTO;
}

export interface CampaignDetailResponse extends CampaignResponse {
  members: CampaignMemberDTO[];
}

export interface AssetResponse {
  asset: AssetDTO;
}

export interface CreateTemplateInput {
  name: string;
  category: EntityCategory;
  description?: string;
  schema: TemplateSection[];
}

export type UpdateTemplateInput = Partial<CreateTemplateInput>;

export interface TemplateListResponse {
  templates: EntityTemplateDTO[];
}

export interface TemplateResponse {
  template: EntityTemplateDTO;
}

export interface CreateEntityInput {
  templateId?: string | null;
  ownerUserId?: string | null;
  name: string;
  category?: EntityCategory;
  portraitAssetId?: string | null;
  data?: Record<string, unknown>;
  gmNotes?: string;
  tags?: string[];
  visibilityMode?: VisibilityMode;
  visibleOnDisplay?: boolean;
}

export type UpdateEntityInput = Partial<CreateEntityInput>;

export interface EntityListResponse {
  entities: EntityDTO[];
}

export interface EntityResponse {
  entity: EntityDTO;
}

export interface VisibilityTargetState {
  targetType: VisibilityTargetType;
  targetId: string;
  visibilityMode: VisibilityMode;
  visibleOnDisplay: boolean;
  rules: VisibilityRuleDTO[];
}

export interface SetVisibilityInput {
  targetType: VisibilityTargetType;
  targetId: string;
  visibilityMode: VisibilityMode;
  visibleOnDisplay: boolean;
  rules: VisibilityRuleDTO[];
}

export interface VisibilityResponse {
  visibility: VisibilityTargetState;
}

export interface CreateSceneInput {
  name?: string;
  parentSceneId?: string | null;
  mapType?: MapType;
  width?: number;
  height?: number;
  backgroundColor?: string;
  backgroundAssetId?: string | null;
  grid?: GridConfig;
  fog?: FogState;
  visibilityMode?: VisibilityMode;
  visibleOnDisplay?: boolean;
  sortOrder?: number;
}

export type UpdateSceneInput = Partial<CreateSceneInput>;

export interface ActivateSceneInput {
  publishToPlayers?: boolean;
  publishToDisplay?: boolean;
}

export interface SceneListResponse {
  scenes: SceneSummaryDTO[];
}

export interface SceneResponse {
  scene: SceneDetailDTO;
}

export interface ActivateSceneResponse {
  campaign?: CampaignSummaryDTO;
  scene?: SceneDetailDTO | null;
  activeSceneId?: string | null;
}

export interface TokenResponse {
  token: TokenDTO;
}

export interface DrawingResponse {
  drawing: DrawingDTO;
}

export interface PinResponse {
  pin: MapPinDTO;
}

export interface DeleteResponse {
  ok: boolean;
  id?: string;
}

/* --------------------------------------------------------------------------
 * Auth & health
 * ------------------------------------------------------------------------ */

export const authApi = {
  register(input: RegisterInput): Promise<UserResponse> {
    return jsonRequest<UserResponse>('/auth/register', 'POST', input);
  },

  login(input: LoginInput): Promise<UserResponse> {
    return jsonRequest<UserResponse>('/auth/login', 'POST', input);
  },

  logout(): Promise<{ ok: boolean }> {
    return jsonRequest<{ ok: boolean }>('/auth/logout', 'POST');
  },

  me(): Promise<UserResponse> {
    return apiRequest<UserResponse>('/auth/me');
  },

  /** Public pre-signup probe: first-run state, GM policy, cookie mode. */
  status(): Promise<AuthStatusDTO> {
    return apiRequest<AuthStatusDTO>('/auth/status');
  },

  changePassword(input: ChangePasswordInput): Promise<{ ok: boolean }> {
    return jsonRequest<{ ok: boolean }>('/auth/password', 'POST', input);
  },
};

export const healthApi = {
  check(): Promise<{ ok: boolean; status: string }> {
    return apiRequest<{ ok: boolean; status: string }>('/health');
  },
};

/* --------------------------------------------------------------------------
 * Campaigns
 * ------------------------------------------------------------------------ */

export const campaignsApi = {
  list(): Promise<CampaignListResponse> {
    return apiRequest<CampaignListResponse>('/campaigns');
  },

  create(input: CreateCampaignInput): Promise<CampaignResponse> {
    return jsonRequest<CampaignResponse>('/campaigns', 'POST', input);
  },

  /** Instantiate a fresh copy of the bundled Cyberpunk RED demo campaign. */
  seedDemo(): Promise<CampaignResponse> {
    return jsonRequest<CampaignResponse>('/campaigns/seed-demo', 'POST');
  },

  join(input: string | { inviteCode: string }): Promise<CampaignResponse> {
    const inviteCode =
      typeof input === 'string' ? input : input.inviteCode;
    return jsonRequest<CampaignResponse>('/campaigns/join', 'POST', {
      inviteCode,
    });
  },

  get(campaignId: string): Promise<CampaignDetailResponse> {
    return apiRequest<CampaignDetailResponse>(
      `/campaigns/${segment(campaignId)}`,
    );
  },

  update(
    campaignId: string,
    input: UpdateCampaignInput,
  ): Promise<CampaignResponse> {
    return jsonRequest<CampaignResponse>(
      `/campaigns/${segment(campaignId)}`,
      'PATCH',
      input,
    );
  },

  delete(campaignId: string): Promise<DeleteResponse> {
    return jsonRequest<DeleteResponse>(
      `/campaigns/${segment(campaignId)}`,
      'DELETE',
    );
  },

  /** Alias for `delete`, kept so call sites read naturally. */
  remove(campaignId: string): Promise<DeleteResponse> {
    return campaignsApi.delete(campaignId);
  },

  updateMemberRole(
    campaignId: string,
    userId: string,
    role: UserRole,
  ): Promise<{ member: CampaignMemberDTO }> {
    const input: UpdateMemberRoleInput = { role };
    return jsonRequest<{ member: CampaignMemberDTO }>(
      `/campaigns/${segment(campaignId)}/members/${segment(userId)}`,
      'PATCH',
      input,
    );
  },

  removeMember(
    campaignId: string,
    userId: string,
  ): Promise<DeleteResponse> {
    return jsonRequest<DeleteResponse>(
      `/campaigns/${segment(campaignId)}/members/${segment(userId)}`,
      'DELETE',
    );
  },

  rotateInvite(campaignId: string): Promise<CampaignResponse> {
    return jsonRequest<CampaignResponse>(
      `/campaigns/${segment(campaignId)}/rotate-invite`,
      'POST',
    );
  },

  rotateDisplayToken(campaignId: string): Promise<CampaignResponse> {
    return jsonRequest<CampaignResponse>(
      `/campaigns/${segment(campaignId)}/rotate-display-token`,
      'POST',
    );
  },
};

/* --------------------------------------------------------------------------
 * Assets
 * ------------------------------------------------------------------------ */

export const assetsApi = {
  async upload(campaignId: string, file: File): Promise<AssetResponse> {
    const form = new FormData();
    form.append('file', file, file.name);
    return apiRequest<AssetResponse>(
      `/campaigns/${segment(campaignId)}/assets`,
      { method: 'POST', body: form },
    );
  },

  /** Browser URL for an asset, optionally authenticated as a table display. */
  url(assetId: string, displayToken?: string): string {
    const base = `${API_BASE}/assets/${segment(assetId)}`;
    return displayToken
      ? `${base}?displayToken=${segment(displayToken)}`
      : base;
  },
};

/* --------------------------------------------------------------------------
 * Entity templates
 * ------------------------------------------------------------------------ */

export const templatesApi = {
  list(campaignId: string): Promise<TemplateListResponse> {
    return apiRequest<TemplateListResponse>(
      `/campaigns/${segment(campaignId)}/templates`,
    );
  },

  create(
    campaignId: string,
    input: CreateTemplateInput,
  ): Promise<TemplateResponse> {
    return jsonRequest<TemplateResponse>(
      `/campaigns/${segment(campaignId)}/templates`,
      'POST',
      input,
    );
  },

  update(
    campaignId: string,
    templateId: string,
    input: UpdateTemplateInput,
  ): Promise<TemplateResponse> {
    return jsonRequest<TemplateResponse>(
      `/campaigns/${segment(campaignId)}/templates/${segment(templateId)}`,
      'PATCH',
      input,
    );
  },

  delete(campaignId: string, templateId: string): Promise<DeleteResponse> {
    return jsonRequest<DeleteResponse>(
      `/campaigns/${segment(campaignId)}/templates/${segment(templateId)}`,
      'DELETE',
    );
  },
};

/* --------------------------------------------------------------------------
 * Entities
 * ------------------------------------------------------------------------ */

export const entitiesApi = {
  list(campaignId: string): Promise<EntityListResponse> {
    return apiRequest<EntityListResponse>(
      `/campaigns/${segment(campaignId)}/entities`,
    );
  },

  create(campaignId: string, input: CreateEntityInput): Promise<EntityResponse> {
    return jsonRequest<EntityResponse>(
      `/campaigns/${segment(campaignId)}/entities`,
      'POST',
      input,
    );
  },

  update(
    campaignId: string,
    entityId: string,
    input: UpdateEntityInput,
  ): Promise<EntityResponse> {
    return jsonRequest<EntityResponse>(
      `/campaigns/${segment(campaignId)}/entities/${segment(entityId)}`,
      'PATCH',
      input,
    );
  },

  delete(campaignId: string, entityId: string): Promise<DeleteResponse> {
    return jsonRequest<DeleteResponse>(
      `/campaigns/${segment(campaignId)}/entities/${segment(entityId)}`,
      'DELETE',
    );
  },
};

/* --------------------------------------------------------------------------
 * Visibility rules
 * ------------------------------------------------------------------------ */

export const visibilityApi = {
  get(
    campaignId: string,
    targetType: VisibilityTargetType,
    targetId: string,
  ): Promise<VisibilityResponse> {
    return apiRequest<VisibilityResponse>(
      `/campaigns/${segment(campaignId)}/visibility/${segment(targetType)}/${segment(targetId)}`,
    );
  },

  set(
    campaignId: string,
    payload: SetVisibilityInput,
  ): Promise<VisibilityResponse> {
    return jsonRequest<VisibilityResponse>(
      `/campaigns/${segment(campaignId)}/visibility`,
      'PUT',
      payload,
    );
  },
};

/* --------------------------------------------------------------------------
 * Scenes, tokens, drawings, pins & fog
 * ------------------------------------------------------------------------ */

export const scenesApi = {
  list(campaignId: string): Promise<SceneListResponse> {
    return apiRequest<SceneListResponse>(
      `/campaigns/${segment(campaignId)}/scenes`,
    );
  },

  get(campaignId: string, sceneId: string): Promise<SceneResponse> {
    return apiRequest<SceneResponse>(
      `/campaigns/${segment(campaignId)}/scenes/${segment(sceneId)}`,
    );
  },

  create(campaignId: string, input: CreateSceneInput): Promise<SceneResponse> {
    return jsonRequest<SceneResponse>(
      `/campaigns/${segment(campaignId)}/scenes`,
      'POST',
      input,
    );
  },

  update(
    campaignId: string,
    sceneId: string,
    input: UpdateSceneInput,
  ): Promise<SceneResponse> {
    return jsonRequest<SceneResponse>(
      `/campaigns/${segment(campaignId)}/scenes/${segment(sceneId)}`,
      'PATCH',
      input,
    );
  },

  activate(
    campaignId: string,
    sceneId: string,
    input: ActivateSceneInput = {},
  ): Promise<ActivateSceneResponse> {
    return jsonRequest<ActivateSceneResponse>(
      `/campaigns/${segment(campaignId)}/scenes/${segment(sceneId)}/activate`,
      'POST',
      input,
    );
  },

  delete(campaignId: string, sceneId: string): Promise<DeleteResponse> {
    return jsonRequest<DeleteResponse>(
      `/campaigns/${segment(campaignId)}/scenes/${segment(sceneId)}`,
      'DELETE',
    );
  },

  upsertToken(
    campaignId: string,
    sceneId: string,
    token: UpsertTokenInput,
  ): Promise<TokenResponse> {
    return jsonRequest<TokenResponse>(
      `/campaigns/${segment(campaignId)}/scenes/${segment(sceneId)}/tokens`,
      'POST',
      token,
    );
  },

  deleteToken(
    campaignId: string,
    sceneId: string,
    tokenId: string,
  ): Promise<DeleteResponse> {
    return jsonRequest<DeleteResponse>(
      `/campaigns/${segment(campaignId)}/scenes/${segment(sceneId)}/tokens/${segment(tokenId)}`,
      'DELETE',
    );
  },

  addDrawing(
    campaignId: string,
    sceneId: string,
    drawing: CreateDrawingInput,
  ): Promise<DrawingResponse> {
    return jsonRequest<DrawingResponse>(
      `/campaigns/${segment(campaignId)}/scenes/${segment(sceneId)}/drawings`,
      'POST',
      drawing,
    );
  },

  deleteDrawing(
    campaignId: string,
    sceneId: string,
    drawingId: string,
  ): Promise<DeleteResponse> {
    return jsonRequest<DeleteResponse>(
      `/campaigns/${segment(campaignId)}/scenes/${segment(sceneId)}/drawings/${segment(drawingId)}`,
      'DELETE',
    );
  },

  upsertPin(
    campaignId: string,
    sceneId: string,
    pin: UpsertPinInput,
  ): Promise<PinResponse> {
    return jsonRequest<PinResponse>(
      `/campaigns/${segment(campaignId)}/scenes/${segment(sceneId)}/pins`,
      'POST',
      pin,
    );
  },

  deletePin(
    campaignId: string,
    sceneId: string,
    pinId: string,
  ): Promise<DeleteResponse> {
    return jsonRequest<DeleteResponse>(
      `/campaigns/${segment(campaignId)}/scenes/${segment(sceneId)}/pins/${segment(pinId)}`,
      'DELETE',
    );
  },

  updateFog(
    campaignId: string,
    sceneId: string,
    fog: FogState,
  ): Promise<SceneResponse> {
    return jsonRequest<SceneResponse>(
      `/campaigns/${segment(campaignId)}/scenes/${segment(sceneId)}`,
      'PATCH',
      { fog },
    );
  },
};

/* --------------------------------------------------------------------------
 * Export / import
 * ------------------------------------------------------------------------ */

export const exportImportApi = {
  exportUrl(campaignId: string): string {
    return `${API_BASE}/campaigns/${segment(campaignId)}/export`;
  },

  async importZip(file: File): Promise<CampaignResponse> {
    const form = new FormData();
    form.append('file', file, file.name);
    return apiRequest<CampaignResponse>('/campaigns/import', {
      method: 'POST',
      body: form,
    });
  },
};

/* --------------------------------------------------------------------------
 * AI Assistant (BYOK)
 * ------------------------------------------------------------------------ */

export const aiApi = {
  getConfig(): Promise<AiConfigDTO> {
    return apiRequest<AiConfigDTO>('/ai/config');
  },

  saveConfig(input: UpdateAiConfigInput): Promise<AiConfigDTO> {
    return jsonRequest<AiConfigDTO>('/ai/config', 'PUT', input);
  },

  testConnection(input: AiTestRequest = {}): Promise<AiTestResult> {
    return jsonRequest<AiTestResult>('/ai/test', 'POST', input);
  },

  chat(campaignId: string, input: AiChatRequest): Promise<AiChatResponse> {
    return jsonRequest<AiChatResponse>(
      `/campaigns/${segment(campaignId)}/ai/chat`,
      'POST',
      input,
    );
  },
};

/* --------------------------------------------------------------------------
 * Table display
 * ------------------------------------------------------------------------ */

export const displayApi = {
  getState(
    campaignId: string,
    token: string,
  ): Promise<ProjectedCampaignState> {
    const query = new URLSearchParams({ token });
    return apiRequest<ProjectedCampaignState>(
      `/display/${segment(campaignId)}?${query.toString()}`,
    );
  },
};
