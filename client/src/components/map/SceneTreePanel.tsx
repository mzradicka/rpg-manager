/**
 * Hierarchical scene tree (spec Section 4 scene routes), restyled as Option A
 * rounded glass cards for the floating drawer.
 *
 * Renders parent/child nesting with world/battle/theater badges, a live dot
 * on the active scene, and per-scene GM actions: push live, set visibility,
 * upload a background image and a two-step delete. The inline create form
 * supports an optional background image upload through `assetsApi.upload`.
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import {
  Drama,
  Eye,
  FolderTree,
  Globe,
  ImagePlus,
  Layers,
  Loader2,
  MapPin,
  Plus,
  Radio,
  Swords,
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
  /** Bump (to a value > 0) to open the inline `New Scene` form from outside. */
  openFormSignal?: number;
  /**
   * GM row-level background upload handler. When omitted, the trigger falls
   * back to `assetsApi.upload` + `scenesApi.update` on its own.
   */
  onUploadBackground?(sceneId: string, file: File): Promise<unknown> | void;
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

/** Thumbnail source: uploaded background art or the shared empty-map art. */
function sceneThumbnailSrc(scene: SceneSummaryDTO): string {
  return scene.backgroundAssetId
    ? assetsApi.url(scene.backgroundAssetId)
    : '/art/empty-map.jpg';
}

/** Crisp inline SVG map-type glyph overlaid on the row thumbnail. */
function SceneMapTypeBadge({ mapType }: { mapType: MapType }) {
  const label = mapType.toUpperCase();
  return (
    <span
      data-testid={`scene-maptype-${mapType}`}
      title={label}
      className={`absolute bottom-0 right-0 flex h-3.5 w-3.5 items-center justify-center rounded-tl-lg border border-white/10 bg-canvas/90 ${mapTypeBadgeClass(mapType)}`}
    >
      {mapType === 'world' ? (
        <Globe size={9} strokeWidth={2.25} aria-hidden="true" />
      ) : mapType === 'battle' ? (
        <Swords size={9} strokeWidth={2.25} aria-hidden="true" />
      ) : (
        <Drama size={9} strokeWidth={2.25} aria-hidden="true" />
      )}
    </span>
  );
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
      return { label: 'HIDDEN', className: 'text-gm' };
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
  openFormSignal,
  onUploadBackground,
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

  // External open signal (e.g. the drawer filmstrip `+` pill): bump > 0 opens
  // the inline create form without toggling it shut.
  useEffect(() => {
    if (typeof openFormSignal === 'number' && openFormSignal > 0) {
      setFormOpen(true);
    }
  }, [openFormSignal]);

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

  /**
   * GM row-level background upload. Prefers the host-provided callback and
   * degrades to a direct assets+scenes round-trip when it is not supplied.
   */
  async function handleRowBackgroundUpload(
    scene: SceneSummaryDTO,
    event: ChangeEvent<HTMLInputElement>,
  ) {
    const file = event.target.files?.[0] ?? null;
    event.target.value = '';
    if (!file) return;

    try {
      if (onUploadBackground) {
        await onUploadBackground(scene.id, file);
        return;
      }
      const { asset } = await assetsApi.upload(campaignId, file);
      await scenesApi.update(campaignId, scene.id, {
        backgroundAssetId: asset.id,
      });
    } catch {
      // Graceful no-op: the workspace refresh surfaces the real state.
    }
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
      className="flex h-full min-h-0 flex-col bg-transparent"
      aria-labelledby="scene-tree-heading"
    >
      <div className="flex items-center justify-between border-b border-white/10 px-2.5 py-2">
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
            className="tactical-btn tactical-btn-gm min-h-0 rounded-full px-2.5 py-1"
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
          className="grid gap-2 border-b border-white/10 bg-white/[0.02] p-2.5"
          onSubmit={(event) => void handleCreate(event)}
        >
          <label className="block text-[10px] text-ink-dim">
            Scene name
            <input
              aria-label="Scene name"
              className="tactical-input mt-1 min-h-0 rounded-xl py-1"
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
                className="tactical-input mt-1 min-h-0 rounded-xl py-1"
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
                className="tactical-input mt-1 min-h-0 rounded-xl py-1"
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
                className="tactical-input mt-1 min-h-0 rounded-xl py-1"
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
                className="tactical-input mt-1 min-h-0 rounded-xl py-1"
                value={height}
                onChange={(event) => setHeight(Number(event.target.value))}
              />
            </label>
          </div>
          <label className="tactical-btn cursor-pointer justify-self-start rounded-full">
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
            className="tactical-btn tactical-btn-gm justify-self-end rounded-full"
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

      <ul className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-1.5 py-2">
        {rows.length === 0 ? (
          <li className="rounded-xl px-3 py-6">
            <div className="flex flex-col items-center gap-2.5 text-center">
              <span className="relative block h-[72px] w-[116px] overflow-hidden rounded-xl border border-white/10 bg-canvas">
                <img
                  src="/art/empty-map.jpg"
                  alt=""
                  draggable={false}
                  className="h-full w-full select-none object-cover opacity-70"
                />
              </span>
              <span className="text-[11px] font-semibold tracking-[0.14em] text-ink-faint uppercase">
                No scenes yet.
              </span>
              <p className="max-w-[220px] text-[10px] leading-relaxed text-ink-faint">
                {isGm
                  ? 'Use the New Scene button above to create your first map, then push it live for the table.'
                  : 'Your GM has not built any scenes yet. Ask them to publish the first map.'}
              </p>
            </div>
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
                className={`flex items-center gap-1 rounded-xl border border-white/10 border-l-2 px-1.5 py-1.5 transition-colors ${
                  live
                    ? 'border-l-success'
                    : selected
                      ? 'border-l-gm'
                      : 'border-l-transparent'
                } ${selected ? 'bg-white/[0.08]' : 'bg-white/[0.045] hover:bg-white/[0.08]'}`}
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
                      className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-success"
                      aria-label="Live"
                    />
                  ) : (
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ink-faint/60" />
                  )}
                  <span className="relative h-8 w-[52px] shrink-0 overflow-hidden rounded-lg border border-white/10 bg-canvas">
                    <img
                      src={sceneThumbnailSrc(scene)}
                      alt=""
                      draggable={false}
                      className="pointer-events-none h-full w-full select-none object-cover"
                    />
                    <SceneMapTypeBadge mapType={scene.mapType} />
                  </span>
                  <span className="truncate text-[12px] font-medium text-ink">
                    {scene.name}
                  </span>
                  {live ? (
                    <span className="tactical-badge shrink-0 rounded-full text-success">
                      LIVE
                    </span>
                  ) : null}
                  {selected && !live ? (
                    <span className="tactical-badge shrink-0 rounded-full text-gm">
                      STAGED
                    </span>
                  ) : null}
                  <span
                    className={`tactical-badge shrink-0 rounded-full ${mapTypeBadgeClass(scene.mapType)}`}
                  >
                    {scene.mapType.toUpperCase()}
                  </span>
                  <span
                    className={`tactical-badge hidden shrink-0 rounded-full sm:inline-flex ${visibility.className}`}
                    title={`Access: ${scene.visibilityMode}`}
                  >
                    {visibility.label}
                  </span>
                  {scene.visibleOnDisplay ? (
                    <span
                      className="tactical-badge shrink-0 rounded-full text-success"
                      title="Visible on table display"
                    >
                      TV
                    </span>
                  ) : null}
                </button>

                {isGm ? (
                  <span className="flex shrink-0 items-center gap-0.5">
                    <label
                      className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-ink-faint transition-colors hover:bg-white/[0.08] hover:text-ink"
                      title="Upload map image"
                    >
                      <ImagePlus size={11} aria-hidden="true" />
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/gif"
                        className="sr-only"
                        aria-label={`Upload map image for ${scene.name}`}
                        onChange={(event) =>
                          void handleRowBackgroundUpload(scene, event)
                        }
                      />
                    </label>
                    <button
                      type="button"
                      className="tactical-btn tactical-btn-ghost min-h-0 rounded-full px-1 py-0.5"
                      title="Push scene live"
                      onClick={() => activateScene(scene.id)}
                    >
                      <Radio size={11} aria-hidden="true" />
                      <span className="sr-only">Push scene live</span>
                    </button>
                    {onOpenVisibility ? (
                      <button
                        type="button"
                        className="tactical-btn tactical-btn-ghost min-h-0 rounded-full px-1 py-0.5"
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
                      className={`tactical-btn tactical-btn-ghost min-h-0 rounded-full px-1 py-0.5 ${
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

      <footer className="flex items-center justify-between border-t border-white/10 px-2.5 py-1.5 font-mono text-[9px] tracking-wide text-ink-faint uppercase">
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
