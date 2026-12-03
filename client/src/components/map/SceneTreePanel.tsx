/**
 * Hierarchical scene tree (spec Section 4 scene routes).
 *
 * Renders parent/child nesting with world/battle/theater badges, a live dot
 * on the active scene, and per-scene GM actions: push live, set visibility
 * and a two-step delete. The inline create form supports an optional
 * background image upload through `assetsApi.upload`.
 */

import { useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  Eye,
  FolderTree,
  Layers,
  Loader2,
  MapPin,
  Plus,
  Radio,
  Trash2,
  Upload,
} from 'lucide-react';
import type { MapType, SceneSummaryDTO } from '@rpg-manager/shared';
import {
  ApiError,
  assetsApi,
  scenesApi,
  type CreateSceneInput,
} from '../../api/client';

export interface SceneTreePanelProps {
  campaignId: string;
  scenes: SceneSummaryDTO[];
  activeSceneId: string | null;
  /** Scene the GM is currently viewing (staging watch). */
  selectedSceneId?: string | null;
  isGm: boolean;
  onSelectScene(scene: SceneSummaryDTO): void;
  /** Defaults to `scenesApi.activate` when omitted. */
  onActivateScene?(sceneId: string): void;
  /** Defaults to `scenesApi.delete` when omitted. */
  onDeleteScene?(sceneId: string): void;
  /** Opens the shared visibility modal; button hidden when omitted. */
  onOpenVisibility?(scene: SceneSummaryDTO): void;
  /** Defaults to `scenesApi.create` when omitted. */
  onCreateScene?(input: CreateSceneInput): Promise<unknown> | void;
}

interface SceneRow {
  scene: SceneSummaryDTO;
  depth: number;
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'The operation failed. Please try again.';
}

/** Flattened pre-order traversal of the parent/child scene hierarchy. */
export function buildSceneRows(scenes: SceneSummaryDTO[]): SceneRow[] {
  const knownIds = new Set(scenes.map((scene) => scene.id));
  const childrenOf = new Map<string | null, SceneSummaryDTO[]>();

  for (const scene of scenes) {
    // Orphaned parent ids (deleted parents) collapse to the root.
    const key =
      scene.parentSceneId && knownIds.has(scene.parentSceneId)
        ? scene.parentSceneId
        : null;
    const list = childrenOf.get(key) ?? [];
    list.push(scene);
    childrenOf.set(key, list);
  }

  const sortScenes = (a: SceneSummaryDTO, b: SceneSummaryDTO) =>
    a.sortOrder - b.sortOrder || a.name.localeCompare(b.name);

  const rows: SceneRow[] = [];
  const walk = (parent: string | null, depth: number) => {
    const children = (childrenOf.get(parent) ?? []).slice().sort(sortScenes);
    for (const scene of children) {
      rows.push({ scene, depth });
      walk(scene.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}

function mapTypeBadgeClass(mapType: MapType): string {
  switch (mapType) {
    case 'world':
      return 'text-player';
    case 'theater':
      return 'text-gm';
    default:
      return 'text-ink-dim';
  }
}

function visibilityBadge(scene: SceneSummaryDTO): {
  label: string;
  className: string;
} {
  switch (scene.visibilityMode) {
    case 'all_players':
      return { label: 'PLAYERS', className: 'text-player' };
    case 'custom':
      return { label: 'CUSTOM', className: 'text-warning' };
    default:
      return { label: 'GM ONLY', className: 'text-gm' };
  }
}

export function SceneTreePanel({
  campaignId,
  scenes,
  activeSceneId,
  selectedSceneId = null,
  isGm,
  onSelectScene,
  onActivateScene,
  onDeleteScene,
  onOpenVisibility,
  onCreateScene,
}: SceneTreePanelProps) {
  const rows = useMemo(() => buildSceneRows(scenes), [scenes]);

  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState('');
  const [parentSceneId, setParentSceneId] = useState('');
  const [mapType, setMapType] = useState<MapType>('battle');
  const [width, setWidth] = useState(1920);
  const [height, setHeight] = useState(1080);
  const [backgroundFile, setBackgroundFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [armedDeleteId, setArmedDeleteId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  function activateScene(sceneId: string) {
    if (onActivateScene) {
      onActivateScene(sceneId);
      return;
    }
    void scenesApi.activate(campaignId, sceneId).catch(() => undefined);
  }

  function deleteScene(sceneId: string) {
    if (armedDeleteId !== sceneId) {
      setArmedDeleteId(sceneId);
      return;
    }
    setArmedDeleteId(null);
    if (onDeleteScene) {
      onDeleteScene(sceneId);
      return;
    }
    void scenesApi.delete(campaignId, sceneId).catch(() => undefined);
  }

  function handleBackgroundFile(event: ChangeEvent<HTMLInputElement>) {
    setBackgroundFile(event.target.files?.[0] ?? null);
  }

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setFormError('Scene name is required.');
      return;
    }

    setFormError(null);
    setBusy(true);
    try {
      let backgroundAssetId: string | null = null;
      if (backgroundFile) {
        const { asset } = await assetsApi.upload(campaignId, backgroundFile);
        backgroundAssetId = asset.id;
      }

      const input: CreateSceneInput = {
        name: trimmed,
        parentSceneId: parentSceneId || null,
        mapType,
        width: Math.max(200, Math.round(width) || 1920),
        height: Math.max(200, Math.round(height) || 1080),
        backgroundAssetId,
      };

      if (onCreateScene) {
        await onCreateScene(input);
      } else {
        await scenesApi.create(campaignId, input);
      }

      setName('');
      setParentSceneId('');
      setMapType('battle');
      setWidth(1920);
      setHeight(1080);
      setBackgroundFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      setFormOpen(false);
    } catch (caught) {
      setFormError(messageOf(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      className="tactical-panel flex h-full min-h-0 flex-col"
      aria-labelledby="scene-tree-heading"
    >
      <div className="flex items-center justify-between border-b border-line px-2.5 py-2">
        <h2
          id="scene-tree-heading"
          className="flex items-center gap-1.5 text-sm font-semibold"
        >
          <FolderTree size={14} className="text-ink-dim" aria-hidden="true" />
          Scenes
        </h2>
        {isGm ? (
          <button
            type="button"
            className="tactical-btn tactical-btn-gm min-h-0 px-2 py-1"
            onClick={() => setFormOpen((open) => !open)}
          >
            {formOpen ? (
              <Layers size={12} aria-hidden="true" />
            ) : (
              <Plus size={12} aria-hidden="true" />
            )}
            New Scene
          </button>
        ) : null}
      </div>

      {isGm && formOpen ? (
        <form
          className="grid gap-2 border-b border-line bg-surface/60 p-2.5"
          onSubmit={(event) => void handleCreate(event)}
        >
          <label className="block text-[10px] text-ink-dim">
            Scene name
            <input
              aria-label="Scene name"
              className="tactical-input mt-1 min-h-0 py-1"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Ambush at the Old Ford"
              maxLength={120}
              required
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="block text-[10px] text-ink-dim">
              Parent scene
              <select
                aria-label="Parent scene"
                className="tactical-input mt-1 min-h-0 py-1"
                value={parentSceneId}
                onChange={(event) => setParentSceneId(event.target.value)}
              >
                <option value="">— root —</option>
                {scenes.map((scene) => (
                  <option key={scene.id} value={scene.id}>
                    {scene.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-[10px] text-ink-dim">
              Map type
              <select
                aria-label="Map type"
                className="tactical-input mt-1 min-h-0 py-1"
                value={mapType}
                onChange={(event) => setMapType(event.target.value as MapType)}
              >
                <option value="world">World</option>
                <option value="battle">Battle</option>
                <option value="theater">Theater</option>
              </select>
            </label>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="block text-[10px] text-ink-dim">
              Scene width
              <input
                type="number"
                aria-label="Scene width"
                min={200}
                max={8192}
                className="tactical-input mt-1 min-h-0 py-1"
                value={width}
                onChange={(event) => setWidth(Number(event.target.value))}
              />
            </label>
            <label className="block text-[10px] text-ink-dim">
              Scene height
              <input
                type="number"
                aria-label="Scene height"
                min={200}
                max={8192}
                className="tactical-input mt-1 min-h-0 py-1"
                value={height}
                onChange={(event) => setHeight(Number(event.target.value))}
              />
            </label>
          </div>
          <label className="tactical-btn cursor-pointer justify-self-start">
            <Upload size={12} aria-hidden="true" />
            {backgroundFile ? backgroundFile.name : 'Background image…'}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              className="sr-only"
              onChange={(event) => handleBackgroundFile(event)}
            />
          </label>
          {formError ? (
            <div role="alert" className="text-[11px] text-danger">
              {formError}
            </div>
          ) : null}
          <button
            type="submit"
            className="tactical-btn tactical-btn-gm justify-self-end"
            disabled={busy}
          >
            {busy ? (
              <Loader2 size={12} className="animate-spin" aria-hidden="true" />
            ) : (
              <Plus size={12} aria-hidden="true" />
            )}
            Create scene
          </button>
        </form>
      ) : null}

      <ul className="min-h-0 flex-1 overflow-y-auto py-1">
        {rows.length === 0 ? (
          <li className="px-3 py-6 text-center text-[11px] text-ink-faint">
            No scenes yet.
          </li>
        ) : (
          rows.map(({ scene, depth }) => {
            const live = scene.id === activeSceneId;
            const selected = scene.id === selectedSceneId;
            const visibility = visibilityBadge(scene);
            const armed = armedDeleteId === scene.id;

            return (
              <li
                key={scene.id}
                data-depth={depth}
                data-scene-id={scene.id}
                className={`flex items-center gap-1 border-b border-line/50 px-1.5 py-1 last:border-b-0 ${
                  selected ? 'bg-panel-raised' : 'hover:bg-panel-raised/50'
                }`}
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  style={{ paddingLeft: 6 + depth * 14 }}
                  onClick={() => onSelectScene(scene)}
                  title={scene.name}
                >
                  {live ? (
                    <span
                      className="h-1.5 w-1.5 shrink-0 animate-pulse bg-success"
                      aria-label="Live"
                    />
                  ) : (
                    <span className="h-1.5 w-1.5 shrink-0 bg-ink-faint/60" />
                  )}
                  <span className="truncate text-[12px] font-medium text-ink">
                    {scene.name}
                  </span>
                  {live ? (
                    <span className="tactical-badge shrink-0 text-success">
                      LIVE
                    </span>
                  ) : null}
                  <span
                    className={`tactical-badge shrink-0 ${mapTypeBadgeClass(scene.mapType)}`}
                  >
                    {scene.mapType.toUpperCase()}
                  </span>
                  <span
                    className={`tactical-badge hidden shrink-0 sm:inline-flex ${visibility.className}`}
                    title={`Access: ${scene.visibilityMode}`}
                  >
                    {visibility.label}
                  </span>
                  {scene.visibleOnDisplay ? (
                    <span
                      className="tactical-badge shrink-0 text-success"
                      title="Visible on table display"
                    >
                      TV
                    </span>
                  ) : null}
                </button>

                {isGm ? (
                  <span className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5"
                      title="Push scene live"
                      onClick={() => activateScene(scene.id)}
                    >
                      <Radio size={11} aria-hidden="true" />
                      <span className="sr-only">Push scene live</span>
                    </button>
                    {onOpenVisibility ? (
                      <button
                        type="button"
                        className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5"
                        title={`Visibility: ${scene.name}`}
                        onClick={() => onOpenVisibility(scene)}
                      >
                        <Eye size={11} aria-hidden="true" />
                        <span className="sr-only">
                          Set visibility for {scene.name}
                        </span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={`tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5 ${
                        armed ? 'text-danger' : ''
                      }`}
                      title={armed ? 'Confirm delete scene' : 'Delete scene'}
                      onClick={() => deleteScene(scene.id)}
                    >
                      <Trash2 size={11} aria-hidden="true" />
                      <span className="sr-only">
                        {armed ? 'Confirm delete' : 'Delete'} {scene.name}
                      </span>
                    </button>
                  </span>
                ) : null}
              </li>
            );
          })
        )}
      </ul>

      <footer className="flex items-center justify-between border-t border-line px-2.5 py-1.5 font-mono text-[9px] tracking-wide text-ink-faint uppercase">
        <span className="flex items-center gap-1">
          <MapPin size={10} aria-hidden="true" />
          {rows.length} scene{rows.length === 1 ? '' : 's'}
        </span>
        {activeSceneId ? (
          <span className="text-success">live</span>
        ) : (
          <span>staging</span>
        )}
      </footer>
    </section>
  );
}
