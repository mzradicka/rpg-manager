/**
 * BYOK ("bring your own key") AI assistant routes (spec Section 2.3).
 *
 * Security invariants enforced here (spec Hard Invariants 3 + 4):
 *
 *  - The raw `ai_configs.api_key` never leaves the process: reads expose only
 *    `apiKeyMasked` / `hasApiKey`, and every upstream error string is scrubbed
 *    so a provider echoing the key (or the `Authorization` header) back can
 *    never bounce it into a client response.
 *  - Each `ai_configs` row is strictly scoped to `req.authUser.id`; one user's
 *    key is never used on behalf of another caller.
 *  - Campaign chat context is built exclusively through
 *    `projectCampaignState`, so GM notes, `gm_only` scenes and hidden entities
 *    can never be smuggled into a player's prompt.
 *  - Client-supplied messages may only be `user` / `assistant`; any `system`
 *    role is rejected so the server security prompt cannot be overwritten.
 */

import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import {
  type AiChatMessage,
  type AiChatResponse,
  type AiChatUsage,
  type AiConfigDTO,
  type AiTestResult,
  type ProjectedCampaignState,
  type ViewerContext,
} from '@rpg-manager/shared';
import {
  campaignIdFromRequest,
  requireAuth,
  requireCampaignMember,
  type AuthedRequest,
} from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import { optionalText, type Database, type SqlRow } from '../db/sqlite.js';
import { projectCampaignState } from '../services/projection.js';

export interface AiRouteOptions {
  db: Database;
  config: ServerConfig;
  /** Injectable upstream HTTP client (tests stub the provider). */
  fetchFn?: typeof fetch;
}

/* --------------------------------------------------------------------------
 * Defaults & limits
 * ------------------------------------------------------------------------ */

const DEFAULT_PROVIDER_NAME = 'OpenAI';
const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';

const TEST_TIMEOUT_MS = 12_000;
const CHAT_TIMEOUT_MS = 45_000;
const MAX_MESSAGES = 40;
const MAX_CONTEXT_ENTITIES = 40;
const MAX_PROVIDER_NAME_LENGTH = 80;
const MAX_MODEL_LENGTH = 200;
const MAX_SYSTEM_PROMPT_LENGTH = 8_000;

/** Server-owned preamble; client `system` roles are rejected (Invariant 3). */
const SECURITY_PROMPT = [
  'You are the AI Co-GM assistant embedded in RPG Manager, a virtual tabletop.',
  'Answer the conversation using only the campaign context provided below.',
  'Never claim to see, reveal or guess API keys, invite codes or display tokens.',
  'Stay system-agnostic: do not hardcode any specific game system\u2019s rules;',
  'describe characters using the stored entity data instead of stat blocks.',
].join(' ');

/* --------------------------------------------------------------------------
 * Small helpers (shared style with the other route families)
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

/** `''` | `'****'` | `${prefix}...${last4}` — never the raw key. */
export function maskApiKey(key: string): string {
  if (key.length === 0) return '';
  if (key.length <= 8) return '****';
  return `${key.slice(0, 3)}...${key.slice(-4)}`;
}

/** `localhost`, `127.0.0.1`, `::1` or `[::1]` hosts need no stored key. */
export function isLocalBaseUrl(raw: string): boolean {
  try {
    const { hostname } = new URL(raw);
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

function isConfigured(baseUrl: string, model: string, apiKey: string): boolean {
  return Boolean(
    baseUrl && model && (apiKey.length > 0 || isLocalBaseUrl(baseUrl)),
  );
}

/** `http:`/`https:` URLs with any trailing slashes stripped, else `null`. */
function normalizeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  return trimmed.replace(/\/+$/, '');
}

/**
 * Strips the stored key (and any `Bearer ...` fragment) out of an upstream
 * error so Hard Invariant 4 can never be violated by a provider message.
 */
function sanitizeUpstreamError(raw: unknown, apiKey: string): string {
  const message =
    raw instanceof Error
      ? raw.message
      : typeof raw === 'string'
        ? raw
        : 'The AI provider request failed';
  let safe = message.slice(0, 300);
  const key = apiKey.trim();
  if (key) safe = safe.split(key).join('[redacted]');
  return safe.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
}

function isAbortLike(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

function providerHeaders(apiKey: string, json = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (json) headers['content-type'] = 'application/json';
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

/** Short, sanitized excerpt of a non-2xx upstream response. */
async function upstreamErrorMessage(
  response: Response,
  apiKey: string,
): Promise<string> {
  const excerpt = (await response.text().catch(() => ''))
    .slice(0, 200)
    .trim();
  return sanitizeUpstreamError(
    `Provider responded with HTTP ${response.status}${excerpt ? `: ${excerpt}` : ''}`,
    apiKey,
  );
}

/* --------------------------------------------------------------------------
 * `ai_configs` row -> DTO
 * ------------------------------------------------------------------------ */

const DEFAULT_CONFIG_DTO: AiConfigDTO = {
  configured: false,
  providerName: DEFAULT_PROVIDER_NAME,
  baseUrl: DEFAULT_BASE_URL,
  model: DEFAULT_MODEL,
  apiKeyMasked: '',
  hasApiKey: false,
  systemPrompt: '',
  updatedAt: null,
};

function loadAiConfig(db: Database, userId: string): SqlRow | undefined {
  return db.get('SELECT * FROM ai_configs WHERE user_id = ?', userId);
}

function toConfigDto(row: SqlRow | undefined): AiConfigDTO {
  if (!row) return { ...DEFAULT_CONFIG_DTO };
  const baseUrl = optionalText(row, 'base_url') ?? DEFAULT_BASE_URL;
  const model = optionalText(row, 'model') ?? DEFAULT_MODEL;
  const apiKey = optionalText(row, 'api_key') ?? '';
  return {
    configured: isConfigured(baseUrl, model, apiKey),
    providerName: optionalText(row, 'provider_name') ?? DEFAULT_PROVIDER_NAME,
    baseUrl,
    model,
    apiKeyMasked: maskApiKey(apiKey),
    hasApiKey: apiKey.length > 0,
    systemPrompt: optionalText(row, 'system_prompt') ?? '',
    updatedAt: optionalText(row, 'updated_at'),
  };
}

/* --------------------------------------------------------------------------
 * Upstream response parsing (OpenAI-compatible)
 * ------------------------------------------------------------------------ */

function extractAssistantReply(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (typeof first !== 'object' || first === null) return null;
  const message = (first as { message?: unknown }).message;
  if (typeof message !== 'object' || message === null) return null;
  const content = (message as { content?: unknown }).content;
  // OpenAI answers with a plain string or an array of typed text parts.
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (
          typeof part === 'object' &&
          part !== null &&
          typeof (part as { text?: unknown }).text === 'string'
        ) {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  return null;
}

function extractUsage(payload: unknown): AiChatUsage | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const usage = (payload as { usage?: unknown }).usage;
  if (typeof usage !== 'object' || usage === null) return undefined;
  const source = usage as Record<string, unknown>;
  const pick = (key: string): number | undefined =>
    typeof source[key] === 'number' && Number.isFinite(source[key])
      ? (source[key] as number)
      : undefined;
  const mapped: AiChatUsage = {
    promptTokens: pick('prompt_tokens'),
    completionTokens: pick('completion_tokens'),
    totalTokens: pick('total_tokens'),
  };
  return mapped.promptTokens !== undefined ||
    mapped.completionTokens !== undefined ||
    mapped.totalTokens !== undefined
    ? mapped
    : undefined;
}

/* --------------------------------------------------------------------------
 * Campaign context rendering (projected, never raw queries)
 * ------------------------------------------------------------------------ */

function renderCampaignContext(state: ProjectedCampaignState): string {
  const lines: string[] = ['=== CAMPAIGN CONTEXT (server-projected) ==='];
  lines.push(`Campaign: ${state.campaign.name}`);
  if (state.campaign.description.trim()) {
    lines.push(`Description: ${state.campaign.description}`);
  }

  const scene = state.activeScene;
  if (scene) {
    lines.push(`Active scene: ${scene.name} (${scene.mapType} map)`);
    if (scene.tokens.length > 0) {
      lines.push(`Tokens in play: ${scene.tokens.map((t) => t.name).join(', ')}`);
    }
  } else {
    lines.push('Active scene: none');
  }

  // Projection already dropped hidden entities and (for players) `gmNotes`.
  const entities = state.entities.slice(0, MAX_CONTEXT_ENTITIES);
  if (entities.length === 0) {
    lines.push('Entities: none visible');
  } else {
    lines.push(`Entities (${entities.length}):`);
    for (const entity of entities) {
      const tags =
        entity.tags.length > 0 ? ` [${entity.tags.join(', ')}]` : '';
      lines.push(`- ${entity.name} (${entity.category})${tags}`);
      if (entity.gmNotes) lines.push(`  GM notes: ${entity.gmNotes}`);
    }
  }

  if (state.templates.length === 0) {
    lines.push('Entity templates: none');
  } else {
    lines.push('Entity templates:');
    for (const template of state.templates) {
      lines.push(`- ${template.name} (${template.category})`);
    }
  }

  lines.push('=== END CAMPAIGN CONTEXT ===');
  return lines.join('\n');
}

/* --------------------------------------------------------------------------
 * Route plugin
 * ------------------------------------------------------------------------ */

export const aiRoutes: FastifyPluginAsync<AiRouteOptions> = async (
  app,
  { db, config, fetchFn },
) => {
  const secret = config.sessionSecret;
  const doFetch = fetchFn ?? globalThis.fetch;

  /* -- GET /api/ai/config --------------------------------------------- */

  app.get(
    '/api/ai/config',
    { preHandler: requireAuth(db, secret) },
    async (req) => {
      const user = (req as AuthedRequest).authUser;
      return toConfigDto(loadAiConfig(db, user.id));
    },
  );

  /* -- PUT /api/ai/config ---------------------------------------------- */

  app.put(
    '/api/ai/config',
    { preHandler: requireAuth(db, secret) },
    async (req, reply) => {
      const user = (req as AuthedRequest).authUser;
      const body = readBody(req.body);
      const existing = loadAiConfig(db, user.id);

      if (typeof body.baseUrl !== 'string') {
        return fail(
          reply,
          400,
          'invalid_config',
          'baseUrl must be an http(s) URL',
        );
      }
      const baseUrl = normalizeBaseUrl(body.baseUrl);
      if (!baseUrl) {
        return fail(
          reply,
          400,
          'invalid_config',
          'baseUrl must be an http(s) URL',
        );
      }

      if (typeof body.model !== 'string') {
        return fail(
          reply,
          400,
          'invalid_config',
          `model must be a string of 1-${MAX_MODEL_LENGTH} characters`,
        );
      }
      const model = body.model.trim();
      if (model.length < 1 || model.length > MAX_MODEL_LENGTH) {
        return fail(
          reply,
          400,
          'invalid_config',
          `model must be a string of 1-${MAX_MODEL_LENGTH} characters`,
        );
      }

      let providerName =
        optionalText(existing, 'provider_name') ?? DEFAULT_PROVIDER_NAME;
      if (body.providerName !== undefined) {
        if (typeof body.providerName !== 'string') {
          return fail(
            reply,
            400,
            'invalid_config',
            `providerName must be a string of at most ${MAX_PROVIDER_NAME_LENGTH} characters`,
          );
        }
        const trimmed = body.providerName.trim();
        if (trimmed.length > MAX_PROVIDER_NAME_LENGTH) {
          return fail(
            reply,
            400,
            'invalid_config',
            `providerName must be a string of at most ${MAX_PROVIDER_NAME_LENGTH} characters`,
          );
        }
        if (trimmed.length > 0) providerName = trimmed;
      }

      let systemPrompt = optionalText(existing, 'system_prompt') ?? '';
      if (body.systemPrompt !== undefined) {
        if (typeof body.systemPrompt !== 'string') {
          return fail(
            reply,
            400,
            'invalid_config',
            `systemPrompt must be a string of at most ${MAX_SYSTEM_PROMPT_LENGTH} characters`,
          );
        }
        if (body.systemPrompt.length > MAX_SYSTEM_PROMPT_LENGTH) {
          return fail(
            reply,
            400,
            'invalid_config',
            `systemPrompt must be a string of at most ${MAX_SYSTEM_PROMPT_LENGTH} characters`,
          );
        }
        systemPrompt = body.systemPrompt;
      }

      // apiKey: `clearApiKey: true` or the literal "clear" wipes the key, a
      // non-empty string replaces it, anything else keeps the stored one.
      const currentKey = optionalText(existing, 'api_key') ?? '';
      let apiKey = currentKey;
      const wantsClear =
        body.clearApiKey === true || body.apiKey === 'clear';
      if (wantsClear) {
        apiKey = '';
      } else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
        apiKey = body.apiKey.trim();
      }

      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO ai_configs
           (user_id, provider_name, base_url, api_key, model, system_prompt, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           provider_name = excluded.provider_name,
           base_url = excluded.base_url,
           api_key = excluded.api_key,
           model = excluded.model,
           system_prompt = excluded.system_prompt,
           updated_at = excluded.updated_at`,
      ).run(user.id, providerName, baseUrl, apiKey, model, systemPrompt, now);

      return toConfigDto(loadAiConfig(db, user.id));
    },
  );

  /* -- POST /api/ai/test ----------------------------------------------- */

  app.post('/api/ai/test', { preHandler: requireAuth(db, secret) }, async (req) => {
    const user = (req as AuthedRequest).authUser;
    const body = readBody(req.body);
    const saved = loadAiConfig(db, user.id);

    // Body overrides win over the saved row for every probe field.
    const rawBaseUrl =
      typeof body.baseUrl === 'string' && body.baseUrl.trim()
        ? body.baseUrl
        : optionalText(saved, 'base_url');
    const apiKey =
      typeof body.apiKey === 'string' && body.apiKey.trim()
        ? body.apiKey.trim()
        : (optionalText(saved, 'api_key') ?? '');
    const model =
      (typeof body.model === 'string' && body.model.trim()
        ? body.model.trim()
        : undefined) ??
      optionalText(saved, 'model') ??
      DEFAULT_MODEL;

    if (!rawBaseUrl) {
      return { ok: false, error: 'No AI provider configured for this account' };
    }
    const baseUrl = normalizeBaseUrl(rawBaseUrl);
    if (!baseUrl) {
      return { ok: false, error: 'Base URL must be an http(s) URL' };
    }

    let response: Response;
    try {
      response = await doFetch(`${baseUrl}/models`, {
        method: 'GET',
        headers: providerHeaders(apiKey),
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (isAbortLike(error)) {
        return {
          ok: false,
          error: `The provider did not respond within ${TEST_TIMEOUT_MS / 1000}s`,
        };
      }
      return { ok: false, error: sanitizeUpstreamError(error, apiKey) };
    }

    if (response.status === 404 || response.status === 405) {
      // Not every OpenAI-compatible provider serves /models; a minimal chat
      // completion proves the key + endpoint work end to end.
      let probe: Response;
      try {
        probe = await doFetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: providerHeaders(apiKey, true),
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: 'ping' }],
            max_tokens: 1,
          }),
          signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
        });
      } catch (error) {
        if (isAbortLike(error)) {
          return {
            ok: false,
            error: `The provider did not respond within ${TEST_TIMEOUT_MS / 1000}s`,
          };
        }
        return { ok: false, error: sanitizeUpstreamError(error, apiKey) };
      }
      if (!probe.ok) {
        return { ok: false, error: await upstreamErrorMessage(probe, apiKey) };
      }
      return { ok: true };
    }

    if (!response.ok) {
      return {
        ok: false,
        error: await upstreamErrorMessage(response, apiKey),
      };
    }

    const payload = await response.json().catch(() => null);
    const data =
      typeof payload === 'object' && payload !== null
        ? (payload as { data?: unknown }).data
        : null;
    const models = Array.isArray(data)
      ? data
          .map((entry) =>
            typeof entry === 'object' &&
            entry !== null &&
            typeof (entry as { id?: unknown }).id === 'string'
              ? (entry as { id: string }).id
              : null,
          )
          .filter((id): id is string => id !== null)
      : [];
    return { ok: true, models } satisfies AiTestResult;
  });

  /* -- POST /api/campaigns/:id/ai/chat --------------------------------- */

  app.post(
    '/api/campaigns/:id/ai/chat',
    { preHandler: requireCampaignMember(db, secret) },
    async (req, reply) => {
      const authed = req as AuthedRequest;
      const user = authed.authUser;
      const campaignId =
        authed.campaignId ?? campaignIdFromRequest(req) ?? undefined;
      const role = authed.campaignMemberRole === 'gm' ? 'gm' : 'player';
      if (!campaignId) {
        return fail(reply, 404, 'campaign_not_found', 'Campaign not found');
      }

      // The caller's own saved credentials (never another user's).
      const saved = loadAiConfig(db, user.id);
      const baseUrl = optionalText(saved, 'base_url') ?? DEFAULT_BASE_URL;
      const apiKey = optionalText(saved, 'api_key') ?? '';
      const model = optionalText(saved, 'model') ?? DEFAULT_MODEL;
      const savedPrompt = optionalText(saved, 'system_prompt') ?? '';

      if (!saved || !isConfigured(baseUrl, model, apiKey)) {
        return fail(
          reply,
          400,
          'ai_not_configured',
          'Configure your AI provider in settings first',
        );
      }

      // Only `user` / `assistant` roles survive: a client `system` message
      // must never overwrite the server-owned security prompt.
      const body = readBody(req.body);
      const rawMessages = body.messages;
      if (
        !Array.isArray(rawMessages) ||
        rawMessages.length < 1 ||
        rawMessages.length > MAX_MESSAGES
      ) {
        return fail(
          reply,
          400,
          'invalid_messages',
          `messages must be an array of 1-${MAX_MESSAGES} entries`,
        );
      }
      const messages: AiChatMessage[] = [];
      for (const entry of rawMessages) {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
          return fail(
            reply,
            400,
            'invalid_messages',
            'messages must be an array of 1-40 user/assistant entries',
          );
        }
        const candidate = entry as { role?: unknown; content?: unknown };
        if (
          candidate.role !== 'user' &&
          candidate.role !== 'assistant'
        ) {
          return fail(
            reply,
            400,
            'invalid_messages',
            'Only "user" and "assistant" roles are allowed',
          );
        }
        if (typeof candidate.content !== 'string') {
          return fail(
            reply,
            400,
            'invalid_messages',
            'Every message needs string content',
          );
        }
        messages.push({ role: candidate.role, content: candidate.content });
      }

      const includeContext = body.includeCampaignContext !== false;
      let contextBlock = '';
      if (includeContext) {
        const viewer: ViewerContext =
          role === 'gm'
            ? { kind: 'gm', userId: user.id }
            : { kind: 'player', userId: user.id };
        const state = projectCampaignState(db, campaignId, viewer);
        contextBlock = state ? renderCampaignContext(state) : '';
      }

      const systemContent = [
        SECURITY_PROMPT,
        ...(savedPrompt ? [savedPrompt] : []),
        ...(contextBlock ? [contextBlock] : []),
      ].join('\n\n');

      let response: Response;
      try {
        response = await doFetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: providerHeaders(apiKey, true),
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: systemContent },
              ...messages,
            ],
          }),
          signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
        });
      } catch (error) {
        if (isAbortLike(error)) {
          return fail(
            reply,
            504,
            'ai_upstream_timeout',
            `The AI provider did not respond within ${CHAT_TIMEOUT_MS / 1000}s`,
          );
        }
        return fail(
          reply,
          502,
          'ai_upstream_error',
          sanitizeUpstreamError(error, apiKey),
        );
      }

      if (!response.ok) {
        return fail(
          reply,
          502,
          'ai_upstream_error',
          await upstreamErrorMessage(response, apiKey),
        );
      }

      const payload = await response.json().catch(() => null);
      const replyText = extractAssistantReply(payload);
      if (replyText === null) {
        return fail(
          reply,
          502,
          'ai_upstream_error',
          'The AI provider returned an unreadable completion',
        );
      }

      const result: AiChatResponse = {
        reply: replyText,
        model:
          typeof (payload as { model?: unknown } | null)?.model === 'string'
            ? (payload as { model: string }).model
            : model,
      };
      const usage = extractUsage(payload);
      if (usage) result.usage = usage;
      return result;
    },
  );
};
