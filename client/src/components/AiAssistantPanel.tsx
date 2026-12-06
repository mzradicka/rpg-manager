/**
 * AI Co-GM side panel (spec Section 2.4), restyled as an Option A glass
 * sub-panel for the floating drawer.
 *
 * The assistant is strictly BYOK: without a saved provider configuration the
 * panel renders a setup card instead of a chat. Assistant replies may contain a
 * fenced JSON entity draft; GMs get a one-click "Create Entity" action that
 * maps the draft onto a real `entity_templates` row.
 */

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Loader2,
  Plus,
  Send,
  Settings,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  AiChatMessage,
  EntityCategory,
  EntityDTO,
  EntityTemplateDTO,
} from '@rpg-manager/shared';
import { ApiError, aiApi, entitiesApi } from '../api/client';

export interface SuggestedEntityPayload {
  name: string;
  category: EntityCategory;
  tags?: string[];
  data?: Record<string, unknown>;
  gmNotes?: string;
  templateName?: string;
  templateId?: string;
}

export interface AiAssistantPanelProps {
  campaignId: string;
  templates: EntityTemplateDTO[];
  isGm: boolean;
  /** Bump to reload the saved provider configuration (e.g. after settings). */
  configVersion?: number;
  onOpenSettings: () => void;
  onEntityCreated?: (entity: EntityDTO) => void;
}

export const AI_QUICK_PROMPTS = [
  'Generate NPC for this scene',
  'Describe current room',
  'Design encounter twist',
  'Create homebrew item',
] as const;

const ENTITY_CATEGORIES: EntityCategory[] = [
  'character',
  'npc',
  'item',
  'location',
  'faction',
  'custom',
];

const DEFAULT_CONFIGURED = false;

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'The AI request failed. Please try again.';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function coerceCategory(value: unknown): EntityCategory {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if ((ENTITY_CATEGORIES as string[]).includes(normalized)) {
      return normalized as EntityCategory;
    }
  }
  return 'npc';
}

/** Normalise a parsed draft into the create-entity payload contract. */
function toSuggestion(value: unknown): SuggestedEntityPayload | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.name !== 'string' || !value.name.trim()) return null;

  const suggestion: SuggestedEntityPayload = {
    name: value.name.trim(),
    category: coerceCategory(value.category),
  };

  if (Array.isArray(value.tags)) {
    suggestion.tags = value.tags
      .filter((tag): tag is string => typeof tag === 'string')
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0);
  }
  if (isPlainObject(value.data)) suggestion.data = value.data;
  if (typeof value.gmNotes === 'string') suggestion.gmNotes = value.gmNotes;
  if (typeof value.templateName === 'string' && value.templateName.trim()) {
    suggestion.templateName = value.templateName.trim();
  }
  if (typeof value.templateId === 'string' && value.templateId.trim()) {
    suggestion.templateId = value.templateId.trim();
  }

  return suggestion;
}

/** Balanced-brace scan so JSON embedded in prose survives nested objects. */
function jsonObjectCandidates(text: string): string[] {
  const candidates: string[] = [];
  for (
    let start = text.indexOf('{');
    start !== -1;
    start = text.indexOf('{', start + 1)
  ) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') {
        inString = true;
      } else if (char === '{') {
        depth += 1;
      } else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          candidates.push(text.slice(start, index + 1));
          break;
        }
      }
    }
  }
  return candidates;
}

/**
 * Extract an entity draft from an assistant reply.
 *
 * Fenced ```` ```json ```` blocks win; otherwise the last parseable JSON object
 * with a non-empty `name` is used. `category` is always a valid
 * `EntityCategory` (defaulting to `'npc'`).
 */
export function extractEntitySuggestion(
  content: string,
): SuggestedEntityPayload | null {
  const fenced = /```json\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  let fencedSuggestion: SuggestedEntityPayload | null = null;

  while ((match = fenced.exec(content)) !== null) {
    try {
      const parsed = toSuggestion(JSON.parse(match[1]!.trim()));
      if (parsed) fencedSuggestion = parsed;
    } catch {
      // Not valid JSON; fall through to the next block or the plain scan.
    }
  }
  if (fencedSuggestion) return fencedSuggestion;

  let fallback: SuggestedEntityPayload | null = null;
  for (const candidate of jsonObjectCandidates(content)) {
    try {
      const parsed = toSuggestion(JSON.parse(candidate));
      if (parsed) fallback = parsed;
    } catch {
      // Ignore malformed fragments.
    }
  }
  return fallback;
}

interface ChatEntry {
  role: 'user' | 'assistant';
  content: string;
}

export function AiAssistantPanel({
  campaignId,
  templates,
  isGm,
  configVersion,
  onOpenSettings,
  onEntityCreated,
}: AiAssistantPanelProps) {
  const [configured, setConfigured] = useState(DEFAULT_CONFIGURED);
  const [providerName, setProviderName] = useState('OpenAI');
  const [model, setModel] = useState('gpt-4o-mini');
  const [loadingConfig, setLoadingConfig] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [includeContext, setIncludeContext] = useState(true);
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState<number | null>(null);
  const [created, setCreated] = useState<Set<number>>(new Set());
  const logRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    setLoadingConfig(true);
    setLoadError(null);

    aiApi
      .getConfig()
      .then((config) => {
        if (!alive) return;
        setConfigured(config.configured);
        setProviderName(config.providerName);
        setModel(config.model);
      })
      .catch((caught) => {
        if (!alive) return;
        setConfigured(false);
        setLoadError(messageOf(caught));
      })
      .finally(() => {
        if (alive) setLoadingConfig(false);
      });

    return () => {
      alive = false;
    };
  }, [campaignId, configVersion]);

  useEffect(() => {
    const node = logRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages, sending]);

  async function send(raw?: string): Promise<void> {
    const text = (raw ?? prompt).trim();
    if (!text || sending || !configured) return;

    const nextMessages: ChatEntry[] = [
      ...messages,
      { role: 'user', content: text },
    ];
    setMessages(nextMessages);
    setPrompt('');
    setError(null);
    setSending(true);

    try {
      const response = await aiApi.chat(campaignId, {
        messages: nextMessages.map<AiChatMessage>((entry) => ({
          role: entry.role,
          content: entry.content,
        })),
        includeCampaignContext: includeContext,
      });
      setMessages((current) => [
        ...current,
        { role: 'assistant', content: response.reply },
      ]);
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setSending(false);
    }
  }

  function handleComposerKeyDown(
    event: KeyboardEvent<HTMLTextAreaElement>,
  ): void {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  }

  function clearChat(): void {
    setMessages([]);
    setError(null);
    setCreated(new Set());
  }

  async function createEntity(
    index: number,
    suggestion: SuggestedEntityPayload,
  ): Promise<void> {
    if (creating !== null || created.has(index)) return;
    setCreating(index);
    setError(null);

    const matchedTemplate = suggestion.templateName
      ? templates.find(
          (template) =>
            template.name.trim().toLowerCase() ===
            suggestion.templateName!.trim().toLowerCase(),
        )
      : undefined;
    const templateId = matchedTemplate?.id ?? suggestion.templateId;

    try {
      const response = await entitiesApi.create(campaignId, {
        name: suggestion.name,
        category: suggestion.category,
        ...(templateId ? { templateId } : {}),
        ...(suggestion.data ? { data: suggestion.data } : {}),
        ...(suggestion.gmNotes !== undefined
          ? { gmNotes: suggestion.gmNotes }
          : {}),
        ...(suggestion.tags ? { tags: suggestion.tags } : {}),
      });
      setCreated((current) => new Set(current).add(index));
      onEntityCreated?.(response.entity);
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setCreating(null);
    }
  }

  return (
    <section className="flex h-full min-h-0 flex-col bg-transparent">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 px-2.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Sparkles size={13} className="shrink-0 text-gm" aria-hidden="true" />
          <span className="tactical-label text-gm/80">AI Co-GM</span>
          {configured ? (
            <span
              className="tactical-badge max-w-[220px] truncate rounded-full text-player"
              title={`${providerName} — ${model}`}
            >
              <span className="truncate">{providerName}</span>
              <span aria-hidden="true">·</span>
              <span className="truncate">{model}</span>
            </span>
          ) : null}
        </div>
        {configured ? (
          <button
            type="button"
            className="tactical-btn tactical-btn-ghost min-h-0 rounded-full px-2.5 py-1"
            onClick={onOpenSettings}
          >
            <Settings size={12} aria-hidden="true" />
            Settings
          </button>
        ) : null}
      </header>

      {loadingConfig ? (
        <div className="flex flex-1 items-center justify-center gap-2 p-4 text-[11px] text-ink-dim">
          <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          Loading AI configuration…
        </div>
      ) : !configured ? (
        <div className="flex flex-1 items-center justify-center p-3">
          <div className="w-full max-w-sm rounded-[14px] border border-white/10 bg-white/[0.045] p-4 text-center shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
            <div className="mx-auto mb-2 flex h-9 w-9 items-center justify-center rounded-full border border-gm/40 bg-gm/10 text-gm">
              <Bot size={18} aria-hidden="true" />
            </div>
            <h3 className="text-sm font-semibold tracking-tight">
              AI Co-GM is not configured
            </h3>
            <p className="mt-1.5 text-[11px] text-ink-dim">
              Connect your own OpenAI-compatible provider. The key stays on the
              server and is never shared with other users.
            </p>
            {loadError ? (
              <p
                role="alert"
                className="mt-2 flex items-center justify-center gap-1.5 text-[11px] text-danger"
              >
                <AlertTriangle size={12} aria-hidden="true" />
                {loadError}
              </p>
            ) : null}
            <button
              type="button"
              className="tactical-btn tactical-btn-gm mt-3 rounded-full"
              onClick={onOpenSettings}
            >
              <Settings size={12} aria-hidden="true" />
              Configure AI API
            </button>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-white/10 px-2.5 py-1.5">
            <label className="flex items-center gap-1.5 text-[10px] text-ink-dim">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 rounded accent-sky-400"
                aria-label="Campaign Context"
                checked={includeContext}
                onChange={(event) => setIncludeContext(event.target.checked)}
              />
              Campaign Context
            </label>
            <button
              type="button"
              className="tactical-btn tactical-btn-ghost min-h-0 rounded-full px-2 py-1"
              aria-label="Clear chat"
              title="Clear chat"
              disabled={messages.length === 0}
              onClick={clearChat}
            >
              <Trash2 size={12} aria-hidden="true" />
              Clear
            </button>
          </div>

          <div className="flex flex-wrap gap-1 border-b border-white/10 px-2.5 py-1.5">
            {AI_QUICK_PROMPTS.map((quickPrompt) => (
              <button
                key={quickPrompt}
                type="button"
                className="rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[10px] text-ink-dim transition-colors hover:border-white/20 hover:bg-white/[0.08] hover:text-ink disabled:opacity-50"
                disabled={sending}
                onClick={() => void send(quickPrompt)}
              >
                {quickPrompt}
              </button>
            ))}
          </div>

          <div
            ref={logRef}
            role="log"
            aria-label="AI conversation"
            className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2.5 py-2"
          >
            {messages.length === 0 ? (
              <p className="rounded-xl border border-dashed border-white/10 bg-white/[0.02] px-2.5 py-3 text-center text-[11px] text-ink-faint">
                Ask the Co-GM for a scene beat, NPC, location or homebrew item.
              </p>
            ) : null}

            {messages.map((message, index) => {
              const suggestion =
                message.role === 'assistant'
                  ? extractEntitySuggestion(message.content)
                  : null;
              const isCreated = created.has(index);

              return (
                <article
                  key={`${message.role}-${index}`}
                  className={
                    message.role === 'user'
                      ? 'ml-4 rounded-[14px] rounded-tl-sm border border-player/25 bg-player/10 px-2.5 py-1.5'
                      : 'mr-2 rounded-[14px] rounded-tr-sm border border-white/10 bg-white/[0.045] px-2.5 py-1.5'
                  }
                >
                  <div className="tactical-label mb-1 text-[9px]">
                    {message.role === 'user' ? 'You' : 'AI Co-GM'}
                  </div>
                  <p className="whitespace-pre-wrap break-words text-[11px] text-ink-dim">
                    {message.content}
                  </p>
                  {isGm && suggestion ? (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        className="tactical-btn tactical-btn-gm min-h-0 rounded-full px-2.5 py-0.5"
                        disabled={creating !== null || isCreated}
                        onClick={() => void createEntity(index, suggestion)}
                      >
                        {creating === index ? (
                          <Loader2
                            size={11}
                            className="animate-spin"
                            aria-hidden="true"
                          />
                        ) : (
                          <Plus size={11} aria-hidden="true" />
                        )}
                        Create Entity: "{suggestion.name}"
                      </button>
                      {isCreated ? (
                        <span className="flex items-center gap-1 text-[10px] text-success">
                          <CheckCircle2 size={11} aria-hidden="true" />
                          Entity created
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </article>
              );
            })}

            {sending ? (
              <div className="flex items-center gap-1.5 px-1 text-[10px] text-ink-faint">
                <Loader2 size={11} className="animate-spin" aria-hidden="true" />
                Thinking…
              </div>
            ) : null}

            {error ? (
              <div
                role="alert"
                className="flex items-start gap-1.5 rounded-[14px] border border-danger/40 bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger"
              >
                <AlertTriangle
                  size={12}
                  className="mt-0.5 shrink-0"
                  aria-hidden="true"
                />
                <span className="break-words">{error}</span>
              </div>
            ) : null}
          </div>

          <div className="border-t border-white/10 p-2">
            <div className="flex items-end gap-1.5">
              <textarea
                aria-label="AI prompt"
                className="min-h-[54px] w-full flex-1 resize-y rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-[12px] text-ink transition-colors placeholder:text-ink-faint hover:border-white/20 focus:border-gm/60 focus:outline-none focus:ring-2 focus:ring-gm/20"
                value={prompt}
                rows={2}
                placeholder="Ask the AI Co-GM… (Enter to send, Shift+Enter for a new line)"
                onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={handleComposerKeyDown}
              />
              <button
                type="button"
                className="tactical-btn tactical-btn-gm min-h-[54px] rounded-full px-3"
                aria-label="Send prompt"
                disabled={sending || !prompt.trim()}
                onClick={() => void send()}
              >
                {sending ? (
                  <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Send size={13} aria-hidden="true" />
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
