/**
 * Task 19 icon-pack integration tests: the generic resource extractor, the
 * 40px framed roster icons with category strips + mini-bars, the preserved
 * drag payload contract, the EntitySheetModal built-in icon picker (canvas
 * fallback + PNG upload paths) and the TokenLayer `meta.icon` rendering.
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
import type { ReactNode } from 'react';
import type {
  AssetDTO,
  EntityDTO,
  GridConfig,
  TokenDTO,
} from '@rpg-manager/shared';
import { assetsApi, entitiesApi } from '../../../api/client';
import {
  TOKEN_ICONS,
  renderTokenIconPngBlob,
  tokenIconDataUrl,
} from '../../../assets/tokenIcons';
import {
  EntityListPanel,
  extractEntityResource,
} from '../EntityListPanel';
import { EntitySheetModal, unmappedDataKeys } from '../EntitySheetModal';
import { TokenLayer } from '../../map/TokenLayer';

/* --------------------------------------------------------------------------
 * react-konva mock: prop-recording <div data-testid="konva-*"> primitives
 * (same registry shape as map-konva.test.tsx — only mocked primitives!)
 * ------------------------------------------------------------------------ */

type MockProps = Record<string, unknown> & { children?: ReactNode };

interface KonvaMockApi {
  props(tag: string): MockProps[];
  last(tag: string): MockProps | undefined;
  reset(): void;
}

declare global {
  // eslint-disable-next-line no-var
  var __konvaMock: KonvaMockApi;
}

vi.mock('react-konva', async () => {
  const React = await import('react');
  const registry = new Map<string, MockProps[]>();

  const api: KonvaMockApi = {
    props(tag: string) {
      return registry.get(tag) ?? [];
    },
    last(tag: string) {
      return (registry.get(tag) ?? []).at(-1);
    },
    reset() {
      registry.clear();
    },
  };
  globalThis.__konvaMock = api;

  function konvaMock(tag: string) {
    function MockComponent(props: MockProps) {
      registry.set(tag, [...(registry.get(tag) ?? []), props]);
      const { children, ...rest } = props;
      const domProps: Record<string, string> = {};
      for (const [key, value] of Object.entries(rest)) {
        if (
          typeof value === 'string' ||
          typeof value === 'number' ||
          typeof value === 'boolean'
        ) {
          domProps[`data-${key.toLowerCase()}`] = String(value);
        }
      }
      const text = typeof rest.text === 'string' ? rest.text : null;
      return React.createElement(
        'div',
        { 'data-testid': `konva-${tag}`, ...domProps },
        text ?? children,
      );
    }
    MockComponent.displayName = `Konva${tag}Mock`;
    return MockComponent;
  }

  return {
    Stage: konvaMock('Stage'),
    Layer: konvaMock('Layer'),
    Shape: konvaMock('Shape'),
    Rect: konvaMock('Rect'),
    Image: konvaMock('Image'),
    Group: konvaMock('Group'),
    Circle: konvaMock('Circle'),
    Line: konvaMock('Line'),
    Arrow: konvaMock('Arrow'),
    Text: konvaMock('Text'),
    Label: konvaMock('Label'),
    Tag: konvaMock('Tag'),
  };
});

/* --------------------------------------------------------------------------
 * Module mocks: asset upload + entity saves and the canvas rasterizer
 * ------------------------------------------------------------------------ */

vi.mock('../../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/client')>();
  return {
    ...actual,
    assetsApi: { ...actual.assetsApi, upload: vi.fn() },
    entitiesApi: { ...actual.entitiesApi, update: vi.fn(), create: vi.fn() },
  };
});

vi.mock('../../../assets/tokenIcons', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../assets/tokenIcons')>();
  return {
    ...actual,
    renderTokenIconPngBlob: vi.fn(),
  };
});

const renderPng = vi.mocked(renderTokenIconPngBlob);

/* --------------------------------------------------------------------------
 * DTO fixtures
 * ------------------------------------------------------------------------ */

const ISO = '2026-01-01T00:00:00.000Z';

function makeAsset(id: string): AssetDTO {
  return {
    id,
    campaignId: 'campaign-1',
    uploaderUserId: 'user-gm',
    originalName: `${id}.png`,
    mimeType: 'image/png',
    sizeBytes: 12,
    storageRelPath: `campaign-1/${id}.png`,
    createdAt: ISO,
  };
}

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

function makeGrid(overrides: Partial<GridConfig> = {}): GridConfig {
  return {
    type: 'square',
    cellSize: 50,
    offsetX: 0,
    offsetY: 0,
    color: '#334052',
    opacity: 0.5,
    snap: true,
    showCoordinates: false,
    ...overrides,
  };
}

function makeToken(overrides: Partial<TokenDTO> = {}): TokenDTO {
  return {
    id: 'token-1',
    campaignId: 'campaign-1',
    sceneId: 'scene-1',
    entityId: null,
    ownerUserId: 'user-1',
    name: 'Kaelen Vos',
    imageAssetId: null,
    x: 0,
    y: 0,
    sizeCells: 1,
    rotation: 0,
    color: '#38bdf8',
    showLabel: true,
    locked: false,
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
    meta: {},
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function konva(): KonvaMockApi {
  return globalThis.__konvaMock;
}

beforeEach(() => {
  konva().reset();
  // Default: no canvas rasterization available (jsdom path) and uploads fail
  // closed unless a test opts in.
  renderPng.mockResolvedValue(null);
  vi.mocked(assetsApi.upload).mockResolvedValue({ asset: makeAsset('asset-x') });
  vi.mocked(entitiesApi.update).mockResolvedValue({ entity: makeEntity() });
});

afterEach(() => {
  cleanup();
  konva().reset();
  vi.unstubAllGlobals();
});

/* --------------------------------------------------------------------------
 * extractEntityResource (pure helper)
 * ------------------------------------------------------------------------ */

describe('extractEntityResource', () => {
  it('prefers hp and maps well-known aliases to a short label', () => {
    expect(
      extractEntityResource({
        mana: { current: 2, max: 8 },
        hp: { current: 3, max: 10 },
      }),
    ).toEqual({ label: 'HP', current: 3, max: 10, ratio: 0.3 });

    expect(extractEntityResource({ hit_points: { current: 5, max: 5 } })).toEqual({
      label: 'HP',
      current: 5,
      max: 5,
      ratio: 1,
    });
    expect(extractEntityResource({ vitality: { current: 1, max: 4 } })).toMatchObject({
      label: 'VIT',
    });
    expect(extractEntityResource({ shield: { current: 15, max: 10 } })).toMatchObject({
      label: 'SHD',
      ratio: 1, // ratio clamps at 1 for current > max
    });
  });

  it('honours the documented preference order hp > health > stamina', () => {
    const summary = extractEntityResource({
      stamina: { current: 1, max: 3 },
      health: { current: 7, max: 12 },
    });
    expect(summary).toMatchObject({ label: 'HP', current: 7, max: 12 });
  });

  it('falls back to the first finite { current, max } object with max > 0', () => {
    expect(
      extractEntityResource({
        name: 'Rusty knife',
        broken: { current: 1, max: 0 },
        nan: { current: Number.NaN, max: 4 },
        charges: { current: 2, max: 8 },
      }),
    ).toEqual({ label: 'CHARGES', current: 2, max: 8, ratio: 0.25 });
  });

  it('returns null for empty data, scalars, arrays and internal keys', () => {
    expect(extractEntityResource({})).toBeNull();
    expect(extractEntityResource({ _icon: 'chest' })).toBeNull();
    expect(extractEntityResource({ hp: 7 })).toBeNull();
    expect(extractEntityResource({ hp: [4, 12] })).toBeNull();
    expect(extractEntityResource({ hp: { current: 'a', max: 4 } })).toBeNull();
    expect(extractEntityResource(null as unknown as Record<string, unknown>)).toBeNull();
  });
});

/* --------------------------------------------------------------------------
 * EntityListPanel icons, strips, mini-bars and drag payload
 * ------------------------------------------------------------------------ */

describe('EntityListPanel tactical icons', () => {
  const entities = [
    makeEntity({
      id: 'e-npc',
      name: 'Goblin Skirmisher',
      category: 'npc',
      data: { hp: { current: 4, max: 12 } },
    }),
    makeEntity({
      id: 'e-char',
      name: 'Raven Guard',
      category: 'character',
      ownerUserId: 'user-gm',
      portraitAssetId: 'asset-9',
    }),
    makeEntity({
      id: 'e-item',
      name: 'Relic',
      category: 'item',
      data: { _icon: 'campfire', charges: { current: 2, max: 8 } },
    }),
  ];

  function renderPanel(overrides: Partial<Parameters<typeof EntityListPanel>[0]> = {}) {
    const props = {
      entities,
      templates: [],
      isGm: true,
      currentUserId: 'user-gm',
      onSelectEntity: vi.fn(),
      onCreateEntity: vi.fn(),
      onOpenTemplates: vi.fn(),
      onSpawnToken: vi.fn(),
      onOpenVisibility: vi.fn(),
      ...overrides,
    };
    render(<EntityListPanel {...props} />);
    return props;
  }

  function rowFor(name: string): HTMLElement {
    return screen.getByText(name).closest('li') as HTMLElement;
  }

  it('renders 40x40 framed portraits with draggable images and category strips', () => {
    renderPanel();

    for (const entity of entities) {
      const row = rowFor(entity.name);
      expect(row.className).toContain('border-l-2');
      const img = row.querySelector('img') as HTMLImageElement;
      expect(img).toBeInTheDocument();
      expect(img).toHaveAttribute('draggable', 'false');
      expect(img.parentElement).toHaveClass('h-10', 'w-10');
    }

    expect(rowFor('Raven Guard').querySelector('img')).toHaveAttribute(
      'src',
      '/api/assets/asset-9',
    );
  });

  it('falls back to the category default icon plus preserved initials', () => {
    renderPanel();
    const row = rowFor('Goblin Skirmisher');
    // npc default emblem is the skull preset, encoded as an inline SVG data URL.
    expect(row.querySelector('img')).toHaveAttribute(
      'src',
      tokenIconDataUrl('skull'),
    );
    // The 'GS' initials badge stays in the DOM.
    expect(within(row).getByText('GS')).toBeInTheDocument();
  });

  it('renders an explicit data._icon preset and hides the initials badge', () => {
    renderPanel();
    const row = rowFor('Relic');
    expect(row.querySelector('img')).toHaveAttribute(
      'src',
      tokenIconDataUrl('campfire'),
    );
    expect(within(row).queryByText('RE')).not.toBeInTheDocument();
  });

  it('shows an inline resource mini-bar only when data carries { current, max }', () => {
    renderPanel();

    const goblinBar = within(rowFor('Goblin Skirmisher')).getByRole('progressbar', {
      name: 'HP value',
    });
    expect(goblinBar).toHaveAttribute('aria-valuenow', '33');
    expect(rowFor('Goblin Skirmisher').textContent).toContain('4/12');

    const relicBar = within(rowFor('Relic')).getByRole('progressbar', {
      name: 'CHARGES value',
    });
    expect(relicBar).toHaveAttribute('aria-valuenow', '25');

    expect(within(rowFor('Raven Guard')).queryByRole('progressbar')).toBeNull();
  });

  it('keeps the 4-key drag payload without _icon and adds icon when set', () => {
    renderPanel();

    function dragPayload(row: HTMLElement): Record<string, unknown> {
      const setData = vi.fn();
      const dataTransfer = { setData, effectAllowed: 'none' } as unknown as DataTransfer;
      const event = new Event('dragstart', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      row.dispatchEvent(event);
      expect(setData).toHaveBeenCalledWith(
        'application/x-rpg-entity',
        expect.any(String),
      );
      return JSON.parse(setData.mock.calls[0]![1] as string) as Record<string, unknown>;
    }

    // No data._icon -> exactly the four base keys, in the original order.
    expect(dragPayload(rowFor('Raven Guard'))).toEqual({
      entityId: 'e-char',
      name: 'Raven Guard',
      portraitAssetId: 'asset-9',
      ownerUserId: 'user-gm',
    });
    expect(
      Object.keys(dragPayload(rowFor('Goblin Skirmisher'))),
    ).toEqual(['entityId', 'name', 'portraitAssetId', 'ownerUserId']);

    // With data._icon the preset id rides along next to the base keys.
    const relicPayload = dragPayload(rowFor('Relic'));
    expect(relicPayload).toEqual({
      entityId: 'e-item',
      name: 'Relic',
      portraitAssetId: null,
      ownerUserId: null,
      icon: 'campfire',
    });
  });

  it('keeps explicit Open Sheet / Place Token / Visibility labels wired', () => {
    const props = renderPanel();

    fireEvent.click(screen.getByRole('button', { name: 'Open Relic sheet' }));
    expect(props.onSelectEntity).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'e-item' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Place Relic token' }));
    expect(props.onSpawnToken).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'e-item' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Visibility for Relic' }));
    expect(props.onOpenVisibility).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'e-item' }),
    );
  });
});

/* --------------------------------------------------------------------------
 * EntitySheetModal built-in icon picker
 * ------------------------------------------------------------------------ */

function sheetProps(
  overrides: Partial<Parameters<typeof EntitySheetModal>[0]> = {},
): Parameters<typeof EntitySheetModal>[0] {
  return {
    campaignId: 'campaign-1',
    entity: makeEntity(),
    templates: [],
    members: [],
    isGm: true,
    currentUserId: 'user-gm',
    onClose: vi.fn(),
    onSaved: vi.fn(),
    ...overrides,
  };
}

describe('EntitySheetModal built-in icons', () => {
  it('preserves the KV initials fallback and toggles the picker grid', () => {
    render(<EntitySheetModal {...sheetProps()} />);

    // No portrait asset, no _icon -> initials fallback stays in the DOM.
    expect(screen.getByText('KV')).toBeInTheDocument();

    const toggle = screen.getByRole('button', { name: 'Built-in Icon' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(
      screen.getAllByRole('button', { name: /^Use .* icon$/ }),
    ).toHaveLength(TOKEN_ICONS.length);
  });

  it('hides the picker from players', () => {
    render(
      <EntitySheetModal
        {...sheetProps({
          entity: makeEntity({ ownerUserId: null }),
          isGm: false,
        })}
      />,
    );
    expect(
      screen.queryByRole('button', { name: 'Built-in Icon' }),
    ).not.toBeInTheDocument();
  });

  it('jsdom fallback: keeps data._icon, clears the portrait and never errors', async () => {
    renderPng.mockResolvedValue(null);
    const props = sheetProps();
    render(<EntitySheetModal {...props} />);

    fireEvent.click(screen.getByRole('button', { name: 'Built-in Icon' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use Skull icon' }));

    // The SVG data URL preview takes over; no upload happens without a canvas.
    const preview = await screen.findByAltText('Kaelen Vos icon');
    expect(preview).toHaveAttribute('src', tokenIconDataUrl('skull'));
    expect(assetsApi.upload).not.toHaveBeenCalled();
    expect(renderPng).toHaveBeenCalledWith('skull', '#12161d', '#e5e7eb');

    // Saving persists _icon with a cleared portrait and no error banner.
    fireEvent.click(screen.getByRole('button', { name: /save sheet/i }));
    await waitFor(() => expect(entitiesApi.update).toHaveBeenCalled());
    const payload = vi.mocked(entitiesApi.update).mock.calls[0]![2];
    expect(payload.data?._icon).toBe('skull');
    expect(payload.portraitAssetId).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();

    // Remove portrait clears the icon selection as well.
    fireEvent.click(screen.getByRole('button', { name: 'Remove portrait' }));
    expect(screen.getByText('KV')).toBeInTheDocument();
    expect(screen.queryByAltText('Kaelen Vos icon')).toBeNull();
  });

  it('PNG path: uploads the rasterized preset as the new portrait', async () => {
    renderPng.mockResolvedValue(new Blob(['png-bytes'], { type: 'image/png' }));
    vi.mocked(assetsApi.upload).mockResolvedValue({ asset: makeAsset('asset-icon') });

    render(<EntitySheetModal {...sheetProps()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Built-in Icon' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use Dragon icon' }));

    await waitFor(() =>
      expect(assetsApi.upload).toHaveBeenCalledWith(
        'campaign-1',
        expect.any(File),
      ),
    );
    const file = vi.mocked(assetsApi.upload).mock.calls[0]![1];
    expect(file.name).toBe('dragon.png');
    expect(file.type).toBe('image/png');
    expect(renderPng).toHaveBeenCalledWith('dragon', '#12161d', '#f87171');

    const portrait = await screen.findByAltText('Kaelen Vos portrait');
    expect(portrait).toHaveAttribute('src', '/api/assets/asset-icon');
    expect(screen.queryByText('KV')).not.toBeInTheDocument();
  });

  it('PNG path with a failing upload degrades to the SVG icon preview', async () => {
    renderPng.mockResolvedValue(new Blob(['png-bytes'], { type: 'image/png' }));
    vi.mocked(assetsApi.upload).mockRejectedValue(new Error('disk full'));

    render(<EntitySheetModal {...sheetProps()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Built-in Icon' }));
    fireEvent.click(screen.getByRole('button', { name: 'Use Ranger icon' }));

    const preview = await screen.findByAltText('Kaelen Vos icon');
    expect(preview).toHaveAttribute('src', tokenIconDataUrl('ranger'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('Remove portrait clears both the asset and data._icon', () => {
    render(
      <EntitySheetModal
        {...sheetProps({
          entity: makeEntity({
            portraitAssetId: 'asset-1',
            data: { _icon: 'warrior' },
          }),
        })}
      />,
    );

    expect(screen.getByAltText('Kaelen Vos portrait')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove portrait' }));
    expect(screen.getByText('KV')).toBeInTheDocument();
    expect(screen.queryByAltText(/portrait|icon/i)).toBeNull();
  });

  it('filters the internal _icon key out of unmappedDataKeys', () => {
    expect(
      unmappedDataKeys(
        { _icon: 'rogue', insight: 4 },
        [{ id: 's', title: 'S', fields: [{ key: 'insight', label: 'Insight', type: 'number' }] }],
      ),
    ).toEqual([]);
    expect(
      unmappedDataKeys({ _icon: 'rogue', lore: 2 }, []),
    ).toEqual(['lore']);
  });
});

/* --------------------------------------------------------------------------
 * TokenLayer meta.icon rendering (mocked react-konva primitives)
 * ------------------------------------------------------------------------ */

describe('TokenLayer icon presets', () => {
  const grid = makeGrid({ type: 'square', cellSize: 50 });

  function renderTokens(tokens: TokenDTO[]) {
    render(
      <TokenLayer
        tokens={tokens}
        grid={grid}
        isGm
        currentUserId="user-1"
        tool="select"
        onMoveToken={vi.fn()}
      />,
    );
  }

  it('wraps the coloured disc in a bezel and keeps initials until the icon decodes', () => {
    renderTokens([makeToken({ id: 't-icon', meta: { icon: 'skull' } })]);

    const circles = konva().props('Circle');
    // Base disc first, exactly as before.
    expect(circles[0]).toMatchObject({ radius: 25, fill: '#38bdf8' });
    // Inner tactical bezel for known presets.
    expect(circles[1]).toMatchObject({
      radius: 22,
      stroke: '#f8fafc',
      strokeWidth: 1,
      opacity: 0.28,
      listening: false,
    });

    // jsdom never decodes the data URL, so the initials stand in.
    expect(screen.getByText('KV')).toBeInTheDocument();
    expect(konva().props('Image')).toHaveLength(0);
  });

  it('renders the decoded icon image centred at 72% of the token size', async () => {
    class DecodingImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private loaded = '';
      get src(): string {
        return this.loaded;
      }
      set src(value: string) {
        this.loaded = value;
        // Fire synchronously on assignment so the hook settles within act().
        this.onload?.();
      }
    }
    vi.stubGlobal('Image', DecodingImage as unknown as typeof Image);

    renderTokens([makeToken({ id: 't-img', meta: { icon: 'dragon' } })]);

    const images = konva().props('Image');
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({
      width: 36,
      height: 36,
      offsetX: 18,
      offsetY: 18,
      listening: false,
    });
    expect(images[0]?.image).toBeInstanceOf(DecodingImage);

    // Once the icon is up the initials text disappears.
    expect(screen.queryByText('KV')).not.toBeInTheDocument();
  });

  it('keeps the legacy circle + initials render for unknown or missing meta.icon', () => {
    renderTokens([
      makeToken({ id: 't-bogus', meta: { icon: 'not-a-preset' } }),
      makeToken({ id: 't-plain', meta: {} }),
    ]);

    // No bezel circles, no images: base + transparent hit disc per token only.
    const circles = konva().props('Circle');
    expect(circles).toHaveLength(4);
    expect(circles[0]).toMatchObject({ radius: 25, fill: '#38bdf8' });
    expect(circles[1]).toMatchObject({ fill: 'transparent', listening: true });
    expect(konva().props('Image')).toHaveLength(0);
    expect(screen.getAllByText('KV')).toHaveLength(2);
  });
});
