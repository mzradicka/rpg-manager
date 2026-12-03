/**
 * Granular visibility editor (spec Section 4:
 * `GET|PUT /api/campaigns/:id/visibility...`).
 *
 * GM-only: the coarse mode plus per-player view/edit rules and the table
 * display publication flag. The server re-reads these rows for every
 * projection, so this modal is the single place where they are authored.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Eye,
  EyeOff,
  Loader2,
  MonitorPlay,
  Save,
  Shield,
  Users,
  X,
} from 'lucide-react';
import type {
  CampaignMemberDTO,
  VisibilityMode,
  VisibilityRuleDTO,
  VisibilityTargetType,
} from '@rpg-manager/shared';
import { ApiError, visibilityApi } from '../api/client';

export interface VisibilityModalProps {
  campaignId: string;
  targetType: VisibilityTargetType;
  targetId: string;
  /** Human label rendered in the header (scene name, entity name, ...). */
  targetLabel: string;
  members: CampaignMemberDTO[];
  onClose: () => void;
  onSaved: () => void;
}

const MODES: Array<{ id: VisibilityMode; label: string; hint: string }> = [
  {
    id: 'gm_only',
    label: 'GM Only',
    hint: 'Hidden from every player and from the table display.',
  },
  {
    id: 'all_players',
    label: 'All Players',
    hint: 'Visible read-only to everyone joined to this campaign.',
  },
  {
    id: 'custom',
    label: 'Per-Player Rules',
    hint: 'Explicit view and edit grants per player below.',
  },
];

const TARGET_LABEL: Record<VisibilityTargetType, string> = {
  scene: 'Scene',
  entity: 'Entity',
  token: 'Token',
  drawing: 'Drawing',
  map_pin: 'Map pin',
};

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'The operation failed. Please try again.';
}

function emptyRule(userId: string): VisibilityRuleDTO {
  return { userId, canView: false, canEdit: false };
}

export function VisibilityModal({
  campaignId,
  targetType,
  targetId,
  targetLabel,
  members,
  onClose,
  onSaved,
}: VisibilityModalProps) {
  const players = useMemo(
    () =>
      members
        .filter((member) => member.role === 'player')
        .slice()
        .sort((a, b) => a.username.localeCompare(b.username)),
    [members],
  );

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<VisibilityMode>('gm_only');
  const [visibleOnDisplay, setVisibleOnDisplay] = useState(false);
  const [rules, setRules] = useState<Record<string, VisibilityRuleDTO>>({});

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    visibilityApi
      .get(campaignId, targetType, targetId)
      .then((response) => {
        if (cancelled) return;
        setMode(response.visibility.visibilityMode);
        setVisibleOnDisplay(response.visibility.visibleOnDisplay === true);
        const next: Record<string, VisibilityRuleDTO> = {};
        for (const rule of response.visibility.rules ?? []) {
          next[rule.userId] = {
            userId: rule.userId,
            canView: rule.canView === true,
            canEdit: rule.canEdit === true,
          };
        }
        setRules(next);
      })
      .catch((caught) => {
        if (cancelled) return;
        setError(messageOf(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [campaignId, targetId, targetType]);

  function ruleFor(userId: string): VisibilityRuleDTO {
    return rules[userId] ?? emptyRule(userId);
  }

  function patchRule(userId: string, patch: Partial<VisibilityRuleDTO>) {
    setRules((current) => {
      const next: VisibilityRuleDTO = { ...(current[userId] ?? emptyRule(userId)), ...patch };
      // Editing without viewing is meaningless: drop `canEdit` with `canView`.
      if (patch.canView === false) next.canEdit = false;
      return { ...current, [userId]: next };
    });
  }

  async function handleSave() {
    setBusy(true);
    setError(null);
    try {
      await visibilityApi.set(campaignId, {
        targetType,
        targetId,
        visibilityMode: mode,
        visibleOnDisplay,
        rules: mode === 'custom' ? players.map((member) => ruleFor(member.userId)) : [],
      });
      onSaved();
      onClose();
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-[60] overflow-y-auto bg-black/75 p-3 sm:p-6"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="visibility-modal-title"
        className="tactical-panel mx-auto flex w-full max-w-2xl flex-col"
      >
        <header className="flex items-start justify-between gap-3 border-b border-line px-3 py-2.5">
          <div className="min-w-0">
            <div className="mb-1 flex items-center gap-2">
              <Eye size={13} className="text-gm" aria-hidden="true" />
              <span className="tactical-label text-gm/80">
                Visibility // {TARGET_LABEL[targetType]}
              </span>
              <span className="tactical-badge text-ink-faint">GM only</span>
            </div>
            <h2
              id="visibility-modal-title"
              className="truncate text-base font-semibold tracking-tight"
            >
              {targetLabel || `${TARGET_LABEL[targetType]} visibility`}
            </h2>
          </div>
          <button
            type="button"
            className="tactical-btn tactical-btn-ghost min-h-0 shrink-0 px-1.5 py-1"
            title="Close visibility settings"
            aria-label="Close visibility settings"
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
          {loading ? (
            <div className="flex items-center gap-2 py-8 text-xs text-ink-dim">
              <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              Loading visibility rules…
            </div>
          ) : (
            <div className="grid gap-3">
              <div
                className="grid gap-1.5 sm:grid-cols-3"
                role="radiogroup"
                aria-label="Access mode"
              >
                {MODES.map((option) => {
                  const active = mode === option.id;
                  return (
                    <label
                      key={option.id}
                      className={`tactical-panel flex cursor-pointer items-start gap-2 px-2 py-2 ${
                        active ? 'border-gm/70 bg-gm-soft' : 'hover:border-line-strong'
                      }`}
                    >
                      <input
                        type="radio"
                        name={`${targetType}-${targetId}-visibility-mode`}
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-amber-500"
                        checked={active}
                        onChange={() => setMode(option.id)}
                      />
                      <span className="min-w-0">
                        <span
                          className={`block text-[12px] font-semibold ${
                            active ? 'text-gm' : 'text-ink'
                          }`}
                        >
                          {option.label}
                        </span>
                        <span className="mt-0.5 block text-[10px] leading-snug text-ink-faint">
                          {option.hint}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>

              <div className="tactical-panel flex items-center justify-between gap-2 px-2.5 py-2">
                <span className="flex min-w-0 items-center gap-2">
                  <MonitorPlay
                    size={14}
                    className={visibleOnDisplay ? 'text-success' : 'text-ink-faint'}
                    aria-hidden="true"
                  />
                  <span className="min-w-0">
                    <span className="block text-[12px] font-medium">
                      Visible on Table Display (TV)
                    </span>
                    <span className="block text-[10px] text-ink-faint">
                      Publish this {TARGET_LABEL[targetType].toLowerCase()} to the
                      read-only fullscreen display.
                    </span>
                  </span>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={visibleOnDisplay}
                  aria-label="Visible on table display"
                  className={`flex h-6 w-11 shrink-0 items-center border px-0.5 ${
                    visibleOnDisplay
                      ? 'border-success/70 bg-success/20'
                      : 'border-line-strong bg-surface'
                  }`}
                  onClick={() => setVisibleOnDisplay((current) => !current)}
                >
                  <span
                    className={`h-4 w-4 ${
                      visibleOnDisplay ? 'translate-x-5 bg-success' : 'bg-ink-faint'
                    }`}
                    aria-hidden="true"
                  />
                </button>
              </div>

              {mode === 'custom' ? (
                <div className="tactical-panel overflow-hidden">
                  <div className="flex items-center justify-between border-b border-line px-2.5 py-1.5">
                    <h3 className="tactical-label flex items-center gap-1.5">
                      <Users size={12} className="text-player" aria-hidden="true" />
                      Per-player rules
                    </h3>
                    <span className="font-mono text-[9px] text-ink-faint">
                      visibility_rules
                    </span>
                  </div>
                  {players.length === 0 ? (
                    <p className="px-3 py-5 text-center text-[11px] text-ink-faint">
                      No players have joined this campaign yet.
                    </p>
                  ) : (
                    <table className="w-full border-collapse text-left">
                      <thead>
                        <tr className="border-b border-line bg-surface/70">
                          <th className="tactical-label px-2.5 py-1.5">Player</th>
                          <th className="tactical-label w-24 px-2 py-1.5 text-center">
                            Can View
                          </th>
                          <th className="tactical-label w-24 px-2 py-1.5 text-center">
                            Can Edit
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {players.map((member) => {
                          const rule = ruleFor(member.userId);
                          return (
                            <tr
                              key={member.userId}
                              className="border-b border-line/60 last:border-b-0"
                            >
                              <td className="px-2.5 py-1.5">
                                <span className="flex items-center gap-1.5">
                                  <Shield
                                    size={11}
                                    className="text-ink-faint"
                                    aria-hidden="true"
                                  />
                                  <span className="truncate font-mono text-[11px]">
                                    {member.username}
                                  </span>
                                </span>
                              </td>
                              <td className="px-2 py-1.5 text-center">
                                <input
                                  type="checkbox"
                                  className="h-3.5 w-3.5 accent-sky-400"
                                  aria-label={`Can view: ${member.username}`}
                                  checked={rule.canView}
                                  onChange={(event) =>
                                    patchRule(member.userId, {
                                      canView: event.target.checked,
                                    })
                                  }
                                />
                              </td>
                              <td className="px-2 py-1.5 text-center">
                                <input
                                  type="checkbox"
                                  className="h-3.5 w-3.5 accent-amber-500"
                                  aria-label={`Can edit: ${member.username}`}
                                  checked={rule.canEdit}
                                  disabled={!rule.canView}
                                  onChange={(event) =>
                                    patchRule(member.userId, {
                                      canEdit: event.target.checked,
                                    })
                                  }
                                />
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              ) : (
                <p className="flex items-start gap-2 border border-line bg-surface/60 px-2.5 py-2 text-[11px] text-ink-dim">
                  {mode === 'gm_only' ? (
                    <EyeOff
                      size={13}
                      className="mt-0.5 shrink-0 text-gm"
                      aria-hidden="true"
                    />
                  ) : (
                    <Eye
                      size={13}
                      className="mt-0.5 shrink-0 text-player"
                      aria-hidden="true"
                    />
                  )}
                  <span>
                    {mode === 'gm_only'
                      ? 'Only the GM sees this target. The server strips it from every player and table-display payload, including live frames.'
                      : 'Every campaign member sees this target. Players still cannot edit it without an explicit rule.'}
                  </span>
                </p>
              )}
            </div>
          )}

          {error ? (
            <div
              role="alert"
              className="mt-2.5 flex items-center gap-2 border border-danger/40 bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger"
            >
              <AlertTriangle size={12} aria-hidden="true" />
              {error}
            </div>
          ) : null}
        </div>

        <footer className="flex items-center justify-between gap-2 border-t border-line bg-surface/60 px-3 py-2">
          <span className="font-mono text-[9px] tracking-wide text-ink-faint uppercase">
            server-side projection
          </span>
          <span className="flex items-center gap-1.5">
            <button
              type="button"
              className="tactical-btn min-h-0 px-2 py-1"
              onClick={onClose}
              disabled={busy}
            >
              Cancel
            </button>
            <button
              type="button"
              className="tactical-btn tactical-btn-gm"
              onClick={() => void handleSave()}
              disabled={busy || loading}
            >
              {busy ? (
                <Loader2 size={12} className="animate-spin" aria-hidden="true" />
              ) : (
                <Save size={12} aria-hidden="true" />
              )}
              Save visibility
            </button>
          </span>
        </footer>
      </div>
    </div>
  );
}
