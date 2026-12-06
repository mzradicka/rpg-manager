/**
 * Cyberpunk RED guided tutorial tests (issue #20, task 39).
 *
 * The bundled "Redline at Kabuki Market" demo needs the field manual to point
 * at concrete scenes, crew and tools. These tests walk all five steps in both
 * the GM and Player roles and assert the walkthrough callouts stay tailored
 * (and that player guidance never spills GM-only scenes or threats).
 */

import '@testing-library/jest-dom/vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TUTORIAL_STORAGE_KEY, TutorialModal } from '../TutorialModal';

const WALKTHROUGH_TITLE = '"Redline at Kabuki Market" Walkthrough';

type Role = 'gm' | 'player';

interface StepCase {
  title: string;
  /** Cyberpunk RED entities/scenes the GM guidance must mention. */
  gmTokens: string[];
  /** Cyberpunk RED entities/scenes the player guidance must mention. */
  playerTokens: string[];
  /** Phrase unique to the GM walkthrough paragraph. */
  gmSignature: string;
  /** Phrase unique to the Player walkthrough paragraph. */
  playerSignature: string;
}

const STEP_CASES: StepCase[] = [
  {
    title: 'Workspace & Map Controls',
    gmTokens: [
      'Afterlife Alleyway Ambush',
      'Kabuki Sector (District)',
      'Select (V)',
      'Pan (H)',
      'Measure (M)',
      'Ctrl+Z',
      'Ctrl+Y',
      'Scene Filmstrip',
      'breadcrumb',
      'map pins',
    ],
    playerTokens: [
      'Afterlife Alleyway Ambush',
      'Kabuki Sector (District)',
      'Pan (H)',
      'Measure (M)',
      'Scene Filmstrip',
      'map pins',
    ],
    gmSignature: 'expand Kabuki Sector (District)',
    playerSignature: 'Your table is live on Redline',
  },
  {
    title: 'Staging vs Push Live',
    gmTokens: ['Kiroshi Sub-Basement Vault', 'STAGING VIEW', 'Push Scene Live'],
    playerTokens: ['STAGING VIEW', 'Push Scene Live', 'live alleyway'],
    gmSignature: 'Frame the vault privately',
    playerSignature: 'keep playing in the live alleyway',
  },
  {
    title: 'Fog of War & Dragging Characters',
    gmTokens: [
      'Afterlife Alleyway Ambush',
      'loading bay fog',
      'Chromejaw Razor',
      'Brick',
      'Vex "ZeroCool"',
      '50px grid',
      'Ctrl+Z',
      'Ctrl+Y',
    ],
    playerTokens: [
      'Afterlife Alleyway Ambush',
      'loading bay fog',
      'Chromejaw Razor',
      'Brick',
      'Vex "ZeroCool"',
      '50px grid',
    ],
    gmSignature: 'paint away the loading bay fog',
    playerSignature: 'When the loading bay fog lifts',
  },
  {
    title: 'System-Agnostic Sheets & Templates',
    gmTokens: [
      'Vex "ZeroCool"',
      'Brick',
      'Neon Streetrunner',
      'INT',
      'REF',
      'HP',
      'Humanity',
      'Cyberware',
      'GM Notes',
      'Co-GM',
      'Settings',
    ],
    playerTokens: [
      'Vex "ZeroCool"',
      'Brick',
      'Neon Streetrunner',
      'INT',
      'REF',
      'HP',
      'Humanity',
      'Cyberware',
    ],
    gmSignature: 'tune per-player visibility and GM Notes',
    playerSignature: 'Per-player visibility may unlock some fields',
  },
  {
    title: 'Table Display TV & AI Co-GM',
    gmTokens: [
      '/display/:campaignId?token=...',
      'Sync Display Viewport',
      'BYOK AI Co-GM',
      '.zip',
    ],
    playerTokens: [
      '/display/:campaignId?token=...',
      'live map',
      'BYOK AI Co-GM',
      '.zip',
    ],
    gmSignature: 'press Sync Display Viewport',
    playerSignature: 'The table TV mirrors the live map',
  },
];

const ROLE_CASES: Array<{ role: Role; tabName: 'GM' | 'Player' }> = [
  { role: 'gm', tabName: 'GM' },
  { role: 'player', tabName: 'Player' },
];

beforeEach(() => {
  // Mirror qol.test.tsx: Node can expose an unavailable global localStorage.
  const store = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key) => (store.has(key) ? store.get(key)! : null),
    key: (index) => Array.from(store.keys())[index] ?? null,
    removeItem: (key) => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: storage,
  });
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function panelFor(title: string): HTMLElement {
  return screen.getByRole('tabpanel', { name: title });
}

describe.each(ROLE_CASES)(
  'TutorialModal "Redline at Kabuki Market" walkthrough ($tabName role)',
  ({ role, tabName }) => {
    it('steps through all five Cyberpunk RED callouts', () => {
      render(<TutorialModal isOpen defaultRole={role} onClose={vi.fn()} />);

      fireEvent.click(screen.getByRole('tab', { name: tabName }));
      expect(screen.getByRole('tab', { name: tabName })).toHaveAttribute(
        'aria-selected',
        'true',
      );

      STEP_CASES.forEach((stepCase, index) => {
        if (index > 0) {
          fireEvent.click(screen.getByRole('button', { name: /^next/i }));
        }

        // Existing qol contracts: step counter + title heading.
        expect(screen.getByText(`${index + 1}/5`)).toBeInTheDocument();
        expect(
          screen.getByRole('heading', { name: stepCase.title }),
        ).toBeInTheDocument();

        // Every step carries the demo walkthrough callout exactly once.
        expect(screen.getByText(WALKTHROUGH_TITLE)).toBeInTheDocument();

        const panel = panelFor(stepCase.title);
        const tokens =
          role === 'gm' ? stepCase.gmTokens : stepCase.playerTokens;
        tokens.forEach((token) => {
          expect(panel).toHaveTextContent(token);
        });

        // Role-tailored walkthrough text: ours present, the other role absent.
        const expected =
          role === 'gm' ? stepCase.gmSignature : stepCase.playerSignature;
        const unexpected =
          role === 'gm' ? stepCase.playerSignature : stepCase.gmSignature;
        expect(panel).toHaveTextContent(expected);
        expect(panel).not.toHaveTextContent(unexpected);

        // Player guidance must never surface GM-only scenes or threats.
        if (role === 'player') {
          expect(panel).not.toHaveTextContent(/Kiroshi Sub-Basement Vault/);
          expect(panel).not.toHaveTextContent(/Arasaka K-9 Unit/);
        }

        // No leaked template placeholders in the rendered copy.
        expect(panel).not.toHaveTextContent(/undefined|NaN|\[object Object\]/);
      });

      // The last step swaps Next for Done and keeps the counter in sync.
      expect(screen.getByText('5/5')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /done/i })).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /^next/i }),
      ).not.toBeInTheDocument();
    });

    it('keeps the current step when the role tab flips mid-walkthrough', () => {
      render(<TutorialModal isOpen defaultRole={role} onClose={vi.fn()} />);

      fireEvent.click(screen.getByRole('button', { name: /^next/i }));
      expect(
        screen.getByRole('heading', { name: 'Staging vs Push Live' }),
      ).toBeInTheDocument();
      expect(screen.getByText('2/5')).toBeInTheDocument();

      const other = ROLE_CASES.find((entry) => entry.role !== role)!;
      fireEvent.click(screen.getByRole('tab', { name: other.tabName }));

      // The step does not reset; only the guidance copy swaps.
      expect(screen.getByText('2/5')).toBeInTheDocument();
      const panel = panelFor('Staging vs Push Live');
      expect(panel).toHaveTextContent(
        other.role === 'gm'
          ? STEP_CASES[1]!.gmSignature
          : STEP_CASES[1]!.playerSignature,
      );
    });
  },
);

describe('TutorialModal walkthrough copy', () => {
  it('renders the demo title and keeps the startup checkbox contract', () => {
    render(<TutorialModal isOpen onClose={vi.fn()} />);

    const callout = screen.getByText(WALKTHROUGH_TITLE);
    expect(callout.tagName).toBe('DIV');
    expect(callout.parentElement).toHaveTextContent(
      /Afterlife Alleyway Ambush/,
    );

    const checkbox = screen.getByLabelText(
      /don't show automatically on startup/i,
    );
    expect(checkbox).toBeChecked();
    fireEvent.click(checkbox);
    expect(window.localStorage.getItem(TUTORIAL_STORAGE_KEY)).toBeNull();

    // The callout lives inside the active tabpanel, not the step list.
    expect(
      within(panelFor('Workspace & Map Controls')).getByText(WALKTHROUGH_TITLE),
    ).toBeInTheDocument();
  });
});
