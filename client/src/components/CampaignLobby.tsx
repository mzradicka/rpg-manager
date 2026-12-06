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
  Sparkles,
  Trash2,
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
  /** Seeds the bundled Cyberpunk RED demo. Defaults to `campaignsApi.seedDemo`. */
  onSeedDemo?: () => Promise<unknown> | void;
  onRefresh?: () => Promise<unknown> | void;
  /**
   * Deletes a GM-owned campaign. Omitting it falls back to
   * `campaignsApi.remove`; both paths refresh the roster afterwards.
   */
  onDeleteCampaign?: (campaign: CampaignSummaryDTO) => Promise<unknown> | void;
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
  onSeedDemo,
  onRefresh,
  onDeleteCampaign,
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
    'create' | 'join' | 'import' | 'seed' | null
  >(null);
  const [seedStatus, setSeedStatus] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  /** Campaign id whose destructive confirm step is expanded. */
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  /** Campaign id currently being deleted (disables its controls). */
  const [deletingId, setDeletingId] = useState<string | null>(null);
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

  async function handleSeedDemo() {
    setActionError(null);
    setSeedStatus(null);
    setBusyAction('seed');
    try {
      if (onSeedDemo) {
        await onSeedDemo();
      } else {
        await campaignsApi.seedDemo();
      }
      setSeedStatus('Loaded "Redline at Kabuki Market" demo campaign.');
      await refresh();
    } catch (caught) {
      setActionError(messageOf(caught));
    } finally {
      setBusyAction(null);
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
    window.location.assign(`/campaigns/${campaign.id}`);
  }

  async function deleteCampaign(campaign: CampaignSummaryDTO) {
    setDeletingId(campaign.id);
    setActionError(null);
    try {
      if (onDeleteCampaign) {
        await onDeleteCampaign(campaign);
      } else {
        await campaignsApi.remove(campaign.id);
      }
      setDeleteConfirmId(null);
      await refresh();
    } catch (caught) {
      setActionError(messageOf(caught));
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="relative min-h-screen overflow-hidden bg-canvas text-ink">
      <div
        className="pointer-events-none absolute inset-0"
        aria-hidden="true"
        style={{
          background:
            'radial-gradient(circle at 12% 4%, rgba(245, 158, 11, 0.12), transparent 46%), radial-gradient(circle at 92% 24%, rgba(56, 189, 248, 0.1), transparent 42%), radial-gradient(circle at 60% 100%, rgba(52, 211, 153, 0.06), transparent 50%)',
        }}
      />

      <div className="relative mx-auto w-full max-w-7xl px-4 py-6 sm:px-6">
        <header className="glass-surface relative mb-5 overflow-hidden rounded-3xl">
          <img
            src="/art/campaign-cover.jpg"
            alt=""
            className="absolute inset-0 h-full w-full object-cover opacity-60"
            draggable={false}
          />
          <div
            className="absolute inset-0 bg-gradient-to-r from-[#07090d] via-[#07090d]/85 to-[#07090d]/40"
            aria-hidden="true"
          />
          <div
            className="pointer-events-none absolute -top-24 right-10 h-56 w-56 rounded-full bg-gm/10 blur-3xl"
            aria-hidden="true"
          />
          <div className="relative flex flex-wrap items-end justify-between gap-4 p-5 sm:p-6">
            <div>
              <div className="mb-2 flex items-center gap-2">
                <span
                  className="glass-pill flex h-6 items-center gap-1.5 px-2.5 text-[10px] font-semibold tracking-wide text-gm"
                >
                  <span
                    className="h-1.5 w-1.5 rounded-full bg-gm"
                    aria-hidden="true"
                  />
                  Operations Lobby
                </span>
              </div>
              <h1 className="text-3xl font-semibold tracking-tight text-ink">
                Campaign Roster
              </h1>
              <p className="mt-1.5 text-sm text-ink-dim">
                Select an active campaign, join a table, or manage your roster.
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <span className="tactical-badge gap-1.5 text-ink-dim">
                  <Users size={11} aria-hidden="true" />
                  {items.length} campaigns
                </span>
                <span
                  className={`tactical-badge gap-1.5 ${
                    liveCount > 0 ? 'text-success' : 'text-ink-faint'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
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
                className={`tactical-badge gap-1.5 ${
                  canManage ? 'text-gm' : 'text-player'
                }`}
              >
                {canManage ? (
                  <Shield size={11} aria-hidden="true" />
                ) : (
                  <User size={11} aria-hidden="true" />
                )}
                {canManage ? 'GM' : 'PLAYER'}
              </span>
              <button
                type="button"
                className="glass-pill flex h-9 items-center gap-1.5 px-4 text-xs font-medium text-ink transition-colors hover:bg-white/10"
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
            className="mb-4 flex items-start gap-2 rounded-xl border border-danger/40 bg-danger-soft px-3.5 py-2.5 text-xs text-danger"
          >
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <span>{actionError ?? shownError}</span>
          </div>
        ) : null}

        <div
          className={`mb-5 grid gap-4 ${
            canManage ? 'md:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]' : ''
          }`}
        >
          {canManage ? (
            <section
              className="glass-surface rounded-2xl p-4 sm:p-5"
              aria-labelledby="create-campaign-heading"
            >
              <div className="mb-4 flex items-center justify-between">
                <h2
                  id="create-campaign-heading"
                  className="flex items-center gap-2 text-base font-semibold"
                >
                  <Plus size={16} className="text-gm" aria-hidden="true" />
                  Create Campaign
                </h2>
                <span className="tactical-label text-gm/80">GM only</span>
              </div>
              <form
                className="grid gap-3 sm:grid-cols-2"
                onSubmit={handleCreate}
              >
                <div className="sm:col-span-2">
                  <label
                    htmlFor="campaign-name"
                    className="tactical-label mb-1.5 block"
                  >
                    Campaign name
                  </label>
                  <input
                    id="campaign-name"
                    name="campaignName"
                    className="tactical-input rounded-xl"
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
                    className="tactical-label mb-1.5 block"
                  >
                    Description
                  </label>
                  <input
                    id="campaign-description"
                    name="campaignDescription"
                    className="tactical-input rounded-xl"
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
                <div className="mt-1 flex flex-wrap items-center justify-between gap-2 sm:col-span-2">
                  <label className="tactical-btn cursor-pointer rounded-full">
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
                  {canManage ? (
                    <button
                      type="button"
                      className="tactical-btn rounded-full"
                      onClick={() => void handleSeedDemo()}
                      disabled={busyAction === 'seed'}
                    >
                      {busyAction === 'seed' ? (
                        <Loader2
                          size={12}
                          className="animate-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <Sparkles size={12} aria-hidden="true" />
                      )}
                      {busyAction === 'seed'
                        ? 'Loading Demo…'
                        : 'Load Cyberpunk RED Demo'}
                    </button>
                  ) : null}
                  <button
                    type="submit"
                    className="tactical-btn tactical-btn-gm rounded-full px-5"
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
              {seedStatus ? (
                <p
                  role="status"
                  className="mt-3 flex items-start gap-2 rounded-xl border border-success/40 bg-success/10 px-3.5 py-2.5 text-xs text-success"
                >
                  <Check size={14} className="mt-0.5 shrink-0" />
                  <span>{seedStatus}</span>
                </p>
              ) : null}
            </section>
          ) : null}

          <section
            className="glass-surface rounded-2xl p-4 sm:p-5"
            aria-labelledby="join-campaign-heading"
          >
            <div className="mb-4 flex items-center justify-between">
              <h2
                id="join-campaign-heading"
                className="flex items-center gap-2 text-base font-semibold"
              >
                <Link2 size={16} className="text-player" aria-hidden="true" />
                Join Campaign
              </h2>
              <span className="tactical-label">Invite code</span>
            </div>
            <form className="flex items-end gap-2.5" onSubmit={handleJoin}>
              <div className="min-w-0 flex-1">
                <label
                  htmlFor="join-invite-code"
                  className="tactical-label mb-1.5 block"
                >
                  Invite code
                </label>
                <input
                  id="join-invite-code"
                  name="inviteCode"
                  className="tactical-input rounded-xl font-mono tracking-[0.18em] uppercase"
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
                className="tactical-btn tactical-btn-player rounded-full px-5"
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
            <p className="mt-2.5 text-[11px] leading-snug text-ink-faint">
              Ask your Game Master for the 8-character campaign invite code.
            </p>
          </section>
        </div>

        <section
          className="glass-surface overflow-hidden rounded-2xl"
          aria-labelledby="campaign-list-heading"
        >
          <div className="flex items-center justify-between border-b border-white/10 px-4 py-3 sm:px-5">
            <h2
              id="campaign-list-heading"
              className="flex items-center gap-2 text-base font-semibold"
            >
              <Users size={16} className="text-ink-dim" aria-hidden="true" />
              Your Campaigns
            </h2>
            <span className="tactical-label">
              {items.length} record{items.length === 1 ? '' : 's'}
            </span>
          </div>

          {isLoading ? (
            <div className="flex items-center gap-2 px-5 py-10 text-xs text-ink-dim">
              <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              Loading campaign roster…
            </div>
          ) : items.length === 0 ? (
            <div className="px-5 py-12 text-center">
              <div className="text-sm font-medium tracking-wide text-ink-dim">
                No campaigns assigned
              </div>
              <p className="mx-auto mt-1.5 max-w-md text-[11px] text-ink-faint">
                {canManage
                  ? 'Create a campaign above or import an existing .zip bundle.'
                  : 'Join a table with an invite code from your Game Master.'}
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 p-4 sm:p-5 md:grid-cols-2 lg:grid-cols-3">
              {items.map((campaign) => {
                const campaignIsGm = Boolean(
                  campaign.inviteCode || campaign.displayToken,
                );
                const displayUrl = displayUrlFor(campaign);
                const isLive = Boolean(campaign.activeSceneId);
                const canDelete =
                  canManage &&
                  (!auth?.user || campaign.ownerGmId === auth.user.id);
                const confirmDelete = deleteConfirmId === campaign.id;
                const deleting = deletingId === campaign.id;
                return (
                  <article
                    key={campaign.id}
                    data-campaign-id={campaign.id}
                    className="glass-card group flex flex-col overflow-hidden rounded-2xl transition-colors hover:border-white/20"
                  >
                    <div className="relative aspect-video overflow-hidden bg-canvas">
                      <img
                        src="/art/campaign-cover.jpg"
                        alt=""
                        className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                        draggable={false}
                      />
                      <div
                        className="absolute inset-0 bg-gradient-to-t from-[#07090d] via-[#07090d]/45 to-[#07090d]/10"
                        aria-hidden="true"
                      />
                      <div className="absolute inset-x-0 top-0 flex items-start justify-between gap-2 p-3">
                        <span
                          className={`tactical-badge gap-1.5 ${
                            isLive ? 'text-success' : 'text-ink-faint'
                          }`}
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              isLive ? 'bg-success' : 'bg-ink-faint'
                            }`}
                            aria-hidden="true"
                          />
                          {isLive ? 'LIVE' : 'NO SCENE'}
                        </span>
                        <span
                          className={`tactical-badge gap-1.5 ${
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
                      <div className="absolute inset-x-0 bottom-0 p-3">
                        <h3 className="truncate text-sm font-semibold text-ink">
                          {campaign.name}
                        </h3>
                        <div className="mt-0.5 text-[10px] tracking-wide text-ink-faint">
                          ID {campaign.id.slice(0, 8)}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-1 flex-col gap-3 p-4">
                      <p className="line-clamp-2 min-h-[2.4em] text-[11px] leading-snug text-ink-faint">
                        {campaign.description || 'No briefing supplied.'}
                      </p>

                      <div className="border-t border-white/10 pt-2.5">
                        <div className="tactical-label mb-1.5">Invite code</div>
                        {campaignIsGm && campaign.inviteCode ? (
                          <div className="flex items-center justify-between gap-2">
                            <code className="glass-chip px-2 py-1 font-mono text-[11px] tracking-[0.14em] text-gm">
                              {campaign.inviteCode}
                            </code>
                            <button
                              type="button"
                              className="glass-pill flex h-7 items-center gap-1 px-2 text-ink-dim transition-colors hover:text-ink"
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
                          <span className="text-[11px] text-ink-faint">
                            Restricted
                          </span>
                        )}
                      </div>

                      {campaignIsGm && displayUrl ? (
                        <div className="border-t border-white/10 pt-2.5">
                          <div className="tactical-label mb-1.5">
                            Table display
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className="min-w-0 truncate text-[10px] text-ink-dim"
                              title={displayUrl}
                            >
                              {displayUrl}
                            </span>
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                className="glass-pill flex h-7 w-7 items-center justify-center text-ink-dim transition-colors hover:text-ink"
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
                                className="glass-pill flex h-7 w-7 items-center justify-center text-ink-dim transition-colors hover:text-ink"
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

                      {canDelete ? (
                        <div className="border-t border-white/10 pt-2.5">
                          {confirmDelete ? (
                            <div
                              role="alert"
                              className="flex flex-wrap items-center justify-end gap-1.5"
                            >
                              <span className="mr-auto flex items-center gap-1 text-[10px] font-medium text-danger">
                                <AlertTriangle
                                  size={11}
                                  aria-hidden="true"
                                />
                                Delete this campaign permanently?
                              </span>
                              <button
                                type="button"
                                className="tactical-btn min-h-0 border-danger/50 bg-danger-soft px-2.5 py-1 text-danger"
                                disabled={deletingId !== null}
                                onClick={() => void deleteCampaign(campaign)}
                              >
                                {deleting ? (
                                  <Loader2
                                    size={12}
                                    className="animate-spin"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Trash2
                                    size={12}
                                    aria-hidden="true"
                                  />
                                )}
                                Confirm Delete
                              </button>
                              <button
                                type="button"
                                className="tactical-btn min-h-0 px-2.5 py-1"
                                disabled={deletingId !== null}
                                onClick={() => setDeleteConfirmId(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="glass-pill ml-auto flex h-7 items-center gap-1 px-2 text-[10px] font-medium text-danger/80 transition-colors hover:text-danger"
                              title="Delete campaign"
                              onClick={() => setDeleteConfirmId(campaign.id)}
                            >
                              <Trash2 size={11} aria-hidden="true" />
                              Delete
                            </button>
                          )}
                        </div>
                      ) : null}

                      <button
                        type="button"
                        className="tactical-btn mt-auto w-full rounded-full"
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

        <footer className="mt-4 flex items-center justify-between text-[10px] tracking-wide text-ink-faint">
          <span>Roster sync · REST</span>
          <span>{new Date().getUTCFullYear()}</span>
        </footer>
      </div>
    </div>
  );
}
