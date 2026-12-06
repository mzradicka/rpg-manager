/**
 * Reusable 44px tactical utility bar used by the workspace, lobby and display
 * shells.
 */

import type { ReactNode } from 'react';
import {
  ChevronRight,
  FolderOpen,
  HelpCircle,
  KeyRound,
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
  /**
   * Opens the account modal (change-password). Rendered as a header pill
   * only when supplied; omitted in the canvas variant.
   */
  onOpenAccount?: () => void;
  onLogout?: () => void;
  /**
   * `'bar'` (default) renders the frosted utility header. `'canvas'` renders
   * a full-bleed `100vw × 100vh` shell with no header row, used by the
   * Floating Glass Canvas workspace.
   */
  variant?: 'bar' | 'canvas';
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
  onOpenAccount,
  onLogout,
  variant = 'bar',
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

  if (variant === 'canvas') {
    return (
      <div className="h-screen w-screen overflow-hidden bg-canvas text-ink">
        {children}
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-canvas text-ink">
      <header
        className="glass-surface relative z-30 flex items-center justify-between gap-3 border-x-0 border-t-0 border-b border-white/10 px-4"
        style={{ height: 52, minHeight: 52 }}
      >
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={handleLobby}
            className="flex shrink-0 items-center gap-2 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-player/50"
            title="Back to campaign lobby"
          >
            <span className="glass-pill flex h-8 items-center gap-1.5 px-3 text-[11px] font-semibold tracking-wide text-gm">
              <Shield size={12} aria-hidden="true" />
              RPG Manager
            </span>
          </button>

          <span
            className="h-4 w-px shrink-0 bg-white/10"
            aria-hidden="true"
          />

          <nav
            className="flex min-w-0 items-center gap-1.5 text-[11px]"
            aria-label="Breadcrumb"
          >
            {crumbs.length === 0 ? (
              <span className="glass-chip px-2 py-1 tracking-wide text-ink-faint">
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
                        ? 'truncate font-medium text-ink'
                        : 'truncate text-ink-dim'
                    }
                  >
                    {crumb}
                  </span>
                </span>
              ))
            )}
          </nav>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {actions}

          {onOpenTutorial ? (
            <button
              type="button"
              onClick={onOpenTutorial}
              className="glass-pill flex h-8 items-center gap-1.5 px-3 text-[11px] font-medium text-ink-dim transition-colors hover:text-ink"
              title="Open Tutorial (?)"
              aria-label="Tutorial"
            >
              <HelpCircle size={13} aria-hidden="true" />
              <span className="hidden lg:inline">Tutorial</span>
            </button>
          ) : null}

          {onOpenAccount ? (
            <button
              type="button"
              onClick={onOpenAccount}
              className="glass-pill flex h-8 items-center gap-1.5 px-3 text-[11px] font-medium text-ink-dim transition-colors hover:text-ink"
              title="Change password"
              aria-label="Change password"
            >
              <KeyRound size={13} aria-hidden="true" />
              <span className="hidden lg:inline">Change password</span>
            </button>
          ) : null}

          <span
            className={`glass-pill flex h-8 items-center gap-1.5 px-3 text-[10px] font-medium tracking-wide ${status.text}`}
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
              className={`tactical-badge gap-1.5 ${
                currentUser.role === 'gm'
                  ? 'text-gm'
                  : 'text-player'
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
            <span className="hidden max-w-[140px] truncate text-[11px] text-ink-dim md:inline">
              {currentUser.username}
            </span>
          ) : null}

          <button
            type="button"
            onClick={handleLobby}
            className="glass-pill flex h-8 items-center gap-1.5 px-3 text-[11px] font-medium text-ink-dim transition-colors hover:text-ink"
            title="Campaign lobby"
            aria-label="Campaign lobby"
          >
            <FolderOpen size={13} aria-hidden="true" />
            <span className="hidden lg:inline">Lobby</span>
          </button>

          <button
            type="button"
            onClick={() => void handleLogout()}
            className="glass-pill flex h-8 items-center gap-1.5 px-3 text-[11px] font-medium text-ink-dim transition-colors hover:text-ink"
            title="Sign out"
            aria-label="Sign out"
          >
            <LogOut size={13} aria-hidden="true" />
            <span className="hidden lg:inline">Sign out</span>
          </button>
        </div>
      </header>

      <main className="min-h-[calc(100vh-52px)]">{children}</main>
    </div>
  );
}
