/**
 * Task 38 tests (Issues #19 / #20): the CampaignLobby GM-only "Load Cyberpunk
 * RED Demo" CTA, its `onSeedDemo` delegation, inline success status and error
 * banner.
 */

import '@testing-library/jest-dom/vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CampaignSummaryDTO } from '@rpg-manager/shared';
import { ApiError, campaignsApi } from '../../api/client';
import { CampaignLobby } from '../CampaignLobby';

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    campaignsApi: {
      ...actual.campaignsApi,
      seedDemo: vi.fn(),
    },
  };
});

afterEach(() => {
  cleanup();
  vi.mocked(campaignsApi.seedDemo).mockReset();
});

const ISO = '2026-01-01T00:00:00.000Z';

const DEMO_CAMPAIGN: CampaignSummaryDTO = {
  id: 'cpr-demo-campaign',
  name: 'Redline at Kabuki Market',
  description: 'A bundled Cyberpunk RED starter campaign.',
  ownerGmId: 'gm-0001',
  activeSceneId: 'cpr-scene-alleyway',
  settings: {
    allowPlayerMapBrowse: true,
    allowPlayerDrawing: false,
  },
  turnTracker: {
    round: 1,
    visibleToPlayers: true,
    visibleOnDisplay: true,
    entries: [],
  },
  createdAt: ISO,
  updatedAt: ISO,
};

const SEED_LABEL = 'Load Cyberpunk RED Demo';

describe('CampaignLobby demo seed CTA', () => {
  it('shows the CTA to GMs and hides it from players', () => {
    const { rerender } = render(
      <CampaignLobby campaigns={[]} viewerRole="gm" />,
    );

    expect(
      screen.getByRole('button', { name: SEED_LABEL }),
    ).toBeInTheDocument();

    rerender(<CampaignLobby campaigns={[]} viewerRole="player" />);

    expect(
      screen.queryByRole('button', { name: SEED_LABEL }),
    ).not.toBeInTheDocument();
  });

  it('seeds via campaignsApi.seedDemo, refreshes and shows a status banner', async () => {
    vi.mocked(campaignsApi.seedDemo).mockResolvedValue({
      campaign: DEMO_CAMPAIGN,
    });
    const onRefresh = vi.fn().mockResolvedValue(undefined);

    render(
      <CampaignLobby
        campaigns={[]}
        viewerRole="gm"
        onRefresh={onRefresh}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: SEED_LABEL }));

    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(campaignsApi.seedDemo).toHaveBeenCalledTimes(1);

    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent(
      'Loaded "Redline at Kabuki Market" demo campaign.',
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('delegates to the onSeedDemo prop instead of the API', async () => {
    const onSeedDemo = vi.fn().mockResolvedValue(undefined);
    const onRefresh = vi.fn().mockResolvedValue(undefined);

    render(
      <CampaignLobby
        campaigns={[]}
        viewerRole="gm"
        onSeedDemo={onSeedDemo}
        onRefresh={onRefresh}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: SEED_LABEL }));

    await waitFor(() => expect(onSeedDemo).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(campaignsApi.seedDemo).not.toHaveBeenCalled();
    expect(await screen.findByRole('status')).toBeInTheDocument();
  });

  it('surfaces API failures inside the alert banner', async () => {
    vi.mocked(campaignsApi.seedDemo).mockRejectedValue(
      new ApiError(404, 'Demo campaign unavailable', 'demo_unavailable'),
    );
    const onRefresh = vi.fn().mockResolvedValue(undefined);

    render(
      <CampaignLobby
        campaigns={[]}
        viewerRole="gm"
        onRefresh={onRefresh}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: SEED_LABEL }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Demo campaign unavailable');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(onRefresh).not.toHaveBeenCalled();
  });
});
