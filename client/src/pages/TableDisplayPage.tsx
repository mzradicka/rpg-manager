/**
 * Table display: clean fullscreen TV mode at `/display/:campaignId?token=...`
 * (spec Sections 1 & 4).
 *
 * STRICT INVARIANT: zero GM controls, zero edit toolbars, zero entity
 * editors/notes, zero staging controls. Renders the published active scene
 * through a read-only `MapStage` driven by the GM's synced viewport, with a
 * subtle scene title badge, an optional turn tracker overlay and a
 * connection indicator dot. When no scene is live (or the live scene is
 * hidden from display) it shows the "Awaiting Active Scene from GM" standby
 * screen.
 */

import { useEffect, useMemo, useState } from 'react';
import type { ProjectedCampaignState } from '@rpg-manager/shared';
import { ApiError, displayApi } from '../api/client';
import {
  useCampaignSocket,
  type SocketStatus,
} from '../hooks/useCampaignSocket';
import { MapStage } from '../components/map/MapStage';

export interface TableDisplayPageProps {
  /** Defaults to the `:campaignId` segment of `/display/:campaignId`. */
  campaignId?: string;
  /** Defaults to `?token=` from `window.location.search`. */
  displayToken?: string;
  /** Skip the initial `displayApi.getState` fetch (tests / hydration). */
  initialState?: ProjectedCampaignState | null;
}

interface DisplayRoute {
  campaignId: string;
  token: string;
}

function readDisplayRoute(): DisplayRoute {
  if (typeof window === 'undefined') {
    return { campaignId: '', token: '' };
  }
  const segments = window.location.pathname
    .split('/')
    .filter((segment) => segment.length > 0);
  const displayIndex = segments.indexOf('display');
  const rawCampaignId =
    displayIndex >= 0 ? (segments[displayIndex + 1] ?? '') : '';
  const token =
    new URLSearchParams(window.location.search).get('token') ?? '';
  return {
    campaignId: decodeURIComponent(rawCampaignId),
    token,
  };
}

const STATUS_META: Record<SocketStatus, { label: string; dot: string }> = {
  connected: { label: 'Live', dot: 'bg-success' },
  connecting: { label: 'Linking', dot: 'bg-warning animate-pulse' },
  reconnecting: { label: 'Reconnecting', dot: 'bg-warning animate-pulse' },
  disconnected: { label: 'Offline', dot: 'bg-ink-faint' },
  error: { label: 'Link error', dot: 'bg-danger' },
};

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'This display link could not be verified.';
}

export function TableDisplayPage({
  campaignId,
  displayToken,
  initialState,
}: TableDisplayPageProps = {}) {
  const route = useMemo(readDisplayRoute, []);
  const resolvedCampaignId = campaignId ?? route.campaignId;
  const token = displayToken ?? route.token;

  const controlled = initialState !== undefined;
  const [remoteState, setRemoteState] = useState<ProjectedCampaignState | null>(
    initialState ?? null,
  );
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (controlled || !resolvedCampaignId || !token) return;

    let cancelled = false;
    displayApi
      .getState(resolvedCampaignId, token)
      .then((state) => {
        if (!cancelled) {
          setRemoteState(state);
          setLoadError(null);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(messageOf(error));
      });
    return () => {
      cancelled = true;
    };
  }, [controlled, resolvedCampaignId, token]);

  const socket = useCampaignSocket({
    campaignId: resolvedCampaignId,
    displayToken: token,
    enabled: Boolean(resolvedCampaignId && token),
  });

  const liveState = socket.state ?? remoteState;
  const scene = socket.viewedScene ?? liveState?.activeScene ?? null;
  const tracker = liveState?.campaign.turnTracker ?? null;
  const trackerVisible = Boolean(tracker?.visibleOnDisplay);
  const sceneVisible =
    scene != null &&
    (scene.visibleOnDisplay || scene.visibilityMode === 'all_players');

  const forcedViewport =
    socket.displayViewport &&
    scene != null &&
    socket.displayViewport.sceneId === scene.id
      ? socket.displayViewport
      : null;

  const status = STATUS_META[socket.status];
  const linkInvalid = !resolvedCampaignId || !token;

  return (
    <div className="fixed inset-0 flex flex-col overflow-hidden bg-canvas text-ink">
      <main className="relative min-h-0 flex-1">
        {sceneVisible && scene ? (
          <MapStage
            scene={scene}
            isGm={false}
            readOnly
            displayToken={token}
            forcedViewport={forcedViewport}
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center px-6">
            <div className="flex max-w-md flex-col items-center gap-3 rounded-3xl glass-surface px-10 py-8 text-center">
              <span className="h-2 w-2 animate-pulse rounded-full bg-gm" />
              <div className="text-sm font-semibold tracking-[0.18em] text-ink uppercase">
                Awaiting Active Scene from GM
              </div>
              <p className="text-xs leading-relaxed text-slate-400">
                This table display mirrors whatever the Game Master pushes live.
                No scene is currently published to the display.
              </p>
              {loadError ? (
                <div role="alert" className="text-xs text-danger">
                  {loadError}
                </div>
              ) : null}
              {linkInvalid && !loadError ? (
                <div role="alert" className="text-xs text-danger">
                  This display link is missing its campaign or access token.
                </div>
              ) : null}
            </div>
          </div>
        )}

        {sceneVisible && scene ? (
          <div className="pointer-events-none absolute bottom-5 left-5 z-20 flex items-center gap-2 rounded-full glass-surface px-3 py-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-success" aria-hidden="true" />
            <span className="tnum text-[11px] font-semibold tracking-wide text-ink">
              {scene.name}
            </span>
            <span className="rounded-full border border-white/10 bg-white/[0.06] px-2 py-0.5 text-[9px] font-bold tracking-[0.08em] text-slate-300 uppercase">
              {scene.mapType.toUpperCase()}
            </span>
          </div>
        ) : null}

        {trackerVisible && tracker ? (
          <aside
            className="pointer-events-none absolute top-5 right-5 z-20 w-60 overflow-hidden rounded-2xl glass-surface"
            aria-label="Turn tracker"
          >
            <div className="flex items-center justify-between border-b border-white/10 px-3 py-1.5">
              <span className="text-[10px] font-semibold tracking-[0.14em] text-ink-faint uppercase">
                Turn tracker
              </span>
              <span className="tnum text-[11px] text-ink-dim">
                Round {tracker.round}
              </span>
            </div>
            <ul className="max-h-64 overflow-auto px-1.5 py-1.5">
              {tracker.entries.map((entry) => (
                <li
                  key={entry.id}
                  className={`mb-1 flex items-center justify-between gap-2 rounded-lg px-2.5 py-1 text-[12px] last:mb-0 ${
                    entry.active
                      ? 'bg-player-soft text-player'
                      : 'text-ink-dim'
                  }`}
                >
                  <span className="truncate">{entry.label}</span>
                  <span className="tnum font-mono text-[11px]">
                    {entry.initiative}
                  </span>
                </li>
              ))}
            </ul>
          </aside>
        ) : null}

        <div
          role="status"
          title={`Connection: ${status.label}`}
          className="pointer-events-none absolute right-5 bottom-5 z-20 flex items-center gap-1.5 rounded-full glass-surface px-3 py-1 font-mono text-[9px] tracking-[0.12em] text-ink-dim uppercase"
        >
          <span className={`h-1.5 w-1.5 rounded-full ${status.dot}`} aria-hidden="true" />
          {status.label}
        </div>
      </main>
    </div>
  );
}
