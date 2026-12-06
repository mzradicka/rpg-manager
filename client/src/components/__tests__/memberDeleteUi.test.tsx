/**
 * Task 33 tests (Issues #14 / #15): the LayoutShell account trigger, the
 * CampaignLobby `/campaigns/:id` route fallback with the per-card two-step
 * delete flow, and the CampaignSettingsModal member management table plus
 * Danger Zone campaign deletion.
 *
 * `../../api/client` is stubbed so the destructive flows exercise their real
 * component logic without network access. The jsdom `window.location` is
 * non-configurable, so the route fallback is verified through a shallow
 * window shim installed only around the click.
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
import type {
  CampaignMemberDTO,
  CampaignSummaryDTO,
  UserDTO,
} from '@rpg-manager/shared';
import { campaignsApi } from '../../api/client';
import { AuthContext, type AuthContextValue } from '../../state/auth';
import { CampaignLobby } from '../CampaignLobby';
import {
  CampaignSettingsModal,
  type CampaignSettingsModalProps,
} from '../CampaignSettingsModal';
import { LayoutShell } from '../LayoutShell';

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    campaignsApi: {
      ...actual.campaignsApi,
      remove: vi.fn(),
      updateMemberRole: vi.fn(),
      removeMember: vi.fn(),
    },
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/* --------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------ */

const ISO = '2026-01-01T00:00:00.000Z';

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
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

const GM_CAMPAIGN = campaign({
  id: 'campaign-gm-1',
  inviteCode: 'GMCODE42',
  displayToken: 'display-token-42',
});

function member(
  overrides: Partial<CampaignMemberDTO> = {},
): CampaignMemberDTO {
  return {
    userId: 'user-player',
    username: 'Riana',
    role: 'player',
    joinedAt: ISO,
    ...overrides,
  };
}

const OWNER = member({
  userId: 'gm-0001',
  username: 'sovereign',
  role: 'gm',
});
const CO_GM = member({
  userId: 'user-cogm',
  username: 'Vex',
  role: 'gm',
});
const PLAYER = member();

const GM_USER: UserDTO = {
  id: 'gm-0001',
  username: 'sovereign',
  role: 'gm',
  createdAt: ISO,
};

function authValue(user: UserDTO | null): AuthContextValue {
  return {
    user,
    loading: false,
    error: null,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    refresh: vi.fn(),
    clearError: vi.fn(),
  };
}

function cardFor(
  container: HTMLElement,
  campaignId: string,
): HTMLElement {
  const card = container.querySelector(
    `article[data-campaign-id="${campaignId}"]`,
  );
  expect(card).not.toBeNull();
  return card as HTMLElement;
}

/* --------------------------------------------------------------------------
 * LayoutShell account trigger
 * ------------------------------------------------------------------------ */

describe('LayoutShell account trigger', () => {
  it('renders the Change password pill only when onOpenAccount is supplied', () => {
    const onOpenAccount = vi.fn();
    const { rerender } = render(
      <LayoutShell user={null} onOpenAccount={onOpenAccount}>
        <div>lobby</div>
      </LayoutShell>,
    );

    const trigger = screen.getByRole('button', { name: 'Change password' });
    expect(trigger).toHaveAttribute('title', 'Change password');
    fireEvent.click(trigger);
    expect(onOpenAccount).toHaveBeenCalledTimes(1);

    rerender(
      <LayoutShell user={null}>
        <div>lobby</div>
      </LayoutShell>,
    );
    expect(
      screen.queryByRole('button', { name: 'Change password' }),
    ).not.toBeInTheDocument();
  });

  it('omits the trigger from the headerless canvas variant', () => {
    render(
      <LayoutShell variant="canvas" onOpenAccount={vi.fn()}>
        <div>canvas</div>
      </LayoutShell>,
    );

    expect(
      screen.queryByRole('button', { name: 'Change password' }),
    ).not.toBeInTheDocument();
    expect(screen.getByText('canvas')).toBeInTheDocument();
  });
});

/* --------------------------------------------------------------------------
 * CampaignLobby route fallback + two-step delete
 * ------------------------------------------------------------------------ */

describe('CampaignLobby route fallback and deletion', () => {
  it('falls back to the /campaigns/:id route when no opener is supplied', () => {
    render(<CampaignLobby campaigns={[GM_CAMPAIGN]} viewerRole="gm" />);
    const openButton = screen.getByRole('button', { name: /open campaign/i });

    // jsdom's `location` is non-configurable, so a shallow window shim
    // captures the navigation only for the duration of the click.
    const assign = vi.fn();
    const fakeWindow = Object.create(window) as typeof window;
    (fakeWindow as unknown as Record<string, unknown>).location = { assign };
    vi.stubGlobal('window', fakeWindow);
    try {
      fireEvent.click(openButton);
    } finally {
      vi.unstubAllGlobals();
    }

    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/campaigns/campaign-gm-1');
  });

  it('runs the two-step card delete through campaignsApi.remove and refreshes', async () => {
    vi.mocked(campaignsApi.remove).mockResolvedValue({
      ok: true,
      id: 'campaign-gm-1',
    });
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    const { container } = render(
      <CampaignLobby
        campaigns={[GM_CAMPAIGN]}
        viewerRole="gm"
        onRefresh={onRefresh}
      />,
    );
    const cardQueries = within(cardFor(container, 'campaign-gm-1'));

    // Step one reveals the confirm/cancel pair.
    fireEvent.click(cardQueries.getByRole('button', { name: 'Delete' }));
    expect(
      cardQueries.getByRole('button', { name: 'Confirm Delete' }),
    ).toBeInTheDocument();
    expect(cardQueries.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();

    // Cancelling folds the step back without touching the API.
    fireEvent.click(cardQueries.getByRole('button', { name: 'Cancel' }));
    expect(
      cardQueries.queryByRole('button', { name: 'Confirm Delete' }),
    ).not.toBeInTheDocument();
    expect(campaignsApi.remove).not.toHaveBeenCalled();

    fireEvent.click(cardQueries.getByRole('button', { name: 'Delete' }));
    fireEvent.click(cardQueries.getByRole('button', { name: 'Confirm Delete' }));

    await waitFor(() =>
      expect(campaignsApi.remove).toHaveBeenCalledWith('campaign-gm-1'),
    );
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        cardQueries.queryByRole('button', { name: 'Confirm Delete' }),
      ).not.toBeInTheDocument(),
    );
  });

  it('delegates to onDeleteCampaign instead of the API when supplied', async () => {
    const onDeleteCampaign = vi.fn().mockResolvedValue(undefined);
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    render(
      <CampaignLobby
        campaigns={[GM_CAMPAIGN]}
        viewerRole="gm"
        onRefresh={onRefresh}
        onDeleteCampaign={onDeleteCampaign}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }));

    await waitFor(() => expect(onDeleteCampaign).toHaveBeenCalledTimes(1));
    expect(onDeleteCampaign).toHaveBeenCalledWith(GM_CAMPAIGN);
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(campaignsApi.remove).not.toHaveBeenCalled();
  });

  it('offers deletion only for campaigns owned by the signed-in GM', () => {
    const owned = campaign({ id: 'campaign-owned', name: 'Own Table' });
    const foreign = campaign({
      id: 'campaign-foreign',
      name: 'Other Table',
      ownerGmId: 'gm-9999',
    });
    const { container } = render(
      <AuthContext.Provider value={authValue(GM_USER)}>
        <CampaignLobby campaigns={[owned, foreign]} viewerRole="gm" />
      </AuthContext.Provider>,
    );

    expect(
      within(cardFor(container, 'campaign-owned')).getByRole('button', {
        name: 'Delete',
      }),
    ).toBeInTheDocument();
    expect(
      within(cardFor(container, 'campaign-foreign')).queryByRole('button', {
        name: 'Delete',
      }),
    ).not.toBeInTheDocument();
  });

  it('keeps delete controls away from players', () => {
    render(<CampaignLobby campaigns={[GM_CAMPAIGN]} viewerRole="player" />);

    expect(
      screen.queryByRole('button', { name: 'Delete' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Confirm Delete' }),
    ).not.toBeInTheDocument();
  });
});

/* --------------------------------------------------------------------------
 * CampaignSettingsModal members & Danger Zone
 * ------------------------------------------------------------------------ */

function renderSettings(
  props: Partial<CampaignSettingsModalProps> & { isGm: boolean },
) {
  return render(
    <CampaignSettingsModal
      campaign={GM_CAMPAIGN}
      onClose={vi.fn()}
      onUpdated={vi.fn()}
      {...props}
    />,
  );
}

describe('CampaignSettingsModal members management', () => {
  it('lists member badges and toggles Co-GM / Player roles', async () => {
    vi.mocked(campaignsApi.updateMemberRole).mockResolvedValue({
      member: CO_GM,
    });
    const onMembersChanged = vi.fn();
    renderSettings({
      isGm: true,
      members: [OWNER, CO_GM, PLAYER],
      currentUserId: 'gm-0001',
      onMembersChanged,
    });

    expect(
      screen.getByRole('heading', { name: /campaign members/i }),
    ).toBeInTheDocument();

    const ownerRow = screen.getByText('sovereign').closest('li') as HTMLElement;
    const coGmRow = screen.getByText('Vex').closest('li') as HTMLElement;
    const playerRow = screen.getByText('Riana').closest('li') as HTMLElement;

    expect(within(ownerRow).getByText('Owner')).toBeInTheDocument();
    expect(within(coGmRow).getByText('GM')).toBeInTheDocument();
    expect(within(playerRow).getByText('Player')).toBeInTheDocument();

    fireEvent.click(
      within(playerRow).getByRole('button', { name: 'Make Co-GM' }),
    );
    await waitFor(() =>
      expect(campaignsApi.updateMemberRole).toHaveBeenCalledWith(
        'campaign-gm-1',
        'user-player',
        'gm',
      ),
    );
    await waitFor(() => expect(onMembersChanged).toHaveBeenCalledTimes(1));

    fireEvent.click(
      within(coGmRow).getByRole('button', { name: 'Set Player' }),
    );
    await waitFor(() =>
      expect(campaignsApi.updateMemberRole).toHaveBeenCalledWith(
        'campaign-gm-1',
        'user-cogm',
        'player',
      ),
    );
    await waitFor(() => expect(onMembersChanged).toHaveBeenCalledTimes(2));
  });

  it('protects the owner row from role changes and removal', () => {
    renderSettings({
      isGm: true,
      members: [OWNER, PLAYER],
      currentUserId: 'gm-0001',
    });

    const ownerRow = screen.getByText('sovereign').closest('li') as HTMLElement;
    expect(
      within(ownerRow).queryByRole('button', { name: 'Make Co-GM' }),
    ).not.toBeInTheDocument();
    expect(
      within(ownerRow).queryByRole('button', { name: 'Set Player' }),
    ).not.toBeInTheDocument();
    expect(
      within(ownerRow).queryByRole('button', { name: 'Remove' }),
    ).not.toBeInTheDocument();

    // The signed-in owner sees their own roster tag.
    expect(within(ownerRow).getByText('you')).toBeInTheDocument();
  });

  it('removes a non-owner member and reports the roster change', async () => {
    vi.mocked(campaignsApi.removeMember).mockResolvedValue({
      ok: true,
      id: 'user-player',
    });
    const onMembersChanged = vi.fn();
    renderSettings({
      isGm: true,
      members: [OWNER, PLAYER],
      onMembersChanged,
    });

    const playerRow = screen.getByText('Riana').closest('li') as HTMLElement;
    fireEvent.click(within(playerRow).getByRole('button', { name: 'Remove' }));

    await waitFor(() =>
      expect(campaignsApi.removeMember).toHaveBeenCalledWith(
        'campaign-gm-1',
        'user-player',
      ),
    );
    await waitFor(() => expect(onMembersChanged).toHaveBeenCalledTimes(1));
  });

  it('hides the members table when the roster is missing or the viewer is a player', () => {
    const { rerender } = renderSettings({ isGm: true });
    expect(
      screen.queryByRole('heading', { name: /campaign members/i }),
    ).not.toBeInTheDocument();

    rerender(
      <CampaignSettingsModal
        campaign={GM_CAMPAIGN}
        isGm={false}
        members={[OWNER, PLAYER]}
        onClose={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );
    expect(
      screen.queryByRole('heading', { name: /campaign members/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Remove' }),
    ).not.toBeInTheDocument();
  });
});

describe('CampaignSettingsModal Danger Zone', () => {
  it('deletes the campaign only after a two-step confirmation', async () => {
    vi.mocked(campaignsApi.remove).mockResolvedValue({
      ok: true,
      id: 'campaign-gm-1',
    });
    const onDeleted = vi.fn();
    renderSettings({ isGm: true, onDeleted });

    expect(
      screen.getByRole('heading', { name: /danger zone/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Confirm Delete Campaign' }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Delete Campaign' }));
    expect(
      screen.getByRole('button', { name: 'Confirm Delete Campaign' }),
    ).toBeInTheDocument();

    // Cancelling folds the step back without calling the API.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(
      screen.queryByRole('button', { name: 'Confirm Delete Campaign' }),
    ).not.toBeInTheDocument();
    expect(campaignsApi.remove).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Delete Campaign' }));
    fireEvent.click(
      screen.getByRole('button', { name: 'Confirm Delete Campaign' }),
    );

    await waitFor(() =>
      expect(campaignsApi.remove).toHaveBeenCalledWith('campaign-gm-1'),
    );
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
  });

  it('keeps the Danger Zone out of player hands', () => {
    renderSettings({ isGm: false });

    expect(
      screen.queryByRole('heading', { name: /danger zone/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Delete Campaign' }),
    ).not.toBeInTheDocument();
  });
});
