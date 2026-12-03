/**
 * GM entity-template editor (spec Section 3, `TemplateSection[]` contract).
 *
 * Zero RPG rules are hardcoded: a template is nothing but a JSON schema of
 * sections and typed fields. This modal offers an interactive builder
 * (sections, columns, fields, constraints) plus a raw JSON tab for power users,
 * and can clone any existing preset/template as a starting point.
 */

import { useMemo, useState, type ChangeEvent } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Braces,
  Check,
  Layers,
  Loader2,
  Plus,
  Save,
  Shield,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import type {
  EntityCategory,
  EntityTemplateDTO,
  FieldType,
  TemplateField,
  TemplateSection,
} from '@rpg-manager/shared';
import { ApiError, templatesApi } from '../../api/client';

export interface TemplateEditorModalProps {
  campaignId: string;
  /** All templates of the campaign; used for the clone picker + id checks. */
  templates: EntityTemplateDTO[];
  /** Existing template to edit; `null`/omitted creates a fresh template. */
  initialTemplate?: EntityTemplateDTO | null;
  onClose: () => void;
  onSaved: (template: EntityTemplateDTO) => void;
  onDeleted?: (id: string) => void;
}

const CATEGORIES: EntityCategory[] = [
  'character',
  'npc',
  'item',
  'location',
  'faction',
  'custom',
];

const FIELD_TYPES: FieldType[] = [
  'text',
  'textarea',
  'number',
  'resource',
  'boolean',
  'select',
  'tags',
  'inventory',
  'dice_expr',
];

const COLUMN_OPTIONS: Array<1 | 2 | 3> = [1, 2, 3];

/** Field types that expose numeric constraints in the builder. */
const CONSTRAINED_TYPES: FieldType[] = ['number', 'resource'];

/* --------------------------------------------------------------------------
 * Draft model: string-backed inputs keep the builder controlled and lossless.
 * Any schema key the builder does not know about (placeholder, helpText,
 * defaultValue, ...) is preserved verbatim in `extra`.
 * ------------------------------------------------------------------------ */

interface DraftField {
  key: string;
  label: string;
  type: FieldType;
  optionsText: string;
  unit: string;
  min: string;
  max: string;
  /** Schema keys the builder has no control for, preserved verbatim. */
  placeholder?: string;
  helpText?: string;
  defaultValue?: unknown;
}

interface DraftSection {
  id: string;
  title: string;
  columns: 1 | 2 | 3;
  fields: DraftField[];
}

let idSequence = 0;

function nextId(prefix: string): string {
  idSequence += 1;
  return `${prefix}-${idSequence.toString(36)}${Math.random()
    .toString(36)
    .slice(2, 6)}`;
}

/** Canonical `^[a-zA-Z0-9_]+$` field slug. */
export function slugifyFieldKey(value: string): string {
  const slug = value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '');
  return slug || 'field';
}

function numberToText(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

function textToNumber(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function toDraftField(field: TemplateField): DraftField {
  return {
    key: field.key,
    label: field.label,
    type: FIELD_TYPES.includes(field.type) ? field.type : 'text',
    optionsText: Array.isArray(field.options) ? field.options.join(', ') : '',
    unit: typeof field.unit === 'string' ? field.unit : '',
    min: numberToText(field.min),
    max: numberToText(field.max),
    ...(typeof field.placeholder === 'string'
      ? { placeholder: field.placeholder }
      : {}),
    ...(typeof field.helpText === 'string' ? { helpText: field.helpText } : {}),
    ...(field.defaultValue === undefined
      ? {}
      : { defaultValue: field.defaultValue }),
  };
}

function toDraftSection(section: Partial<TemplateSection>): DraftSection {
  return {
    id: typeof section.id === 'string' && section.id ? section.id : nextId('sec'),
    title: typeof section.title === 'string' ? section.title : 'Section',
    columns: section.columns === 2 || section.columns === 3 ? section.columns : 1,
    fields: Array.isArray(section.fields) ? section.fields.map(toDraftField) : [],
  };
}

function toDrafts(sections: TemplateSection[]): DraftSection[] {
  return sections.map((section) => toDraftSection(section));
}

function fromDraftField(field: DraftField): TemplateField {
  const key = field.key.trim();
  const draft: TemplateField = {
    key: /^[a-zA-Z0-9_]+$/.test(key) ? key : slugifyFieldKey(key || field.label),
    label: field.label.trim() || key,
    type: field.type,
  };
  if (field.type === 'select') draft.options = splitOptions(field.optionsText);
  const unit = field.unit.trim();
  if (unit) draft.unit = unit;
  if (CONSTRAINED_TYPES.includes(field.type)) {
    const min = textToNumber(field.min);
    const max = textToNumber(field.max);
    if (min !== undefined) draft.min = min;
    if (max !== undefined) draft.max = max;
  }
  if (typeof field.placeholder === 'string') draft.placeholder = field.placeholder;
  if (typeof field.helpText === 'string') draft.helpText = field.helpText;
  if (field.defaultValue !== undefined) draft.defaultValue = field.defaultValue;
  return draft;
}

function fromDrafts(sections: DraftSection[]): TemplateSection[] {
  return sections.map((section) => ({
    id: section.id,
    title: section.title,
    columns: section.columns,
    fields: section.fields.map(fromDraftField),
  }));
}

export function splitOptions(text: string): string[] {
  return text
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Parses raw-JSON tab text into sections; throws on anything unusable. */
export function parseSectionsJson(text: string): TemplateSection[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const parsed: unknown = JSON.parse(trimmed);
  if (!Array.isArray(parsed)) {
    throw new Error('Schema must be a JSON array of sections.');
  }
  return parsed.map((rawSection, sectionIndex) => {
    if (!rawSection || typeof rawSection !== 'object') {
      throw new Error(`Section ${sectionIndex + 1} is not an object.`);
    }
    const section = rawSection as Record<string, unknown>;
    const rawFields = Array.isArray(section.fields) ? section.fields : [];
    const fields: TemplateField[] = rawFields.map((rawField, fieldIndex) => {
      if (!rawField || typeof rawField !== 'object') {
        throw new Error(
          `Field ${fieldIndex + 1} in section ${sectionIndex + 1} is not an object.`,
        );
      }
      const field = rawField as Record<string, unknown>;
      const key = typeof field.key === 'string' ? field.key.trim() : '';
      if (!/^[a-zA-Z0-9_]+$/.test(key)) {
        throw new Error(
          `Field ${fieldIndex + 1} in section ${sectionIndex + 1} needs a key of [a-zA-Z0-9_].`,
        );
      }
      const type =
        typeof field.type === 'string' &&
        (FIELD_TYPES as string[]).includes(field.type)
          ? (field.type as FieldType)
          : 'text';
      const restored: Record<string, unknown> = {
        ...field,
        key,
        label: typeof field.label === 'string' && field.label ? field.label : key,
        type,
      };
      return restored as unknown as TemplateField;
    });

    const columns =
      section.columns === 2 || section.columns === 3 ? section.columns : 1;
    return {
      id:
        typeof section.id === 'string' && section.id
          ? section.id
          : nextId(`sec-${sectionIndex + 1}`),
      title: typeof section.title === 'string' ? section.title : `Section ${sectionIndex + 1}`,
      columns: columns as 1 | 2 | 3,
      fields,
    };
  });
}

/** First unused slug of the form `base`, `base_2`, `base_3`, ... */
function uniqueKey(base: string, taken: string[]): string {
  if (!taken.includes(base)) return base;
  let index = 2;
  while (taken.includes(`${base}_${index}`)) index += 1;
  return `${base}_${index}`;
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'The operation failed. Please try again.';
}

function newField(): DraftField {
  return {
    key: '',
    label: '',
    type: 'text',
    optionsText: '',
    unit: '',
    min: '',
    max: '',
  };
}

function newSection(title = 'New Section'): DraftSection {
  return { id: nextId('sec'), title, columns: 1, fields: [newField()] };
}

function move<T>(items: T[], index: number, delta: number): T[] {
  const target = index + delta;
  if (target < 0 || target >= items.length) return items;
  const next = items.slice();
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item as T);
  return next;
}

export function TemplateEditorModal({
  campaignId,
  templates,
  initialTemplate = null,
  onClose,
  onSaved,
  onDeleted,
}: TemplateEditorModalProps) {
  const isEdit = Boolean(initialTemplate?.id);

  const [name, setName] = useState(initialTemplate?.name ?? '');
  const [category, setCategory] = useState<EntityCategory>(
    initialTemplate?.category ?? 'character',
  );
  const [description, setDescription] = useState(initialTemplate?.description ?? '');
  const [sections, setSections] = useState<DraftSection[]>(() =>
    initialTemplate?.schema?.length
      ? toDrafts(initialTemplate.schema)
      : [newSection('Core')],
  );
  const [tab, setTab] = useState<'builder' | 'json'>('builder');
  const [jsonText, setJsonText] = useState(() =>
    JSON.stringify(initialTemplate?.schema ?? [], null, 2),
  );
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [armedDelete, setArmedDelete] = useState(false);
  const [copiedSource, setCopiedSource] = useState(false);

  const fieldCount = useMemo(
    () => sections.reduce((total, section) => total + section.fields.length, 0),
    [sections],
  );
  const duplicateKeys = useMemo(() => {
    const seen = new Set<string>();
    const dupes = new Set<string>();
    for (const section of sections) {
      for (const field of section.fields) {
        const key = field.key.trim();
        if (!key) continue;
        if (seen.has(key)) dupes.add(key);
        seen.add(key);
      }
    }
    return [...dupes];
  }, [sections]);

  function openJsonTab() {
    setJsonText(JSON.stringify(fromDrafts(sections), null, 2));
    setJsonError(null);
    setTab('json');
  }

  function openBuilderTab() {
    try {
      setSections(toDrafts(parseSectionsJson(jsonText)));
      setJsonError(null);
      setTab('builder');
    } catch (caught) {
      setJsonError(messageOf(caught));
    }
  }

  function handleApplyJson() {
    try {
      setSections(toDrafts(parseSectionsJson(jsonText)));
      setJsonError(null);
    } catch (caught) {
      setJsonError(messageOf(caught));
    }
  }

  function updateSection(id: string, patch: Partial<DraftSection>) {
    setSections((current) =>
      current.map((section) =>
        section.id === id ? { ...section, ...patch } : section,
      ),
    );
  }

  function updateField(
    sectionId: string,
    index: number,
    patch: Partial<DraftField>,
  ) {
    setSections((current) =>
      current.map((section) =>
        section.id !== sectionId
          ? section
          : {
              ...section,
              fields: section.fields.map((field, fieldIndex) =>
                fieldIndex === index ? { ...field, ...patch } : field,
              ),
            },
      ),
    );
  }

  function addSection() {
    setSections((current) => [...current, newSection(`Section ${current.length + 1}`)]);
  }

  function removeSection(id: string) {
    setSections((current) => current.filter((section) => section.id !== id));
  }

  function addField(sectionId: string) {
    setSections((current) =>
      current.map((section) =>
        section.id === sectionId
          ? { ...section, fields: [...section.fields, newField()] }
          : section,
      ),
    );
  }

  /** Derives a field key from its label while the key is still untouched. */
  function handleLabelChange(sectionId: string, index: number, label: string) {
    setSections((current) =>
      current.map((section) => {
        if (section.id !== sectionId) return section;
        const taken = current
          .flatMap((entry) => entry.fields.map((field) => field.key.trim()))
          .filter(Boolean);
        return {
          ...section,
          fields: section.fields.map((field, fieldIndex) => {
            if (fieldIndex !== index) return field;
            const own = field.key.trim();
            const others = taken.filter((key) => key !== own);
            return {
              ...field,
              label,
              key: own || uniqueKey(slugifyFieldKey(label), others),
            };
          }),
        };
      }),
    );
  }

  /** Fills in every missing field key from its label. */
  function autoSlugKeys() {
    setSections((current) => {
      const taken = current
        .flatMap((section) => section.fields.map((field) => field.key.trim()))
        .filter(Boolean);
      const assigned = taken.slice();
      return current.map((section) => ({
        ...section,
        fields: section.fields.map((field) => {
          if (field.key.trim()) return field;
          const key = uniqueKey(slugifyFieldKey(field.label), assigned);
          assigned.push(key);
          return { ...field, key };
        }),
      }));
    });
  }

  function removeField(sectionId: string, index: number) {
    setSections((current) =>
      current.map((section) =>
        section.id === sectionId
          ? { ...section, fields: section.fields.filter((_, i) => i !== index) }
          : section,
      ),
    );
  }

  function cloneFrom(templateId: string) {
    const source = templates.find((template) => template.id === templateId);
    if (!source) {
      setName('');
      setDescription('');
      return;
    }
    setName(source.name ? `Copy of ${source.name}` : 'New Template');
    setCategory(source.category);
    setDescription(source.description);
    setSections(
      source.schema.length ? toDrafts(source.schema) : [newSection('Core')],
    );
    setJsonText(JSON.stringify(source.schema, null, 2));
    setCopiedSource(true);
  }

  async function handleSave() {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('Template name is required.');
      setTab('builder');
      return;
    }
    for (const section of sections) {
      for (const field of section.fields) {
        const key = field.key.trim();
        if (!field.label.trim() || !key) {
          setError('Every field needs a label and a slug key.');
          setTab('builder');
          return;
        }
        if (!/^[a-zA-Z0-9_]+$/.test(key)) {
          setError(`Field key "${key}" must match [a-zA-Z0-9_].`);
          setTab('builder');
          return;
        }
      }
    }
    if (duplicateKeys.length > 0) {
      setError(`Duplicate field keys: ${duplicateKeys.join(', ')}.`);
      setTab('builder');
      return;
    }

    let schema: TemplateSection[];
    try {
      schema = tab === 'json' ? parseSectionsJson(jsonText) : fromDrafts(sections);
    } catch (caught) {
      setJsonError(messageOf(caught));
      setTab('json');
      return;
    }

    setError(null);
    setBusy(true);
    try {
      const input = {
        name: trimmedName,
        category,
        description: description.trim(),
        schema,
      };
      const response = isEdit && initialTemplate
        ? await templatesApi.update(campaignId, initialTemplate.id, input)
        : await templatesApi.create(campaignId, input);
      onSaved(response.template);
      onClose();
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (!initialTemplate) return;
    if (!armedDelete) {
      setArmedDelete(true);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await templatesApi.delete(campaignId, initialTemplate.id);
      onDeleted?.(initialTemplate.id);
      onClose();
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto bg-black/70 p-3 sm:p-6"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="template-editor-title"
        className="tactical-panel mx-auto flex w-full max-w-5xl flex-col"
      >
        <header className="flex items-start justify-between gap-3 border-b border-line px-3 py-2.5">
          <div className="min-w-0">
            <div className="mb-1 flex items-center gap-2">
              <Layers size={13} className="text-gm" aria-hidden="true" />
              <span className="tactical-label text-gm/80">
                {isEdit ? 'Edit Template' : 'New Template'}
              </span>
              {initialTemplate?.isPreset ? (
                <span className="tactical-badge text-player">Preset</span>
              ) : null}
            </div>
            <h2
              id="template-editor-title"
              className="truncate text-base font-semibold tracking-tight"
            >
              {name.trim() || 'Untitled Template'}
            </h2>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <span className="tactical-label hidden sm:inline">
              {sections.length} section{sections.length === 1 ? '' : 's'} //{' '}
              {fieldCount} field{fieldCount === 1 ? '' : 's'}
            </span>
            <button
              type="button"
              className="tactical-btn tactical-btn-ghost min-h-0 px-1.5 py-1"
              onClick={onClose}
              title="Close template editor"
              aria-label="Close template editor"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="grid gap-2.5 border-b border-line bg-surface/60 px-3 py-2.5 md:grid-cols-[minmax(0,1fr)_170px_minmax(0,1fr)]">
          <label className="block">
            <span className="tactical-label mb-1 block">Template name</span>
            <input
              aria-label="Template name"
              className="tactical-input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Grimdark Survivor"
              maxLength={120}
            />
          </label>
          <label className="block">
            <span className="tactical-label mb-1 block">Category</span>
            <select
              aria-label="Template category"
              className="tactical-input"
              value={category}
              onChange={(event) =>
                setCategory(event.target.value as EntityCategory)
              }
            >
              {CATEGORIES.map((option) => (
                <option key={option} value={option}>
                  {option.toUpperCase()}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="tactical-label mb-1 block">
              {isEdit ? 'Source template (copy layout into a new one)' : 'Clone from'}
            </span>
            <select
              aria-label="Clone from template"
              className="tactical-input"
              value=""
              disabled={isEdit || templates.length === 0}
              onChange={(event) => cloneFrom(event.target.value)}
            >
              <option value="">
                {templates.length === 0 ? '— no templates —' : '— blank template —'}
              </option>
              {templates.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name} ({template.category})
                </option>
              ))}
            </select>
          </label>
          <label className="block md:col-span-3">
            <span className="tactical-label mb-1 block">Description</span>
            <input
              aria-label="Template description"
              className="tactical-input"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="What this sheet is for. Purely informational."
            />
          </label>
        </div>

        <div
          className="flex items-center gap-1 border-b border-line px-3 py-1.5"
          role="tablist"
          aria-label="Template editor mode"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'builder'}
            className={`tactical-btn min-h-0 px-2 py-1 ${
              tab === 'builder' ? 'tactical-btn-gm' : 'tactical-btn-ghost'
            }`}
            onClick={tab === 'json' ? openBuilderTab : () => setTab('builder')}
          >
            <Layers size={11} aria-hidden="true" />
            Builder
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'json'}
            className={`tactical-btn min-h-0 px-2 py-1 ${
              tab === 'json' ? 'tactical-btn-gm' : 'tactical-btn-ghost'
            }`}
            onClick={tab === 'builder' ? openJsonTab : () => setTab('json')}
          >
            <Braces size={11} aria-hidden="true" />
            Raw JSON
          </button>
          {duplicateKeys.length > 0 ? (
            <span className="tactical-badge ml-auto text-danger">
              Duplicate keys: {duplicateKeys.join(', ')}
            </span>
          ) : null}
        </div>

        <div className="max-h-[62vh] min-h-0 overflow-y-auto px-3 py-2.5">
          {tab === 'builder' ? (
            <div className="grid gap-2.5">
              {sections.map((section, sectionIndex) => (
                <section
                  key={section.id}
                  className="tactical-panel-raised"
                  data-section-id={section.id}
                >
                  <div className="flex flex-wrap items-center gap-1.5 border-b border-line px-2 py-1.5">
                    <input
                      aria-label="Section title"
                      className="tactical-input min-h-0 w-52 flex-1 py-1 font-semibold"
                      value={section.title}
                      onChange={(event) =>
                        updateSection(section.id, { title: event.target.value })
                      }
                      placeholder="Section title"
                      maxLength={80}
                    />
                    <label className="flex items-center gap-1">
                      <span className="tactical-label">Cols</span>
                      <select
                        aria-label="Section columns"
                        className="tactical-input min-h-0 w-[64px] py-1"
                        value={section.columns}
                        onChange={(event) =>
                          updateSection(section.id, {
                            columns: Number(event.target.value) as 1 | 2 | 3,
                          })
                        }
                      >
                        {COLUMN_OPTIONS.map((option) => (
                          <option key={option} value={option}>
                            {option}
                          </option>
                        ))}
                      </select>
                    </label>
                    <span className="flex items-center gap-0.5">
                      <button
                        type="button"
                        className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5"
                        title="Move section up"
                        aria-label="Move section up"
                        disabled={sectionIndex === 0}
                        onClick={() =>
                          setSections((current) => move(current, sectionIndex, -1))
                        }
                      >
                        <ArrowUp size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5"
                        title="Move section down"
                        aria-label="Move section down"
                        disabled={sectionIndex === sections.length - 1}
                        onClick={() =>
                          setSections((current) => move(current, sectionIndex, 1))
                        }
                      >
                        <ArrowDown size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5 text-danger"
                        title="Remove section"
                        aria-label="Remove section"
                        disabled={sections.length === 1 && section.fields.length === 0}
                        onClick={() => removeSection(section.id)}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </span>
                  </div>

                  <div className="divide-y divide-line/70">
                    {section.fields.length === 0 ? (
                      <p className="px-2 py-3 text-[11px] text-ink-faint">
                        No fields in this section yet.
                      </p>
                    ) : (
                      section.fields.map((field, fieldIndex) => (
                        <div
                          key={`${section.id}-${fieldIndex}`}
                          className="grid gap-1.5 px-2 py-2 md:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)_140px_auto] md:items-start"
                        >
                          <label className="block">
                            <span className="tactical-label mb-0.5 block">Label</span>
                            <input
                              aria-label="Field label"
                              className="tactical-input min-h-0 py-1"
                              value={field.label}
                              onChange={(event) =>
                                handleLabelChange(
                                  section.id,
                                  fieldIndex,
                                  event.target.value,
                                )
                              }
                              placeholder="Hit Points"
                            />
                          </label>
                          <label className="block">
                            <span className="tactical-label mb-0.5 block">
                              Key (slug)
                            </span>
                            <input
                              aria-label="Field key"
                              className="tactical-input min-h-0 py-1 font-mono"
                              value={field.key}
                              onChange={(event) =>
                                updateField(section.id, fieldIndex, {
                                  key: event.target.value.replace(/[^a-zA-Z0-9_]/g, '_'),
                                })
                              }
                              placeholder="hit_points"
                              spellCheck={false}
                            />
                          </label>
                          <label className="block">
                            <span className="tactical-label mb-0.5 block">Type</span>
                            <select
                              aria-label="Field type"
                              className="tactical-input min-h-0 py-1"
                              value={field.type}
                              onChange={(event) =>
                                updateField(section.id, fieldIndex, {
                                  type: event.target.value as FieldType,
                                })
                              }
                            >
                              {FIELD_TYPES.map((option) => (
                                <option key={option} value={option}>
                                  {option}
                                </option>
                              ))}
                            </select>
                          </label>
                          <span className="flex items-center gap-0.5 pt-4">
                            <button
                              type="button"
                              className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5"
                              title="Move field up"
                              aria-label="Move field up"
                              disabled={fieldIndex === 0}
                              onClick={() => {
                                setSections((current) =>
                                  current.map((entry) =>
                                    entry.id === section.id
                                      ? {
                                          ...entry,
                                          fields: move(entry.fields, fieldIndex, -1),
                                        }
                                      : entry,
                                  ),
                                );
                              }}
                            >
                              <ArrowUp size={12} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5"
                              title="Move field down"
                              aria-label="Move field down"
                              disabled={fieldIndex === section.fields.length - 1}
                              onClick={() => {
                                setSections((current) =>
                                  current.map((entry) =>
                                    entry.id === section.id
                                      ? {
                                          ...entry,
                                          fields: move(entry.fields, fieldIndex, 1),
                                        }
                                      : entry,
                                  ),
                                );
                              }}
                            >
                              <ArrowDown size={12} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5 text-danger"
                              title="Remove field"
                              aria-label="Remove field"
                              onClick={() => removeField(section.id, fieldIndex)}
                            >
                              <Trash2 size={12} aria-hidden="true" />
                            </button>
                          </span>

                          {field.type === 'select' ||
                          CONSTRAINED_TYPES.includes(field.type) ? (
                            <div className="grid gap-1.5 md:col-span-4 sm:grid-cols-3">
                              {field.type === 'select' ? (
                                <label className="block sm:col-span-3">
                                  <span className="tactical-label mb-0.5 block">
                                    Options (comma separated)
                                  </span>
                                  <input
                                    aria-label="Field options"
                                    className="tactical-input min-h-0 py-1 font-mono"
                                    value={field.optionsText}
                                    onChange={(event) =>
                                      updateField(section.id, fieldIndex, {
                                        optionsText: event.target.value,
                                      })
                                    }
                                    placeholder="Light, Medium, Heavy"
                                  />
                                </label>
                              ) : null}
                              {CONSTRAINED_TYPES.includes(field.type) ? (
                                <>
                                  <label className="block">
                                    <span className="tactical-label mb-0.5 block">
                                      Unit
                                    </span>
                                    <input
                                      aria-label="Field unit"
                                      className="tactical-input min-h-0 py-1"
                                      value={field.unit}
                                      onChange={(event) =>
                                        updateField(section.id, fieldIndex, {
                                          unit: event.target.value,
                                        })
                                      }
                                      placeholder="kg"
                                    />
                                  </label>
                                  <label className="block">
                                    <span className="tactical-label mb-0.5 block">Min</span>
                                    <input
                                      type="number"
                                      aria-label="Field minimum"
                                      className="tactical-input min-h-0 py-1 tnum"
                                      value={field.min}
                                      onChange={(event) =>
                                        updateField(section.id, fieldIndex, {
                                          min: event.target.value,
                                        })
                                      }
                                    />
                                  </label>
                                  <label className="block">
                                    <span className="tactical-label mb-0.5 block">Max</span>
                                    <input
                                      type="number"
                                      aria-label="Field maximum"
                                      className="tactical-input min-h-0 py-1 tnum"
                                      value={field.max}
                                      onChange={(event) =>
                                        updateField(section.id, fieldIndex, {
                                          max: event.target.value,
                                        })
                                      }
                                    />
                                  </label>
                                </>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      ))
                    )}
                  </div>

                  <div className="flex justify-end border-t border-line px-2 py-1.5">
                    <button
                      type="button"
                      className="tactical-btn min-h-0 px-2 py-1"
                      onClick={() => addField(section.id)}
                    >
                      <Plus size={11} aria-hidden="true" />
                      Add field
                    </button>
                  </div>
                </section>
              ))}

              <button
                type="button"
                className="tactical-btn justify-self-start"
                onClick={addSection}
              >
                <Plus size={12} aria-hidden="true" />
                Add section
              </button>
            </div>
          ) : (
            <div className="grid gap-2">
              <div className="flex items-center justify-between">
                <span className="tactical-label">
                  schema // TemplateSection[]
                </span>
                <button
                  type="button"
                  className="tactical-btn min-h-0 px-2 py-1"
                  onClick={handleApplyJson}
                >
                  <Check size={11} aria-hidden="true" />
                  Apply JSON
                </button>
              </div>
              <textarea
                aria-label="Template schema JSON"
                className="tactical-input min-h-[46vh] resize-y font-mono text-[11px] leading-relaxed"
                value={jsonText}
                onChange={(event: ChangeEvent<HTMLTextAreaElement>) => {
                  setJsonText(event.target.value);
                  setJsonError(null);
                }}
                spellCheck={false}
              />
              {jsonError ? (
                <div role="alert" className="flex items-center gap-1.5 text-[11px] text-danger">
                  <AlertTriangle size={12} aria-hidden="true" />
                  {jsonError}
                </div>
              ) : (
                <p className="text-[11px] text-ink-faint">
                  Field keys must match{' '}
                  <code className="font-mono text-player">[a-zA-Z0-9_]</code>. Types:{' '}
                  {FIELD_TYPES.join(', ')}.
                </p>
              )}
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
          <div className="flex items-center gap-1.5">
            {copiedSource ? (
              <span className="tactical-label text-player">Cloned layout</span>
            ) : null}
            <span className="flex items-center gap-1 font-mono text-[9px] tracking-wide text-ink-faint uppercase">
              <Shield size={10} className="text-gm" aria-hidden="true" />
              GM only
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {isEdit && onDeleted ? (
              <button
                type="button"
                className={`tactical-btn min-h-0 px-2 py-1 ${
                  armedDelete ? 'text-danger' : 'tactical-btn-ghost'
                }`}
                onClick={() => void handleDelete()}
                disabled={busy}
                title={armedDelete ? 'Confirm delete template' : 'Delete template'}
              >
                <Trash2 size={12} aria-hidden="true" />
                {armedDelete ? 'Confirm delete' : 'Delete'}
              </button>
            ) : null}
            <button
              type="button"
              className="tactical-btn tactical-btn-ghost min-h-0 px-2 py-1"
              onClick={autoSlugKeys}
              title="Derive missing field keys from their labels"
            >
              <Wand2 size={12} aria-hidden="true" />
              Auto-slug keys
            </button>
            <button
              type="button"
              className="tactical-btn tactical-btn-ghost min-h-0 px-2 py-1"
              onClick={onClose}
              disabled={busy}
            >
              Cancel
            </button>
            <button
              type="button"
              className="tactical-btn tactical-btn-gm"
              onClick={() => void handleSave()}
              disabled={busy}
            >
              {busy ? (
                <Loader2 size={12} className="animate-spin" aria-hidden="true" />
              ) : (
                <Save size={12} aria-hidden="true" />
              )}
              {isEdit ? 'Save template' : 'Create template'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
