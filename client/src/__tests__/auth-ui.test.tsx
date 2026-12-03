import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CampaignSummaryDTO } from '@rpg-manager/shared';
import { AuthScreen } from '../components/AuthScreen';
import { CampaignLobby } from '../components/CampaignLobby';

afterEach(() => {
  cleanup();
});

function campaign(
  overrides: Partial<CampaignSummaryDTO> = {},
): CampaignSummaryDTO {
  return {
    id: 'campaign-0001',
    name: 'The Ashen Frontier',
    description: 'A frontier survey campaign.',
    ownerGmId: 'gm-0001',
    activeSceneId: 'scene-0001',
    settings: {
      allowPlayerMapBrowse: false,
      allowPlayerDrawing: false,
    },
    turnTracker: {
      round: 1,
      visibleToPlayers: true,
      visibleOnDisplay: true,
      entries: [],
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('AuthScreen', () => {
  it('submits the login form with username and password', async () => {
    const onLogin = vi.fn().mockResolvedValue(undefined);
    render(<AuthScreen onLogin={onLogin} />);

    fireEvent.change(screen.getByLabelText(/username/i), {
      target: { value: 'gm_operator' },
    });
    fireEvent.change(screen.getByLabelText(/password/i), {
      target: { value: 'secret123' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));

    await waitFor(() =>
      expect(onLogin).toHaveBeenCalledWith('gm_operator', 'secret123'),
    );
  });

  it('switches to registration, exposes the role selector and submits GM role', async () => {
    const onRegister = vi.fn().mockResolvedValue(undefined);
    render(<AuthScreen onRegister={onRegister} />);

    expect(
      screen.queryByRole('radio', { name: /player/i }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: /create an account/i }),
    );

    expect(
      screen.getByRole('radio', { name: /player/i }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: /^gm$/i }));
    expect(screen.getByRole('radio', { name: /^gm$/i })).toBeChecked();

    fireEvent.change(screen.getByLabelText(/username/i), {
      target: { value: 'new_gm' },
    });
    fireEvent.change(screen.getByLabelText(/password/i), {
      target: { value: 'password123' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create Account' }));

    await waitFor(() =>
      expect(onRegister).toHaveBeenCalledWith('new_gm', 'password123', 'gm'),
    );
  });

  it('shows registration guidance about the first GM account', () => {
    render(<AuthScreen initialMode="register" />);

    expect(
      screen.getByText(/first account on a fresh server can register as gm/i),
    ).toBeInTheDocument();
  });
});

describe('CampaignLobby', () => {
  it('renders GM controls, invite code and table display copy affordances', () => {
    const gmCampaign = campaign({
      id: 'campaign-gm',
      name: 'GM Campaign',
      inviteCode: 'GMCODE42',
      displayToken: 'display-token-42',
    });

    render(
      <CampaignLobby campaigns={[gmCampaign]} viewerRole="gm" />,
    );

    expect(
      screen.getByRole('heading', { name: /create campaign/i }),
    ).toBeInTheDocument();
    expect(screen.getByText('Import Campaign .zip')).toBeInTheDocument();
    expect(screen.getByText('GMCODE42')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /copy invite code/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /copy table display url/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /open campaign/i }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/invite code/i)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /join campaign/i }),
    ).toBeInTheDocument();
  });

  it('hides GM management controls from players while keeping join accessible', () => {
    const playerCampaign = campaign({
      id: 'campaign-player',
      name: 'Player Campaign',
    });

    render(
      <CampaignLobby campaigns={[playerCampaign]} viewerRole="player" />,
    );

    expect(
      screen.queryByRole('heading', { name: /create campaign/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('Import Campaign .zip')).not.toBeInTheDocument();
    expect(screen.queryByText('GMCODE42')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/invite code/i)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /join campaign/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /open campaign/i }),
    ).toBeInTheDocument();
    expect(screen.getByText('Restricted')).toBeInTheDocument();
  });

  it('submits a join request with a normalized invite code', async () => {
    const onJoinCampaign = vi.fn().mockResolvedValue(undefined);
    render(
      <CampaignLobby
        campaigns={[]}
        viewerRole="player"
        onJoinCampaign={onJoinCampaign}
      />,
    );

    fireEvent.change(screen.getByLabelText(/invite code/i), {
      target: { value: '  abcd1234 ' },
    });
    fireEvent.click(screen.getByRole('button', { name: /join campaign/i }));

    await waitFor(() =>
      expect(onJoinCampaign).toHaveBeenCalledWith('ABCD1234'),
    );
  });
});
