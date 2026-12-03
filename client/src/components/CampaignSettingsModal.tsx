/**
 * Campaign settings: identity, player permissions, invite + table-display
 * credentials and the ZIP export entry point (spec Section 4 campaigns routes).
 *
 * `inviteCode` / `displayToken` only ever exist on GM projections, so the
 * credential panels disappear for players along with every mutation control.
 */

import { useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Loader2,
  MonitorPlay,
  RefreshCw,
  Save,
  Settings,
  Shield,
  Sparkles,
  User,
  X,
} from 'lucide-react';
import type { CampaignSummaryDTO } from '@rpg-manager/shared';
import { ApiError, campaignsApi, exportImportApi } from '../api/client';

export interface CampaignSettingsModalProps {
  campaign: CampaignSummaryDTO;
  isGm: boolean;
  onClose: () => void;
  onUpdated: (campaign: CampaignSummaryDTO) => void;
  /** Opens the per-user BYOK AI settings modal; row hidden when omitted. */
  onOpenAiSettings?: () => void;
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'The operation failed. Please try again.';
}

function legacyCopy(value: string): void {
  const area = document.createElement('textarea');
  area.value = value;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  const copied = document.execCommand('copy');
  document.body.removeChild(area);
  if (!copied) throw new Error('Clipboard copy failed');
}

export function CampaignSettingsModal({
  campaign,
  isGm,
  onClose,
  onUpdated,
  onOpenAiSettings,
}: CampaignSettingsModalProps) {
  const [name, setName] = useState(campaign.name);
  const [description, setDescription] = useState(campaign.description);
  const [allowPlayerMapBrowse, setAllowPlayerMapBrowse] = useState(
    campaign.settings.allowPlayerMapBrowse,
  );
  const [allowPlayerDrawing, setAllowPlayerDrawing] = useState(
    campaign.settings.allowPlayerDrawing,
  );
  const [busy, setBusy] = useState<'save' | 'invite' | 'display' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const displayUrl = useMemo(() => {
    if (!campaign.displayToken) return '';
    const origin =
      typeof window !== 'undefined' && window.location
        ? window.location.origin
        : '';
    return `${origin}/display/${campaign.id}?token=${encodeURIComponent(
      campaign.displayToken,
    )}`;
  }, [campaign.displayToken, campaign.id]);

  const dirty =
    name.trim() !== campaign.name ||
    description !== campaign.description ||
    allowPlayerMapBrowse !== campaign.settings.allowPlayerMapBrowse ||
    allowPlayerDrawing !== campaign.settings.allowPlayerDrawing;

  async function save(): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Campaign name is required.');
      return;
    }

    setBusy('save');
    setError(null);
    try {
      const response = await campaignsApi.update(campaign.id, {
        name: trimmed,
        description,
        settings: { allowPlayerMapBrowse, allowPlayerDrawing },
      });
      onUpdated(response.campaign);
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setBusy(null);
    }
  }

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void save();
  }

  async function rotate(kind: 'invite' | 'display') {
    setBusy(kind);
    setError(null);
    try {
      const response =
        kind === 'invite'
          ? await campaignsApi.rotateInvite(campaign.id)
          : await campaignsApi.rotateDisplayToken(campaign.id);
      onUpdated(response.campaign);
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setBusy(null);
    }
  }

  async function copy(key: string, value: string) {
    if (!value) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else {
        legacyCopy(value);
      }
      setCopiedKey(key);
      setError(null);
    } catch {
      setError('Clipboard access is unavailable in this browser.');
    }
  }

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
        aria-labelledby="campaign-settings-title"
        className="tactical-panel mx-auto flex w-full max-w-3xl flex-col"
      >
        <header className="flex items-start justify-between gap-3 border-b border-line px-3 py-2.5">
          <div className="min-w-0">
            <div className="mb-1 flex items-center gap-2">
              <Settings size={13} className="text-gm" aria-hidden="true" />
              <span className="tactical-label text-gm/80">Campaign Settings</span>
              <span
                className={`tactical-badge ${isGm ? 'text-gm' : 'text-player'}`}
              >
                {isGm ? <Shield size={10} aria-hidden="true" /> : <User size={10} aria-hidden="true" />}
                {isGm ? 'GM' : 'PLAYER'}
              </span>
            </div>
            <h2
              id="campaign-settings-title"
              className="truncate text-base font-semibold tracking-tight"
            >
              {campaign.name}
            </h2>
          </div>
          <button
            type="button"
            className="tactical-btn tactical-btn-ghost min-h-0 shrink-0 px-1.5 py-1"
            title="Close campaign settings"
            aria-label="Close campaign settings"
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </header>

        <form className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5" onSubmit={handleSave}>
          <div className="grid gap-3">
            <section className="tactical-panel-raised p-2.5">
              <h3 className="tactical-label mb-2">Identity</h3>
              <div className="grid gap-2">
                <label className="block">
                  <span className="tactical-label mb-1 block">Campaign name</span>
                  <input
                    aria-label="Campaign name"
                    className="tactical-input"
                    value={name}
                    disabled={!isGm}
                    maxLength={120}
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
                <label className="block">
                  <span className="tactical-label mb-1 block">Description</span>
                  <textarea
                    aria-label="Campaign description"
                    className="tactical-input min-h-[64px] resize-y"
                    value={description}
                    disabled={!isGm}
                    onChange={(event) => setDescription(event.target.value)}
                    placeholder="Briefing shown in the campaign lobby."
                  />
                </label>
              </div>
            </section>

            <section className="tactical-panel-raised p-2.5">
              <h3 className="tactical-label mb-2">Player permissions</h3>
              <div className="grid gap-1.5 sm:grid-cols-2">
                <label className="flex items-start gap-2 border border-line bg-surface px-2 py-1.5 text-[11px] text-ink-dim">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-3.5 w-3.5 accent-sky-400"
                    aria-label="Allow player map browse"
                    checked={allowPlayerMapBrowse}
                    disabled={!isGm}
                    onChange={(event) => setAllowPlayerMapBrowse(event.target.checked)}
                  />
                  <span>
                    <span className="block font-medium text-ink">
                      Allow player map browse
                    </span>
                    <span className="block text-[10px] text-ink-faint">
                      Players may open non-active scenes they are allowed to see.
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2 border border-line bg-surface px-2 py-1.5 text-[11px] text-ink-dim">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-3.5 w-3.5 accent-sky-400"
                    aria-label="Allow player drawing"
                    checked={allowPlayerDrawing}
                    disabled={!isGm}
                    onChange={(event) => setAllowPlayerDrawing(event.target.checked)}
                  />
                  <span>
                    <span className="block font-medium text-ink">
                      Allow player drawing
                    </span>
                    <span className="block text-[10px] text-ink-faint">
                      Players can annotate the shared map with drawing tools.
                    </span>
                  </span>
                </label>
              </div>
            </section>

            {onOpenAiSettings ? (
              <section className="tactical-panel-raised flex flex-wrap items-center justify-between gap-2 p-2.5">
                <span className="min-w-0">
                  <span className="tactical-label mb-1 flex items-center gap-1.5">
                    <Sparkles size={12} className="text-gm" aria-hidden="true" />
                    AI Assistant (BYOK)
                  </span>
                  <span className="block text-[11px] text-ink-dim">
                    Connect your own OpenAI-compatible provider for the AI Co-GM.
                  </span>
                </span>
                <button
                  type="button"
                  className="tactical-btn"
                  onClick={onOpenAiSettings}
                >
                  Configure AI API
                </button>
              </section>
            ) : null}

            {isGm ? (
              <>
                <section className="tactical-panel-raised p-2.5">
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="tactical-label flex items-center gap-1.5">
                      <KeyRound size={12} className="text-gm" aria-hidden="true" />
                      Invite code
                    </h3>
                    <span className="font-mono text-[9px] text-ink-faint">
                      campaigns.invite_code
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <code className="border border-line bg-surface px-2 py-1 font-mono text-[13px] tracking-[0.18em] text-gm tnum">
                      {campaign.inviteCode ?? '—'}
                    </code>
                    <button
                      type="button"
                      className="tactical-btn min-h-0 px-2 py-1"
                      aria-label="Copy invite code"
                      onClick={() => void copy('invite', campaign.inviteCode ?? '')}
                    >
                      {copiedKey === 'invite' ? (
                        <Check size={12} className="text-success" aria-hidden="true" />
                      ) : (
                        <Copy size={12} aria-hidden="true" />
                      )}
                      Copy
                    </button>
                    <button
                      type="button"
                      className="tactical-btn tactical-btn-ghost min-h-0 px-2 py-1"
                      onClick={() => void rotate('invite')}
                      disabled={busy !== null}
                    >
                      <RefreshCw
                        size={12}
                        className={busy === 'invite' ? 'animate-spin' : ''}
                        aria-hidden="true"
                      />
                      Rotate
                    </button>
                  </div>
                  <p className="mt-1.5 text-[10px] text-ink-faint">
                    Sharing this code joins a user to the campaign as a player.
                    Rotating it invalidates previous invites.
                  </p>
                </section>

                <section className="tactical-panel-raised p-2.5">
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="tactical-label flex items-center gap-1.5">
                      <MonitorPlay size={12} className="text-player" aria-hidden="true" />
                      Table display URL
                    </h3>
                    <span className="font-mono text-[9px] text-ink-faint">
                      read-only fullscreen
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <input
                      readOnly
                      aria-label="Table display URL"
                      className="tactical-input min-h-0 w-[280px] flex-1 py-1 font-mono text-[11px] text-ink-dim"
                      value={
                        displayUrl ||
                        `/display/${campaign.id}?token=${campaign.displayToken ?? ''}`
                      }
                      onFocus={(event) => event.currentTarget.select()}
                    />
                    <button
                      type="button"
                      className="tactical-btn min-h-0 px-2 py-1"
                      aria-label="Copy table display URL"
                      onClick={() => void copy('display', displayUrl)}
                    >
                      {copiedKey === 'display' ? (
                        <Check size={12} className="text-success" aria-hidden="true" />
                      ) : (
                        <Copy size={12} aria-hidden="true" />
                      )}
                      Copy
                    </button>
                    <button
                      type="button"
                      className="tactical-btn min-h-0 px-2 py-1"
                      aria-label="Open table display"
                      disabled={!displayUrl}
                      onClick={() =>
                        window.open(displayUrl, '_blank', 'noopener,noreferrer')
                      }
                    >
                      <ExternalLink size={12} aria-hidden="true" />
                      Open
                    </button>
                    <button
                      type="button"
                      className="tactical-btn tactical-btn-ghost min-h-0 px-2 py-1"
                      aria-label="Rotate display token"
                      onClick={() => void rotate('display')}
                      disabled={busy !== null}
                    >
                      <RefreshCw
                        size={12}
                        className={busy === 'display' ? 'animate-spin' : ''}
                        aria-hidden="true"
                      />
                      Rotate Token
                    </button>
                  </div>
                  <p className="mt-1.5 text-[10px] text-ink-faint">
                    The token authenticates the display socket; it never grants GM
                    controls. Rotate it if the URL leaks.
                  </p>
                </section>

                <section className="tactical-panel-raised flex flex-wrap items-center justify-between gap-2 p-2.5">
                  <span className="min-w-0">
                    <span className="tactical-label mb-1 block">Backup</span>
                    <span className="block text-[11px] text-ink-dim">
                      Export the whole campaign (entities, templates, scenes, fog,
                      assets) as a portable ZIP bundle.
                    </span>
                  </span>
                  <a
                    className="tactical-btn"
                    href={exportImportApi.exportUrl(campaign.id)}
                    download={`${campaign.name || 'campaign'}.zip`}
                    title="Download campaign export"
                  >
                    <Download size={12} aria-hidden="true" />
                    Export Campaign (.zip)
                  </a>
                </section>
              </>
            ) : (
              <p className="flex items-center gap-2 border border-line bg-surface px-2.5 py-2 text-[11px] text-ink-dim">
                <User size={13} className="text-player" aria-hidden="true" />
                Invite codes, table-display credentials and exports are GM-only.
              </p>
            )}
          </div>

          {error ? (
            <div
              role="alert"
              className="mt-2.5 flex items-center gap-2 border border-danger/40 bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger"
            >
              <AlertTriangle size={12} aria-hidden="true" />
              {error}
            </div>
          ) : null}
        </form>

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface/60 px-3 py-2">
          <span className="font-mono text-[9px] tracking-wide text-ink-faint uppercase">
            id {campaign.id.slice(0, 8)} // updated{' '}
            {new Date(campaign.updatedAt).toLocaleString()}
          </span>
          <span className="flex items-center gap-1.5">
            <button
              type="button"
              className="tactical-btn min-h-0 px-2 py-1"
              onClick={onClose}
              disabled={busy !== null}
            >
              {isGm ? 'Close' : 'Done'}
            </button>
            {isGm ? (
              <button
                type="button"
                className="tactical-btn tactical-btn-gm"
                disabled={busy !== null || !dirty}
                onClick={() => void save()}
              >
                {busy === 'save' ? (
                  <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                ) : (
                  <Save size={12} aria-hidden="true" />
                )}
                Save changes
              </button>
            ) : null}
          </span>
        </footer>
      </div>
    </div>
  );
}
