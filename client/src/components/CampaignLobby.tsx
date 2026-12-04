/**
 * Campaign lobby: campaign list, GM creation/import controls and invite joining.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Shield,
  Upload,
  User,
  Users,
} from 'lucide-react';
import type { CampaignSummaryDTO, UserRole } from '@rpg-manager/shared';
import { ApiError, campaignsApi, exportImportApi } from '../api/client';
import { useOptionalAuth } from '../state/auth';

export interface CreateCampaignFormValues {
  name: string;
  description: string;
  seedPresets: boolean;
}

export interface CampaignLobbyProps {
  /** Controlled campaign list; omit to load from `GET /api/campaigns`. */
  campaigns?: CampaignSummaryDTO[];
  viewerRole?: UserRole;
  loading?: boolean;
  error?: string | null;
  onOpenCampaign?: (campaign: CampaignSummaryDTO) => void;
  onCreateCampaign?: (
    values: CreateCampaignFormValues,
  ) => Promise<unknown> | void;
  onJoinCampaign?: (inviteCode: string) => Promise<unknown> | void;
  onImportCampaign?: (file: File) => Promise<unknown> | void;
  onRefresh?: () => Promise<unknown> | void;
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'The operation failed. Please try again.';
}

function displayUrlFor(campaign: CampaignSummaryDTO): string {
  if (!campaign.displayToken) return '';
  const origin =
    typeof window !== 'undefined' && window.location
      ? window.location.origin
      : '';
  return `${origin}/display/${campaign.id}?token=${encodeURIComponent(
    campaign.displayToken,
  )}`;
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

export function CampaignLobby({
  campaigns,
  viewerRole,
  loading,
  error,
  onOpenCampaign,
  onCreateCampaign,
  onJoinCampaign,
  onImportCampaign,
  onRefresh,
}: CampaignLobbyProps) {
  const auth = useOptionalAuth();
  const role: UserRole = viewerRole ?? auth?.user?.role ?? 'player';
  const canManage = role === 'gm';

  const controlled = campaigns !== undefined;
  const [remoteCampaigns, setRemoteCampaigns] = useState<CampaignSummaryDTO[]>(
    [],
  );
  const [remoteLoading, setRemoteLoading] = useState(!controlled);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const items = campaigns ?? remoteCampaigns;
  const isLoading = loading ?? remoteLoading;
  const shownError = error ?? remoteError;
  const liveCount = items.filter((item) => Boolean(item.activeSceneId)).length;

  const onRefreshRef = useRef(onRefresh);
  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  const refresh = useCallback(async () => {
    if (controlled) {
      await onRefreshRef.current?.();
      return;
    }
    setRemoteLoading(true);
    setRemoteError(null);
    try {
      const response = await campaignsApi.list();
      setRemoteCampaigns(response.campaigns);
    } catch (caught) {
      setRemoteError(messageOf(caught));
    } finally {
      setRemoteLoading(false);
    }
  }, [controlled]);

  useEffect(() => {
    if (!controlled) void refresh();
  }, [controlled, refresh]);

  const [createName, setCreateName] = useState('');
  const [createDescription, setCreateDescription] = useState('');
  const [seedPresets, setSeedPresets] = useState(true);
  const [joinCode, setJoinCode] = useState('');
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<
    'create' | 'join' | 'import' | null
  >(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = createName.trim();
    if (!name) {
      setActionError('Campaign name is required.');
      return;
    }

    setActionError(null);
    setBusyAction('create');
    try {
      const values: CreateCampaignFormValues = {
        name,
        description: createDescription.trim(),
        seedPresets,
      };
      if (onCreateCampaign) {
        await onCreateCampaign(values);
      } else {
        await campaignsApi.create(values);
      }
      setCreateName('');
      setCreateDescription('');
      setSeedPresets(true);
      await refresh();
    } catch (caught) {
      setActionError(messageOf(caught));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleJoin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const inviteCode = joinCode.trim().toUpperCase();
    if (!inviteCode) {
      setActionError('Enter an invite code to join a campaign.');
      return;
    }

    setActionError(null);
    setBusyAction('join');
    try {
      if (onJoinCampaign) {
        await onJoinCampaign(inviteCode);
      } else {
        await campaignsApi.join(inviteCode);
      }
      setJoinCode('');
      await refresh();
    } catch (caught) {
      setActionError(messageOf(caught));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleImport(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;

    setActionError(null);
    setBusyAction('import');
    try {
      if (onImportCampaign) {
        await onImportCampaign(file);
      } else {
        await exportImportApi.importZip(file);
      }
      await refresh();
    } catch (caught) {
      setActionError(messageOf(caught));
    } finally {
      setBusyAction(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function copyValue(key: string, value: string) {
    if (!value) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else {
        legacyCopy(value);
      }
      setCopiedKey(key);
      setActionError(null);
    } catch {
      setActionError('Clipboard access is unavailable in this browser.');
    }
  }

  function openCampaign(campaign: CampaignSummaryDTO) {
    if (onOpenCampaign) {
      onOpenCampaign(campaign);
      return;
    }
    window.location.assign(`/campaign/${campaign.id}`);
  }

  return (
    <div className="min-h-screen bg-canvas text-ink">
      <div className="mx-auto w-full max-w-7xl px-4 py-5">
        <header className="relative mb-4 overflow-hidden border border-line bg-surface">
          <img
            src="/art/campaign-cover.jpg"
            alt=""
            className="absolute inset-0 h-full w-full object-cover opacity-60"
            draggable={false}
          />
          <div
            className="absolute inset-0 bg-gradient-to-r from-[#0b0d11] via-[#0b0d11]/85 to-[#0b0d11]/40"
            aria-hidden="true"
          />
          <div className="relative flex flex-wrap items-end justify-between gap-3 p-4">
            <div>
              <div className="mb-1 flex items-center gap-2">
                <span className="h-1.5 w-1.5 bg-gm" aria-hidden="true" />
                <span className="tactical-label">Operations Lobby</span>
              </div>
              <h1 className="text-xl font-semibold tracking-tight text-ink">
                Campaign Roster
              </h1>
              <p className="mt-0.5 text-xs text-ink-dim">
                Select an active campaign, join a table, or manage your roster.
              </p>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <span className="tactical-badge border-line text-ink-dim">
                  <Users size={10} aria-hidden="true" />
                  {items.length} campaigns
                </span>
                <span
                  className={`tactical-badge ${
                    liveCount > 0 ? 'text-success' : 'border-line text-ink-faint'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 ${
                      liveCount > 0 ? 'bg-success' : 'bg-ink-faint'
                    }`}
                    aria-hidden="true"
                  />
                  {liveCount} live
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span
                className={`tactical-badge ${
                  canManage ? 'text-gm' : 'text-player'
                }`}
              >
                {canManage ? <Shield size={11} /> : <User size={11} />}
                {canManage ? 'GM' : 'PLAYER'}
              </span>
              <button
                type="button"
                className="tactical-btn"
                onClick={() => void refresh()}
                disabled={isLoading}
              >
                <RefreshCw
                  size={12}
                  className={isLoading ? 'animate-spin' : ''}
                  aria-hidden="true"
                />
                Refresh
              </button>
            </div>
          </div>
        </header>

        {shownError || actionError ? (
          <div
            role="alert"
            className="mb-3 flex items-start gap-2 border border-danger/40 bg-danger-soft px-3 py-2 text-xs text-danger"
          >
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>{actionError ?? shownError}</span>
          </div>
        ) : null}

        <div
          className={`mb-4 grid gap-3 ${
            canManage ? 'md:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]' : ''
          }`}
        >
          {canManage ? (
            <section
              className="tactical-panel p-3"
              aria-labelledby="create-campaign-heading"
            >
              <div className="mb-2.5 flex items-center justify-between border-b border-line pb-2">
                <h2
                  id="create-campaign-heading"
                  className="flex items-center gap-1.5 text-sm font-semibold"
                >
                  <Plus size={14} className="text-gm" aria-hidden="true" />
                  Create Campaign
                </h2>
                <span className="tactical-label text-gm/80">GM only</span>
              </div>
              <form
                className="grid gap-2.5 sm:grid-cols-2"
                onSubmit={handleCreate}
              >
                <div className="sm:col-span-2">
                  <label
                    htmlFor="campaign-name"
                    className="tactical-label mb-1 block"
                  >
                    Campaign name
                  </label>
                  <input
                    id="campaign-name"
                    name="campaignName"
                    className="tactical-input"
                    value={createName}
                    onChange={(event) => setCreateName(event.target.value)}
                    placeholder="The Ashen Frontier"
                    maxLength={120}
                    required
                  />
                </div>
                <div className="sm:col-span-2">
                  <label
                    htmlFor="campaign-description"
                    className="tactical-label mb-1 block"
                  >
                    Description
                  </label>
                  <input
                    id="campaign-description"
                    name="campaignDescription"
                    className="tactical-input"
                    value={createDescription}
                    onChange={(event) =>
                      setCreateDescription(event.target.value)
                    }
                    placeholder="Optional briefing"
                  />
                </div>
                <label className="flex items-center gap-2 text-[11px] text-ink-dim sm:col-span-2">
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5 accent-amber-500"
                    checked={seedPresets}
                    onChange={(event) => setSeedPresets(event.target.checked)}
                  />
                  Seed the three starter entity templates
                </label>
                <div className="flex flex-wrap items-center justify-between gap-2 sm:col-span-2">
                  <label className="tactical-btn cursor-pointer">
                    <Upload size={12} aria-hidden="true" />
                    {busyAction === 'import'
                      ? 'Importing…'
                      : 'Import Campaign .zip'}
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".zip,application/zip"
                      className="sr-only"
                      onChange={(event) => void handleImport(event)}
                      disabled={busyAction === 'import'}
                    />
                  </label>
                  <button
                    type="submit"
                    className="tactical-btn tactical-btn-gm"
                    disabled={busyAction === 'create'}
                  >
                    {busyAction === 'create' ? (
                      <Loader2
                        size={12}
                        className="animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <Plus size={12} aria-hidden="true" />
                    )}
                    Create Campaign
                  </button>
                </div>
              </form>
            </section>
          ) : null}

          <section
            className="tactical-panel p-3"
            aria-labelledby="join-campaign-heading"
          >
            <div className="mb-2.5 flex items-center justify-between border-b border-line pb-2">
              <h2
                id="join-campaign-heading"
                className="flex items-center gap-1.5 text-sm font-semibold"
              >
                <Link2 size={14} className="text-player" aria-hidden="true" />
                Join Campaign
              </h2>
              <span className="tactical-label">Invite code</span>
            </div>
            <form className="flex items-end gap-2" onSubmit={handleJoin}>
              <div className="min-w-0 flex-1">
                <label
                  htmlFor="join-invite-code"
                  className="tactical-label mb-1 block"
                >
                  Invite code
                </label>
                <input
                  id="join-invite-code"
                  name="inviteCode"
                  className="tactical-input font-mono tracking-[0.18em] uppercase"
                  value={joinCode}
                  onChange={(event) => setJoinCode(event.target.value)}
                  placeholder="ABCD1234"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={32}
                />
              </div>
              <button
                type="submit"
                className="tactical-btn tactical-btn-player"
                disabled={busyAction === 'join'}
              >
                {busyAction === 'join' ? (
                  <Loader2
                    size={12}
                    className="animate-spin"
                    aria-hidden="true"
                  />
                ) : (
                  <Users size={12} aria-hidden="true" />
                )}
                Join Campaign
              </button>
            </form>
            <p className="mt-2 text-[10px] leading-snug text-ink-faint">
              Ask your Game Master for the 8-character campaign invite code.
            </p>
          </section>
        </div>

        <section
          className="tactical-panel overflow-hidden"
          aria-labelledby="campaign-list-heading"
        >
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <h2
              id="campaign-list-heading"
              className="flex items-center gap-1.5 text-sm font-semibold"
            >
              <Users size={14} className="text-ink-dim" aria-hidden="true" />
              Your Campaigns
            </h2>
            <span className="tactical-label">
              {items.length} record{items.length === 1 ? '' : 's'}
            </span>
          </div>

          {isLoading ? (
            <div className="flex items-center gap-2 px-3 py-8 text-xs text-ink-dim">
              <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              Loading campaign roster…
            </div>
          ) : items.length === 0 ? (
            <div className="px-3 py-10 text-center">
              <div className="font-mono text-xs tracking-wide text-ink-dim uppercase">
                No campaigns assigned
              </div>
              <p className="mx-auto mt-1 max-w-md text-[11px] text-ink-faint">
                {canManage
                  ? 'Create a campaign above or import an existing .zip bundle.'
                  : 'Join a table with an invite code from your Game Master.'}
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 p-3 md:grid-cols-2 lg:grid-cols-3">
              {items.map((campaign) => {
                const campaignIsGm = Boolean(
                  campaign.inviteCode || campaign.displayToken,
                );
                const displayUrl = displayUrlFor(campaign);
                const isLive = Boolean(campaign.activeSceneId);
                return (
                  <article
                    key={campaign.id}
                    data-campaign-id={campaign.id}
                    className="tactical-panel group flex flex-col overflow-hidden transition-colors hover:border-line-strong"
                  >
                    <div className="relative aspect-video overflow-hidden bg-canvas">
                      <img
                        src="/art/campaign-cover.jpg"
                        alt=""
                        className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                        draggable={false}
                      />
                      <div
                        className="absolute inset-0 bg-gradient-to-t from-[#0b0d11] via-[#0b0d11]/45 to-[#0b0d11]/10"
                        aria-hidden="true"
                      />
                      <div className="absolute inset-x-0 top-0 flex items-start justify-between gap-2 p-2.5">
                        <span
                          className={`tactical-badge ${
                            isLive
                              ? 'text-success'
                              : 'border-line text-ink-faint'
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 ${
                              isLive ? 'bg-success' : 'bg-ink-faint'
                            }`}
                            aria-hidden="true"
                          />
                          {isLive ? 'LIVE' : 'NO SCENE'}
                        </span>
                        <span
                          className={`tactical-badge ${
                            campaignIsGm ? 'text-gm' : 'text-player'
                          }`}
                        >
                          {campaignIsGm ? (
                            <Shield size={10} aria-hidden="true" />
                          ) : (
                            <User size={10} aria-hidden="true" />
                          )}
                          {campaignIsGm ? 'GM' : 'PLAYER'}
                        </span>
                      </div>
                      <div className="absolute inset-x-0 bottom-0 p-2.5">
                        <h3 className="truncate text-[13px] font-semibold text-ink">
                          {campaign.name}
                        </h3>
                        <div className="mt-0.5 font-mono text-[9px] tracking-wide text-ink-faint">
                          ID {campaign.id.slice(0, 8)}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-1 flex-col gap-2.5 p-3">
                      <p className="line-clamp-2 min-h-[2.4em] text-[11px] leading-snug text-ink-faint">
                        {campaign.description || 'No briefing supplied.'}
                      </p>

                      <div className="border-t border-line/70 pt-2">
                        <div className="tactical-label mb-1">Invite Code</div>
                        {campaignIsGm && campaign.inviteCode ? (
                          <div className="flex items-center justify-between gap-2">
                            <code className="border border-line bg-surface px-1.5 py-0.5 font-mono text-[11px] tracking-[0.14em] text-gm">
                              {campaign.inviteCode}
                            </code>
                            <button
                              type="button"
                              className="tactical-btn tactical-btn-ghost min-h-0 px-1.5 py-1"
                              onClick={() =>
                                void copyValue(
                                  `invite-${campaign.id}`,
                                  campaign.inviteCode ?? '',
                                )
                              }
                              title="Copy invite code"
                            >
                              {copiedKey === `invite-${campaign.id}` ? (
                                <Check
                                  size={11}
                                  className="text-success"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Copy size={11} aria-hidden="true" />
                              )}
                              <span className="sr-only">Copy invite code</span>
                            </button>
                          </div>
                        ) : (
                          <span className="font-mono text-[11px] text-ink-faint">
                            Restricted
                          </span>
                        )}
                      </div>

                      {campaignIsGm && displayUrl ? (
                        <div className="border-t border-line/70 pt-2">
                          <div className="tactical-label mb-1">
                            Table Display
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className="min-w-0 truncate font-mono text-[10px] text-ink-dim"
                              title={displayUrl}
                            >
                              {displayUrl}
                            </span>
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                className="tactical-btn tactical-btn-ghost min-h-0 px-1.5 py-1"
                                onClick={() =>
                                  void copyValue(
                                    `display-${campaign.id}`,
                                    displayUrl,
                                  )
                                }
                                title="Copy table display URL"
                              >
                                {copiedKey === `display-${campaign.id}` ? (
                                  <Check
                                    size={11}
                                    className="text-success"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Copy size={11} aria-hidden="true" />
                                )}
                                <span className="sr-only">
                                  Copy table display URL
                                </span>
                              </button>
                              <button
                                type="button"
                                className="tactical-btn tactical-btn-ghost min-h-0 px-1.5 py-1"
                                onClick={() =>
                                  window.open(
                                    displayUrl,
                                    '_blank',
                                    'noopener,noreferrer',
                                  )
                                }
                                title="Open table display"
                              >
                                <ExternalLink
                                  size={11}
                                  aria-hidden="true"
                                />
                                <span className="sr-only">
                                  Open table display
                                </span>
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : null}

                      <button
                        type="button"
                        className="tactical-btn mt-auto w-full"
                        onClick={() => openCampaign(campaign)}
                      >
                        <ExternalLink size={12} aria-hidden="true" />
                        Open Campaign
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        <footer className="mt-3 flex items-center justify-between font-mono text-[9px] tracking-wide text-ink-faint uppercase">
          <span>Roster sync // REST</span>
          <span>{new Date().getUTCFullYear()}</span>
        </footer>
      </div>
    </div>
  );
}
