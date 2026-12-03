/**
 * Client entity/template/visibility UI tests (task-6 gate).
 *
 * `../api/client` is stubbed so the components exercise their real fetch-free
 * logic: template-driven sheet rendering, the schema builder, and the
 * visibility rule editor. The GM-only invariant (no GM Notes UI for players) is
 * asserted on the rendered DOM, not on CSS.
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CampaignMemberDTO,
  CampaignSummaryDTO,
  EntityDTO,
  EntityTemplateDTO,
  TemplateSection,
  TurnTrackerState,
} from '@rpg-manager/shared';
import {
  ApiError,
  assetsApi,
  campaignsApi,
  entitiesApi,
  templatesApi,
  visibilityApi,
} from '../api/client';
import { CampaignSettingsModal } from '../components/CampaignSettingsModal';
import { VisibilityModal, type VisibilityModalProps } from '../components/VisibilityModal';
import { TurnTrackerPanel } from '../components/TurnTrackerPanel';
import { EntityListPanel } from '../components/entities/EntityListPanel';
import { EntitySheetModal } from '../components/entities/EntitySheetModal';
import { TemplateEditorModal } from '../components/entities/TemplateEditorModal';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    assetsApi: { ...actual.assetsApi, upload: vi.fn() },
    entitiesApi: {
      ...actual.entitiesApi,
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    templatesApi: {
      ...actual.templatesApi,
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    visibilityApi: {
      ...actual.visibilityApi,
      get: vi.fn(),
      set: vi.fn(),
    },
    campaignsApi: {
      ...actual.campaignsApi,
      update: vi.fn(),
      rotateInvite: vi.fn(),
      rotateDisplayToken: vi.fn(),
    },
  };
});

/* --------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------ */

const ISO = '2026-01-01T00:00:00.000Z';

const CUSTOM_TEMPLATE: EntityTemplateDTO = {
  id: 'tpl-custom',
  campaignId: 'campaign-1',
  name: 'Grimdark Survivor',
  category: 'npc',
  description: 'Custom homebrew sheet.',
  isPreset: false,
  createdAt: ISO,
  updatedAt: ISO,
  schema: [
    {
      id: 'vitals',
      title: 'Vitals',
      columns: 2,
      fields: [
        {
          key: 'health',
          label: 'Health',
          type: 'resource',
          defaultValue: { current: 7, max: 12 },
        },
        { key: 'armor', label: 'Armor', type: 'number', unit: 'kg', max: 30 },
        { key: 'attack', label: 'Attack', type: 'dice_expr' },
        { key: 'hidden', label: 'Hidden', type: 'boolean' },
        { key: 'size', label: 'Size', type: 'select', options: ['Small', 'Medium'] },
      ],
    },
    {
      id: 'traits',
      title: 'Traits',
      columns: 1,
      fields: [
        { key: 'conditions', label: 'Conditions', type: 'tags' },
        { key: 'gear', label: 'Gear', type: 'inventory' },
      ],
    },
  ] satisfies TemplateSection[],
};

function makeEntity(overrides: Partial<EntityDTO> = {}): EntityDTO {
  return {
    id: 'entity-1',
    campaignId: 'campaign-1',
    templateId: CUSTOM_TEMPLATE.id,
    ownerUserId: null,
    name: 'Kaelen Vos',
    category: 'npc',
    portraitAssetId: null,
    data: {
      health: { current: 7, max: 12 },
      gear: [{ id: 'item-1', name: 'Rusty knife', quantity: 1, weight: 0.5 }],
      conditions: ['Wounded'],
    },
    gmNotes: 'Secret: guards the bridge.',
    tags: ['alert'],
    visibilityMode: 'gm_only',
    visibleOnDisplay: false,
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

const MEMBERS: CampaignMemberDTO[] = [
  {
    userId: 'user-gm',
    username: 'gm_master',
    role: 'gm',
    joinedAt: ISO,
  },
  {
    userId: 'user-1',
    username: 'alice',
    role: 'player',
    joinedAt: ISO,
  },
  {
    userId: 'user-2',
    username: 'bob',
    role: 'player',
    joinedAt: ISO,
  },
];

function makeCampaign(overrides: Partial<CampaignSummaryDTO> = {}): CampaignSummaryDTO {
  return {
    id: 'campaign-1',
    name: 'The Ashen Frontier',
    description: 'A frontier survey.',
    ownerGmId: 'user-gm',
    activeSceneId: 'scene-1',
    settings: { allowPlayerMapBrowse: false, allowPlayerDrawing: false },
    turnTracker: {
      round: 1,
      visibleToPlayers: true,
      visibleOnDisplay: true,
      entries: [],
    },
    inviteCode: 'ASHEN42',
    displayToken: 'display-token-42',
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function makeTracker(overrides: Partial<TurnTrackerState> = {}): TurnTrackerState {
  return {
    round: 1,
    visibleToPlayers: true,
    visibleOnDisplay: true,
    entries: [
      {
        id: 'entry-low',
        label: 'Goblin Skirmisher',
        initiative: 6,
        entityId: null,
        tokenId: null,
        visibleToPlayers: true,
        active: true,
      },
      {
        id: 'entry-high',
        label: 'Kaelen Vos',
        initiative: 18,
        entityId: 'entity-1',
        tokenId: null,
        visibleToPlayers: true,
        active: false,
      },
    ],
    ...overrides,
  };
}

/* --------------------------------------------------------------------------
 * Harness
 * ------------------------------------------------------------------------ */

beforeEach(() => {
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });

  vi.mocked(templatesApi.create).mockResolvedValue({
    template: { ...CUSTOM_TEMPLATE, id: 'tpl-created', name: 'Ghost' },
  });
  vi.mocked(templatesApi.update).mockResolvedValue({ template: CUSTOM_TEMPLATE });
  vi.mocked(templatesApi.delete).mockResolvedValue({ ok: true, id: CUSTOM_TEMPLATE.id });
  vi.mocked(entitiesApi.create).mockResolvedValue({ entity: makeEntity() });
  vi.mocked(entitiesApi.update).mockResolvedValue({ entity: makeEntity() });
  vi.mocked(entitiesApi.delete).mockResolvedValue({ ok: true, id: 'entity-1' });
  vi.mocked(visibilityApi.get).mockResolvedValue({
    visibility: {
      targetType: 'entity',
      targetId: 'entity-1',
      visibilityMode: 'gm_only',
      visibleOnDisplay: false,
      rules: [],
    },
  });
  vi.mocked(visibilityApi.set).mockResolvedValue({
    visibility: {
      targetType: 'entity',
      targetId: 'entity-1',
      visibilityMode: 'custom',
      visibleOnDisplay: true,
      rules: [
        { userId: 'user-1', canView: true, canEdit: true },
        { userId: 'user-2', canView: false, canEdit: false },
      ],
    },
  });
  vi.mocked(campaignsApi.update).mockResolvedValue({ campaign: makeCampaign() });
});

afterEach(() => {
  cleanup();
});

function sheetProps(overrides: Partial<Parameters<typeof EntitySheetModal>[0]> = {}) {
  return {
    campaignId: 'campaign-1',
    entity: makeEntity(),
    templates: [CUSTOM_TEMPLATE],
    members: MEMBERS,
    isGm: true,
    currentUserId: 'user-gm',
    onClose: vi.fn(),
    onSaved: vi.fn(),
    onDeleted: vi.fn(),
    onOpenVisibility: vi.fn(),
    ...overrides,
  };
}

/* --------------------------------------------------------------------------
 * EntitySheetModal
 * ------------------------------------------------------------------------ */

describe('EntitySheetModal', () => {
  it('renders every template-driven field type and preserves edits on save', async () => {
    const onSaved = vi.fn();
    render(<EntitySheetModal {...sheetProps({ onSaved })} />);

    // Section + field chrome from the custom template schema.
    expect(screen.getByText('Vitals')).toBeInTheDocument();
    expect(screen.getByText('Traits')).toBeInTheDocument();
    expect(screen.getByLabelText('Health')).toBeInTheDocument();
    expect(screen.getByLabelText('Armor')).toBeInTheDocument();
    expect(screen.getByLabelText('Size')).toBeInTheDocument();
    expect(screen.getByText('kg')).toBeInTheDocument();

    // Resource pair + progress bar.
    expect(screen.getByLabelText('Health current')).toHaveValue(7);
    expect(screen.getByLabelText('Health max')).toHaveValue(12);
    const bar = screen.getByRole('progressbar', { name: /health/i });
    expect(bar).toHaveAttribute('aria-valuenow', '58');

    // Dice expression field exposes a quick-roll control + preview badge.
    expect(screen.getByRole('button', { name: /roll attack/i })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Attack'), { target: { value: '2d6+3' } });
    expect(screen.getByText('2d6')).toBeInTheDocument();
    const roller = screen.getByRole('button', { name: /roll attack/i });
    expect(roller).toBeEnabled();
    fireEvent.click(roller);
    expect(await screen.findByTitle(/rolled attack/i)).toBeInTheDocument();

    // Tags (conditions) chip input: add + remove.
    expect(screen.getByText('Wounded')).toBeInTheDocument();
    const tagInput = screen.getByLabelText('Add to Conditions');
    fireEvent.change(tagInput, { target: { value: 'Prone' } });
    fireEvent.keyDown(tagInput, { key: 'Enter' });
    expect(screen.getByText('Prone')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /remove tag prone/i }));
    expect(screen.queryByText('Prone')).not.toBeInTheDocument();

    // Inventory: add an item, toggle equipped, totals.
    const gearGroup = within(screen.getByRole('group', { name: /gear/i }));
    expect(gearGroup.getByDisplayValue('Rusty knife')).toBeInTheDocument();
    expect(gearGroup.getByText('0.5')).toBeInTheDocument();
    fireEvent.click(gearGroup.getByRole('button', { name: /add item/i }));
    expect(gearGroup.getAllByLabelText('Item name')).toHaveLength(2);
    fireEvent.change(gearGroup.getAllByLabelText('Item name')[1] as HTMLElement, {
      target: { value: 'Torch' },
    });
    fireEvent.click(gearGroup.getAllByLabelText('Item equipped')[1] as HTMLElement);
    expect(gearGroup.getAllByLabelText('Item equipped')[1]).toBeChecked();
    fireEvent.click(gearGroup.getAllByRole('button', { name: /remove item/i })[0]);
    expect(gearGroup.getAllByLabelText('Item name')).toHaveLength(1);

    // Persist: resource edit + inventory + tags ride along in data_json.
    fireEvent.change(screen.getByLabelText('Health current'), {
      target: { value: '4' },
    });
    fireEvent.click(screen.getByRole('button', { name: /save sheet/i }));

    await waitFor(() => expect(entitiesApi.update).toHaveBeenCalledTimes(1));
    expect(entitiesApi.update).toHaveBeenCalledWith(
      'campaign-1',
      'entity-1',
      expect.objectContaining({
        name: 'Kaelen Vos',
        templateId: CUSTOM_TEMPLATE.id,
        tags: ['alert'],
        data: expect.objectContaining({
          health: { current: 4, max: 12 },
        }),
      }),
    );
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(onSaved.mock.calls[0]![0]).toMatchObject({ id: 'entity-1' });
  });

  it('hides GM Notes and GM-only selectors from players', () => {
    render(
      <EntitySheetModal
        {...sheetProps({ entity: makeEntity({ ownerUserId: null }), isGm: false })}
      />,
    );

    // The sheet itself still renders for players...
    expect(screen.getByLabelText('Health')).toBeInTheDocument();
    expect(screen.getByText('Conditions')).toBeInTheDocument();
    // ...but no GM Notes UI in any form, and no owner/template admin.
    expect(
      screen.queryByRole('tab', { name: /gm notes/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('textbox', { name: /gm notes/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/secret: guards the bridge/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Entity owner')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Entity category')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /visibility/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /delete/i })).not.toBeInTheDocument();

    cleanup();

    const gm = sheetProps({ isGm: true });
    render(<EntitySheetModal {...gm} />);
    fireEvent.click(screen.getByRole('tab', { name: /gm notes/i }));
    expect(screen.getByRole('textbox', { name: /gm notes/i })).toHaveValue(
      'Secret: guards the bridge.',
    );
    expect(screen.getByLabelText('Entity owner')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /sheet/i }));
    fireEvent.click(screen.getByRole('button', { name: /visibility/i }));
    expect(gm.onOpenVisibility).toHaveBeenCalled();
  });

  it('creates a new entity from a chosen template with seeded defaults', async () => {
    render(<EntitySheetModal {...sheetProps({ entity: null })} />);

    fireEvent.change(screen.getByLabelText('Entity name'), {
      target: { value: 'Bridge Wraith' },
    });
    fireEvent.change(screen.getByLabelText('Entity template'), {
      target: { value: CUSTOM_TEMPLATE.id },
    });
    // Template defaults seed the resource pair.
    expect(screen.getByLabelText('Health current')).toHaveValue(7);

    fireEvent.click(screen.getByRole('button', { name: /create entity/i }));
    await waitFor(() => expect(entitiesApi.create).toHaveBeenCalledTimes(1));
    expect(entitiesApi.create).toHaveBeenCalledWith(
      'campaign-1',
      expect.objectContaining({
        name: 'Bridge Wraith',
        templateId: CUSTOM_TEMPLATE.id,
        category: 'npc',
        data: expect.objectContaining({ health: { current: 7, max: 12 } }),
      }),
    );
  });

  it('falls back to a raw key/value editor without a template', async () => {
    render(
      <EntitySheetModal
        {...sheetProps({ entity: makeEntity({ templateId: null }) })}
      />,
    );

    expect(screen.getByText('Raw entity data')).toBeInTheDocument();
    expect(screen.getAllByLabelText('Data key')[0]).toHaveValue('health');
    fireEvent.change(screen.getByLabelText('New data key'), {
      target: { value: 'loot' },
    });
    fireEvent.click(screen.getByRole('button', { name: /add key/i }));
    expect(screen.getAllByLabelText('Data key')).toHaveLength(4);

    fireEvent.click(screen.getByRole('button', { name: /save sheet/i }));
    await waitFor(() => expect(entitiesApi.update).toHaveBeenCalled());
  });

  it('uploads a portrait through the assets API', async () => {
    vi.mocked(assetsApi.upload).mockResolvedValue({
      asset: {
        id: 'asset-portrait',
        campaignId: 'campaign-1',
        uploaderUserId: 'user-gm',
        originalName: 'kaelen.png',
        mimeType: 'image/png',
        sizeBytes: 12,
        storageRelPath: 'campaign-1/asset-portrait.png',
        createdAt: ISO,
      },
    });

    render(<EntitySheetModal {...sheetProps()} />);
    expect(screen.getByText('KV')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Portrait image'), {
      target: { files: [new File(['x'], 'kaelen.png', { type: 'image/png' })] },
    });

    await waitFor(() =>
      expect(assetsApi.upload).toHaveBeenCalledWith('campaign-1', expect.any(File)),
    );
    await waitFor(() =>
      expect(screen.getByAltText(/kaelen vos portrait/i)).toHaveAttribute(
        'src',
        '/api/assets/asset-portrait',
      ),
    );
  });
});

/* --------------------------------------------------------------------------
 * EntityListPanel
 * ------------------------------------------------------------------------ */

describe('EntityListPanel', () => {
  const entities = [
    makeEntity({ id: 'e-npc', name: 'Goblin Skirmisher', category: 'npc' }),
    makeEntity({
      id: 'e-char',
      name: 'Kaelen Vos',
      category: 'character',
      ownerUserId: 'user-gm',
      portraitAssetId: 'asset-1',
      visibleOnDisplay: true,
      visibilityMode: 'all_players',
    }),
    makeEntity({
      id: 'e-item',
      name: 'Signal Lantern',
      category: 'item',
      visibilityMode: 'custom',
      tags: ['magical'],
    }),
  ];

  it('filters by search and category pills with dense tactical rows', () => {
    render(
      <EntityListPanel
        entities={entities}
        templates={[CUSTOM_TEMPLATE]}
        isGm
        currentUserId="user-gm"
        onSelectEntity={vi.fn()}
        onCreateEntity={vi.fn()}
        onOpenTemplates={vi.fn()}
        onSpawnToken={vi.fn()}
        onOpenVisibility={vi.fn()}
      />,
    );

    expect(screen.getByText('Goblin Skirmisher')).toBeInTheDocument();
    // Initials fallback when no portrait asset exists.
    expect(screen.getByText('GS')).toBeInTheDocument();
    const itemRow = screen.getByText('Signal Lantern').closest('li') as HTMLElement;
    expect(within(itemRow).getByText('CUSTOM')).toBeInTheDocument();
    expect(screen.getByText('TV')).toBeInTheDocument();
    expect(screen.getByText('MINE')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Search entities'), {
      target: { value: 'lantern' },
    });
    expect(screen.queryByText('Goblin Skirmisher')).not.toBeInTheDocument();
    expect(screen.getByText('Signal Lantern')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /clear entity search/i }));

    fireEvent.click(screen.getByRole('radio', { name: /npc/i }));
    expect(screen.getByText('Goblin Skirmisher')).toBeInTheDocument();
    expect(screen.queryByText('Signal Lantern')).not.toBeInTheDocument();
  });

  it('keeps GM roster controls away from players', () => {
    const props = {
      entities,
      templates: [CUSTOM_TEMPLATE],
      isGm: false,
      currentUserId: 'user-1',
      onSelectEntity: vi.fn(),
      onCreateEntity: vi.fn(),
      onOpenTemplates: vi.fn(),
      onSpawnToken: vi.fn(),
      onOpenVisibility: vi.fn(),
    };
    render(<EntityListPanel {...props} />);

    expect(
      screen.queryByRole('button', { name: /new entity/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /manage entity templates/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /place .* token/i }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Kaelen Vos'));
    expect(props.onSelectEntity).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'e-char' }),
    );
  });

  it('fires the GM quick actions', () => {
    const onSpawnToken = vi.fn();
    const onOpenTemplates = vi.fn();
    render(
      <EntityListPanel
        entities={entities}
        templates={[CUSTOM_TEMPLATE]}
        isGm
        currentUserId="user-gm"
        onSelectEntity={vi.fn()}
        onCreateEntity={vi.fn()}
        onOpenTemplates={onOpenTemplates}
        onSpawnToken={onSpawnToken}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /manage entity templates/i }));
    expect(onOpenTemplates).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /place goblin skirmisher token/i }));
    expect(onSpawnToken).toHaveBeenCalledWith(expect.objectContaining({ id: 'e-npc' }));
  });
});

/* --------------------------------------------------------------------------
 * TemplateEditorModal
 * ------------------------------------------------------------------------ */

describe('TemplateEditorModal', () => {
  it('adds a field and submits it through templatesApi.create', async () => {
    const onSaved = vi.fn();
    render(
      <TemplateEditorModal
        campaignId="campaign-1"
        templates={[]}
        initialTemplate={null}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );

    fireEvent.change(screen.getByLabelText('Template name'), {
      target: { value: 'Ghost' },
    });
    fireEvent.change(screen.getByLabelText('Template category'), {
      target: { value: 'npc' },
    });

    // Seed the first field, then add a second one via the builder.
    const labels = screen.getAllByLabelText('Field label');
    fireEvent.change(labels[0] as HTMLElement, { target: { value: 'Name' } });
    expect(screen.getAllByLabelText('Field key')[0]).toHaveValue('name');

    fireEvent.click(screen.getAllByRole('button', { name: /add field/i })[0]);
    const nextLabels = screen.getAllByLabelText('Field label');
    expect(nextLabels).toHaveLength(2);
    fireEvent.change(nextLabels[1] as HTMLElement, { target: { value: 'Initiative' } });
    fireEvent.change(screen.getAllByLabelText('Field type')[1] as HTMLElement, {
      target: { value: 'number' },
    });

    fireEvent.click(screen.getByRole('button', { name: /create template/i }));

    await waitFor(() => expect(templatesApi.create).toHaveBeenCalledTimes(1));
    expect(templatesApi.create).toHaveBeenCalledWith(
      'campaign-1',
      expect.objectContaining({
        name: 'Ghost',
        category: 'npc',
        schema: [
          expect.objectContaining({
            title: 'Core',
            fields: [
              expect.objectContaining({ key: 'name', label: 'Name', type: 'text' }),
              expect.objectContaining({
                key: 'initiative',
                label: 'Initiative',
                type: 'number',
              }),
            ],
          }),
        ],
      }),
    );
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(onSaved.mock.calls[0]![0]).toMatchObject({ id: 'tpl-created' });
  });

  it('rejects duplicate field keys and blank fields instead of saving', async () => {
    render(
      <TemplateEditorModal
        campaignId="campaign-1"
        templates={[]}
        initialTemplate={{
          ...CUSTOM_TEMPLATE,
          schema: [
            {
              id: 'dupes',
              title: 'Dupes',
              columns: 1,
              fields: [
                { key: 'hp', label: 'HP', type: 'number' },
                { key: 'hp', label: 'HP copy', type: 'number' },
              ],
            },
          ],
        }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /save template/i }));
    await waitFor(() =>
      expect(
        screen.getByRole('alert'),
      ).toHaveTextContent(/duplicate field keys/i),
    );
    expect(templatesApi.update).not.toHaveBeenCalled();
  });

  it('clones a preset template and round-trips the schema through raw JSON', () => {
    render(
      <TemplateEditorModal
        campaignId="campaign-1"
        templates={[CUSTOM_TEMPLATE]}
        initialTemplate={null}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText('Clone from template'), {
      target: { value: CUSTOM_TEMPLATE.id },
    });
    expect(screen.getByLabelText('Template name')).toHaveValue(
      'Copy of Grimdark Survivor',
    );
    expect(screen.getAllByLabelText('Field label')).toHaveLength(7);

    fireEvent.click(screen.getByRole('tab', { name: /raw json/i }));
    const json = screen.getByLabelText('Template schema JSON') as HTMLTextAreaElement;
    expect(JSON.parse(json.value)).toEqual(CUSTOM_TEMPLATE.schema);

    fireEvent.change(json, { target: { value: '{ not json' } });
    fireEvent.click(screen.getByRole('button', { name: /apply json/i }));
    expect(screen.getByRole('alert')).toHaveTextContent(/json/i);
  });

  it('updates and deletes an existing template', async () => {
    const onDeleted = vi.fn();
    render(
      <TemplateEditorModal
        campaignId="campaign-1"
        templates={[CUSTOM_TEMPLATE]}
        initialTemplate={CUSTOM_TEMPLATE}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        onDeleted={onDeleted}
      />,
    );

    fireEvent.change(screen.getByLabelText('Template description'), {
      target: { value: 'Tuned for brutal combat.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /save template/i }));
    await waitFor(() =>
      expect(templatesApi.update).toHaveBeenCalledWith(
        'campaign-1',
        CUSTOM_TEMPLATE.id,
        expect.objectContaining({ description: 'Tuned for brutal combat.' }),
      ),
    );

    fireEvent.click(screen.getByRole('button', { name: /^delete$/i }));
    expect(templatesApi.delete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /confirm delete/i }));
    await waitFor(() =>
      expect(templatesApi.delete).toHaveBeenCalledWith(
        'campaign-1',
        CUSTOM_TEMPLATE.id,
      ),
    );
    expect(onDeleted).toHaveBeenCalledWith(CUSTOM_TEMPLATE.id);
  });
});

/* --------------------------------------------------------------------------
 * VisibilityModal
 * ------------------------------------------------------------------------ */

describe('VisibilityModal', () => {
  function visibilityProps(overrides: Partial<VisibilityModalProps> = {}) {
    return {
      campaignId: 'campaign-1',
      targetType: 'entity' as const,
      targetId: 'entity-1',
      targetLabel: 'Kaelen Vos',
      members: MEMBERS,
      onClose: vi.fn(),
      onSaved: vi.fn(),
      ...overrides,
    };
  }

  it('loads current state, switches to custom rules and saves them', async () => {
    const props = visibilityProps();
    render(<VisibilityModal {...props} />);

    await waitFor(() => expect(visibilityApi.get).toHaveBeenCalledWith(
      'campaign-1',
      'entity',
      'entity-1',
    ));

    expect(screen.getByRole('radio', { name: /gm only/i })).toBeChecked();
    expect(
      screen.getByRole('switch', { name: /visible on table display/i }),
    ).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(screen.getByRole('radio', { name: /per-player rules/i }));

    // GM members are never listed: rules only apply to players.
    expect(screen.queryByLabelText(/can view: gm_master/i)).not.toBeInTheDocument();
    const aliceView = screen.getByLabelText('Can view: alice');
    const bobView = screen.getByLabelText('Can view: bob');
    expect(aliceView).not.toBeChecked();
    const aliceEdit = screen.getByLabelText('Can edit: alice');
    expect(aliceEdit).toBeDisabled();

    fireEvent.click(aliceView);
    fireEvent.click(screen.getByLabelText('Can edit: alice'));
    expect(screen.getByLabelText('Can edit: alice')).toBeChecked();

    fireEvent.click(screen.getByRole('switch', { name: /visible on table display/i }));

    fireEvent.click(screen.getByRole('button', { name: /save visibility/i }));
    await waitFor(() => expect(visibilityApi.set).toHaveBeenCalledTimes(1));
    expect(visibilityApi.set).toHaveBeenCalledWith(
      'campaign-1',
      expect.objectContaining({
        targetType: 'entity',
        targetId: 'entity-1',
        visibilityMode: 'custom',
        visibleOnDisplay: true,
        rules: [
          { userId: 'user-1', canView: true, canEdit: true },
          { userId: 'user-2', canView: false, canEdit: false },
        ],
      }),
    );
    await waitFor(() => expect(props.onSaved).toHaveBeenCalled());

    // Unchecking view drops the edit grant.
    fireEvent.click(aliceView);
    fireEvent.click(screen.getByRole('button', { name: /save visibility/i }));
    await waitFor(() => expect(visibilityApi.set).toHaveBeenCalledTimes(2));
    expect(
      (vi.mocked(visibilityApi.set).mock.calls[1]![1] as { rules: unknown[] }).rules,
    ).toEqual([
      { userId: 'user-1', canView: false, canEdit: false },
      { userId: 'user-2', canView: false, canEdit: false },
    ]);
  });

  it('sends no rules for coarse modes and surfaces load failures', async () => {
    vi.mocked(visibilityApi.get).mockResolvedValueOnce({
      visibility: {
        targetType: 'entity',
        targetId: 'entity-1',
        visibilityMode: 'all_players',
        visibleOnDisplay: true,
        rules: [{ userId: 'user-1', canView: true, canEdit: true }],
      },
    });

    render(<VisibilityModal {...visibilityProps()} />);
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: /all players/i })).toBeChecked(),
    );
    expect(
      screen.getByRole('switch', { name: /visible on table display/i }),
    ).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByLabelText(/can view: alice/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /save visibility/i }));
    await waitFor(() => expect(visibilityApi.set).toHaveBeenCalled());
    expect(
      (vi.mocked(visibilityApi.set).mock.calls[0]![1] as { rules: unknown[] }).rules,
    ).toEqual([]);

    cleanup();
    vi.mocked(visibilityApi.get).mockRejectedValueOnce(
      new ApiError(404, 'Visibility target not found'),
    );
    render(<VisibilityModal {...visibilityProps()} />);
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(/not found/i);
  });
});

/* --------------------------------------------------------------------------
 * TurnTrackerPanel
 * ------------------------------------------------------------------------ */

describe('TurnTrackerPanel', () => {
  it('orders by initiative and drives the active turn forward', () => {
    const onChange = vi.fn();
    const tracker = makeTracker();
    render(
      <TurnTrackerPanel
        tracker={tracker}
        entities={[makeEntity()]}
        isGm
        onChange={onChange}
      />,
    );

    const rows = screen.getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Kaelen Vos');
    expect(rows[1]).toHaveTextContent('Goblin Skirmisher');
    expect(rows[1]).toHaveTextContent('NOW');

    // Round the corner: the lowest initiative hands over to the highest.
    fireEvent.click(screen.getByRole('button', { name: /next turn/i }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        round: 2,
        entries: expect.arrayContaining([
          expect.objectContaining({ id: 'entry-high', active: true }),
          expect.objectContaining({ id: 'entry-low', active: false }),
        ]),
      }),
    );

    fireEvent.change(screen.getByLabelText('Round number'), {
      target: { value: '5' },
    });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ round: 5 }));

    fireEvent.click(screen.getByRole('button', { name: /previous turn/i }));
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        entries: expect.arrayContaining([
          expect.objectContaining({ id: 'entry-high', active: true }),
        ]),
      }),
    );
  });

  it('adds entries from the roster and hides GM-only controls from players', () => {
    const onChange = vi.fn();
    const tracker = makeTracker({ entries: [] });
    render(
      <TurnTrackerPanel
        tracker={tracker}
        entities={[makeEntity({ id: 'entity-1', name: 'Kaelen Vos' })]}
        isGm
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /add entry/i }));
    fireEvent.change(screen.getByLabelText('Entry entity'), {
      target: { value: 'entity-1' },
    });
    fireEvent.change(screen.getByLabelText('Entry initiative'), {
      target: { value: '14' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^add$/i }));

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        entries: [
          expect.objectContaining({
            label: 'Kaelen Vos',
            initiative: 14,
            entityId: 'entity-1',
            active: true,
          }),
        ],
      }),
    );

    cleanup();

    const playerChange = vi.fn();
    render(
      <TurnTrackerPanel
        tracker={makeTracker({
          entries: [
            ...makeTracker().entries,
            {
              id: 'entry-hidden',
              label: 'Secret Ambush',
              initiative: 30,
              entityId: null,
              tokenId: null,
              visibleToPlayers: false,
              active: false,
            },
          ],
        })}
        entities={[]}
        isGm={false}
        onChange={playerChange}
      />,
    );

    expect(screen.getByText('Kaelen Vos')).toBeInTheDocument();
    expect(screen.queryByText('Secret Ambush')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Round number')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /next turn/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /toggle player visibility/i }),
    ).not.toBeInTheDocument();
  });
});

/* --------------------------------------------------------------------------
 * CampaignSettingsModal
 * ------------------------------------------------------------------------ */

describe('CampaignSettingsModal', () => {
  it('exposes invite, display URL and export controls to the GM only', async () => {
    render(
      <CampaignSettingsModal
        campaign={makeCampaign()}
        isGm
        onClose={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    expect(screen.getByText('ASHEN42')).toBeInTheDocument();
    expect(
      (screen.getByRole('textbox', { name: /table display url/i }) as HTMLInputElement)
        .value,
    ).toMatch(/\/display\/campaign-1\?token=display-token-42$/);

    fireEvent.click(screen.getByRole('button', { name: /copy invite code/i }));
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('ASHEN42'),
    );

    fireEvent.click(screen.getByRole('button', { name: /rotate display token/i }));
    await waitFor(() =>
      expect(campaignsApi.rotateDisplayToken).toHaveBeenCalledWith('campaign-1'),
    );

    expect(screen.getByRole('link', { name: /export campaign/i })).toHaveAttribute(
      'href',
      '/api/campaigns/campaign-1/export',
    );
  });

  it('saves campaign edits and hides secrets from players', async () => {
    const onUpdated = vi.fn();
    render(
      <CampaignSettingsModal
        campaign={makeCampaign({ inviteCode: undefined, displayToken: undefined })}
        isGm={false}
        onClose={vi.fn()}
        onUpdated={onUpdated}
      />,
    );

    expect(screen.queryByText('ASHEN42')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /rotate display token/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: /export campaign/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText('Campaign name')).toBeDisabled();
    expect(screen.getByLabelText('Allow player drawing')).toBeDisabled();

    cleanup();

    const gmCampaign = makeCampaign();
    render(
      <CampaignSettingsModal
        campaign={gmCampaign}
        isGm
        onClose={vi.fn()}
        onUpdated={onUpdated}
      />,
    );
    expect(screen.getByRole('button', { name: /save changes/i })).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Allow player map browse'));
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() =>
      expect(campaignsApi.update).toHaveBeenCalledWith(
        'campaign-1',
        expect.objectContaining({
          name: 'The Ashen Frontier',
          settings: { allowPlayerMapBrowse: true, allowPlayerDrawing: false },
        }),
      ),
    );
    await waitFor(() => expect(onUpdated).toHaveBeenCalled());
  });
});
