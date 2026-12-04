import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EntityCategory, EntityDTO } from '@rpg-manager/shared';
import {
  CATEGORY_DEFAULT_ICON,
  TOKEN_ICONS,
  defaultIconForCategory,
  getTokenIcon,
  isTokenIconId,
  renderTokenIconPngBlob,
  resolveEntityIconId,
  tokenIconDataUrl,
  tokenIconSvg,
  type TokenIconId,
} from '../tokenIcons';

const EXPECTED_IDS: TokenIconId[] = [
  'warrior',
  'spellblade',
  'ranger',
  'alchemist',
  'shield',
  'rogue',
  'knight',
  'skull',
  'spectral',
  'dragon',
  'beast',
  'chest',
  'portal',
  'campfire',
  'castle',
  'tower',
];

const CATEGORIES: EntityCategory[] = [
  'character',
  'npc',
  'item',
  'location',
  'faction',
  'custom',
];

function entityWith(
  category: EntityCategory,
  data: Record<string, unknown> = {},
): Pick<EntityDTO, 'category' | 'data'> {
  return { category, data };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('TOKEN_ICONS presets', () => {
  it('defines exactly the 16 expected presets', () => {
    expect(TOKEN_ICONS).toHaveLength(16);
    expect(TOKEN_ICONS.map((preset) => preset.id).sort()).toEqual(
      [...EXPECTED_IDS].sort(),
    );
  });

  it('provides unique, well-formed metadata for every preset', () => {
    for (const preset of TOKEN_ICONS) {
      expect(preset.label.trim().length).toBeGreaterThan(0);
      expect(CATEGORIES).toContain(preset.categoryHint);
      expect(preset.defaultAccent).toMatch(/^#[0-9a-f]{6}$/i);
    }
    expect(new Set(TOKEN_ICONS.map((preset) => preset.id)).size).toBe(16);
    expect(new Set(TOKEN_ICONS.map((preset) => preset.label)).size).toBe(16);
  });

  it.each(TOKEN_ICONS.map((preset) => [preset.id, preset] as const))(
    'renders a geometric, currentColor emblem for %s',
    (_id, preset) => {
      const inner = preset.svgInner;
      expect(inner.length).toBeGreaterThan(0);
      expect(inner).toMatch(/<(path|circle|polygon|rect|line)[\s/>]/);
      expect(inner).toContain('currentColor');
      expect(inner).not.toMatch(/<script/i);
      expect(inner).not.toMatch(/\son[a-z]+\s*=/i);
      expect(inner).not.toMatch(/javascript:/i);
      expect(inner).not.toMatch(/https?:\/\//i);
      expect(inner).not.toMatch(/<foreignObject/i);
      expect(inner).not.toMatch(/<image\b/i);
      expect(inner).not.toMatch(/\bhref\s*=/i);
    },
  );

  it('produces a distinct SVG token for every preset', () => {
    const rendered = TOKEN_ICONS.map((preset) => tokenIconSvg(preset.id));
    expect(new Set(rendered).size).toBe(16);
  });
});

describe('tokenIconSvg', () => {
  it('wraps the emblem in a 64x64 SVG with a dark circular backdrop and bezel', () => {
    const preset = getTokenIcon('warrior')!;
    const svg = tokenIconSvg('warrior');

    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">')).toBe(
      true,
    );
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain('<circle cx="32" cy="32" r="31" fill="#12161d"/>');
    expect(svg).toContain(
      `<circle cx="32" cy="32" r="30" fill="none" stroke="${preset.defaultAccent}" stroke-width="1.5" opacity="0.35"/>`,
    );
    expect(svg).toContain(`<g color="${preset.defaultAccent}" fill="currentColor">`);
    expect(svg).toContain(preset.svgInner);
  });

  it('honours custom accent and background colours', () => {
    const svg = tokenIconSvg('dragon', '#123456', '#0a0b0c');
    expect(svg).toContain('fill="#0a0b0c"');
    expect(svg).toContain('stroke="#123456"');
    expect(svg).toContain('<g color="#123456"');
    expect(svg).not.toContain('#f87171');
    expect(svg).not.toContain('#12161d');
  });

  it('falls back to the portal emblem for unknown ids without throwing', () => {
    expect(tokenIconSvg('not-a-real-icon')).toBe(tokenIconSvg('portal'));
    expect(tokenIconSvg('')).toBe(tokenIconSvg('portal'));
    expect(tokenIconSvg('not-a-real-icon', '#abcdef')).toBe(
      tokenIconSvg('portal', '#abcdef'),
    );
  });

  it('never emits scripts, handlers, or external asset URLs in the full token', () => {
    for (const preset of TOKEN_ICONS) {
      const svg = tokenIconSvg(preset.id);
      const withoutNamespace = svg.replace('xmlns="http://www.w3.org/2000/svg"', '');
      expect(svg).not.toMatch(/<script/i);
      expect(svg).not.toMatch(/\son[a-z]+\s*=/i);
      expect(svg).not.toMatch(/javascript:/i);
      expect(withoutNamespace).not.toMatch(/https?:\/\//i);
      expect(svg).not.toMatch(/<foreignObject/i);
    }
  });

  it('escapes hostile accent values instead of injecting markup', () => {
    const svg = tokenIconSvg('warrior', '"/><script>alert(1)</script><g color="');
    expect(svg).not.toMatch(/<script/i);
    expect(svg).not.toContain('" on');
    expect(svg).toContain('&quot;');
  });
});

describe('lookup helpers', () => {
  it('isTokenIconId narrows only known ids', () => {
    for (const id of EXPECTED_IDS) {
      expect(isTokenIconId(id)).toBe(true);
    }
    expect(isTokenIconId('wizard')).toBe(false);
    expect(isTokenIconId(null)).toBe(false);
    expect(isTokenIconId(undefined)).toBe(false);
    expect(isTokenIconId(42)).toBe(false);
    expect(isTokenIconId({ id: 'warrior' })).toBe(false);
  });

  it('getTokenIcon returns a preset or null', () => {
    expect(getTokenIcon('skull')?.id).toBe('skull');
    expect(getTokenIcon('SKULL')).toBeNull();
    expect(getTokenIcon('wizard')).toBeNull();
    expect(getTokenIcon(null)).toBeNull();
    expect(getTokenIcon(undefined)).toBeNull();
  });

  it('maps every category to a valid default icon', () => {
    expect(CATEGORY_DEFAULT_ICON).toEqual({
      character: 'warrior',
      npc: 'skull',
      item: 'chest',
      location: 'castle',
      faction: 'shield',
      custom: 'portal',
    });
    for (const category of CATEGORIES) {
      expect(isTokenIconId(CATEGORY_DEFAULT_ICON[category])).toBe(true);
      expect(defaultIconForCategory(category)).toBe(CATEGORY_DEFAULT_ICON[category]);
    }
    expect(defaultIconForCategory('mystery' as EntityCategory)).toBe('portal');
  });
});

describe('resolveEntityIconId', () => {
  it('prefers a valid explicit data._icon', () => {
    expect(resolveEntityIconId(entityWith('npc', { _icon: 'dragon' }))).toBe('dragon');
    expect(resolveEntityIconId(entityWith('item', { _icon: 'campfire' }))).toBe('campfire');
  });

  it('falls back to the category default for missing or invalid icons', () => {
    expect(resolveEntityIconId(entityWith('character'))).toBe('warrior');
    expect(resolveEntityIconId(entityWith('npc', { _icon: 'wizard' }))).toBe('skull');
    expect(resolveEntityIconId(entityWith('item', { _icon: 7 }))).toBe('chest');
    expect(resolveEntityIconId(entityWith('location', { _icon: null }))).toBe('castle');
    expect(resolveEntityIconId(entityWith('faction', { _icon: '' }))).toBe('shield');
    expect(resolveEntityIconId(entityWith('custom'))).toBe('portal');
  });
});

describe('tokenIconDataUrl', () => {
  it('returns a UTF-8 SVG data URL with encoded markup', () => {
    const url = tokenIconDataUrl('ranger', '#00ff99');
    const prefix = 'data:image/svg+xml;utf8,';
    expect(url.startsWith(prefix)).toBe(true);

    const encoded = url.slice(prefix.length);
    expect(encoded).not.toContain('<');
    expect(encoded).not.toContain('>');
    expect(encoded).not.toContain('"');
    expect(encoded).not.toContain('#');
    expect(encoded).toContain('%3Csvg');
    expect(decodeURIComponent(encoded)).toBe(tokenIconSvg('ranger', '#00ff99'));
  });

  it('encodes the portal fallback for unknown ids', () => {
    expect(tokenIconDataUrl('unknown-id')).toBe(tokenIconDataUrl('portal'));
  });
});

describe('renderTokenIconPngBlob', () => {
  it('returns null gracefully when a 2D canvas context is unavailable', async () => {
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(null);

    await expect(renderTokenIconPngBlob('warrior')).resolves.toBeNull();
    expect(getContext).toHaveBeenCalledWith('2d');
  });

  it('returns null gracefully when there is no document', async () => {
    vi.stubGlobal('document', undefined);
    await expect(renderTokenIconPngBlob('portal')).resolves.toBeNull();
  });
});
