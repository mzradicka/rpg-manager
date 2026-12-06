/**
 * Task 34 gate tests (Issues #14 / #17): the root-level `ErrorBoundary` around
 * `<App />` and the authenticated lobby account wiring.
 *
 * The `CampaignLobby` module is wrapped so a single test can crash the route
 * subtree on demand while every other test keeps the real lobby behaviour.
 */

import '@testing-library/jest-dom/vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { UserDTO } from '@rpg-manager/shared';
import { App } from '../App';
import { authApi, campaignsApi } from '../api/client';

const lobbyState = vi.hoisted(() => ({ shouldThrow: false }));

// This jsdom build has no Storage instance; suppress the first-run manual so
// the lobby dialog cannot overlap the AccountModal under test.
vi.mock('../components/TutorialModal', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../components/TutorialModal')>();
  return { ...actual, hasSeenTutorial: () => true };
});

vi.mock('../components/CampaignLobby', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../components/CampaignLobby')>();
  return {
    ...actual,
    CampaignLobby: (
      props: Parameters<typeof actual.CampaignLobby>[0],
    ) => {
      if (lobbyState.shouldThrow) {
        throw new Error('lobby exploded');
      }
      return <actual.CampaignLobby {...props} />;
    },
  };
});

const ISO = '2026-01-01T00:00:00.000Z';

const GM_USER: UserDTO = {
  id: 'gm-0001',
  username: 'sovereign',
  role: 'gm',
  createdAt: ISO,
};

function mockSession(user: UserDTO = GM_USER): void {
  vi.spyOn(authApi, 'me').mockResolvedValue({ user });
  vi.spyOn(campaignsApi, 'list').mockResolvedValue({ campaigns: [] });
}

beforeEach(() => {
  lobbyState.shouldThrow = false;
  window.history.replaceState({}, '', '/');
});

afterEach(() => {
  cleanup();
});

describe('App root ErrorBoundary', () => {
  it('contains a crashed route and recovers through Try Again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    lobbyState.shouldThrow = true;
    mockSession();

    render(<App />);

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    const retry = screen.getByRole('button', { name: 'Try Again' });
    expect(retry).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Change password' }),
    ).not.toBeInTheDocument();

    lobbyState.shouldThrow = false;
    fireEvent.click(retry);

    expect(
      await screen.findByRole('button', { name: 'Change password' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('LobbyView account wiring', () => {
  it('exposes Change password and opens the AccountModal for the signed-in user', async () => {
    mockSession();

    render(<App />);

    const trigger = await screen.findByRole('button', {
      name: 'Change password',
    });
    expect(trigger).toHaveAttribute('title', 'Change password');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(GM_USER.username)).toBeInTheDocument();
    expect(within(dialog).getByText('GM')).toBeInTheDocument();
    expect(
      within(dialog).getByLabelText('Current password'),
    ).toBeInTheDocument();
    expect(within(dialog).getByLabelText('New password')).toBeInTheDocument();
    expect(
      within(dialog).getByLabelText('Confirm new password'),
    ).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));

    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument(),
    );
  });
});
