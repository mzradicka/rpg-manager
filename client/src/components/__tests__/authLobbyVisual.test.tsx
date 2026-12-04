/**
 * Visual regression-oriented tests for the upgraded AuthScreen showcase and
 * CampaignLobby hero/card grid (task-17 / Issue #6).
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
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CampaignSummaryDTO } from '@rpg-manager/shared';
import { AuthScreen } from '../AuthScreen';
import { CampaignLobby } from '../CampaignLobby';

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

describe('AuthScreen visual showcase', () => {
  it('renders the hero artwork, all four highlights and still submits', async () => {
    const onLogin = vi.fn().mockResolvedValue(undefined);
    const { container } = render(<AuthScreen onLogin={onLogin} />);

    const hero = container.querySelector('img[src="/art/auth-hero.jpg"]');
    expect(hero).toBeInTheDocument();
    expect(hero).toHaveAttribute('alt', '');

    for (const label of [
      'System-Agnostic Sheets',
      'Hierarchical Fog Maps',
      'Live Table Display',
      'BYOK AI Co-GM',
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }

    fireEvent.change(screen.getByLabelText(/username/i), {
      target: { value: 'visual_gm' },
    });
    fireEvent.change(screen.getByLabelText(/password/i), {
      target: { value: 'secret123' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));

    await waitFor(() =>
      expect(onLogin).toHaveBeenCalledWith('visual_gm', 'secret123'),
    );
  });

  it('keeps registration guidance and role radios inside the showcase layout', () => {
    render(<AuthScreen initialMode="register" />);

    expect(
      screen.getByText(/first account on a fresh server can register as gm/i),
    ).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /player/i })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^gm$/i })).toBeInTheDocument();
  });
});

describe('CampaignLobby visual roster', () => {
  it('renders the hero stats and visual article cards with GM affordances', () => {
    const liveCampaign = campaign({
      id: 'campaign-gm-1234',
      name: 'Ashen Vanguard',
      description: 'Hold the northern pass.',
      inviteCode: 'GMCODE42',
      displayToken: 'display-token-42',
    });
    const stagedCampaign = campaign({
      id: 'campaign-gm-5678',
      name: 'Silent Coast',
      description: '',
      activeSceneId: null,
      inviteCode: 'COAST999',
    });

    const { container } = render(
      <CampaignLobby
        campaigns={[liveCampaign, stagedCampaign]}
        viewerRole="gm"
      />,
    );

    expect(
      container.querySelector('img[src="/art/campaign-cover.jpg"]'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: /campaign roster/i }),
    ).toBeInTheDocument();
    expect(screen.getByText('2 campaigns')).toBeInTheDocument();
    expect(screen.getByText('1 live')).toBeInTheDocument();

    const articles = container.querySelectorAll('article[data-campaign-id]');
    expect(articles).toHaveLength(2);

    const liveArticle = container.querySelector(
      'article[data-campaign-id="campaign-gm-1234"]',
    );
    expect(liveArticle).not.toBeNull();
    const liveQueries = within(liveArticle as HTMLElement);
    expect(liveQueries.getByText('LIVE')).toBeInTheDocument();
    expect(liveQueries.getByText('Ashen Vanguard')).toBeInTheDocument();
    expect(liveQueries.getByText('ID campaign')).toBeInTheDocument();
    expect(liveQueries.getByText('GMCODE42')).toBeInTheDocument();
    expect(
      liveQueries.getByRole('button', { name: /copy invite code/i }),
    ).toBeInTheDocument();
    expect(
      liveQueries.getByRole('button', { name: /copy table display url/i }),
    ).toBeInTheDocument();
    expect(
      liveQueries.getByRole('button', { name: /open table display/i }),
    ).toBeInTheDocument();
    expect(
      liveQueries.getByRole('button', { name: /open campaign/i }),
    ).toBeInTheDocument();

    const stagedArticle = container.querySelector(
      'article[data-campaign-id="campaign-gm-5678"]',
    );
    expect(stagedArticle).not.toBeNull();
    const stagedQueries = within(stagedArticle as HTMLElement);
    expect(stagedQueries.getByText('NO SCENE')).toBeInTheDocument();
    expect(
      stagedQueries.getByText('No briefing supplied.'),
    ).toBeInTheDocument();
    expect(
      stagedQueries.queryByRole('button', { name: /copy table display url/i }),
    ).not.toBeInTheDocument();
  });

  it('restricts player cards while keeping the open campaign CTA', () => {
    const playerCampaign = campaign({
      id: 'campaign-player-1',
      name: 'Player Campaign',
      description: 'A player-safe briefing.',
      activeSceneId: null,
    });

    const { container } = render(
      <CampaignLobby campaigns={[playerCampaign]} viewerRole="player" />,
    );

    expect(screen.getByText('1 campaigns')).toBeInTheDocument();
    expect(screen.getByText('0 live')).toBeInTheDocument();
    expect(screen.getAllByText('PLAYER').length).toBeGreaterThanOrEqual(1);
    expect(
      screen.queryByRole('heading', { name: /create campaign/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /copy invite code/i }),
    ).not.toBeInTheDocument();

    const article = container.querySelector(
      'article[data-campaign-id="campaign-player-1"]',
    );
    expect(article).not.toBeNull();
    const articleQueries = within(article as HTMLElement);
    expect(articleQueries.getByText('Restricted')).toBeInTheDocument();
    expect(
      articleQueries.getByRole('button', { name: /open campaign/i }),
    ).toBeInTheDocument();
    expect(
      articleQueries.queryByRole('button', { name: /open table display/i }),
    ).not.toBeInTheDocument();
  });
});
