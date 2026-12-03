/**
 * Client AI UI tests (task-14 gate).
 *
 * `../../api/client` is stubbed so the components exercise their real
 * fetch-free logic: entity-draft extraction, provider presets, save/test
 * wiring, the unconfigured setup card and one-click entity creation.
 */

import '@testing-library/jest-dom/vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AiConfigDTO,
  CampaignSummaryDTO,
  EntityDTO,
  EntityTemplateDTO,
} from '@rpg-manager/shared';
import { aiApi, entitiesApi } from '../../api/client';
import { AiSettingsModal } from '../AiSettingsModal';
import {
  AiAssistantPanel,
  extractEntitySuggestion,
} from '../AiAssistantPanel';
import { CampaignSettingsModal } from '../CampaignSettingsModal';

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    aiApi: {
      getConfig: vi.fn(),
      saveConfig: vi.fn(),
      testConnection: vi.fn(),
      chat: vi.fn(),
    },
    entitiesApi: {
      ...actual.entitiesApi,
      create: vi.fn(),
    },
  };
});

/* --------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------ */

const ISO = '2026-01-01T00:00:00.000Z';

const TEMPLATE: EntityTemplateDTO = {
  id: 'tpl-monster',
  campaignId: 'campaign-1',
  name: 'Monster',
  category: 'npc',
  description: 'Bestiary sheet.',
  isPreset: true,
  schema: [],
  createdAt: ISO,
  updatedAt: ISO,
};

const CONFIGURED: AiConfigDTO = {
  configured: true,
  providerName: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  apiKeyMasked: 'sk-...1234',
  hasApiKey: true,
  systemPrompt: '',
  updatedAt: ISO,
};

const UNCONFIGURED: AiConfigDTO = {
  configured: false,
  providerName: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  apiKeyMasked: '',
  hasApiKey: false,
  systemPrompt: '',
  updatedAt: null,
};

const ENTITY: EntityDTO = {
  id: 'entity-brakka',
  campaignId: 'campaign-1',
  templateId: TEMPLATE.id,
  ownerUserId: null,
  name: 'Brakka',
  category: 'npc',
  portraitAssetId: null,
  data: { hp: 12 },
  tags: ['orc'],
  visibilityMode: 'gm_only',
  visibleOnDisplay: false,
  createdAt: ISO,
  updatedAt: ISO,
};

const CAMPAIGN: CampaignSummaryDTO = {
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
};

beforeEach(() => {
  vi.mocked(aiApi.getConfig).mockResolvedValue(UNCONFIGURED);
  vi.mocked(aiApi.saveConfig).mockResolvedValue(CONFIGURED);
  vi.mocked(aiApi.testConnection).mockResolvedValue({
    ok: true,
    models: ['gpt-4o-mini'],
  });
  vi.mocked(aiApi.chat).mockResolvedValue({ reply: 'Ready.' });
  vi.mocked(entitiesApi.create).mockResolvedValue({ entity: ENTITY });
});

afterEach(() => {
  cleanup();
});

/* --------------------------------------------------------------------------
 * extractEntitySuggestion
 * ------------------------------------------------------------------------ */

describe('extractEntitySuggestion', () => {
  it('parses a fenced JSON block and preserves entity fields', () => {
    const content = [
      'Here is a draft for the scene:',
      '```json',
      JSON.stringify({
        name: 'Brakka Ironjaw',
        category: 'NPC',
        tags: ['orc', 'brute'],
        data: { hp: 12 },
        gmNotes: 'Secretly afraid of fire.',
        templateName: 'Monster',
        templateId: 'tpl-monster',
      }),
      '```',
      'Let me know if you want it tougher.',
    ].join('\n');

    expect(extractEntitySuggestion(content)).toEqual({
      name: 'Brakka Ironjaw',
      category: 'npc',
      tags: ['orc', 'brute'],
      data: { hp: 12 },
      gmNotes: 'Secretly afraid of fire.',
      templateName: 'Monster',
      templateId: 'tpl-monster',
    });
  });

  it('falls back to the last valid JSON object in prose', () => {
    const content =
      'First idea {"name":"Old draft"} then final {"name":"The Rusty Tankard","category":"location"}';

    expect(extractEntitySuggestion(content)).toEqual({
      name: 'The Rusty Tankard',
      category: 'location',
    });
  });

  it('returns null when no JSON object has a non-empty name', () => {
    expect(
      extractEntitySuggestion(
        '```json\n{"category":"npc","tags":["orc"]}\n```\n{"category":"item"}',
      ),
    ).toBeNull();
  });

  it('defaults an unknown category to npc', () => {
    expect(
      extractEntitySuggestion('{"name":"Nameless Thing","category":"aberration"}'),
    ).toEqual({ name: 'Nameless Thing', category: 'npc' });
  });
});

/* --------------------------------------------------------------------------
 * AiSettingsModal
 * ------------------------------------------------------------------------ */

describe('AiSettingsModal', () => {
  it('applies provider presets, tests the connection and saves', async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    render(
      <AiSettingsModal isOpen onClose={onClose} onSaved={onSaved} />,
    );

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Test Connection/i }),
      ).toBeEnabled(),
    );

    fireEvent.click(screen.getByRole('button', { name: 'OpenRouter' }));
    expect(screen.getByLabelText('Base URL')).toHaveValue(
      'https://openrouter.ai/api/v1',
    );
    expect(screen.getByLabelText('Model')).toHaveValue(
      'openai/gpt-4o-mini',
    );

    fireEvent.change(screen.getByLabelText('API Key'), {
      target: { value: 'sk-or-new-key' },
    });

    vi.mocked(aiApi.testConnection).mockResolvedValue({
      ok: true,
      models: ['openai/gpt-4o-mini', 'openai/gpt-4o'],
    });
    fireEvent.click(screen.getByRole('button', { name: /Test Connection/i }));

    expect(
      await screen.findByText(/2 models available/i),
    ).toBeInTheDocument();
    expect(aiApi.testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        providerName: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'openai/gpt-4o-mini',
        apiKey: 'sk-or-new-key',
      }),
    );

    vi.mocked(aiApi.saveConfig).mockResolvedValue({
      ...CONFIGURED,
      providerName: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(aiApi.saveConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          providerName: 'OpenRouter',
          baseUrl: 'https://openrouter.ai/api/v1',
          model: 'openai/gpt-4o-mini',
          apiKey: 'sk-or-new-key',
          systemPrompt: '',
        }),
      ),
    );
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows the saved key mask and can clear it', async () => {
    vi.mocked(aiApi.getConfig).mockResolvedValue(CONFIGURED);
    render(<AiSettingsModal isOpen onClose={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByLabelText('API Key')).toHaveAttribute(
        'placeholder',
        'sk-...1234',
      ),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Clear Key' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(aiApi.saveConfig).toHaveBeenCalledWith(
        expect.objectContaining({ clearApiKey: true }),
      ),
    );
  });
});

/* --------------------------------------------------------------------------
 * AiAssistantPanel
 * ------------------------------------------------------------------------ */

describe('AiAssistantPanel', () => {
  it('shows a setup card when no provider is configured', async () => {
    const onOpenSettings = vi.fn();
    render(
      <AiAssistantPanel
        campaignId="campaign-1"
        templates={[TEMPLATE]}
        isGm
        onOpenSettings={onOpenSettings}
      />,
    );

    expect(
      await screen.findByText(/AI Co-GM is not configured/i),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: /Configure AI API/i }),
    );
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('chats with the assistant and creates the suggested entity in one click', async () => {
    vi.mocked(aiApi.getConfig).mockResolvedValue(CONFIGURED);
    vi.mocked(aiApi.chat).mockResolvedValue({
      reply: [
        'A hulking guard steps forward:',
        '```json',
        JSON.stringify({
          name: 'Brakka',
          category: 'npc',
          templateName: 'Monster',
          tags: ['orc'],
          data: { hp: 12 },
        }),
        '```',
      ].join('\n'),
    });

    const onEntityCreated = vi.fn();
    render(
      <AiAssistantPanel
        campaignId="campaign-1"
        templates={[TEMPLATE]}
        isGm
        onOpenSettings={vi.fn()}
        onEntityCreated={onEntityCreated}
      />,
    );

    expect(await screen.findByText('OpenAI')).toBeInTheDocument();
    expect(screen.getByText('gpt-4o-mini')).toBeInTheDocument();

    const composer = screen.getByLabelText('AI prompt');
    fireEvent.change(composer, {
      target: { value: 'Generate an NPC for this scene' },
    });
    fireEvent.keyDown(composer, { key: 'Enter', code: 'Enter' });

    await waitFor(() =>
      expect(aiApi.chat).toHaveBeenCalledWith('campaign-1', {
        messages: [
          { role: 'user', content: 'Generate an NPC for this scene' },
        ],
        includeCampaignContext: true,
      }),
    );

    const createButton = await screen.findByRole('button', {
      name: /Create Entity: "Brakka"/,
    });
    fireEvent.click(createButton);

    await waitFor(() =>
      expect(entitiesApi.create).toHaveBeenCalledWith(
        'campaign-1',
        expect.objectContaining({
          name: 'Brakka',
          category: 'npc',
          templateId: TEMPLATE.id,
          tags: ['orc'],
          data: { hp: 12 },
        }),
      ),
    );
    expect(onEntityCreated).toHaveBeenCalledWith(ENTITY);
  });
});

/* --------------------------------------------------------------------------
 * CampaignSettingsModal entry point
 * ------------------------------------------------------------------------ */

describe('CampaignSettingsModal', () => {
  it('renders the AI row only when the opener is provided', () => {
    const onOpenAiSettings = vi.fn();
    const { rerender } = render(
      <CampaignSettingsModal
        campaign={CAMPAIGN}
        isGm
        onClose={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );

    expect(screen.queryByText(/AI Assistant \(BYOK\)/i)).not.toBeInTheDocument();

    rerender(
      <CampaignSettingsModal
        campaign={CAMPAIGN}
        isGm
        onClose={vi.fn()}
        onUpdated={vi.fn()}
        onOpenAiSettings={onOpenAiSettings}
      />,
    );

    expect(screen.getByText(/AI Assistant \(BYOK\)/i)).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Configure AI API' }),
    );
    expect(onOpenAiSettings).toHaveBeenCalledTimes(1);
  });
});
