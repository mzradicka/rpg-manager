/**
 * Reusable 44px tactical utility bar used by the workspace, lobby and display
 * shells.
 */

import type { ReactNode } from 'react';
import {
  ChevronRight,
  FolderOpen,
  HelpCircle,
  LogOut,
  Shield,
  User,
  Wifi,
} from 'lucide-react';
import type { UserDTO } from '@rpg-manager/shared';
import { useOptionalAuth } from '../state/auth';

export type ConnectionStatus =
  | 'connected'
  | 'connecting'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

export interface LayoutShellProps {
  children?: ReactNode;
  campaignTitle?: string;
  breadcrumb?: string | string[];
  connectionStatus?: ConnectionStatus;
  user?: UserDTO | null;
  actions?: ReactNode;
  onOpenLobby?: () => void;
  onOpenTutorial?: () => void;
  onLogout?: () => void;
}

const STATUS_META: Record<
  ConnectionStatus,
  { label: string; dot: string; text: string }
> = {
  connected: {
    label: 'Connected',
    dot: 'bg-success',
    text: 'text-success',
  },
  connecting: {
    label: 'Connecting',
    dot: 'bg-warning animate-pulse',
    text: 'text-warning',
  },
  reconnecting: {
    label: 'Reconnecting',
    dot: 'bg-warning animate-pulse',
    text: 'text-warning',
  },
  disconnected: {
    label: 'Offline',
    dot: 'bg-ink-faint',
    text: 'text-ink-faint',
  },
  error: {
    label: 'Link error',
    dot: 'bg-danger',
    text: 'text-danger',
  },
};

export function LayoutShell({
  children,
  campaignTitle,
  breadcrumb,
  connectionStatus = 'disconnected',
  user,
  actions,
  onOpenLobby,
  onOpenTutorial,
  onLogout,
}: LayoutShellProps) {
  const auth = useOptionalAuth();
  const currentUser = user === undefined ? auth?.user ?? null : user;
  const status = STATUS_META[connectionStatus];
  const crumbs = [
    ...(Array.isArray(breadcrumb)
      ? breadcrumb
      : breadcrumb
        ? [breadcrumb]
        : []),
    ...(campaignTitle ? [campaignTitle] : []),
  ].filter(Boolean);

  function handleLobby() {
    if (onOpenLobby) {
      onOpenLobby();
      return;
    }
    window.location.assign('/');
  }

  async function handleLogout() {
    if (onLogout) {
      onLogout();
      return;
    }
    if (auth) await auth.logout();
  }

  return (
    <div className="min-h-screen bg-canvas text-ink">
      <header
        className="flex items-center justify-between border-b border-line bg-surface px-3"
        style={{ height: 44, minHeight: 44 }}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={handleLobby}
            className="flex shrink-0 items-center gap-2"
            title="Back to campaign lobby"
          >
            <span className="flex h-6 items-center border border-gm/70 bg-gm-soft px-1.5 font-mono text-[10px] font-bold tracking-[0.12em] text-gm">
              RPG
            </span>
            <span className="hidden font-mono text-[10px] font-semibold tracking-[0.16em] text-ink-dim uppercase sm:inline">
              Manager
            </span>
          </button>

          <span
            className="h-4 w-px shrink-0 bg-line"
            aria-hidden="true"
          />

          <nav
            className="flex min-w-0 items-center gap-1.5 font-mono text-[11px]"
            aria-label="Breadcrumb"
          >
            {crumbs.length === 0 ? (
              <span className="tracking-[0.12em] text-ink-faint uppercase">
                Lobby
              </span>
            ) : (
              crumbs.map((crumb, index) => (
                <span
                  key={`${crumb}-${index}`}
                  className="flex min-w-0 items-center gap-1.5"
                >
                  {index > 0 ? (
                    <ChevronRight
                      size={11}
                      className="shrink-0 text-ink-faint"
                      aria-hidden="true"
                    />
                  ) : null}
                  <span
                    className={
                      index === crumbs.length - 1
                        ? 'truncate tracking-wide text-ink'
                        : 'truncate tracking-wide text-ink-dim'
                    }
                  >
                    {crumb}
                  </span>
                </span>
              ))
            )}
          </nav>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {actions}

          {onOpenTutorial ? (
            <button
              type="button"
              onClick={onOpenTutorial}
              className="tactical-btn tactical-btn-ghost min-h-0 px-2 py-1"
              title="Open Tutorial (?)"
              aria-label="Tutorial"
            >
              <HelpCircle size={13} aria-hidden="true" />
              <span className="hidden lg:inline">Tutorial</span>
            </button>
          ) : null}

          <span
            className={`flex items-center gap-1.5 border border-line bg-canvas px-1.5 py-0.5 font-mono text-[9px] tracking-[0.1em] uppercase ${status.text}`}
            title={`Connection: ${status.label}`}
            role="status"
            aria-label={`Connection status: ${status.label}`}
          >
            <span className={`h-1.5 w-1.5 ${status.dot}`} aria-hidden="true" />
            <Wifi size={10} className="hidden sm:inline" aria-hidden="true" />
            <span className="hidden sm:inline">{status.label}</span>
          </span>

          {currentUser ? (
            <span
              className={`tactical-badge ${
                currentUser.role === 'gm' ? 'text-gm' : 'text-player'
              }`}
              title={`${currentUser.username} (${currentUser.role})`}
            >
              {currentUser.role === 'gm' ? (
                <Shield size={10} aria-hidden="true" />
              ) : (
                <User size={10} aria-hidden="true" />
              )}
              {currentUser.role === 'gm' ? 'GM' : 'PLAYER'}
            </span>
          ) : null}

          {currentUser ? (
            <span className="hidden max-w-[140px] truncate font-mono text-[10px] text-ink-dim md:inline">
              {currentUser.username}
            </span>
          ) : null}

          <button
            type="button"
            onClick={handleLobby}
            className="tactical-btn tactical-btn-ghost min-h-0 px-2 py-1"
            title="Campaign lobby"
            aria-label="Campaign lobby"
          >
            <FolderOpen size={13} aria-hidden="true" />
            <span className="hidden lg:inline">Lobby</span>
          </button>

          <button
            type="button"
            onClick={() => void handleLogout()}
            className="tactical-btn tactical-btn-ghost min-h-0 px-2 py-1"
            title="Sign out"
            aria-label="Sign out"
          >
            <LogOut size={13} aria-hidden="true" />
            <span className="hidden lg:inline">Sign out</span>
          </button>
        </div>
      </header>

      <main className="min-h-[calc(100vh-44px)]">{children}</main>
    </div>
  );
}
