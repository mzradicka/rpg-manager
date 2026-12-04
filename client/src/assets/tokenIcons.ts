import type { EntityCategory, EntityDTO } from '@rpg-manager/shared';

/**
 * Tactical SVG token / entity icon pack.
 *
 * Every preset is a pure-geometric emblem drawn on a `64x64` viewBox with
 * `currentColor`, so it can be tinted by its container. The generated token
 * wraps the emblem in a dark circular backdrop with a subtle bezel ring.
 */

export type TokenIconId =
  | 'warrior'
  | 'spellblade'
  | 'ranger'
  | 'alchemist'
  | 'shield'
  | 'rogue'
  | 'knight'
  | 'skull'
  | 'spectral'
  | 'dragon'
  | 'beast'
  | 'chest'
  | 'portal'
  | 'campfire'
  | 'castle'
  | 'tower';

export interface TokenIconPreset {
  id: TokenIconId;
  label: string;
  categoryHint: EntityCategory;
  defaultAccent: string;
  /** Pure geometric SVG primitives on a 64x64 viewBox using `currentColor`. */
  svgInner: string;
}

export const CATEGORY_DEFAULT_ICON: Readonly<Record<EntityCategory, TokenIconId>> = {
  character: 'warrior',
  npc: 'skull',
  item: 'chest',
  location: 'castle',
  faction: 'shield',
  custom: 'portal',
};

export const TOKEN_ICONS: readonly TokenIconPreset[] = [
  {
    id: 'warrior',
    label: 'Warrior',
    categoryHint: 'character',
    defaultAccent: '#f59e0b',
    svgInner:
      '<path d="M32 6 40 18 37 40H27L24 18Z" fill="currentColor"/>' +
      '<rect x="18" y="38" width="28" height="5" rx="2" fill="currentColor"/>' +
      '<rect x="29.5" y="43" width="5" height="11" rx="1.5" fill="currentColor"/>' +
      '<circle cx="32" cy="56" r="3.5" fill="currentColor"/>',
  },
  {
    id: 'spellblade',
    label: 'Spellblade',
    categoryHint: 'character',
    defaultAccent: '#a78bfa',
    svgInner:
      '<path d="M14 50 46 12l6 6L22 58Z" fill="currentColor" opacity="0.9"/>' +
      '<path d="M10 38 26 54" stroke="currentColor" stroke-width="6" stroke-linecap="round"/>' +
      '<path d="M17 60 7 50" stroke="currentColor" stroke-width="4" stroke-linecap="round"/>' +
      '<path d="M49 42l3 7 7 3-7 3-3 7-3-7-7-3 7-3Z" fill="currentColor"/>' +
      '<circle cx="13" cy="13" r="3" fill="currentColor"/>',
  },
  {
    id: 'ranger',
    label: 'Ranger',
    categoryHint: 'character',
    defaultAccent: '#34d399',
    svgInner:
      '<path d="M20 7c15 6 23 15 23 25S35 51 20 57" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round"/>' +
      '<line x1="20" y1="7" x2="20" y2="57" stroke="currentColor" stroke-width="2"/>' +
      '<line x1="13" y1="32" x2="53" y2="32" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>' +
      '<path d="M45 26l9 6-9 6Z" fill="currentColor"/>' +
      '<path d="M11 28l6 2v4l-6 2Z" fill="currentColor"/>',
  },
  {
    id: 'alchemist',
    label: 'Alchemist',
    categoryHint: 'character',
    defaultAccent: '#2dd4bf',
    svgInner:
      '<path d="M26 8h12v14l12 24a7 7 0 0 1-6 11H20a7 7 0 0 1-6-11l12-24Z" fill="none" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/>' +
      '<path d="M20 37h24l5 9a5 5 0 0 1-4 7H19a5 5 0 0 1-4-7Z" fill="currentColor" opacity="0.55"/>' +
      '<path d="M23 8h18" stroke="currentColor" stroke-width="5" stroke-linecap="round"/>' +
      '<circle cx="27" cy="45" r="2.5" fill="currentColor"/>' +
      '<circle cx="37" cy="49" r="2" fill="currentColor"/>',
  },
  {
    id: 'shield',
    label: 'Shield',
    categoryHint: 'faction',
    defaultAccent: '#38bdf8',
    svgInner:
      '<path d="M32 5 55 13v14c0 15-10 25-23 32C19 52 9 42 9 27V13Z" fill="none" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/>' +
      '<path d="M32 5 55 13v14c0 15-10 25-23 32Z" fill="currentColor" opacity="0.25"/>' +
      '<path d="M32 18v28M20 30h24" stroke="currentColor" stroke-width="5" stroke-linecap="round"/>',
  },
  {
    id: 'rogue',
    label: 'Rogue',
    categoryHint: 'character',
    defaultAccent: '#94a3b8',
    svgInner:
      '<path fill-rule="evenodd" d="M4 26c8-7 18-10 28-10s20 3 28 10c-3 11-13 17-28 17S7 37 4 26ZM17 25a6.5 5 0 1 0 13 0 6.5 5 0 1 0-13 0ZM35 25a6.5 5 0 1 0 13 0 6.5 5 0 1 0-13 0Z" fill="currentColor"/>' +
      '<path d="M4 25 1 18M60 25l3-7" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>',
  },
  {
    id: 'knight',
    label: 'Knight',
    categoryHint: 'character',
    defaultAccent: '#fbbf24',
    svgInner:
      '<path d="M16 15c0-5 7-9 16-9s16 4 16 9v17c0 12-7 20-16 26-9-6-16-14-16-26Z" fill="currentColor" opacity="0.2" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/>' +
      '<rect x="16" y="26" width="32" height="6" fill="currentColor"/>' +
      '<path d="M22 40h6M30 44h4M36 40h6" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>' +
      '<path d="M32 6V1" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>' +
      '<path d="M25 3h14" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>',
  },
  {
    id: 'skull',
    label: 'Skull',
    categoryHint: 'npc',
    defaultAccent: '#e5e7eb',
    svgInner:
      '<path fill-rule="evenodd" d="M32 4C19 4 10 13 10 26c0 8 4 14 9 17v7h5v6h16v-6h5v-7c5-3 9-9 9-17C54 13 45 4 32 4Zm-14 15a6 6 0 1 0 12 0 6 6 0 1 0-12 0Zm16 0a6 6 0 1 0 12 0 6 6 0 1 0-12 0ZM32 33l5 8H27Zm-7 13h3v10h-3Zm7 0h2v10h-2Zm6 0h3v10h-3Z" fill="currentColor"/>' +
      '<path d="M22 56v4M32 57v4M42 56v4" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>',
  },
  {
    id: 'spectral',
    label: 'Spectral',
    categoryHint: 'npc',
    defaultAccent: '#7dd3fc',
    svgInner:
      '<path fill-rule="evenodd" d="M32 5C19 5 12 15 12 28v27l6-5 5 5 6-5 6 5 5-5 6 5V28C46 15 39 5 32 5Zm-12 15a4 4 0 1 0 8 0 4 4 0 1 0-8 0Zm16 0a4 4 0 1 0 8 0 4 4 0 1 0-8 0Zm-9 13a5 3 0 1 0 10 0 5 3 0 1 0-10 0Z" fill="currentColor"/>' +
      '<path d="M12 46c4 3 8 3 12 0s8-3 12 0 8 3 12 0" fill="none" stroke="currentColor" stroke-width="2" opacity="0.55"/>',
  },
  {
    id: 'dragon',
    label: 'Dragon',
    categoryHint: 'npc',
    defaultAccent: '#f87171',
    svgInner:
      '<path fill-rule="evenodd" d="M6 26l14-6 6-12 6 12 12-4c8 4 12 12 10 20l4 6-12-2-2 10-8-6-10 6 2-10-12 2 4-10-14 2 2-10Zm37 0a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z" fill="currentColor"/>' +
      '<path d="M24 20 20 8l9 6" fill="none" stroke="currentColor" stroke-width="3" stroke-linejoin="round"/>' +
      '<path d="M46 44l6 8" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>',
  },
  {
    id: 'beast',
    label: 'Beast',
    categoryHint: 'npc',
    defaultAccent: '#fb923c',
    svgInner:
      '<path d="M19 41c0-7 6-12 13-12s13 5 13 12c0 8-6 13-13 13s-13-5-13-13Z" fill="currentColor"/>' +
      '<circle cx="15" cy="29" r="6" fill="currentColor"/>' +
      '<circle cx="25" cy="19" r="6.5" fill="currentColor"/>' +
      '<circle cx="39" cy="19" r="6.5" fill="currentColor"/>' +
      '<circle cx="49" cy="29" r="6" fill="currentColor"/>',
  },
  {
    id: 'chest',
    label: 'Treasure Chest',
    categoryHint: 'item',
    defaultAccent: '#fbbf24',
    svgInner:
      '<path d="M10 31c0-7 10-12 22-12s22 5 22 12v3H10Z" fill="currentColor"/>' +
      '<rect x="8" y="34" width="48" height="22" rx="3" fill="none" stroke="currentColor" stroke-width="4"/>' +
      '<rect x="27" y="28" width="10" height="15" rx="2" fill="none" stroke="currentColor" stroke-width="3"/>' +
      '<circle cx="32" cy="35" r="2" fill="currentColor"/>' +
      '<line x1="18" y1="43" x2="25" y2="43" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>' +
      '<line x1="39" y1="43" x2="46" y2="43" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>',
  },
  {
    id: 'portal',
    label: 'Portal',
    categoryHint: 'location',
    defaultAccent: '#38bdf8',
    svgInner:
      '<circle cx="32" cy="32" r="24" fill="none" stroke="currentColor" stroke-width="4" opacity="0.85"/>' +
      '<circle cx="32" cy="32" r="15" fill="none" stroke="currentColor" stroke-width="3" opacity="0.6"/>' +
      '<path d="M32 17a15 15 0 0 1 13 22" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>' +
      '<path d="M32 47a15 15 0 0 1-13-22" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/>' +
      '<circle cx="32" cy="32" r="5" fill="currentColor"/>' +
      '<path d="M32 3v6M32 55v6M3 32h6M55 32h6" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" opacity="0.7"/>',
  },
  {
    id: 'campfire',
    label: 'Campfire',
    categoryHint: 'location',
    defaultAccent: '#fb923c',
    svgInner:
      '<path d="M32 6c6 8 4 12 9 16 4 3 7 8 7 14 0 9-7 16-16 16s-16-7-16-16c0-7 4-12 8-16 3 4 5 5 8 4-2-6-2-11 0-18Z" fill="currentColor" opacity="0.9"/>' +
      '<path d="M32 27c3 4 5 7 5 11a5 5 0 1 1-10 0c0-4 2-7 5-11Z" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round"/>' +
      '<path d="M10 52 54 43" stroke="currentColor" stroke-width="5" stroke-linecap="round"/>' +
      '<path d="M10 43 54 52" stroke="currentColor" stroke-width="5" stroke-linecap="round"/>',
  },
  {
    id: 'castle',
    label: 'Castle',
    categoryHint: 'location',
    defaultAccent: '#cbd5e1',
    svgInner:
      '<path fill-rule="evenodd" d="M4 56V20h8v-8h8v8h8v-8h8v8h8v-8h8v8h8v-8h8v36Zm35 0V40a7 7 0 0 0-14 0v16ZM18 32h5v9h-5Zm23 0h5v9h-5Z" fill="currentColor"/>' +
      '<line x1="4" y1="28" x2="60" y2="28" stroke="currentColor" stroke-width="2" opacity="0.5"/>',
  },
  {
    id: 'tower',
    label: 'Tower',
    categoryHint: 'location',
    defaultAccent: '#a3e635',
    svgInner:
      '<path d="M24 24h16v32H24Z" fill="none" stroke="currentColor" stroke-width="4" stroke-linejoin="round"/>' +
      '<path d="M32 5 17 24h30Z" fill="currentColor"/>' +
      '<line x1="19" y1="24" x2="45" y2="24" stroke="currentColor" stroke-width="4" stroke-linecap="round"/>' +
      '<rect x="28" y="32" width="8" height="10" rx="4" fill="currentColor"/>' +
      '<path d="M28 56V47a4 4 0 0 1 8 0v9" fill="none" stroke="currentColor" stroke-width="3" stroke-linejoin="round"/>' +
      '<line x1="19" y1="56" x2="45" y2="56" stroke="currentColor" stroke-width="4" stroke-linecap="round"/>',
  },
];

const ICON_BY_ID = new Map<TokenIconId, TokenIconPreset>(
  TOKEN_ICONS.map((preset) => [preset.id, preset]),
);

const FALLBACK_ICON_ID: TokenIconId = 'portal';

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Narrow an arbitrary value to a known token icon id. */
export function isTokenIconId(value: unknown): value is TokenIconId {
  return typeof value === 'string' && ICON_BY_ID.has(value as TokenIconId);
}

/** Resolve the category fallback icon, tolerating unknown runtime categories. */
export function defaultIconForCategory(category: EntityCategory): TokenIconId {
  return CATEGORY_DEFAULT_ICON[category] ?? FALLBACK_ICON_ID;
}

/** Look up a preset by id; returns `null` for unknown or missing ids. */
export function getTokenIcon(id: string | null | undefined): TokenIconPreset | null {
  if (!isTokenIconId(id)) return null;
  return ICON_BY_ID.get(id) ?? null;
}

/**
 * Prefer an explicitly chosen `data._icon` when it is a known preset id,
 * otherwise fall back to the entity category's default emblem.
 */
export function resolveEntityIconId(entity: Pick<EntityDTO, 'category' | 'data'>): TokenIconId {
  const explicit = entity.data?._icon;
  if (isTokenIconId(explicit)) return explicit;
  return defaultIconForCategory(entity.category);
}

/**
 * Render a complete standalone token SVG: dark circular backdrop, subtle
 * bezel ring in the accent colour, and the emblem itself. Unknown ids safely
 * fall back to the portal emblem instead of throwing.
 */
export function tokenIconSvg(id: string, accentColor?: string, bgColor?: string): string {
  const preset = getTokenIcon(id) ?? ICON_BY_ID.get(FALLBACK_ICON_ID)!;
  const accent = escapeAttribute(accentColor ?? preset.defaultAccent);
  const background = escapeAttribute(bgColor ?? '#12161d');
  const backdrop = `<circle cx="32" cy="32" r="31" fill="${background}"/>`;
  const bezel =
    `<circle cx="32" cy="32" r="30" fill="none" stroke="${accent}" ` +
    'stroke-width="1.5" opacity="0.35"/>';
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
    backdrop +
    bezel +
    `<g color="${accent}" fill="currentColor">${preset.svgInner}</g>` +
    '</svg>'
  );
}

/** Encode a token SVG as an inline `data:` URL usable in `<img src>`. */
export function tokenIconDataUrl(id: string, accentColor?: string): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(tokenIconSvg(id, accentColor))}`;
}

/**
 * Rasterize a token to a 256x256 PNG `Blob` for portrait uploads.
 * Returns `null` (never throws) when there is no DOM, no 2D canvas context,
 * the SVG image fails to load, or the export times out.
 */
export async function renderTokenIconPngBlob(
  id: string,
  bgHex?: string,
  accentHex?: string,
): Promise<Blob | null> {
  if (typeof document === 'undefined') return null;

  const size = 256;
  const radius = 124;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const preset = getTokenIcon(id) ?? ICON_BY_ID.get(FALLBACK_ICON_ID)!;
  const accent = accentHex ?? preset.defaultAccent;
  const background = bgHex ?? '#12161d';
  const dataUrl = tokenIconDataUrl(id, accent);

  const image = await new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    let settled = false;
    const finish = (value: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 1500);
    img.onload = () => finish(img);
    img.onerror = () => finish(null);
    img.src = dataUrl;
  });

  if (!image) return null;

  ctx.save();
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, radius, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(image, 32, 32, 192, 192);
  ctx.restore();

  ctx.beginPath();
  ctx.arc(size / 2, size / 2, radius, 0, Math.PI * 2);
  ctx.strokeStyle = accent;
  ctx.globalAlpha = 0.55;
  ctx.lineWidth = 4;
  ctx.stroke();
  ctx.globalAlpha = 1;

  if (typeof canvas.toBlob !== 'function') return null;
  return await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((blob) => resolve(blob ?? null), 'image/png');
  });
}
