/**
 * Lightweight history-API SPA router (spec Section 7.7).
 *
 * Routes:
 *  - `/display/:campaignId?token=...` -> `<TableDisplayPage />` rendered
 *    WITHOUT an `AuthProvider` (and without the tutorial), so a TV never
 *    needs a login session.
 *  - `/` -> `<AuthScreen />` while signed out, else `<LayoutShell>` + lobby
 *    with the first-run `TutorialModal`.
 *  - `/campaigns/:id` -> `<AuthScreen />` while signed out, else the
 *    three-pane `<CampaignWorkspace />` (which wires its own tutorial).
 *
 * Deep links survive a hard refresh because the Fastify server SPA-fallback
 * serves `index.html` for every non-`/api` / non-`/ws` GET.
 */

import { useCallback, useEffect, useState } from 'react';
import { AccountModal } from './components/AccountModal';
import { AuthScreen } from './components/AuthScreen';
import { CampaignLobby } from './components/CampaignLobby';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LayoutShell } from './components/LayoutShell';
import { TutorialModal, hasSeenTutorial } from './components/TutorialModal';
import type { UserDTO } from '@rpg-manager/shared';
import { CampaignWorkspace } from './pages/CampaignWorkspace';
import { TableDisplayPage } from './pages/TableDisplayPage';
import { AuthProvider, useAuth } from './state/auth';

const DISPLAY_PATTERN = /^\/display\/([^/?#]+)/;
const CAMPAIGN_PATTERN = /^\/campaigns\/([^/?#]+)/;

function currentPathname(): string {
  return typeof window === 'undefined' ? '/' : window.location.pathname;
}

export function App() {
  const [pathname, setPathname] = useState<string>(currentPathname);

  useEffect(() => {
    const sync = () => setPathname(currentPathname());
    window.addEventListener('popstate', sync);
    window.addEventListener('hashchange', sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('hashchange', sync);
    };
  }, []);

  const navigate = useCallback((next: string) => {
    if (typeof window !== 'undefined') {
      const target = `${window.location.origin}${next}`;
      if (window.location.href !== target) {
        window.history.pushState({}, '', next);
      }
    }
    setPathname(next.split('?')[0] ?? next);
  }, []);

  // The table display is strictly token-authenticated: it must render without
  // ever touching the session auth provider.
  const displayMatch = DISPLAY_PATTERN.exec(pathname);
  if (displayMatch) {
    return (
      <ErrorBoundary>
        <TableDisplayPage campaignId={decodeURIComponent(displayMatch[1]!)} />
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      <AuthProvider>
        <AuthenticatedApp pathname={pathname} navigate={navigate} />
      </AuthProvider>
    </ErrorBoundary>
  );
}

function AuthenticatedApp({
  pathname,
  navigate,
}: {
  pathname: string;
  navigate(next: string): void;
}) {
  const { user, loading, logout } = useAuth();

  const campaignMatch = CAMPAIGN_PATTERN.exec(pathname);
  const campaignId = campaignMatch
    ? decodeURIComponent(campaignMatch[1]!)
    : null;

  const handleLogout = useCallback(() => {
    void logout().then(() => navigate('/'));
  }, [logout, navigate]);

  if (!user) {
    if (loading) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-canvas">
          <span className="font-mono text-[11px] tracking-[0.2em] text-ink-faint uppercase">
            Checking session…
          </span>
        </div>
      );
    }
    return <AuthScreen />;
  }

  if (campaignId) {
    return (
      <CampaignWorkspace
        campaignId={campaignId}
        onBackToLobby={() => navigate('/')}
      />
    );
  }

  return <LobbyView user={user} onLogout={handleLogout} navigate={navigate} />;
}

/**
 * Authenticated campaign lobby.
 *
 * The first-run field manual auto-opens until the user dismisses it (tracked
 * through `hasSeenTutorial()` in local storage) and can be reopened at any
 * time from the utility bar's `onOpenTutorial` trigger. This subtree only
 * ever mounts for signed-in users — the table display route returns long
 * before the `AuthProvider` (and therefore this component) is reached.
 */
function LobbyView({
  user,
  onLogout,
  navigate,
}: {
  user: UserDTO;
  onLogout: () => void;
  navigate(next: string): void;
}) {
  const [tutorialOpen, setTutorialOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);

  useEffect(() => {
    if (!hasSeenTutorial()) setTutorialOpen(true);
  }, []);

  return (
    <LayoutShell
      user={user}
      onOpenLobby={() => navigate('/')}
      onOpenAccount={() => setAccountOpen(true)}
      onLogout={onLogout}
      onOpenTutorial={() => setTutorialOpen(true)}
    >
      <CampaignLobby
        onOpenCampaign={(campaign) => navigate(`/campaigns/${campaign.id}`)}
      />
      <TutorialModal
        isOpen={tutorialOpen}
        defaultRole={user.role === 'player' ? 'player' : 'gm'}
        onClose={() => setTutorialOpen(false)}
      />
      <AccountModal
        isOpen={accountOpen}
        user={user}
        onClose={() => setAccountOpen(false)}
      />
    </LayoutShell>
  );
}

export default App;
