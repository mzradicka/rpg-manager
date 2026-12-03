/**
 * Task 13 quality-of-life UI tests: dice expressions, the dice roller popover,
 * the onboarding tutorial and its storage flag, the utility-bar tutorial
 * trigger, and the entity-list drag payload consumed by the map stage.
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
import type { EntityDTO, EntityTemplateDTO } from '@rpg-manager/shared';
import { DiceRollerPopover, executeRoll, parseRollExpression } from '../DiceRollerPopover';
import { LayoutShell } from '../LayoutShell';
import {
  TUTORIAL_STORAGE_KEY,
  TutorialModal,
  hasSeenTutorial,
  markTutorialSeen,
} from '../TutorialModal';
import { EntityListPanel } from '../entities/EntityListPanel';

const ISO = '2026-01-01T00:00:00.000Z';

function makeEntity(overrides: Partial<EntityDTO> = {}): EntityDTO {
  return {
    id: 'entity-1',
    campaignId: 'campaign-1',
    templateId: null,
    ownerUserId: null,
    name: 'Kaelen Vos',
    category: 'character',
    portraitAssetId: null,
    data: {},
    gmNotes: '',
    tags: [],
    visibilityMode: 'all_players',
    visibleOnDisplay: false,
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

const TEMPLATE: EntityTemplateDTO = {
  id: 'tpl-1',
  campaignId: 'campaign-1',
  name: 'Survivor',
  category: 'character',
  description: '',
  isPreset: false,
  createdAt: ISO,
  updatedAt: ISO,
  schema: [],
};

beforeEach(() => {
  // Node 22 can expose an unavailable global localStorage; install a small
  // deterministic Storage shim for the jsdom test environment.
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
});

/* --------------------------------------------------------------------------
 * Dice expression parsing / execution
 * ------------------------------------------------------------------------ */

describe('parseRollExpression / executeRoll', () => {
  it('parses implicit counts, modifiers and case-insensitive dice', () => {
    expect(parseRollExpression('d20+3')).toEqual({
      count: 1,
      sides: 20,
      modifier: 3,
      normalized: '1d20+3',
    });
    expect(parseRollExpression(' 2D6 - 4 ')).toEqual({
      count: 2,
      sides: 6,
      modifier: -4,
      normalized: '2d6-4',
    });
    expect(parseRollExpression('3d8')).toEqual({
      count: 3,
      sides: 8,
      modifier: 0,
      normalized: '3d8',
    });
  });

  it('clamps dice counts, sides and modifiers to reasonable bounds', () => {
    expect(parseRollExpression('0d1')).toMatchObject({
      count: 1,
      sides: 2,
      normalized: '1d2',
    });
    expect(parseRollExpression('100d2000')).toMatchObject({
      count: 50,
      sides: 1000,
      normalized: '50d1000',
    });
    expect(parseRollExpression('1d6+99999')).toMatchObject({
      modifier: 10_000,
      normalized: '1d6+10000',
    });
  });

  it('rejects malformed expressions instead of throwing', () => {
    expect(parseRollExpression('')).toBeNull();
    expect(parseRollExpression('d')).toBeNull();
    expect(parseRollExpression('2d')).toBeNull();
    expect(parseRollExpression('2x6')).toBeNull();
    expect(parseRollExpression('d20+')).toBeNull();
    expect(parseRollExpression('fireball')).toBeNull();
    expect(executeRoll('not-a-roll')).toBeNull();
  });

  it('rolls each die, applies the modifier and reports the total', () => {
    const low = executeRoll('2d6+4', () => 0);
    expect(low).toMatchObject({
      expression: '2d6+4',
      count: 2,
      sides: 6,
      modifier: 4,
      dice: [1, 1],
      total: 6,
    });

    const high = executeRoll('2d6+4', () => 0.999999);
    expect(high).toMatchObject({ dice: [6, 6], total: 16 });
  });
});

/* --------------------------------------------------------------------------
 * DiceRollerPopover
 * ------------------------------------------------------------------------ */

describe('DiceRollerPopover', () => {
  it('opens from the header button and quick-rolls dice', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    render(<DiceRollerPopover />);

    expect(
      screen.queryByRole('dialog', { name: /dice roller panel/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Dice roller' }));
    expect(
      screen.getByRole('dialog', { name: /dice roller panel/i }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'd20' }));
    expect(screen.getByTitle('Last roll: 1d20 = 1')).toBeInTheDocument();
    expect(screen.getByLabelText('Dice formula')).toHaveValue('1d20');

    // A second quick die stacks into the recent-roll log.
    fireEvent.click(screen.getByRole('button', { name: 'd6' }));
    const log = screen.getByRole('list', { name: 'Recent rolls' });
    expect(within(log).getAllByRole('listitem')).toHaveLength(2);
  });

  it('rolls a custom formula on Enter and shows individual dice', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    render(<DiceRollerPopover />);
    fireEvent.click(screen.getByRole('button', { name: 'Dice roller' }));

    const input = screen.getByLabelText('Dice formula');
    fireEvent.change(input, { target: { value: '2d6+4' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(screen.getByTitle('Last roll: 2d6+4 = 6')).toBeInTheDocument();
    expect(screen.getAllByTitle(/Die \d/)).toHaveLength(2);
    expect(
      within(screen.getByRole('list', { name: 'Recent rolls' })).getByText(
        '2d6+4',
      ),
    ).toBeInTheDocument();

    // Clear resets both the breakdown and the log.
    fireEvent.click(screen.getByRole('button', { name: 'Clear roll log' }));
    expect(screen.queryByTitle('Last roll: 2d6+4 = 6')).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('list', { name: 'Recent rolls' })).getByText(
        /no rolls this session/i,
      ),
    ).toBeInTheDocument();
  });

  it('flags invalid formulas and keeps only the last eight rolls', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    render(<DiceRollerPopover />);
    fireEvent.click(screen.getByRole('button', { name: 'Dice roller' }));

    const input = screen.getByLabelText('Dice formula');
    fireEvent.change(input, { target: { value: 'banana' } });
    fireEvent.click(screen.getByRole('button', { name: /^roll$/i }));
    expect(screen.getByRole('alert')).toHaveTextContent(/NdM\+K/i);

    for (let index = 0; index < 10; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'd4' }));
    }
    expect(
      within(screen.getByRole('list', { name: 'Recent rolls' })).getAllByRole(
        'listitem',
      ),
    ).toHaveLength(8);
  });
});

/* --------------------------------------------------------------------------
 * TutorialModal + storage persistence
 * ------------------------------------------------------------------------ */

describe('TutorialModal', () => {
  it('persists the startup flag through the exported helpers', () => {
    expect(hasSeenTutorial()).toBe(false);
    expect(window.localStorage.getItem(TUTORIAL_STORAGE_KEY)).toBeNull();

    markTutorialSeen(true);
    expect(hasSeenTutorial()).toBe(true);
    expect(window.localStorage.getItem(TUTORIAL_STORAGE_KEY)).toBeTruthy();

    markTutorialSeen(false);
    expect(hasSeenTutorial()).toBe(false);
    expect(window.localStorage.getItem(TUTORIAL_STORAGE_KEY)).toBeNull();
  });

  it('walks all five steps and switches between GM and player guidance', () => {
    const onClose = vi.fn();
    render(<TutorialModal isOpen onClose={onClose} />);

    expect(
      screen.getByRole('heading', { name: 'Table Tutorial' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Workspace & Map Controls' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'GM' })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    expect(
      screen.getByRole('heading', { name: 'Staging vs Push Live' }),
    ).toBeInTheDocument();
    expect(screen.getByText('STAGING VIEW')).toBeInTheDocument();
    expect(screen.getByText('Push Scene Live')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /prev/i }));
    expect(
      screen.getByRole('heading', { name: 'Workspace & Map Controls' }),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('tab', { name: /System-Agnostic Sheets & Templates/i }),
    );
    expect(
      screen.getByRole('heading', {
        name: 'System-Agnostic Sheets & Templates',
      }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Player' }));
    expect(screen.getByRole('tab', { name: 'Player' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(
      screen.getByText(/Sheets are driven by JSON Templates/i),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Table Display TV/i }));
    expect(
      screen.getByRole('heading', { name: 'Table Display TV & AI Co-GM' }),
    ).toBeInTheDocument();
    expect(
      screen.getByText('/display/:campaignId?token=...'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /done/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(hasSeenTutorial()).toBe(true);
  });

  it('persists the “don\u2019t show automatically” checkbox immediately', () => {
    const onClose = vi.fn();
    render(<TutorialModal isOpen onClose={onClose} />);

    const checkbox = screen.getByLabelText(/don't show automatically on startup/i);
    expect(checkbox).toBeChecked();

    fireEvent.click(checkbox);
    expect(checkbox).not.toBeChecked();
    expect(hasSeenTutorial()).toBe(false);

    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();
    expect(hasSeenTutorial()).toBe(true);

    // With the box cleared, closing leaves the automatic tutorial enabled.
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: /close tutorial/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(hasSeenTutorial()).toBe(false);
  });

  it('renders nothing when closed', () => {
    render(<TutorialModal isOpen={false} onClose={vi.fn()} />);
    expect(screen.queryByRole('heading', { name: 'Table Tutorial' })).not.toBeInTheDocument();
  });
});

/* --------------------------------------------------------------------------
 * LayoutShell tutorial trigger
 * ------------------------------------------------------------------------ */

describe('LayoutShell tutorial trigger', () => {
  it('renders the tutorial action only when a handler is supplied', () => {
    const onOpenTutorial = vi.fn();
    const { rerender } = render(
      <LayoutShell user={null} onOpenTutorial={onOpenTutorial}>
        <div>workspace</div>
      </LayoutShell>,
    );

    const trigger = screen.getByRole('button', { name: 'Tutorial' });
    expect(trigger).toHaveAttribute('title', 'Open Tutorial (?)');
    fireEvent.click(trigger);
    expect(onOpenTutorial).toHaveBeenCalledTimes(1);

    rerender(
      <LayoutShell user={null}>
        <div>workspace</div>
      </LayoutShell>,
    );
    expect(
      screen.queryByRole('button', { name: 'Tutorial' }),
    ).not.toBeInTheDocument();
  });
});

/* --------------------------------------------------------------------------
 * EntityListPanel drag source + empty state
 * ------------------------------------------------------------------------ */

describe('EntityListPanel drag source', () => {
  it('publishes the GM drag payload and avoids dragging the portrait image', () => {
    const entity = makeEntity({
      id: 'e-drag',
      name: 'Kaelen Vos',
      portraitAssetId: 'asset-portrait',
      ownerUserId: 'user-1',
    });
    render(
      <EntityListPanel
        entities={[entity]}
        templates={[TEMPLATE]}
        isGm
        currentUserId="user-gm"
        onSelectEntity={vi.fn()}
        onCreateEntity={vi.fn()}
        onOpenTemplates={vi.fn()}
      />,
    );

    const row = screen.getByText('Kaelen Vos').closest('li') as HTMLElement;
    expect(row).toHaveAttribute('draggable', 'true');
    expect(row.querySelector('img')).toHaveAttribute('draggable', 'false');

    const setData = vi.fn();
    const dataTransfer = { setData, effectAllowed: 'none' } as unknown as DataTransfer;
    const event = new Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
    row.dispatchEvent(event);

    expect(setData).toHaveBeenCalledWith(
      'application/x-rpg-entity',
      JSON.stringify({
        entityId: 'e-drag',
        name: 'Kaelen Vos',
        portraitAssetId: 'asset-portrait',
        ownerUserId: 'user-1',
      }),
    );
    expect(dataTransfer.effectAllowed).toBe('copy');
  });

  it('keeps players non-draggable and shows the GM empty-state CTA', () => {
    const onCreateEntity = vi.fn();
    const { rerender } = render(
      <EntityListPanel
        entities={[makeEntity()]}
        templates={[TEMPLATE]}
        isGm={false}
        currentUserId="user-1"
        onSelectEntity={vi.fn()}
        onCreateEntity={onCreateEntity}
        onOpenTemplates={vi.fn()}
      />,
    );

    expect(
      screen.getByText('Kaelen Vos').closest('li'),
    ).toHaveAttribute('draggable', 'false');

    rerender(
      <EntityListPanel
        entities={[]}
        templates={[]}
        isGm
        currentUserId="user-gm"
        onSelectEntity={vi.fn()}
        onCreateEntity={onCreateEntity}
        onOpenTemplates={vi.fn()}
      />,
    );

    expect(screen.getByText('No entities yet')).toBeInTheDocument();
    expect(
      screen.getByText('Drag onto the map or click Place Token.'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /create entity/i }));
    expect(onCreateEntity).toHaveBeenCalledTimes(1);
  });
});
