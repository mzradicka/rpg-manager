/**
 * Entity roster panel: Option A glass sub-panel inside the floating drawer.
 * Dense searchable list with template metadata, framed tactical icons
 * (portrait asset -> built-in `_icon` preset -> category default + initials),
 * an auto-detected resource mini-bar, visibility pills and GM quick actions
 * (spec Section 4 entities routes).
 */

import { useMemo, useState, type DragEvent } from 'react';
import {
  BookOpen,
  Boxes,
  Eye,
  GripVertical,
  Layers,
  MapPin,
  Plus,
  Search,
  Shield,
  User,
  X,
} from 'lucide-react';
import type {
  EntityCategory,
  EntityDTO,
  EntityTemplateDTO,
} from '@rpg-manager/shared';
import { assetsApi } from '../../api/client';
import {
  defaultIconForCategory,
  getTokenIcon,
  tokenIconDataUrl,
} from '../../assets/tokenIcons';
import { initialsOf, visibilityPill } from './EntitySheetModal';

export interface EntityListPanelProps {
  entities: EntityDTO[];
  templates: EntityTemplateDTO[];
  isGm: boolean;
  currentUserId: string;
  onSelectEntity: (entity: EntityDTO) => void;
  onCreateEntity: () => void;
  onOpenTemplates: () => void;
  /** Drops a token for the entity onto the active scene (GM only). */
  onSpawnToken?: (entity: EntityDTO) => void;
  /** Opens the shared visibility modal (GM only). */
  onOpenVisibility?: (entity: EntityDTO) => void;
}

type FilterId = 'all' | EntityCategory;

const FILTERS: Array<{ id: FilterId; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'character', label: 'Characters' },
  { id: 'npc', label: 'NPCs' },
  { id: 'item', label: 'Items' },
  { id: 'location', label: 'Locations' },
  { id: 'faction', label: 'Factions' },
  { id: 'custom', label: 'Custom' },
];

const CATEGORY_TONE: Record<EntityCategory, string> = {
  character: 'text-player',
  npc: 'text-gm',
  item: 'text-success',
  location: 'text-ink-dim',
  faction: 'text-warning',
  custom: 'text-ink-faint',
};

/** Left strip colour on each roster card, keyed by entity category. */
const CATEGORY_STRIP: Record<EntityCategory, string> = {
  character: 'border-l-player',
  npc: 'border-l-gm',
  item: 'border-l-success',
  location: 'border-l-line-strong',
  faction: 'border-l-warning',
  custom: 'border-l-ink-faint',
};

/** Generic `{ current, max }` resource summary for the roster mini-bar. */
export interface EntityResourceSummary {
  label: string;
  current: number;
  max: number;
  ratio: number;
}

/** Keys that read as a headline resource, in preference order. */
const PREFERRED_RESOURCE_KEYS = [
  'hp',
  'health',
  'hit_points',
  'hitpoints',
  'vitality',
  'stamina',
  'wounds',
  'shield',
] as const;

const PREFERRED_RESOURCE_LABELS: Record<(typeof PREFERRED_RESOURCE_KEYS)[number], string> = {
  hp: 'HP',
  health: 'HP',
  hit_points: 'HP',
  hitpoints: 'HP',
  vitality: 'VIT',
  stamina: 'STA',
  wounds: 'WDS',
  shield: 'SHD',
};

function asResourcePair(value: unknown): { current: number; max: number } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const current = Number(raw.current);
  const max = Number(raw.max);
  if (!Number.isFinite(current) || !Number.isFinite(max) || max <= 0) return null;
  return { current, max };
}

/**
 * System-agnostic resource detection: prefer well-known keys, then fall back
 * to the first `{ current, max }` object with finite numbers and `max > 0`.
 */
export function extractEntityResource(
  data: Record<string, unknown>,
): EntityResourceSummary | null {
  if (!data || typeof data !== 'object') return null;

  const summary = (
    label: string,
    pair: { current: number; max: number },
  ): EntityResourceSummary => ({
    label,
    current: pair.current,
    max: pair.max,
    ratio: Math.max(0, Math.min(1, pair.current / pair.max)),
  });

  for (const key of PREFERRED_RESOURCE_KEYS) {
    const pair = asResourcePair(data[key]);
    if (pair) return summary(PREFERRED_RESOURCE_LABELS[key], pair);
  }
  for (const [key, value] of Object.entries(data)) {
    if (key === '_icon') continue;
    const pair = asResourcePair(value);
    if (pair) return summary(key.toUpperCase(), pair);
  }
  return null;
}

function resourceFillClass(ratio: number): string {
  if (ratio <= 0.25) return 'bg-danger';
  if (ratio <= 0.6) return 'bg-warning';
  return 'bg-player';
}

function categoryOrder(category: EntityCategory): number {
  return FILTERS.findIndex((filter) => filter.id === category);
}

export function EntityListPanel({
  entities,
  templates,
  isGm,
  currentUserId,
  onSelectEntity,
  onCreateEntity,
  onOpenTemplates,
  onSpawnToken,
  onOpenVisibility,
}: EntityListPanelProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<FilterId>('all');

  const templateNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const template of templates) map.set(template.id, template.name);
    return map;
  }, [templates]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return entities
      .filter((entity) => filter === 'all' || entity.category === filter)
      .filter((entity) => {
        if (!needle) return true;
        const haystack = [
          entity.name,
          entity.category,
          entity.templateId ? templateNameById.get(entity.templateId) ?? '' : '',
          (entity.tags ?? []).join(' '),
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(needle);
      })
      .slice()
      .sort(
        (a, b) =>
          categoryOrder(a.category) - categoryOrder(b.category) ||
          a.name.localeCompare(b.name),
      );
  }, [entities, filter, query, templateNameById]);

  const counts = useMemo(() => {
    const map = new Map<FilterId, number>();
    map.set('all', entities.length);
    for (const entity of entities) {
      map.set(entity.category, (map.get(entity.category) ?? 0) + 1);
    }
    return map;
  }, [entities]);

  /**
   * GM-only HTML5 drag source. The map stage listens for this MIME payload and
   * converts the drop point into a snapped token (spec Section 2.4). The base
   * payload stays at exactly the four keys the drop parser reads; the built-in
   * icon id rides along only when `data._icon` names a real preset.
   */
  function handleEntityDragStart(event: DragEvent<HTMLLIElement>, entity: EntityDTO) {
    if (!isGm) {
      event.preventDefault();
      return;
    }
    const payload: Record<string, unknown> = {
      entityId: entity.id,
      name: entity.name,
      portraitAssetId: entity.portraitAssetId,
      ownerUserId: entity.ownerUserId,
    };
    const iconPreset = getTokenIcon(
      typeof entity.data?._icon === 'string' ? entity.data._icon : null,
    );
    if (iconPreset) payload.icon = iconPreset.id;
    event.dataTransfer.setData('application/x-rpg-entity', JSON.stringify(payload));
    event.dataTransfer.effectAllowed = 'copy';
  }

  return (
    <section
      className="flex h-full min-h-0 flex-col bg-transparent"
      aria-labelledby="entity-list-heading"
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-2.5 py-2">
        <h2
          id="entity-list-heading"
          className="flex items-center gap-1.5 text-sm font-semibold"
        >
          <Boxes size={14} className="text-ink-dim" aria-hidden="true" />
          Entities
        </h2>
        {isGm ? (
          <span className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              className="tactical-btn min-h-0 rounded-full px-2.5 py-1"
              title="Manage entity templates"
              aria-label="Manage entity templates"
              onClick={onOpenTemplates}
            >
              <Layers size={12} aria-hidden="true" />
              <span className="hidden sm:inline">Templates</span>
            </button>
            <button
              type="button"
              className="tactical-btn tactical-btn-gm min-h-0 rounded-full px-2.5 py-1"
              title="Create entity"
              onClick={onCreateEntity}
            >
              <Plus size={12} aria-hidden="true" />
              <span className="hidden sm:inline">New Entity</span>
            </button>
          </span>
        ) : null}
      </div>

      <div className="grid gap-2 border-b border-white/10 px-2.5 py-2">
        <div className="relative">
          <Search
            size={12}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint"
            aria-hidden="true"
          />
          <input
            aria-label="Search entities"
            className="w-full min-h-0 rounded-xl border border-white/10 bg-white/[0.05] py-1.5 pl-8 pr-8 text-[12px] text-ink transition-colors placeholder:text-ink-faint hover:border-white/20 focus:border-player/60 focus:outline-none focus:ring-2 focus:ring-player/20"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search name, tag or template…"
          />
          {query ? (
            <button
              type="button"
              className="absolute right-1 top-1/2 -translate-y-1/2 rounded-full p-1 text-ink-faint transition-colors hover:bg-white/10 hover:text-ink"
              aria-label="Clear entity search"
              title="Clear search"
              onClick={() => setQuery('')}
            >
              <X size={11} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <div
          className="flex flex-wrap gap-1"
          role="radiogroup"
          aria-label="Category filter"
        >
          {FILTERS.map((option) => {
            const active = filter === option.id;
            const count = counts.get(option.id) ?? 0;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold tracking-wide transition-colors ${
                  active
                    ? 'border-gm/50 bg-gm/15 text-gm'
                    : 'border-white/10 bg-white/[0.04] text-ink-dim hover:bg-white/[0.08] hover:text-ink'
                }`}
                onClick={() => setFilter(option.id)}
              >
                {option.label.toUpperCase()}
                <span className="tnum opacity-70">{count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <ul className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-1.5 py-2">
        {rows.length === 0 ? (
          <li className="rounded-[14px] border border-dashed border-white/10 bg-white/[0.02] px-3 py-8 text-center">
            <div className="text-[11px] font-semibold tracking-wide text-ink-dim">
              {entities.length === 0 ? 'No entities yet' : 'No match in roster'}
            </div>
            {isGm ? (
              <>
                <p className="mt-1 text-[11px] text-ink-faint">
                  {entities.length === 0
                    ? 'Build the roster from a template, then deploy characters to the map.'
                    : 'Try a different search or category filter.'}
                </p>
                <p className="mt-1 text-[11px] text-gm/80">
                  Drag onto the map or click Place Token.
                </p>
                {entities.length === 0 ? (
                  <button
                    type="button"
                    className="tactical-btn tactical-btn-gm mt-3 min-h-0 rounded-full px-2.5 py-1"
                    onClick={onCreateEntity}
                  >
                    <Plus size={12} aria-hidden="true" />
                    Create Entity
                  </button>
                ) : null}
              </>
            ) : (
              <p className="mt-1 text-[11px] text-ink-faint">
                Ask your GM to share entities with the table.
              </p>
            )}
          </li>
        ) : (
          rows.map((entity) => {
            const pill = visibilityPill(entity);
            const mine =
              entity.ownerUserId !== null && entity.ownerUserId === currentUserId;
            const iconPreset = getTokenIcon(
              typeof entity.data?._icon === 'string' ? entity.data._icon : null,
            );
            const resource = extractEntityResource(entity.data ?? {});
            return (
              <li
                key={entity.id}
                data-entity-id={entity.id}
                draggable={isGm}
                onDragStart={(event) => handleEntityDragStart(event, entity)}
                className={`flex items-center gap-1.5 rounded-[14px] border border-white/10 bg-white/[0.045] border-l-2 ${
                  CATEGORY_STRIP[entity.category] ?? 'border-l-line'
                } px-1.5 py-1.5 transition-colors hover:bg-white/[0.08] ${
                  isGm ? 'cursor-grab active:cursor-grabbing' : ''
                }`}
              >
                {isGm ? (
                  <GripVertical
                    size={11}
                    className="shrink-0 text-ink-faint/70"
                    aria-hidden="true"
                  />
                ) : null}
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  onClick={() => onSelectEntity(entity)}
                  title={`Open ${entity.name}`}
                >
                  <span className="relative flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-full border-2 border-white/20 bg-white/[0.04]">
                    {entity.portraitAssetId ? (
                      <img
                        src={assetsApi.url(entity.portraitAssetId)}
                        alt=""
                        draggable={false}
                        className="h-full w-full object-cover"
                      />
                    ) : iconPreset ? (
                      <img
                        src={tokenIconDataUrl(iconPreset.id)}
                        alt=""
                        draggable={false}
                        className="h-full w-full object-contain"
                      />
                    ) : (
                      <>
                        <img
                          src={tokenIconDataUrl(
                            defaultIconForCategory(entity.category),
                          )}
                          alt=""
                          draggable={false}
                          className="h-full w-full object-contain opacity-45"
                        />
                        <span className="absolute font-mono text-[10px] font-bold text-ink">
                          {initialsOf(entity.name)}
                        </span>
                      </>
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12px] font-medium text-ink">
                      {entity.name}
                    </span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-1">
                      <span
                        className={`tactical-badge rounded-full ${CATEGORY_TONE[entity.category]}`}
                      >
                        {entity.category.toUpperCase()}
                      </span>
                      <span
                        className={`tactical-badge rounded-full ${pill.className}`}
                        title={`Visibility: ${entity.visibilityMode}`}
                      >
                        {pill.label}
                      </span>
                      {entity.visibleOnDisplay ? (
                        <span
                          className="tactical-badge rounded-full text-success"
                          title="Visible on table display"
                        >
                          TV
                        </span>
                      ) : null}
                      {entity.templateId ? (
                        <span className="truncate font-mono text-[9px] text-ink-faint">
                          {templateNameById.get(entity.templateId) ?? 'deleted tpl'}
                        </span>
                      ) : (
                        <span className="font-mono text-[9px] text-ink-faint">
                          raw
                        </span>
                      )}
                      {mine ? (
                        <span
                          className="tactical-badge rounded-full text-player"
                          title="Yours"
                        >
                          <User size={8} aria-hidden="true" />
                          MINE
                        </span>
                      ) : null}
                    </span>
                    {resource ? (
                      <span
                        className="mt-0.5 flex items-center gap-1.5"
                        title={`${resource.label}: ${resource.current}/${resource.max}`}
                      >
                        <span className="font-mono text-[8px] uppercase tracking-wider text-ink-faint">
                          {resource.label}
                        </span>
                        <span
                          role="progressbar"
                          aria-label={`${resource.label} value`}
                          aria-valuenow={Math.round(resource.ratio * 100)}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          className="h-[5px] w-14 shrink-0 overflow-hidden rounded-full bg-black/40 ring-1 ring-white/10"
                        >
                          <span
                            className={`block h-full rounded-full ${resourceFillClass(resource.ratio)}`}
                            style={{ width: `${Math.round(resource.ratio * 100)}%` }}
                          />
                        </span>
                        <span className="font-mono text-[8px] text-ink-dim tnum">
                          {resource.current}/{resource.max}
                        </span>
                      </span>
                    ) : null}
                  </span>
                </button>

                <span className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    className="tactical-btn tactical-btn-ghost min-h-0 rounded-full px-1 py-0.5"
                    title={`Open ${entity.name} sheet`}
                    aria-label={`Open ${entity.name} sheet`}
                    onClick={() => onSelectEntity(entity)}
                  >
                    <BookOpen size={11} aria-hidden="true" />
                  </button>
                  {isGm ? (
                    <>
                      {onSpawnToken ? (
                        <button
                          type="button"
                          className="tactical-btn tactical-btn-ghost min-h-0 rounded-full px-1 py-0.5"
                          title="Place token on active scene"
                          aria-label={`Place ${entity.name} token`}
                          onClick={() => onSpawnToken(entity)}
                        >
                          <MapPin size={11} aria-hidden="true" />
                        </button>
                      ) : null}
                      {onOpenVisibility ? (
                        <button
                          type="button"
                          className="tactical-btn tactical-btn-ghost min-h-0 rounded-full px-1 py-0.5"
                          title={`Visibility: ${entity.name}`}
                          aria-label={`Visibility for ${entity.name}`}
                          onClick={() => onOpenVisibility(entity)}
                        >
                          <Eye size={11} aria-hidden="true" />
                        </button>
                      ) : null}
                    </>
                  ) : null}
                </span>
              </li>
            );
          })
        )}
      </ul>

      <footer className="flex items-center justify-between border-t border-white/10 px-2.5 py-1.5 font-mono text-[9px] tracking-wide text-ink-faint uppercase">
        <span className="flex items-center gap-1">
          <Shield size={10} className={isGm ? 'text-gm' : 'text-ink-faint'} aria-hidden="true" />
          {rows.length}/{entities.length} entities
        </span>
        {isGm ? <span className="text-gm/70">templates</span> : <span>shared</span>}
      </footer>
    </section>
  );
}
