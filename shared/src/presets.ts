import type { EntityTemplateDTO, TemplateSection } from './types.js';

/**
 * A starter template has stable preset ids and no campaign-specific state.
 * The server clones these rows per campaign (assigning `campaignId` and
 * timestamps) when a campaign is created.
 */
export type StarterTemplate = Omit<
  EntityTemplateDTO,
  'campaignId' | 'createdAt' | 'updatedAt'
>;

const minimalHomebrew: StarterTemplate = {
  id: 'preset-minimal-homebrew',
  name: 'Minimal Homebrew',
  category: 'character',
  description:
    'A flexible, system-agnostic character sheet for quick one-shots and homebrew campaigns. Track a concept, two resource pools, four core attributes, traits, conditions and an inventory.',
  isPreset: true,
  schema: [
    {
      id: 'identity',
      title: 'Concept',
      columns: 2,
      fields: [
        {
          key: 'concept',
          label: 'Concept / Pitch',
          type: 'textarea',
          placeholder: 'A wandering relic hunter with a debt to pay...',
        },
        {
          key: 'archetype',
          label: 'Archetype',
          type: 'text',
          placeholder: 'Relic hunter, diplomat, tinkerer...',
        },
        {
          key: 'pronouns',
          label: 'Pronouns',
          type: 'text',
        },
        {
          key: 'look',
          label: 'Look & Manner',
          type: 'textarea',
          helpText: 'Distinctive visual cues, voice, habits.',
        },
      ],
    },
    {
      id: 'resources',
      title: 'Resource Pools',
      columns: 2,
      fields: [
        {
          key: 'health',
          label: 'Health',
          type: 'resource',
          defaultValue: { current: 10, max: 10 },
        },
        {
          key: 'energy',
          label: 'Energy',
          type: 'resource',
          defaultValue: { current: 5, max: 5 },
        },
      ],
    },
    {
      id: 'attributes',
      title: 'Core Attributes',
      columns: 2,
      fields: [
        {
          key: 'power',
          label: 'Power',
          type: 'number',
          defaultValue: 0,
          helpText: 'Force, endurance and direct confrontation.',
        },
        {
          key: 'agility',
          label: 'Agility',
          type: 'number',
          defaultValue: 0,
          helpText: 'Speed, precision and reflexes.',
        },
        {
          key: 'insight',
          label: 'Insight',
          type: 'number',
          defaultValue: 0,
          helpText: 'Perception, reasoning and knowledge.',
        },
        {
          key: 'presence',
          label: 'Presence',
          type: 'number',
          defaultValue: 0,
          helpText: 'Charisma, resolve and social leverage.',
        },
      ],
    },
    {
      id: 'traits',
      title: 'Traits & Conditions',
      columns: 1,
      fields: [
        {
          key: 'traits',
          label: 'Traits',
          type: 'tags',
          defaultValue: [],
          placeholder: 'Stubborn, night-eyed, silver-tongued',
        },
        {
          key: 'conditions',
          label: 'Conditions',
          type: 'tags',
          defaultValue: [],
          placeholder: 'Wounded, exhausted, inspired',
        },
        {
          key: 'special_abilities',
          label: 'Special Abilities',
          type: 'textarea',
          helpText: 'Freeform talents, edges or house-rule abilities.',
        },
      ],
    },
    {
      id: 'inventory',
      title: 'Dynamic Inventory',
      columns: 1,
      fields: [
        {
          key: 'inventory',
          label: 'Inventory',
          type: 'inventory',
          defaultValue: [],
        },
      ],
    },
    {
      id: 'notes',
      title: 'Notes',
      columns: 1,
      fields: [
        {
          key: 'background',
          label: 'Background',
          type: 'textarea',
        },
        {
          key: 'notes',
          label: 'Notes',
          type: 'textarea',
        },
      ],
    },
  ],
};

const neonStreetrunner: StarterTemplate = {
  id: 'preset-neon-streetrunner',
  name: 'Neon Streetrunner',
  category: 'character',
  description:
    'A cyberpunk-inspired character sheet for neon-soaked street stories. Track a handle and role, ten percentile-style stats, Humanity and HP pools, cyberware, gear, Street Cred and contacts. No baked-in rules — assign whatever ranges your table uses.',
  isPreset: true,
  schema: [
    {
      id: 'identity',
      title: 'Handle & Role',
      columns: 2,
      fields: [
        {
          key: 'handle',
          label: 'Handle',
          type: 'text',
          placeholder: 'Vex, Ghostline, Chrome Saint...',
        },
        {
          key: 'role',
          label: 'Role',
          type: 'select',
          options: [
            'Solo',
            'Netrunner',
            'Tech',
            'Medtech',
            'Media',
            'Fixer',
            'Rockerboy',
            'Nomad',
            'Exec',
            'Lawman',
            'Other',
          ],
        },
        {
          key: 'pronouns',
          label: 'Pronouns',
          type: 'text',
        },
        {
          key: 'concept',
          label: 'Concept',
          type: 'textarea',
          placeholder: 'An ex-corp netrunner selling secrets to the highest bidder.',
        },
      ],
    },
    {
      id: 'stats',
      title: 'Stats',
      columns: 3,
      fields: [
        { key: 'int', label: 'INT', type: 'number', defaultValue: 0 },
        { key: 'ref', label: 'REF', type: 'number', defaultValue: 0 },
        { key: 'dex', label: 'DEX', type: 'number', defaultValue: 0 },
        { key: 'tech', label: 'TECH', type: 'number', defaultValue: 0 },
        { key: 'cool', label: 'COOL', type: 'number', defaultValue: 0 },
        { key: 'will', label: 'WILL', type: 'number', defaultValue: 0 },
        { key: 'luck', label: 'LUCK', type: 'number', defaultValue: 0 },
        { key: 'move', label: 'MOVE', type: 'number', defaultValue: 0 },
        { key: 'body', label: 'BODY', type: 'number', defaultValue: 0 },
        { key: 'emp', label: 'EMP', type: 'number', defaultValue: 0 },
      ],
    },
    {
      id: 'resources',
      title: 'Humanity & Condition',
      columns: 2,
      fields: [
        {
          key: 'humanity',
          label: 'Humanity',
          type: 'resource',
          defaultValue: { current: 10, max: 10 },
          helpText: 'Spend it on cyberware; recover it through human connection.',
        },
        {
          key: 'hp',
          label: 'HP',
          type: 'resource',
          defaultValue: { current: 10, max: 10 },
        },
      ],
    },
    {
      id: 'cyberware',
      title: 'Cyberware & Gear',
      columns: 1,
      fields: [
        {
          key: 'cyberware',
          label: 'Cyberware',
          type: 'inventory',
          defaultValue: [],
        },
        {
          key: 'gear',
          label: 'Gear',
          type: 'inventory',
          defaultValue: [],
        },
      ],
    },
    {
      id: 'street',
      title: 'Street Cred & Notes',
      columns: 2,
      fields: [
        {
          key: 'street_cred',
          label: 'Street Cred',
          type: 'number',
          defaultValue: 0,
        },
        {
          key: 'reputation',
          label: 'Reputation',
          type: 'textarea',
          helpText: 'What the street says about you.',
        },
        {
          key: 'contacts',
          label: 'Contacts',
          type: 'textarea',
          helpText: 'Fixers, ripperdocs, informants and favours owed.',
        },
        {
          key: 'notes',
          label: 'Notes',
          type: 'textarea',
        },
      ],
    },
  ],
};

const highFantasyAdventurer: StarterTemplate = {
  id: 'preset-high-fantasy-adventurer',
  name: 'High Fantasy Adventurer',
  category: 'character',
  description:
    'A classic high-fantasy adventurer sheet. Record lineage and background, HP and Hit Dice pools, six ability scores, proficiencies, features, equipment and freeform spell notes. Fully system-agnostic — no classes, levels or rules are hardcoded.',
  isPreset: true,
  schema: [
    {
      id: 'identity',
      title: 'Lineage & Background',
      columns: 2,
      fields: [
        {
          key: 'lineage',
          label: 'Lineage / Ancestry',
          type: 'text',
          placeholder: 'High elf, hill dwarf, tiefling...',
        },
        {
          key: 'background',
          label: 'Background',
          type: 'text',
          placeholder: 'Soldier, acolyte, charlatan...',
        },
        {
          key: 'calling',
          label: 'Calling / Class',
          type: 'text',
          placeholder: 'Wanderer, oathkeeper, spellthief...',
        },
        {
          key: 'pronouns',
          label: 'Pronouns',
          type: 'text',
        },
        {
          key: 'concept',
          label: 'Concept',
          type: 'textarea',
          placeholder: 'A disgraced knight seeking proof of an ancient betrayal.',
        },
      ],
    },
    {
      id: 'resources',
      title: 'Hit Points & Hit Dice',
      columns: 2,
      fields: [
        {
          key: 'hp',
          label: 'Hit Points',
          type: 'resource',
          defaultValue: { current: 10, max: 10 },
        },
        {
          key: 'hit_dice',
          label: 'Hit Dice',
          type: 'resource',
          defaultValue: { current: 1, max: 1 },
        },
      ],
    },
    {
      id: 'abilities',
      title: 'Ability Scores',
      columns: 3,
      fields: [
        { key: 'str', label: 'STR', type: 'number', defaultValue: 10 },
        { key: 'dex', label: 'DEX', type: 'number', defaultValue: 10 },
        { key: 'con', label: 'CON', type: 'number', defaultValue: 10 },
        { key: 'int', label: 'INT', type: 'number', defaultValue: 10 },
        { key: 'wis', label: 'WIS', type: 'number', defaultValue: 10 },
        { key: 'cha', label: 'CHA', type: 'number', defaultValue: 10 },
      ],
    },
    {
      id: 'proficiencies',
      title: 'Proficiencies & Features',
      columns: 1,
      fields: [
        {
          key: 'proficiencies',
          label: 'Proficiencies',
          type: 'tags',
          defaultValue: [],
          placeholder: 'Longswords, stealth, herbalism...',
        },
        {
          key: 'languages',
          label: 'Languages',
          type: 'tags',
          defaultValue: [],
        },
        {
          key: 'features',
          label: 'Features & Talents',
          type: 'tags',
          defaultValue: [],
        },
        {
          key: 'feature_notes',
          label: 'Feature Details',
          type: 'textarea',
          helpText: 'Rules text or table-specific wording for your features.',
        },
      ],
    },
    {
      id: 'equipment',
      title: 'Equipment Inventory',
      columns: 1,
      fields: [
        {
          key: 'equipment',
          label: 'Equipment',
          type: 'inventory',
          defaultValue: [],
        },
      ],
    },
    {
      id: 'spells',
      title: 'Spell & Feature Notes',
      columns: 1,
      fields: [
        {
          key: 'spells',
          label: 'Spells',
          type: 'textarea',
          helpText: 'Known or prepared spells, costs and descriptions.',
        },
        {
          key: 'notes',
          label: 'Notes',
          type: 'textarea',
        },
        {
          key: 'background_story',
          label: 'Background Story',
          type: 'textarea',
        },
      ],
    },
  ],
};

const templates: StarterTemplate[] = [
  minimalHomebrew,
  neonStreetrunner,
  highFantasyAdventurer,
];

export const STARTER_TEMPLATES: StarterTemplate[] = templates;

/** Sections keyed by field type, handy for UI editors and tests. */
export function collectTemplateFields(
  sections: TemplateSection[],
): TemplateSection['fields'] {
  return sections.flatMap((section) => section.fields);
}
