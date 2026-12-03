/**
 * BYOK AI provider settings (spec Section 2.4).
 *
 * The raw API key is write-only: the component never receives it back from the
 * server, only `apiKeyMasked` / `hasApiKey`. Saving with an empty key keeps the
 * stored value unless the GM explicitly clears it.
 */

import { useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Save,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import type {
  AiConfigDTO,
  AiTestResult,
  UpdateAiConfigInput,
} from '@rpg-manager/shared';
import { ApiError, aiApi } from '../api/client';

export interface AiSettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSaved?: (config: AiConfigDTO) => void;
}

interface ProviderPreset {
  id: string;
  label: string;
  providerName: string;
  baseUrl: string;
  model: string;
}

export const AI_PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    providerName: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    providerName: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'openai/gpt-4o-mini',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    providerName: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
  },
  {
    id: 'ollama',
    label: 'Local Ollama',
    providerName: 'Local Ollama',
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3.2',
  },
];

const DEFAULT_CONFIG: AiConfigDTO = {
  configured: false,
  providerName: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  apiKeyMasked: '',
  hasApiKey: false,
  systemPrompt: '',
  updatedAt: null,
};

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'The operation failed. Please try again.';
}

export function AiSettingsModal({
  isOpen,
  onClose,
  onSaved,
}: AiSettingsModalProps) {
  const [loading, setLoading] = useState(true);
  const [providerName, setProviderName] = useState(DEFAULT_CONFIG.providerName);
  const [baseUrl, setBaseUrl] = useState(DEFAULT_CONFIG.baseUrl);
  const [model, setModel] = useState(DEFAULT_CONFIG.model);
  const [systemPrompt, setSystemPrompt] = useState(DEFAULT_CONFIG.systemPrompt);
  const [apiKey, setApiKey] = useState('');
  const [apiKeyMasked, setApiKeyMasked] = useState('');
  const [hasApiKey, setHasApiKey] = useState(false);
  const [clearKey, setClearKey] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [testResult, setTestResult] = useState<AiTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let alive = true;

    setLoading(true);
    setError(null);
    setTestResult(null);
    setModels([]);
    setApiKey('');
    setClearKey(false);
    setShowKey(false);

    aiApi
      .getConfig()
      .then((config) => {
        if (!alive) return;
        setProviderName(config.providerName || DEFAULT_CONFIG.providerName);
        setBaseUrl(config.baseUrl || DEFAULT_CONFIG.baseUrl);
        setModel(config.model || DEFAULT_CONFIG.model);
        setSystemPrompt(config.systemPrompt ?? '');
        setApiKeyMasked(config.apiKeyMasked);
        setHasApiKey(config.hasApiKey);
      })
      .catch((caught) => {
        if (!alive) return;
        setError(messageOf(caught));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  function applyPreset(preset: ProviderPreset): void {
    setProviderName(preset.providerName);
    setBaseUrl(preset.baseUrl);
    setModel(preset.model);
    setTestResult(null);
    setError(null);
  }

  function apiKeyForRequest(): string | undefined {
    if (clearKey) return undefined;
    const trimmed = apiKey.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  async function testConnection(): Promise<void> {
    setTesting(true);
    setError(null);
    setTestResult(null);
    try {
      const result = await aiApi.testConnection({
        providerName: providerName.trim() || undefined,
        baseUrl: baseUrl.trim() || undefined,
        model: model.trim() || undefined,
        apiKey: apiKeyForRequest(),
      });
      setTestResult(result);
      if (result.ok && result.models) setModels(result.models);
    } catch (caught) {
      setTestResult({ ok: false, error: messageOf(caught) });
    } finally {
      setTesting(false);
    }
  }

  async function save(): Promise<void> {
    const trimmedBaseUrl = baseUrl.trim();
    const trimmedModel = model.trim();
    if (!trimmedBaseUrl || !trimmedModel) {
      setError('Base URL and model are required.');
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const input: UpdateAiConfigInput = {
        providerName: providerName.trim(),
        baseUrl: trimmedBaseUrl,
        model: trimmedModel,
        systemPrompt,
      };
      if (clearKey) {
        input.clearApiKey = true;
      } else if (apiKey.trim()) {
        input.apiKey = apiKey.trim();
      }
      const saved = await aiApi.saveConfig(input);
      setApiKeyMasked(saved.apiKeyMasked);
      setHasApiKey(saved.hasApiKey);
      setApiKey('');
      setClearKey(false);
      onSaved?.(saved);
      onClose();
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setSaving(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void save();
  }

  const keyPlaceholder = clearKey
    ? 'Key will be cleared on save'
    : hasApiKey
      ? apiKeyMasked
      : 'sk-…';

  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto bg-black/75 p-3 sm:p-6"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="ai-settings-title"
        className="tactical-panel mx-auto flex w-full max-w-2xl flex-col"
      >
        <header className="flex items-start justify-between gap-3 border-b border-line px-3 py-2.5">
          <div className="min-w-0">
            <div className="mb-1 flex items-center gap-2">
              <Sparkles size={13} className="text-gm" aria-hidden="true" />
              <span className="tactical-label text-gm/80">AI Assistant (BYOK)</span>
            </div>
            <h2
              id="ai-settings-title"
              className="truncate text-base font-semibold tracking-tight"
            >
              Provider Settings
            </h2>
          </div>
          <button
            type="button"
            className="tactical-btn tactical-btn-ghost min-h-0 shrink-0 px-1.5 py-1"
            title="Close AI settings"
            aria-label="Close AI settings"
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </header>

        <form
          id="ai-settings-form"
          className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5"
          onSubmit={handleSubmit}
        >
          <div className="grid gap-3">
            <section className="tactical-panel-raised p-2.5">
              <h3 className="tactical-label mb-2">Quick presets</h3>
              <div className="flex flex-wrap gap-1.5">
                {AI_PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="tactical-btn min-h-0 px-2 py-1"
                    onClick={() => applyPreset(preset)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <p className="mt-1.5 text-[10px] text-ink-faint">
                Any OpenAI-compatible endpoint works. Local providers need no API
                key.
              </p>
            </section>

            <section className="tactical-panel-raised p-2.5">
              <h3 className="tactical-label mb-2">Connection</h3>
              <div className="grid gap-2">
                <label className="block">
                  <span className="tactical-label mb-1 block">Provider name</span>
                  <input
                    aria-label="Provider name"
                    className="tactical-input"
                    value={providerName}
                    maxLength={80}
                    onChange={(event) => setProviderName(event.target.value)}
                    placeholder="OpenAI"
                  />
                </label>

                <label className="block">
                  <span className="tactical-label mb-1 block">Base URL</span>
                  <input
                    aria-label="Base URL"
                    className="tactical-input font-mono text-[12px]"
                    value={baseUrl}
                    onChange={(event) => setBaseUrl(event.target.value)}
                    placeholder="https://api.openai.com/v1"
                    spellCheck={false}
                  />
                </label>

                <div>
                  <span className="tactical-label mb-1 block">API key</span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="relative min-w-[220px] flex-1">
                      <input
                        aria-label="API Key"
                        className="tactical-input pr-9 font-mono text-[12px]"
                        type={showKey ? 'text' : 'password'}
                        value={apiKey}
                        placeholder={keyPlaceholder}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(event) => {
                          setApiKey(event.target.value);
                          if (event.target.value) setClearKey(false);
                        }}
                      />
                      <button
                        type="button"
                        className="tactical-btn tactical-btn-ghost absolute top-1/2 right-0.5 min-h-0 -translate-y-1/2 px-1.5 py-1"
                        aria-label={showKey ? 'Hide API key' : 'Show API key'}
                        title={showKey ? 'Hide API key' : 'Show API key'}
                        onClick={() => setShowKey((current) => !current)}
                      >
                        {showKey ? (
                          <EyeOff size={13} aria-hidden="true" />
                        ) : (
                          <Eye size={13} aria-hidden="true" />
                        )}
                      </button>
                    </div>
                    {hasApiKey ? (
                      <button
                        type="button"
                        className="tactical-btn tactical-btn-ghost min-h-0 px-2 py-1"
                        aria-label="Clear Key"
                        disabled={clearKey}
                        onClick={() => {
                          setClearKey(true);
                          setApiKey('');
                          setTestResult(null);
                        }}
                      >
                        <KeyRound size={12} aria-hidden="true" />
                        Clear Key
                      </button>
                    ) : null}
                  </div>
                  <p className="mt-1 text-[10px] text-ink-faint">
                    {hasApiKey && !clearKey
                      ? `A key is saved (${apiKeyMasked}). Leave blank to keep it.`
                      : 'The key is stored server-side and never returned to the browser.'}
                  </p>
                </div>

                <label className="block">
                  <span className="tactical-label mb-1 block">Model</span>
                  <input
                    aria-label="Model"
                    className="tactical-input font-mono text-[12px]"
                    value={model}
                    list="ai-model-suggestions"
                    maxLength={200}
                    onChange={(event) => setModel(event.target.value)}
                    placeholder="gpt-4o-mini"
                    spellCheck={false}
                  />
                  <datalist id="ai-model-suggestions">
                    {models.map((id) => (
                      <option key={id} value={id} />
                    ))}
                  </datalist>
                </label>

                <label className="block">
                  <span className="tactical-label mb-1 block">
                    Custom system prompt
                  </span>
                  <textarea
                    aria-label="Custom system prompt"
                    className="tactical-input min-h-[76px] resize-y"
                    value={systemPrompt}
                    maxLength={8000}
                    onChange={(event) => setSystemPrompt(event.target.value)}
                    placeholder="Optional table tone, house rules or campaign framing."
                  />
                </label>
              </div>
            </section>

            {testResult ? (
              testResult.ok ? (
                <div
                  role="status"
                  className="flex items-center gap-2 border border-success/40 bg-success/10 px-2.5 py-1.5 text-[11px] text-success"
                >
                  <CheckCircle2 size={12} aria-hidden="true" />
                  {testResult.models && testResult.models.length > 0
                    ? `Connection successful — ${testResult.models.length} model${
                        testResult.models.length === 1 ? '' : 's'
                      } available`
                    : 'Connection successful'}
                </div>
              ) : (
                <div
                  role="alert"
                  className="flex items-start gap-2 border border-danger/40 bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger"
                >
                  <AlertTriangle size={12} className="mt-0.5" aria-hidden="true" />
                  <span className="break-all">
                    {testResult.error ?? 'The provider could not be reached.'}
                  </span>
                </div>
              )
            ) : null}

            {error ? (
              <div
                role="alert"
                className="flex items-center gap-2 border border-danger/40 bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger"
              >
                <AlertTriangle size={12} aria-hidden="true" />
                {error}
              </div>
            ) : null}
          </div>
        </form>

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface/60 px-3 py-2">
          <button
            type="button"
            className="tactical-btn min-h-0 px-2 py-1"
            onClick={() => void testConnection()}
            disabled={loading || testing || saving}
          >
            {testing ? (
              <Loader2 size={12} className="animate-spin" aria-hidden="true" />
            ) : (
              <Zap size={12} aria-hidden="true" />
            )}
            Test Connection
          </button>
          <span className="flex items-center gap-1.5">
            <button
              type="button"
              className="tactical-btn min-h-0 px-2 py-1"
              onClick={onClose}
              disabled={saving}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="ai-settings-form"
              className="tactical-btn tactical-btn-gm"
              disabled={loading || saving}
            >
              {saving ? (
                <Loader2 size={12} className="animate-spin" aria-hidden="true" />
              ) : (
                <Save size={12} aria-hidden="true" />
              )}
              Save
            </button>
          </span>
        </footer>
      </div>
    </div>
  );
}
