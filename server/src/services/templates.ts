/**
 * Entity templates (spec Section 3 `entity_templates`, Section 4 template
 * routes, and the "zero hardcoded RPG rules" invariant 2).
 *
 * A template is nothing but a validated `TemplateSection[]` — this service is
 * the single place that decides whether a schema is legal before it can reach
 * the database, so a malformed sheet can never be rendered by the client.
 */

import type {
  EntityCategory,
  EntityTemplateDTO,
  FieldType,
  TemplateField,
  TemplateSection,
} from '@rpg-manager/shared';
import { generateId } from '../auth/crypto.js';
import {
  boolToSql,
  jsonToSql,
  optionalText,
  parseJson,
  sqlToBool,
  text,
  type Database,
  type SqlRow,
  type SqlValue,
} from '../db/sqlite.js';

export const ENTITY_CATEGORIES: readonly EntityCategory[] = [
  'character',
  'npc',
  'item',
  'location',
  'faction',
  'custom',
] as const;

export const FIELD_TYPES: readonly FieldType[] = [
  'text',
  'textarea',
  'number',
  'resource',
  'boolean',
  'select',
  'tags',
  'inventory',
  'dice_expr',
] as const;

/** Field keys double as JSON pointers into `entities.data_json`. */
const FIELD_KEY_PATTERN = /^[a-zA-Z0-9_]+$/;
const SECTION_COLUMNS: readonly number[] = [1, 2, 3];
const MAX_NAME_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 2_000;
const MAX_SECTIONS = 64;
const MAX_FIELDS_PER_SECTION = 128;

export class TemplateError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'TemplateError';
    this.status = status;
    this.code = code;
  }
}

export function isEntityCategory(value: unknown): value is EntityCategory {
  return (
    typeof value === 'string' &&
    (ENTITY_CATEGORIES as readonly string[]).includes(value)
  );
}

export interface CreateTemplateInput {
  name: unknown;
  category?: unknown;
  description?: unknown;
  schema?: unknown;
  isPreset?: unknown;
  /** Copy the schema of an existing template of the same campaign. */
  cloneFromTemplateId?: unknown;
}

export type UpdateTemplateInput = Partial<CreateTemplateInput>;

/* --------------------------------------------------------------------------
 * Schema validation
 * ------------------------------------------------------------------------ */

function fail(message: string): never {
  throw new TemplateError(400, 'invalid_template_schema', message);
}

/**
 * Validates and normalises an untrusted template schema.
 * Throws a `TemplateError` (HTTP 400) describing the first problem found.
 */
export function validateTemplateSchema(schema: unknown): TemplateSection[] {
  if (!Array.isArray(schema)) {
    fail('Template schema must be an array of sections');
  }
  if (schema.length > MAX_SECTIONS) {
    fail(`A template may hold at most ${MAX_SECTIONS} sections`);
  }

  const sectionIds = new Set<string>();
  const fieldKeys = new Set<string>();
  const sections: TemplateSection[] = [];

  for (const [index, rawSection] of schema.entries()) {
    if (!rawSection || typeof rawSection !== 'object' || Array.isArray(rawSection)) {
      fail(`sections[${index}] must be an object`);
    }
    const section = rawSection as Record<string, unknown>;

    const id = typeof section.id === 'string' ? section.id.trim() : '';
    if (!id) fail(`sections[${index}].id must be a non-empty string`);
    if (sectionIds.has(id)) fail(`sections[${index}].id ${JSON.stringify(id)} is duplicated`);
    sectionIds.add(id);

    const title = typeof section.title === 'string' ? section.title.trim() : '';
    if (!title) fail(`sections[${index}].title must be a non-empty string`);

    let columns: 1 | 2 | 3 | undefined;
    if (section.columns !== undefined && section.columns !== null) {
      const raw = Number(section.columns);
      if (!SECTION_COLUMNS.includes(raw)) {
        fail(`sections[${index}].columns must be 1, 2 or 3`);
      }
      columns = raw as 1 | 2 | 3;
    }

    if (!Array.isArray(section.fields)) {
      fail(`sections[${index}].fields must be an array`);
    }
    if (section.fields.length > MAX_FIELDS_PER_SECTION) {
      fail(`sections[${index}] may hold at most ${MAX_FIELDS_PER_SECTION} fields`);
    }

    const fields: TemplateField[] = [];
    for (const [fieldIndex, rawField] of (section.fields as unknown[]).entries()) {
      const where = `sections[${index}].fields[${fieldIndex}]`;
      if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) {
        fail(`${where} must be an object`);
      }
      const field = rawField as Record<string, unknown>;

      const key = typeof field.key === 'string' ? field.key.trim() : '';
      if (!FIELD_KEY_PATTERN.test(key)) {
        fail(`${where}.key must match ^[a-zA-Z0-9_]+$`);
      }
      if (fieldKeys.has(key)) fail(`${where}.key ${JSON.stringify(key)} is duplicated`);
      fieldKeys.add(key);

      const type = field.type;
      if (!isFieldType(type)) {
        fail(`${where}.type ${JSON.stringify(String(type))} is not a known field type`);
      }

      const label =
        typeof field.label === 'string' && field.label.trim()
          ? field.label
          : key;

      const normalized: TemplateField = { key, label, type };

      if (type === 'select') {
        if (field.options !== undefined && field.options !== null) {
          if (!Array.isArray(field.options)) {
            fail(`${where}.options must be an array of strings`);
          }
          normalized.options = (field.options as unknown[])
            .filter((option): option is string => typeof option === 'string')
            .slice(0, 256);
        }
      } else if (Array.isArray(field.options)) {
        normalized.options = (field.options as unknown[])
          .filter((option): option is string => typeof option === 'string')
          .slice(0, 256);
      }

      if (typeof field.unit === 'string' && field.unit.trim()) {
        normalized.unit = field.unit.trim().slice(0, 24);
      }
      if (typeof field.min === 'number' && Number.isFinite(field.min)) {
        normalized.min = field.min;
      }
      if (typeof field.max === 'number' && Number.isFinite(field.max)) {
        normalized.max = field.max;
      }
      if (typeof field.placeholder === 'string') {
        normalized.placeholder = field.placeholder.slice(0, 240);
      }
      if (typeof field.helpText === 'string') {
        normalized.helpText = field.helpText.slice(0, 500);
      }
      if (field.defaultValue !== undefined && field.defaultValue !== null) {
        if (!isJsonSafe(field.defaultValue)) fail(`${where}.defaultValue must be JSON`);
        normalized.defaultValue = field.defaultValue;
      }

      fields.push(normalized);
    }

    sections.push(columns === undefined ? { id, title, fields } : { id, title, columns, fields });
  }

  return sections;
}

function isFieldType(value: unknown): value is FieldType {
  return (
    typeof value === 'string' &&
    (FIELD_TYPES as readonly string[]).includes(value)
  );
}

/** Rejects values that cannot survive a `JSON.stringify` round-trip. */
function isJsonSafe(value: unknown, depth = 0): boolean {
  if (depth > 12) return false;
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return true;
  }
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) {
    return value.every((entry) => isJsonSafe(entry, depth + 1));
  }
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).every((entry) =>
      isJsonSafe(entry, depth + 1),
    );
  }
  return false;
}

/* --------------------------------------------------------------------------
 * Row mapping & CRUD
 * ------------------------------------------------------------------------ */

export function mapTemplateRow(row: SqlRow): EntityTemplateDTO {
  return {
    id: text(row, 'id'),
    campaignId: text(row, 'campaign_id'),
    name: text(row, 'name'),
    category: readCategory(row.category),
    description: optionalText(row, 'description') ?? '',
    schema: validateStoredSchema(row.schema_json),
    isPreset: sqlToBool(row.is_preset),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

function readCategory(value: unknown): EntityCategory {
  return isEntityCategory(value) ? value : 'custom';
}

/**
 * Stored schemas were validated on write; a corrupt row must not break a whole
 * list request, so fall back to an empty sheet.
 */
function validateStoredSchema(raw: SqlValue | undefined): TemplateSection[] {
  const parsed = parseJson<unknown>(raw, []);
  try {
    return validateTemplateSchema(parsed);
  } catch {
    return [];
  }
}

export function listTemplates(db: Database, campaignId: string): EntityTemplateDTO[] {
  return db
    .all(
      `SELECT * FROM entity_templates
        WHERE campaign_id = ?
        ORDER BY is_preset DESC, name COLLATE NOCASE ASC, created_at ASC`,
      campaignId,
    )
    .map(mapTemplateRow);
}

export function getTemplate(
  db: Database,
  campaignId: string,
  templateId: string,
): EntityTemplateDTO | null {
  const row = db.get(
    'SELECT * FROM entity_templates WHERE id = ? AND campaign_id = ?',
    templateId,
    campaignId,
  );
  return row ? mapTemplateRow(row) : null;
}

export function templateExists(
  db: Database,
  campaignId: string,
  templateId: string,
): boolean {
  return Boolean(
    db.get(
      'SELECT id FROM entity_templates WHERE id = ? AND campaign_id = ?',
      templateId,
      campaignId,
    ),
  );
}

function readName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) {
    throw new TemplateError(400, 'invalid_template_name', 'Template name is required');
  }
  if (name.length > MAX_NAME_LENGTH) {
    throw new TemplateError(
      400,
      'invalid_template_name',
      `Template name must be ${MAX_NAME_LENGTH} characters or fewer`,
    );
  }
  return name;
}

function readDescription(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.slice(0, MAX_DESCRIPTION_LENGTH);
}

export function createTemplate(
  db: Database,
  campaignId: string,
  input: CreateTemplateInput,
): EntityTemplateDTO {
  const name = readName(input.name);
  const category = isEntityCategory(input.category) ? input.category : 'custom';
  const description = readDescription(input.description);

  let schema = input.schema;
  if (schema === undefined || schema === null) {
    const cloneId =
      typeof input.cloneFromTemplateId === 'string'
        ? input.cloneFromTemplateId
        : '';
    if (cloneId) {
      const source = getTemplate(db, campaignId, cloneId);
      if (!source) {
        throw new TemplateError(
          404,
          'template_not_found',
          'The template you are cloning was not found in this campaign',
        );
      }
      schema = source.schema;
    }
  }
  const sections = validateTemplateSchema(schema ?? []);

  const now = new Date().toISOString();
  const id = generateId();
  db.prepare(
    `INSERT INTO entity_templates
       (id, campaign_id, name, category, description, schema_json, is_preset, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    campaignId,
    name,
    category,
    description,
    jsonToSql(sections),
    boolToSql(input.isPreset === true),
    now,
    now,
  );

  return getTemplate(db, campaignId, id)!;
}

export function updateTemplate(
  db: Database,
  campaignId: string,
  templateId: string,
  patch: UpdateTemplateInput,
): EntityTemplateDTO {
  const current = getTemplate(db, campaignId, templateId);
  if (!current) {
    throw new TemplateError(404, 'template_not_found', 'Template not found');
  }

  const name =
    patch.name === undefined ? current.name : readName(patch.name);
  const category =
    patch.category === undefined
      ? current.category
      : isEntityCategory(patch.category)
        ? patch.category
        : (() => {
            throw new TemplateError(400, 'invalid_category', 'Unknown entity category');
          })();
  const description =
    patch.description === undefined
      ? current.description
      : readDescription(patch.description);
  const schema =
    patch.schema === undefined
      ? current.schema
      : validateTemplateSchema(patch.schema);

  db.prepare(
    `UPDATE entity_templates
        SET name = ?, category = ?, description = ?, schema_json = ?, updated_at = ?
      WHERE id = ? AND campaign_id = ?`,
  ).run(
    name,
    category,
    description,
    jsonToSql(schema),
    new Date().toISOString(),
    templateId,
    campaignId,
  );

  return getTemplate(db, campaignId, templateId)!;
}

/**
 * Deletes a template. `entities.template_id` is nulled by the FK
 * (`ON DELETE SET NULL`), so sheets keep their data and simply lose their
 * layout until the GM re-assigns a template.
 */
export function deleteTemplate(
  db: Database,
  campaignId: string,
  templateId: string,
): boolean {
  const { changes } = db
    .prepare('DELETE FROM entity_templates WHERE id = ? AND campaign_id = ?')
    .run(templateId, campaignId);
  return changes > 0;
}
