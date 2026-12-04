/**
 * Entity sheet viewer/editor driven entirely by `entity_templates` (spec
 * hard invariant 2: no hardcoded RPG rules or stat blocks).
 *
 * Every field type in the `TemplateSection[]` contract gets a purpose-built
 * tactical control. `gmNotes` and the owner selector are rendered only for GM
 * viewers — the server already strips them from player projections, and this
 * component never asks a player to render them.
 */

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertTriangle,
  Dices,
  Eye,
  FileJson,
  ImagePlus,
  Layers,
  Loader2,
  Palette,
  Plus,
  Save,
  Shield,
  StickyNote,
  Tags,
  Trash2,
  User,
  X,
} from 'lucide-react';
import type {
  CampaignMemberDTO,
  EntityCategory,
  EntityDTO,
  EntityTemplateDTO,
  InventoryItem,
  ResourceValue,
  TemplateField,
  TemplateSection,
} from '@rpg-manager/shared';
import {
  ApiError,
  assetsApi,
  entitiesApi,
  type CreateEntityInput,
} from '../../api/client';
import {
  TOKEN_ICONS,
  getTokenIcon,
  renderTokenIconPngBlob,
  tokenIconDataUrl,
  type TokenIconPreset,
} from '../../assets/tokenIcons';

export interface EntitySheetModalProps {
  campaignId: string;
  /** `null` opens the modal in create mode. */
  entity: EntityDTO | null;
  templates: EntityTemplateDTO[];
  members: CampaignMemberDTO[];
  isGm: boolean;
  currentUserId: string;
  onClose: () => void;
  onSaved: (entity: EntityDTO) => void;
  onDeleted?: (id: string) => void;
  /** Opens the shared visibility modal; button hidden when omitted. */
  onOpenVisibility?: (entity: EntityDTO) => void;
}

const CATEGORIES: EntityCategory[] = [
  'character',
  'npc',
  'item',
  'location',
  'faction',
  'custom',
];

/* --------------------------------------------------------------------------
 * Value coercion helpers (data_json is untyped by design)
 * ------------------------------------------------------------------------ */

export function initialsOf(name: string): string {
  const words = name
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean);
  if (words.length === 0) return '??';
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return (words[0]![0]! + words[1]![0]!).toUpperCase();
}

export function normalizeResource(value: unknown): ResourceValue {
  if (value && typeof value === 'object') {
    const raw = value as Record<string, unknown>;
    const current = Number(raw.current);
    const max = Number(raw.max);
    return {
      current: Number.isFinite(current) ? current : 0,
      max: Number.isFinite(max) ? max : 0,
    };
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return { current: numeric, max: numeric };
  return { current: 0, max: 0 };
}

export function normalizeTags(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((entry) => (typeof entry === 'string' ? entry.trim() : String(entry ?? '').trim()))
      .filter((entry) => entry.length > 0);
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return [];
}

export function normalizeInventory(value: unknown): InventoryItem[] {
  if (!Array.isArray(value)) return [];
  return value.map((raw, index) => {
    if (typeof raw === 'string') {
      return { id: `item-${index}`, name: raw, quantity: 1 };
    }
    const item = (raw ?? {}) as Record<string, unknown>;
    const quantity = Number(item.quantity);
    const weight = Number(item.weight);
    return {
      id:
        typeof item.id === 'string' && item.id
          ? item.id
          : `item-${index}-${Math.random().toString(36).slice(2, 7)}`,
      name: typeof item.name === 'string' ? item.name : '',
      quantity: Number.isFinite(quantity) ? quantity : 1,
      ...(Number.isFinite(weight) ? { weight } : {}),
      ...(item.equipped === true ? { equipped: true } : {}),
      ...(typeof item.notes === 'string' && item.notes ? { notes: item.notes } : {}),
    };
  });
}

export interface DiceFormula {
  count: number;
  sides: number;
  modifier: number;
  text: string;
}

export function parseDiceFormula(value: unknown): DiceFormula | null {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  const match = /^(\d*)\s*d\s*(\d{1,4})\s*(?:([+-])\s*(\d+))?$/.exec(text);
  if (!match) return null;
  const count = match[1] ? Number(match[1]) : 1;
  const sides = Number(match[2]);
  const modifier = match[3] ? Number(match[4]) * (match[3] === '-' ? -1 : 1) : 0;
  if (!Number.isFinite(sides) || sides <= 0 || count <= 0 || count > 500) return null;
  return { count, sides, modifier, text };
}

export function rollDice(formula: DiceFormula): { total: number; rolls: number[] } {
  const rolls: number[] = [];
  for (let index = 0; index < formula.count; index += 1) {
    rolls.push(1 + Math.floor(Math.random() * formula.sides));
  }
  const total =
    rolls.reduce((sum, roll) => sum + roll, 0) + formula.modifier;
  return { total, rolls };
}

export function inventoryWeight(items: InventoryItem[]): number {
  const total = items.reduce(
    (sum, item) => sum + (item.weight ?? 0) * (item.quantity ?? 0),
    0,
  );
  return Math.round(total * 100) / 100;
}

/** Seed values for template `defaultValue`s that are not present yet. */
export function applyTemplateDefaults(
  data: Record<string, unknown>,
  sections: TemplateSection[],
): Record<string, unknown> {
  const next = { ...data };
  for (const section of sections) {
    for (const field of section.fields) {
      if (next[field.key] === undefined && field.defaultValue !== undefined) {
        next[field.key] = field.defaultValue;
      }
    }
  }
  return next;
}

export function unmappedDataKeys(
  data: Record<string, unknown>,
  sections: TemplateSection[],
): string[] {
  const mapped = new Set(sections.flatMap((section) => section.fields.map((f) => f.key)));
  // `_icon` is an internal icon-pack key, never user data.
  return Object.keys(data).filter((key) => key !== '_icon' && !mapped.has(key));
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'The operation failed. Please try again.';
}

function columnsClass(columns: 1 | 2 | 3 | undefined): string {
  switch (columns) {
    case 3:
      return 'grid-cols-1 sm:grid-cols-3';
    case 2:
      return 'grid-cols-1 sm:grid-cols-2';
    default:
      return 'grid-cols-1';
  }
}

export function visibilityPill(entity: EntityDTO): {
  label: string;
  className: string;
} {
  switch (entity.visibilityMode) {
    case 'all_players':
      return { label: 'ALL', className: 'text-player' };
    case 'custom':
      return { label: 'CUSTOM', className: 'text-warning' };
    default:
      return { label: 'GM', className: 'text-gm' };
  }
}

/* --------------------------------------------------------------------------
 * Small controls
 * ------------------------------------------------------------------------ */

interface ControlProps {
  field: TemplateField;
  value: unknown;
  disabled: boolean;
  onChange: (value: unknown) => void;
}

function TagInput({
  label,
  values,
  placeholder,
  disabled,
  accent = 'player',
  onChange,
}: {
  label: string;
  values: string[];
  placeholder?: string;
  disabled: boolean;
  accent?: 'player' | 'gm';
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState('');

  function commit(raw: string) {
    const additions = normalizeTags(raw);
    if (additions.length === 0) return;
    const next = values.slice();
    for (const tag of additions) {
      if (!next.some((entry) => entry.toLowerCase() === tag.toLowerCase())) {
        next.push(tag);
      }
    }
    onChange(next);
    setDraft('');
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      commit(draft);
      return;
    }
    if (event.key === 'Backspace' && draft === '' && values.length > 0) {
      onChange(values.slice(0, -1));
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-1">
      {values.map((tag) => (
        <span
          key={tag}
          className={`tactical-badge ${
            accent === 'gm' ? 'text-gm' : 'text-player'
          }`}
        >
          {tag}
          <button
            type="button"
            className="ml-0.5 inline-flex items-center text-current disabled:opacity-50"
            aria-label={`Remove tag ${tag}`}
            title={`Remove ${tag}`}
            disabled={disabled}
            onClick={() => onChange(values.filter((entry) => entry !== tag))}
          >
            <X size={9} aria-hidden="true" />
          </button>
        </span>
      ))}
      {disabled ? (
        values.length === 0 ? (
          <span className="font-mono text-[11px] text-ink-faint">—</span>
        ) : null
      ) : (
        <input
          aria-label={`Add to ${label}`}
          className="tactical-input min-h-0 w-36 flex-1 py-1 text-[12px]"
          value={draft}
          onChange={(event) => {
            if (event.target.value.includes(',')) commit(event.target.value);
            else setDraft(event.target.value);
          }}
          onKeyDown={handleKeyDown}
          onBlur={() => commit(draft)}
          placeholder={placeholder ?? 'add…'}
        />
      )}
    </div>
  );
}

function ResourceField({ field, value, disabled, onChange }: ControlProps) {
  const resource = normalizeResource(value);
  const ratio =
    resource.max > 0
      ? Math.max(0, Math.min(100, (resource.current / resource.max) * 100))
      : 0;
  const fill =
    ratio <= 25 ? 'bg-danger' : ratio <= 60 ? 'bg-warning' : 'bg-player';

  function setPart(part: 'current' | 'max', raw: string) {
    const parsed = Number(raw);
    onChange({
      ...resource,
      [part]: Number.isFinite(parsed) ? parsed : 0,
    });
  }

  return (
    <div>
      <div className="flex items-center gap-1">
        <input
          type="number"
          aria-label={`${field.label} current`}
          className="tactical-input min-h-0 w-20 py-1 text-right tnum"
          value={resource.current}
          min={field.min}
          disabled={disabled}
          onChange={(event) => setPart('current', event.target.value)}
        />
        <span className="font-mono text-[12px] text-ink-faint">/</span>
        <input
          type="number"
          aria-label={`${field.label} max`}
          className="tactical-input min-h-0 w-20 py-1 text-right tnum"
          value={resource.max}
          min={field.min}
          disabled={disabled}
          onChange={(event) => setPart('max', event.target.value)}
        />
        <span className="ml-auto font-mono text-[10px] text-ink-faint tnum">
          {resource.max > 0 ? `${Math.round(ratio)}%` : '—'}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={`${field.label} value`}
        aria-valuenow={Math.round(ratio)}
        aria-valuemin={0}
        aria-valuemax={100}
        className="mt-1 h-1.5 w-full border border-line bg-surface"
      >
        <div className={`h-full ${fill}`} style={{ width: `${ratio}%` }} />
      </div>
    </div>
  );
}

function InventoryField({ field, value, disabled, onChange }: ControlProps) {
  const items = useMemo(() => normalizeInventory(value), [value]);
  const total = inventoryWeight(items);

  function write(next: InventoryItem[]) {
    onChange(next);
  }

  function patch(index: number, part: Partial<InventoryItem>) {
    write(items.map((item, i) => (i === index ? { ...item, ...part } : item)));
  }

  return (
    <div className="tactical-panel overflow-hidden">
      <table className="w-full border-collapse text-left">
        <thead>
          <tr className="border-b border-line bg-surface/70">
            <th className="tactical-label px-2 py-1">Item</th>
            <th className="tactical-label w-16 px-2 py-1">Qty</th>
            <th className="tactical-label w-20 px-2 py-1">Weight</th>
            <th className="tactical-label w-16 px-2 py-1 text-center">Equip</th>
            <th className="tactical-label px-2 py-1">Notes</th>
            <th className="w-8 px-1 py-1" />
          </tr>
        </thead>
        <tbody>
          {items.length === 0 ? (
            <tr>
              <td
                colSpan={6}
                className="px-2 py-2 text-center font-mono text-[10px] text-ink-faint uppercase"
              >
                Empty
              </td>
            </tr>
          ) : (
            items.map((item, index) => (
              <tr
                key={item.id}
                className="border-b border-line/60 last:border-b-0 align-middle"
              >
                <td className="px-1 py-1">
                  <input
                    aria-label="Item name"
                    className="tactical-input min-h-0 py-1 text-[12px]"
                    value={item.name}
                    disabled={disabled}
                    onChange={(event) =>
                      patch(index, { name: event.target.value })
                    }
                  />
                </td>
                <td className="px-1 py-1">
                  <input
                    type="number"
                    aria-label="Item quantity"
                    className="tactical-input min-h-0 py-1 text-right tnum"
                    value={item.quantity}
                    disabled={disabled}
                    onChange={(event) => {
                      const parsed = Number(event.target.value);
                      patch(index, { quantity: Number.isFinite(parsed) ? parsed : 0 });
                    }}
                  />
                </td>
                <td className="px-1 py-1">
                  <input
                    type="number"
                    step="0.1"
                    aria-label="Item weight"
                    className="tactical-input min-h-0 py-1 text-right tnum"
                    value={item.weight ?? ''}
                    disabled={disabled}
                    onChange={(event) => {
                      const raw = event.target.value;
                      if (raw.trim() === '') {
                        const { weight: _dropped, ...rest } = item;
                        write(
                          items.map((entry, i) => (i === index ? rest : entry)),
                        );
                        return;
                      }
                      const parsed = Number(raw);
                      patch(index, {
                        weight: Number.isFinite(parsed) ? parsed : undefined,
                      });
                    }}
                  />
                </td>
                <td className="px-1 py-1 text-center">
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5 accent-amber-500"
                    aria-label="Item equipped"
                    checked={item.equipped === true}
                    disabled={disabled}
                    onChange={(event) =>
                      patch(index, { equipped: event.target.checked })
                    }
                  />
                </td>
                <td className="px-1 py-1">
                  <input
                    aria-label="Item notes"
                    className="tactical-input min-h-0 py-1 text-[11px]"
                    value={item.notes ?? ''}
                    disabled={disabled}
                    onChange={(event) => patch(index, { notes: event.target.value })}
                  />
                </td>
                <td className="px-1 py-1">
                  <button
                    type="button"
                    className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5 text-danger"
                    aria-label={`Remove item ${item.name || index + 1}`}
                    title="Delete item"
                    disabled={disabled}
                    onClick={() => write(items.filter((_, i) => i !== index))}
                  >
                    <Trash2 size={11} aria-hidden="true" />
                  </button>
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      <div className="flex items-center justify-between border-t border-line bg-surface/60 px-2 py-1">
        <span className="font-mono text-[10px] tracking-wide text-ink-dim uppercase">
          Total weight <span className="tnum text-ink">{total}</span>
          {field.unit ? <span className="text-ink-faint"> {field.unit}</span> : null}
        </span>
        <button
          type="button"
          className="tactical-btn min-h-0 px-2 py-0.5"
          disabled={disabled}
          onClick={() =>
            write([...items, { id: `item-${Date.now()}-${items.length}`, name: '', quantity: 1 }])
          }
        >
          <Plus size={11} aria-hidden="true" />
          Add item
        </button>
      </div>
    </div>
  );
}

function DiceField({ field, value, disabled, onChange }: ControlProps) {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value);
  const formula = useMemo(() => parseDiceFormula(text), [text]);
  const [result, setResult] = useState<{ total: number; rolls: number[] } | null>(
    null,
  );

  return (
    <div className="flex items-center gap-1.5">
      <input
        aria-label={field.label}
        className="tactical-input min-w-0 flex-1 py-1 font-mono text-[12px]"
        value={text}
        disabled={disabled}
        placeholder="2d6+3"
        onChange={(event) => {
          setResult(null);
          onChange(event.target.value);
        }}
      />
      <span
        className="tactical-badge shrink-0 text-gm"
        title={formula ? `${formula.count}d${formula.sides}` : 'Not a dice formula'}
      >
        {text ? (formula ? `${formula.count}d${formula.sides}` : 'EXPR') : '—'}
      </span>
      <button
        type="button"
        className="tactical-btn min-h-0 px-1.5 py-1"
        title={`Roll ${field.label}`}
        aria-label={`Roll ${field.label}`}
        disabled={disabled || !formula}
        onClick={() => formula && setResult(rollDice(formula))}
      >
        <Dices size={12} aria-hidden="true" />
      </button>
      {result ? (
        <span
          className="tactical-badge shrink-0 border-success/60 text-success"
          title={`Rolled ${field.label}: ${result.rolls.join(' + ')}`}
        >
          <span className="tnum">{result.total}</span>
        </span>
      ) : null}
    </div>
  );
}

function FieldControl(props: ControlProps) {
  const { field, value, disabled, onChange } = props;
  const asText = (raw: unknown): string =>
    raw === undefined || raw === null ? '' : String(raw);

  switch (field.type) {
    case 'textarea':
      return (
        <textarea
          id={`field-${field.key}`}
          aria-label={field.label}
          className="tactical-input min-h-[76px] resize-y text-[12px] leading-relaxed"
          value={asText(value)}
          disabled={disabled}
          placeholder={field.placeholder}
          onChange={(event) => onChange(event.target.value)}
        />
      );
    case 'number':
      return (
        <div className="flex items-center gap-1.5">
          <input
            id={`field-${field.key}`}
            type="number"
            aria-label={field.label}
            className="tactical-input min-h-0 w-24 py-1 text-right tnum"
            value={asText(value)}
            min={field.min}
            max={field.max}
            disabled={disabled}
            onChange={(event) => {
              const raw = event.target.value;
              const parsed = Number(raw);
              onChange(raw.trim() === '' || !Number.isFinite(parsed) ? null : parsed);
            }}
          />
          {field.unit ? (
            <span className="font-mono text-[10px] text-ink-faint">{field.unit}</span>
          ) : null}
        </div>
      );
    case 'resource':
      return <ResourceField {...props} />;
    case 'boolean':
      return (
        <label className="flex items-center gap-2 text-[11px] text-ink-dim">
          <input
            id={`field-${field.key}`}
            type="checkbox"
            className="h-3.5 w-3.5 accent-amber-500"
            checked={value === true}
            disabled={disabled}
            onChange={(event) => onChange(event.target.checked)}
          />
          <span className="font-mono tracking-wide uppercase">
            {value === true ? 'Yes' : 'No'}
          </span>
        </label>
      );
    case 'select':
      return (
        <select
          id={`field-${field.key}`}
          aria-label={field.label}
          className="tactical-input min-h-0 py-1"
          value={asText(value)}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">—</option>
          {(field.options ?? []).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      );
    case 'tags':
      return (
        <TagInput
          label={field.label}
          values={normalizeTags(value)}
          placeholder={field.placeholder}
          disabled={disabled}
          onChange={onChange}
        />
      );
    case 'inventory':
      return <InventoryField {...props} />;
    case 'dice_expr':
      return <DiceField {...props} />;
    case 'text':
    default:
      return (
        <input
          id={`field-${field.key}`}
          aria-label={field.label}
          className="tactical-input min-h-0 py-1 font-mono text-[12px]"
          value={asText(value)}
          disabled={disabled}
          placeholder={field.placeholder}
          onChange={(event) => onChange(event.target.value)}
        />
      );
  }
}

/** Composite controls carry their own labelled sub-inputs, so they group. */
const COMPOSITE_TYPES = ['resource', 'inventory', 'tags'];

function FieldCell({
  field,
  value,
  disabled,
  onChange,
}: ControlProps) {
  const composite = COMPOSITE_TYPES.includes(field.type);
  return (
    <div
      className="min-w-0"
      data-field-key={field.key}
      {...(composite ? { role: 'group', 'aria-label': field.label } : {})}
    >
      <div className="mb-1 flex items-baseline justify-between gap-1.5">
        {composite ? (
          <span className="tactical-label truncate text-ink-dim" title={field.key}>
            {field.label}
          </span>
        ) : (
          <label
            htmlFor={`field-${field.key}`}
            className="tactical-label truncate text-ink-dim"
            title={field.key}
          >
            {field.label}
          </label>
        )}
        <span className="shrink-0 font-mono text-[9px] tracking-wide text-ink-faint">
          {field.type}
        </span>
      </div>
      <FieldControl field={field} value={value} disabled={disabled} onChange={onChange} />
      {field.helpText ? (
        <p className="mt-1 text-[10px] leading-snug text-ink-faint">{field.helpText}</p>
      ) : null}
    </div>
  );
}

/** Fallback viewer/editor when no template is attached (or it was deleted). */
function RawDataEditor({
  data,
  disabled,
  onChange,
}: {
  data: Record<string, unknown>;
  disabled: boolean;
  onChange: (next: Record<string, unknown>) => void;
}) {
  const [rows, setRows] = useState<Array<{ key: string; value: string }>>(() =>
    Object.entries(data).map(([key, value]) => ({
      key,
      value:
        typeof value === 'string' || value === null || value === undefined
          ? String(value ?? '')
          : JSON.stringify(value),
    })),
  );
  const [draftKey, setDraftKey] = useState('');

  const emit = useCallback(
    (next: Array<{ key: string; value: string }>) => {
      setRows(next);
      const parsed: Record<string, unknown> = {};
      for (const row of next) {
        const key = row.key.trim();
        if (!key) continue;
        const raw = row.value;
        if (raw === '') {
          parsed[key] = '';
          continue;
        }
        try {
          parsed[key] = JSON.parse(raw) as unknown;
        } catch {
          parsed[key] = raw;
        }
      }
      onChange(parsed);
    },
    [onChange],
  );

  if (disabled) {
    const entries = Object.entries(data);
    if (entries.length === 0) {
      return (
        <p className="px-2 py-4 text-center font-mono text-[10px] text-ink-faint uppercase">
          No data keys
        </p>
      );
    }
    return (
      <ul className="divide-y divide-line/60">
        {entries.map(([key, value]) => (
          <li key={key} className="grid gap-1 px-2 py-1.5 sm:grid-cols-[160px_minmax(0,1fr)]">
            <span className="truncate font-mono text-[11px] text-player" title={key}>
              {key}
            </span>
            <span className="whitespace-pre-wrap break-words font-mono text-[11px] text-ink">
              {typeof value === 'string' ? value : JSON.stringify(value)}
            </span>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div>
      {rows.length === 0 ? (
        <p className="px-2 py-3 text-center font-mono text-[10px] text-ink-faint uppercase">
          No data keys yet
        </p>
      ) : (
        <ul className="divide-y divide-line/60">
          {rows.map((row, index) => (
            <li
              key={`${row.key || 'key'}-${index}`}
              className="flex items-center gap-1.5 px-1 py-1"
            >
              <input
                aria-label="Data key"
                className="tactical-input min-h-0 w-40 py-1 font-mono text-[11px] text-player"
                value={row.key}
                onChange={(event) =>
                  emit(
                    rows.map((entry, i) =>
                      i === index ? { ...entry, key: event.target.value } : entry,
                    ),
                  )
                }
              />
              <input
                aria-label="Data value"
                className="tactical-input min-h-0 flex-1 py-1 font-mono text-[11px]"
                value={row.value}
                onChange={(event) =>
                  emit(
                    rows.map((entry, i) =>
                      i === index ? { ...entry, value: event.target.value } : entry,
                    ),
                  )
                }
              />
              <button
                type="button"
                className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5 text-danger"
                aria-label={`Remove key ${row.key || index + 1}`}
                title="Remove key"
                onClick={() => emit(rows.filter((_, i) => i !== index))}
              >
                <Trash2 size={11} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="mt-1.5 flex items-center gap-1.5 border-t border-line/60 px-1 pt-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          const key = draftKey.trim();
          if (!key) return;
          emit([...rows, { key, value: '' }]);
          setDraftKey('');
        }}
      >
        <input
          aria-label="New data key"
          className="tactical-input min-h-0 w-40 py-1 font-mono text-[11px]"
          value={draftKey}
          onChange={(event) => setDraftKey(event.target.value)}
          placeholder="new_key"
        />
        <button type="submit" className="tactical-btn min-h-0 px-2 py-1">
          <Plus size={11} aria-hidden="true" />
          Add key
        </button>
      </form>
    </div>
  );
}

/* --------------------------------------------------------------------------
 * Modal
 * ------------------------------------------------------------------------ */

export function EntitySheetModal({
  campaignId,
  entity,
  templates,
  members,
  isGm,
  currentUserId,
  onClose,
  onSaved,
  onDeleted,
  onOpenVisibility,
}: EntitySheetModalProps) {
  const isNew = entity === null;
  const canEdit = isGm || (!isNew && entity?.ownerUserId === currentUserId);

  const [name, setName] = useState(entity?.name ?? '');
  const [category, setCategory] = useState<EntityCategory>(
    entity?.category ?? 'character',
  );
  const [templateId, setTemplateId] = useState<string>(entity?.templateId ?? '');
  const [portraitAssetId, setPortraitAssetId] = useState<string | null>(
    entity?.portraitAssetId ?? null,
  );
  const [data, setData] = useState<Record<string, unknown>>(entity?.data ?? {});
  const [tags, setTags] = useState<string[]>(normalizeTags(entity?.tags));
  const [gmNotes, setGmNotes] = useState<string>(entity?.gmNotes ?? '');
  const [ownerUserId, setOwnerUserId] = useState<string>(entity?.ownerUserId ?? '');
  const [tab, setTab] = useState<'sheet' | 'notes'>('sheet');
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [armedDelete, setArmedDelete] = useState(false);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const iconPreset = getTokenIcon(
    typeof data._icon === 'string' ? data._icon : null,
  );

  const template = useMemo(
    () => templates.find((candidate) => candidate.id === templateId) ?? null,
    [templates, templateId],
  );
  const sections = template?.schema ?? [];
  const showRaw = template === null;
  const extraKeys = useMemo(
    () => (template ? unmappedDataKeys(data, sections) : []),
    [data, sections, template],
  );

  function updateField(key: string, value: unknown) {
    setData((current) => {
      if (value === null || value === undefined || value === '') {
        const next = { ...current };
        delete next[key];
        return next;
      }
      return { ...current, [key]: value };
    });
  }

  function handleTemplateChange(nextId: string) {
    setTemplateId(nextId);
    const next = templates.find((candidate) => candidate.id === nextId);
    setCategory((current) =>
      next && next.category !== current ? next.category : current,
    );
    if (next) {
      setData((current) => applyTemplateDefaults(current, next.schema));
    }
  }

  async function handlePortrait(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setError(null);
    setUploading(true);
    try {
      const response = await assetsApi.upload(campaignId, file);
      setPortraitAssetId(response.asset.id);
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  /**
   * Choose a built-in tactical icon: the preset id lands in `data._icon` and a
   * rasterized PNG becomes the portrait when the browser can render one. Under
   * canvas-less runtimes (or after an upload failure) the sheet silently keeps
   * just the `data._icon` reference so the SVG data URL preview stays in charge.
   */
  function handlePickIcon(preset: TokenIconPreset) {
    setError(null);
    setIconPickerOpen(false);
    setData((current) => ({ ...current, _icon: preset.id }));
    setUploading(true);
    void (async () => {
      try {
        const blob = await renderTokenIconPngBlob(
          preset.id,
          '#12161d',
          preset.defaultAccent,
        );
        if (!blob) {
          setPortraitAssetId(null);
          return;
        }
        const file = new File([blob], `${preset.id}.png`, { type: 'image/png' });
        const response = await assetsApi.upload(campaignId, file);
        setPortraitAssetId(response.asset.id);
      } catch {
        // A failed icon rasterization upload degrades to the pure SVG preview.
        setPortraitAssetId(null);
      } finally {
        setUploading(false);
      }
    })();
  }

  function handleRemovePortrait() {
    setPortraitAssetId(null);
    setIconPickerOpen(false);
    setData((current) => {
      if (!('_icon' in current)) return current;
      const { _icon: _dropped, ...rest } = current;
      return rest;
    });
  }

  async function handleSave() {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Entity name is required.');
      return;
    }

    const payload: CreateEntityInput = {
      name: trimmed,
      templateId: templateId || null,
      portraitAssetId,
      data,
      tags,
    };
    if (isGm) {
      payload.category = category;
      payload.ownerUserId = ownerUserId || null;
      payload.gmNotes = gmNotes;
    }

    setError(null);
    setBusy(true);
    try {
      const response = entity
        ? await entitiesApi.update(campaignId, entity.id, payload)
        : await entitiesApi.create(campaignId, payload);
      onSaved(response.entity);
      onClose();
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (!entity) return;
    if (!armedDelete) {
      setArmedDelete(true);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await entitiesApi.delete(campaignId, entity.id);
      onDeleted?.(entity.id);
      onClose();
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setBusy(false);
    }
  }

  const pill = entity ? visibilityPill(entity) : null;
  const players = members.filter((member) => member.role === 'player');
  const ownerName = members.find((member) => member.userId === ownerUserId)?.username;

  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto bg-black/75 p-3 sm:p-6"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="entity-sheet-heading"
        className="tactical-panel mx-auto flex w-full max-w-4xl flex-col"
      >
        <header className="border-b border-line px-3 py-2.5">
          <div className="flex items-start gap-3">
            <div className="relative shrink-0">
              <div className="flex h-14 w-14 items-center justify-center overflow-hidden border border-line-strong bg-surface">
                {portraitAssetId ? (
                  <img
                    src={assetsApi.url(portraitAssetId)}
                    alt={`${name || 'Entity'} portrait`}
                    className="h-full w-full object-cover"
                  />
                ) : iconPreset ? (
                  <img
                    src={tokenIconDataUrl(iconPreset.id)}
                    alt={`${name || 'Entity'} icon`}
                    className="h-full w-full object-contain"
                  />
                ) : (
                  <span className="font-mono text-base font-bold tracking-wide text-ink-dim">
                    {initialsOf(name)}
                  </span>
                )}
              </div>
              {canEdit ? (
                <div className="mt-1 flex items-center justify-center gap-0.5">
                  <button
                    type="button"
                    className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5"
                    title="Upload portrait"
                    aria-label="Upload portrait"
                    disabled={uploading}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    {uploading ? (
                      <Loader2 size={10} className="animate-spin" aria-hidden="true" />
                    ) : (
                      <ImagePlus size={10} aria-hidden="true" />
                    )}
                  </button>
                  <button
                    type="button"
                    className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5"
                    title="Built-in Icon"
                    aria-label="Built-in Icon"
                    aria-expanded={iconPickerOpen}
                    disabled={uploading}
                    onClick={() => setIconPickerOpen((open) => !open)}
                  >
                    <Palette size={10} aria-hidden="true" />
                  </button>
                  {portraitAssetId || iconPreset ? (
                    <button
                      type="button"
                      className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5 text-danger"
                      title="Remove portrait"
                      aria-label="Remove portrait"
                      onClick={handleRemovePortrait}
                    >
                      <X size={10} aria-hidden="true" />
                    </button>
                  ) : null}
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    className="sr-only"
                    aria-label="Portrait image"
                    onChange={(event) => void handlePortrait(event)}
                  />
                </div>
              ) : null}
              {canEdit && iconPickerOpen ? (
                <div
                  className="absolute left-0 top-full z-20 mt-1 grid w-48 grid-cols-4 gap-1 border border-line-strong bg-panel p-1.5 shadow-lg shadow-black/50"
                  role="group"
                  aria-label="Built-in token icons"
                >
                  {TOKEN_ICONS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`flex aspect-square items-center justify-center border p-0.5 ${
                        iconPreset?.id === preset.id
                          ? 'border-gm bg-gm-soft'
                          : 'border-line hover:border-line-strong'
                      }`}
                      title={preset.label}
                      aria-label={`Use ${preset.label} icon`}
                      onClick={() => handlePickIcon(preset)}
                    >
                      <img
                        src={tokenIconDataUrl(preset.id)}
                        alt=""
                        draggable={false}
                        className="h-full w-full"
                      />
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="min-w-0 flex-1">
              <div className="mb-1 flex flex-wrap items-center gap-1.5">
                <span className="tactical-label text-gm/80">
                  {isNew ? 'New Entity' : 'Entity Sheet'}
                </span>
                <span className="tactical-badge text-ink-dim">
                  {category.toUpperCase()}
                </span>
                {pill ? (
                  <span className={`tactical-badge ${pill.className}`}>
                    {pill.label}
                  </span>
                ) : null}
                {entity?.visibleOnDisplay ? (
                  <span
                    className="tactical-badge text-success"
                    title="Visible on table display"
                  >
                    TV
                  </span>
                ) : null}
                {template ? (
                  <span className="tactical-label truncate text-player">
                    {template.name}
                  </span>
                ) : (
                  <span className="tactical-label text-ink-faint">
                    No template // raw data
                  </span>
                )}
                {ownerName ? (
                  <span className="tactical-badge text-player" title="Owner">
                    <User size={9} aria-hidden="true" />
                    {ownerName}
                  </span>
                ) : null}
              </div>

              <div className="flex flex-wrap items-end gap-2">
                <label className="min-w-[200px] flex-1">
                  <span className="tactical-label mb-0.5 block">Name</span>
                  <input
                    aria-label="Entity name"
                    className="tactical-input min-h-0 py-1 text-base font-semibold"
                    value={name}
                    disabled={!canEdit}
                    maxLength={200}
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
                {isGm ? (
                  <label className="w-32">
                    <span className="tactical-label mb-0.5 block">Category</span>
                    <select
                      aria-label="Entity category"
                      className="tactical-input min-h-0 py-1"
                      value={category}
                      onChange={(event) =>
                        setCategory(event.target.value as EntityCategory)
                      }
                    >
                      {CATEGORIES.map((option) => (
                        <option key={option} value={option}>
                          {option}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {canEdit ? (
                  <label className="w-48">
                    <span className="tactical-label mb-0.5 block">Template</span>
                    <select
                      aria-label="Entity template"
                      className="tactical-input min-h-0 py-1"
                      value={templateId}
                      onChange={(event) => handleTemplateChange(event.target.value)}
                    >
                      <option value="">— none (raw data) —</option>
                      {templates.map((candidate) => (
                        <option key={candidate.id} value={candidate.id}>
                          {candidate.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <h2 className="sr-only" id="entity-sheet-heading">
                  {name || 'Untitled entity'}
                </h2>
              </div>

              <div className="mt-2">
                <span className="tactical-label mb-1 block">Tags &amp; conditions</span>
                {canEdit ? (
                  <TagInput
                    label="Entity tags"
                    values={tags}
                    disabled={false}
                    accent="gm"
                    placeholder="wounded, hidden, alerted…"
                    onChange={setTags}
                  />
                ) : (
                  <div className="flex flex-wrap gap-1">
                    {tags.length === 0 ? (
                      <span className="font-mono text-[11px] text-ink-faint">—</span>
                    ) : (
                      tags.map((tag) => (
                        <span key={tag} className="tactical-badge text-player">
                          {tag}
                        </span>
                      ))
                    )}
                  </div>
                )}
              </div>
            </div>

            <button
              type="button"
              className="tactical-btn tactical-btn-ghost min-h-0 shrink-0 px-1.5 py-1"
              title="Close entity sheet"
              aria-label="Close entity sheet"
              onClick={onClose}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="flex items-center gap-1 border-b border-line bg-surface/60 px-3 py-1.5">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'sheet'}
            className={`tactical-btn min-h-0 px-2 py-1 ${
              tab === 'sheet' ? 'tactical-btn-player' : 'tactical-btn-ghost'
            }`}
            onClick={() => setTab('sheet')}
          >
            {showRaw ? (
              <FileJson size={11} aria-hidden="true" />
            ) : (
              <Layers size={11} aria-hidden="true" />
            )}
            Sheet
          </button>
          {isGm ? (
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'notes'}
              className={`tactical-btn min-h-0 px-2 py-1 ${
                tab === 'notes' ? 'tactical-btn-gm' : 'tactical-btn-ghost'
              }`}
              onClick={() => setTab('notes')}
            >
              <StickyNote size={11} aria-hidden="true" />
              GM Notes
            </button>
          ) : null}
          <span className="ml-auto flex items-center gap-1.5">
            {showRaw ? (
              <span className="tactical-label text-ink-faint">
                key / value editor
              </span>
            ) : (
              <span className="tactical-label text-ink-faint">
                {sections.length} section{sections.length === 1 ? '' : 's'}
              </span>
            )}
          </span>
        </div>

        <div className="max-h-[60vh] min-h-0 overflow-y-auto px-3 py-2.5">
          {tab === 'notes' && isGm ? (
            <div className="grid gap-2">
              <div className="flex items-center gap-1.5 border border-gm/40 bg-gm-soft px-2 py-1">
                <Shield size={12} className="text-gm" aria-hidden="true" />
                <span className="tactical-label text-gm">
                  Private GM notes // never sent to players or displays
                </span>
              </div>
              <textarea
                aria-label="GM notes"
                className="tactical-input min-h-[220px] resize-y text-[12px] leading-relaxed"
                value={gmNotes}
                onChange={(event) => setGmNotes(event.target.value)}
                placeholder="Secret motivations, loot tables, behind-the-screen reminders…"
              />
              {isGm && players.length > 0 ? (
                <label className="w-64">
                  <span className="tactical-label mb-1 block">Owner (player)</span>
                  <select
                    aria-label="Entity owner"
                    className="tactical-input min-h-0 py-1"
                    value={ownerUserId}
                    onChange={(event) => setOwnerUserId(event.target.value)}
                  >
                    <option value="">— unassigned —</option>
                    {players.map((member) => (
                      <option key={member.userId} value={member.userId}>
                        {member.username}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>
          ) : (
            <div className="grid gap-3">
              {showRaw ? (
                <section className="tactical-panel-raised">
                  <div className="flex items-center justify-between border-b border-line px-2 py-1.5">
                    <h3 className="tactical-label">Raw entity data</h3>
                    <span className="font-mono text-[9px] text-ink-faint">
                      data_json
                    </span>
                  </div>
                  <div className="px-1 py-1">
                    <RawDataEditor
                      data={data}
                      disabled={!canEdit}
                      onChange={setData}
                    />
                  </div>
                </section>
              ) : (
                sections.map((section) => (
                  <section key={section.id} className="tactical-panel-raised">
                    <div className="flex items-center justify-between border-b border-line px-2 py-1.5">
                      <h3 className="tactical-label">{section.title}</h3>
                      <span className="font-mono text-[9px] text-ink-faint">
                        {section.fields.length} field
                        {section.fields.length === 1 ? '' : 's'}
                      </span>
                    </div>
                    <div
                      className={`grid gap-2.5 px-2 py-2 ${columnsClass(section.columns)}`}
                    >
                      {section.fields.length === 0 ? (
                        <p className="text-[11px] text-ink-faint">
                          This section declares no fields.
                        </p>
                      ) : (
                        section.fields.map((field) => (
                          <FieldCell
                            key={field.key}
                            field={field}
                            value={data[field.key]}
                            disabled={!canEdit}
                            onChange={(value) => updateField(field.key, value)}
                          />
                        ))
                      )}
                    </div>
                  </section>
                ))
              )}

              {extraKeys.length > 0 ? (
                <section className="tactical-panel">
                  <div className="flex items-center justify-between border-b border-line px-2 py-1.5">
                    <h3 className="tactical-label text-ink-faint">
                      Keys not in the template
                    </h3>
                    <Tags size={11} className="text-ink-faint" aria-hidden="true" />
                  </div>
                  <ul className="divide-y divide-line/60">
                    {extraKeys.map((key) => (
                      <li
                        key={key}
                        className="grid gap-1 px-2 py-1 sm:grid-cols-[160px_minmax(0,1fr)]"
                      >
                        <span className="truncate font-mono text-[11px] text-warning">
                          {key}
                        </span>
                        <span className="whitespace-pre-wrap break-words font-mono text-[11px] text-ink-dim">
                          {typeof data[key] === 'string'
                            ? String(data[key])
                            : JSON.stringify(data[key])}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
            </div>
          )}
        </div>

        {error ? (
          <div
            role="alert"
            className="flex items-center gap-2 border-t border-danger/40 bg-danger-soft px-3 py-1.5 text-[11px] text-danger"
          >
            <AlertTriangle size={12} aria-hidden="true" />
            {error}
          </div>
        ) : null}

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-surface/60 px-3 py-2">
          <span className="flex items-center gap-2 font-mono text-[9px] tracking-wide text-ink-faint uppercase">
            {canEdit ? null : (
              <span className="tactical-label text-player">Read only</span>
            )}
            {entity ? (
              <span>updated {new Date(entity.updatedAt).toLocaleString()}</span>
            ) : (
              <span>unsaved entity</span>
            )}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {isGm && entity && onOpenVisibility ? (
              <button
                type="button"
                className="tactical-btn min-h-0 px-2 py-1"
                title="Set visibility"
                onClick={() => onOpenVisibility(entity)}
              >
                <Eye size={12} aria-hidden="true" />
                Visibility
              </button>
            ) : null}
            {isGm && entity && onDeleted ? (
              <button
                type="button"
                className={`tactical-btn min-h-0 px-2 py-1 ${
                  armedDelete ? 'text-danger' : 'tactical-btn-ghost'
                }`}
                title={armedDelete ? 'Confirm delete entity' : 'Delete entity'}
                onClick={() => void handleDelete()}
                disabled={busy}
              >
                <Trash2 size={12} aria-hidden="true" />
                {armedDelete ? 'Confirm delete' : 'Delete'}
              </button>
            ) : null}
            <button
              type="button"
              className="tactical-btn min-h-0 px-2 py-1"
              onClick={onClose}
              disabled={busy}
            >
              Cancel
            </button>
            <button
              type="button"
              className={`tactical-btn ${isGm ? 'tactical-btn-gm' : 'tactical-btn-player'}`}
              onClick={() => void handleSave()}
              disabled={busy || !canEdit}
            >
              {busy ? (
                <Loader2 size={12} className="animate-spin" aria-hidden="true" />
              ) : (
                <Save size={12} aria-hidden="true" />
              )}
              {isNew ? 'Create entity' : 'Save sheet'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
