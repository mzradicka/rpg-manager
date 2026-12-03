/**
 * Dense 3-pane tactical campaign workspace (spec Sections 2, 4, 5).
 *
 * Left sidebar (272px): hierarchical `SceneTreePanel` + `TurnTrackerPanel`.
 * Center viewport: `MapToolbar` stacked over the full Konva `MapStage`
 * (staging banner, inline pin-creator popover, selected-token action bar).
 * Right sidebar (320px): `EntityListPanel` roster.
 *
 * All live state flows through `useCampaignSocket` — the server is the only
 * author of `state:snapshot` / `scene:updated` frames, so hidden scenes,
 * fogged tokens and GM notes can never leak into this projection. Modals
 * (entity sheet, template editor, visibility, campaign settings) are wired
 * here and perform their own REST mutations; the WS hub mirrors the result
 * to every connected client.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Eye,
  Layers,
  Lock,
  MapPin,
  Settings,
  Shield,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import type {
  EntityDTO,
  EntityTemplateDTO,
  MapPinDTO,
  PinLinkType,
  SceneDetailDTO,
  SceneSummaryDTO,
  TokenDTO,
  TurnTrackerState,
  VisibilityMode,
  VisibilityTargetType,
} from '@rpg-manager/shared';
import { scenesApi, type CreateSceneInput } from '../api/client';
import { CampaignSettingsModal } from '../components/CampaignSettingsModal';
import { LayoutShell } from '../components/LayoutShell';
import { TurnTrackerPanel } from '../components/TurnTrackerPanel';
import { EntityListPanel } from '../components/entities/EntityListPanel';
import { EntitySheetModal } from '../components/entities/EntitySheetModal';
import { TemplateEditorModal } from '../components/entities/TemplateEditorModal';
import { MapStage, type MapTool, type MapViewport } from '../components/map/MapStage';
import { MapToolbar } from '../components/map/MapToolbar';
import { SceneTreePanel } from '../components/map/SceneTreePanel';
import { VisibilityModal } from '../components/VisibilityModal';
import { useCampaignSocket } from '../hooks/useCampaignSocket';
import { useAuth } from '../state/auth';

export interface CampaignWorkspaceProps {
  campaignId: string;
  onBackToLobby: () => void;
}

interface VisibilityTarget {
  targetType: VisibilityTargetType;
  targetId: string;
  targetLabel: string;
}

interface SheetState {
  /** `null` opens the entity sheet in create mode. */
  entity: EntityDTO | null;
}

interface PinDraft {
  /** Scene-space coordinates where the Pin tool clicked. */
  x: number;
  y: number;
  /** Screen-space anchor for the popover. */
  screenX: number;
  screenY: number;
}

const EMPTY_TRACKER: TurnTrackerState = {
  round: 1,
  visibleToPlayers: true,
  visibleOnDisplay: true,
  entries: [],
};

const DEFAULT_GRID: SceneDetailDTO['grid'] = {
  type: 'square',
  cellSize: 64,
  offsetX: 0,
  offsetY: 0,
  color: '#262f3d',
  opacity: 0.35,
  snap: true,
  showCoordinates: false,
};

interface PinFormState {
  label: string;
  linkType: PinLinkType;
  targetSceneId: string;
  targetEntityId: string;
  visibilityMode: VisibilityMode;
  visibleOnDisplay: boolean;
}

const EMPTY_PIN_FORM: PinFormState = {
  label: '',
  linkType: 'none',
  targetSceneId: '',
  targetEntityId: '',
  visibilityMode: 'gm_only',
  visibleOnDisplay: false,
};

export function CampaignWorkspace({
  campaignId,
  onBackToLobby,
}: CampaignWorkspaceProps) {
  const auth = useAuth();
  const user = auth.user;

  const socket = useCampaignSocket({ campaignId });
  const { status, state, viewedScene, lastError } = socket;

  const isGm = state?.viewerRole === 'gm';
  const campaign = state?.campaign ?? null;
  const scenes: SceneSummaryDTO[] = state?.scenes ?? [];
  const serverEntities: EntityDTO[] = state?.entities ?? [];
  const members = state?.members ?? [];
  const activeSceneId = state?.activeSceneId ?? campaign?.activeSceneId ?? null;
  const tracker = campaign?.turnTracker ?? EMPTY_TRACKER;

  /* -- template overlay: template routes have no WS broadcast yet --------- */
  const [templateUpserts, setTemplateUpserts] = useState<EntityTemplateDTO[]>([]);
  const [templateRemovals, setTemplateRemovals] = useState<string[]>([]);
  const templates = useMemo(() => {
    const byId = new Map<string, EntityTemplateDTO>();
    for (const template of state?.templates ?? []) byId.set(template.id, template);
    for (const template of templateUpserts) byId.set(template.id, template);
    for (const id of templateRemovals) byId.delete(id);
    return [...byId.values()];
  }, [state?.templates, templateUpserts, templateRemovals]);

  /* -- local UI state ------------------------------------------------------ */
  const [tool, setTool] = useState<MapTool>('select');
  const [drawColor, setDrawColor] = useState('#f59e0b');
  const [strokeWidth, setStrokeWidth] = useState(3);
  const [fogBrushRadius, setFogBrushRadius] = useState(40);
  const [selectedTokenId, setSelectedTokenId] = useState<string | null>(null);
  const [fitViewSignal, setFitViewSignal] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [templateEdit, setTemplateEdit] = useState<EntityTemplateDTO | null>(null);
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [visibility, setVisibility] = useState<VisibilityTarget | null>(null);
  const [pinDraft, setPinDraft] = useState<PinDraft | null>(null);
  const [pinForm, setPinForm] = useState<PinFormState>(EMPTY_PIN_FORM);
  const [browseScene, setBrowseScene] = useState<SceneDetailDTO | null>(null);

  const viewportRef = useRef<MapViewport>({ x: 0, y: 0, scale: 1 });
  const stagePaneRef = useRef<HTMLDivElement | null>(null);

  /* -- scene resolution ---------------------------------------------------- */
  useEffect(() => {
    // Once the live projection carries the browsed scene, stop overriding.
    if (browseScene && viewedScene && browseScene.id === viewedScene.id) {
      setBrowseScene(null);
    }
  }, [viewedScene, browseScene]);

  useEffect(() => {
    // Leaving the campaign (or a reconnect to a different table) resets browse.
    setBrowseScene(null);
    setSelectedTokenId(null);
    setPinDraft(null);
  }, [campaignId]);

  const displayScene: SceneDetailDTO | null = useMemo(() => {
    if (viewedScene) return viewedScene;
    if (browseScene) return browseScene;
    return state?.activeScene ?? null;
  }, [viewedScene, browseScene, state?.activeScene]);

  const staging = isGm && displayScene != null && displayScene.id !== activeSceneId;

  const openScene = useCallback(
    (sceneId: string) => {
      if (isGm) {
        socket.watchScene(sceneId);
        setBrowseScene(null);
        return;
      }
      if (sceneId === activeSceneId) {
        setBrowseScene(null);
        return;
      }
      void scenesApi
        .get(campaignId, sceneId)
        .then(({ scene }) => setBrowseScene(scene))
        .catch(() => undefined);
    },
    [isGm, socket, campaignId, activeSceneId],
  );

  /* -- token placement helpers --------------------------------------------- */

  const canvasCenter = useCallback((): { x: number; y: number } | null => {
    const pane = stagePaneRef.current;
    if (!pane) return null;
    const box = pane.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return null;
    const view = viewportRef.current;
    const scale = view.scale > 0 ? view.scale : 1;
    return {
      x: (box.width / 2 - view.x) / scale,
      y: (box.height / 2 - view.y) / scale,
    };
  }, []);

  const spawnTokenForEntity = useCallback(
    (entity: EntityDTO) => {
      const scene = displayScene;
      if (!scene) return;
      const center = canvasCenter() ?? {
        x: Math.round(scene.width / 2),
        y: Math.round(scene.height / 2),
      };
      const live = scene.id === activeSceneId;
      socket.upsertToken(scene.id, {
        name: entity.name,
        entityId: entity.id,
        imageAssetId: entity.portraitAssetId,
        ownerUserId: entity.ownerUserId,
        x: Math.round(center.x),
        y: Math.round(center.y),
        sizeCells: 1,
        visibilityMode: live ? 'all_players' : 'gm_only',
        visibleOnDisplay: live && entity.visibleOnDisplay,
      });
    },
    [displayScene, activeSceneId, socket, canvasCenter],
  );

  /* -- pin placement -------------------------------------------------------- */

  const openPinDraft = useCallback(
    (x: number, y: number) => {
      const view = viewportRef.current;
      setPinForm(EMPTY_PIN_FORM);
      setPinDraft({ x, y, screenX: x * view.scale + view.x, screenY: y * view.scale + view.y });
    },
    [],
  );

  const commitPin = useCallback(() => {
    const scene = displayScene;
    if (!scene || !pinDraft) return;
    const label = pinForm.label.trim();
    if (!label) {
      setPinForm((form) => ({ ...form }));
      return;
    }
    socket.upsertPin(scene.id, {
      x: Math.round(pinDraft.x),
      y: Math.round(pinDraft.y),
      label,
      linkType: pinForm.linkType,
      targetSceneId:
        pinForm.linkType === 'scene' ? pinForm.targetSceneId || null : null,
      targetEntityId:
        pinForm.linkType === 'entity' ? pinForm.targetEntityId || null : null,
      visibilityMode: pinForm.visibilityMode,
      visibleOnDisplay: pinForm.visibleOnDisplay,
    });
    setPinDraft(null);
    setTool('select');
  }, [displayScene, pinDraft, pinForm, socket]);

  const openEntityForPin = useCallback(
    (pin: MapPinDTO) => {
      const entity = serverEntities.find((item) => item.id === pin.targetEntityId);
      if (entity) setSheet({ entity });
    },
    [serverEntities],
  );

  /* -- selected token -------------------------------------------------------- */

  const selectedToken: TokenDTO | null =
    displayScene?.tokens.find((token) => token.id === selectedTokenId) ?? null;

  const toggleTokenLock = useCallback(
    (token: TokenDTO) => {
      if (!displayScene) return;
      void scenesApi
        .upsertToken(displayScene.campaignId ?? campaignId, displayScene.id, {
          id: token.id,
          name: token.name,
          x: token.x,
          y: token.y,
          locked: !token.locked,
        })
        .catch(() => undefined);
    },
    [displayScene, campaignId],
  );

  /* -- fog + grid ------------------------------------------------------------- */

  const toggleFog = useCallback(
    (enabled: boolean) => {
      if (!displayScene) return;
      socket.updateFog(displayScene.id, enabled, displayScene.fog.defaultHidden !== false);
    },
    [displayScene, socket],
  );

  const resetFog = useCallback(() => {
    if (!displayScene) return;
    socket.updateFog(displayScene.id, true, true, []);
  }, [displayScene, socket]);

  const updateGrid = useCallback(
    (grid: SceneDetailDTO['grid']) => {
      if (!displayScene) return;
      void scenesApi.update(campaignId, displayScene.id, { grid }).catch(() => undefined);
    },
    [campaignId, displayScene],
  );

  const syncDisplayViewport = useCallback(() => {
    if (!displayScene) return;
    const view = viewportRef.current;
    socket.syncDisplayViewport(displayScene.id, view.x, view.y, view.scale);
  }, [displayScene, socket]);

  /* -- header ------------------------------------------------------------------ */

  const breadcrumb = staging
    ? [`${displayScene?.name ?? 'Scene'} · STAGING`]
    : [displayScene?.name ?? 'No scene'];

  const handleLogout = useCallback(() => {
    void auth.logout().then(() => onBackToLobby());
  }, [auth, onBackToLobby]);

  const openTemplates = useCallback((template: EntityTemplateDTO | null) => {
    setTemplateEdit(template);
    setTemplatesOpen(true);
  }, []);

  return (
    <LayoutShell
      campaignTitle={campaign?.name ?? 'Loading campaign…'}
      breadcrumb={breadcrumb}
      connectionStatus={status}
      user={user}
      onOpenLobby={onBackToLobby}
      onLogout={handleLogout}
      actions={
        <>
          {campaign ? (
            <button
              type="button"
              className="tactical-btn min-h-0 px-2 py-1"
              title="Campaign settings, invite code & table display"
              onClick={() => setSettingsOpen(true)}
            >
              <Settings size={13} aria-hidden="true" />
              <span className="hidden md:inline">Settings</span>
            </button>
          ) : null}
          {isGm ? (
            <button
              type="button"
              className="tactical-btn min-h-0 px-2 py-1"
              title="Manage entity templates"
              onClick={() => openTemplates(null)}
            >
              <Layers size={13} aria-hidden="true" />
              <span className="hidden md:inline">Templates</span>
            </button>
          ) : null}
          {isGm ? (
            <button
              type="button"
              className="tactical-btn min-h-0 px-2 py-1"
              title="Back to campaign lobby"
              onClick={onBackToLobby}
            >
              <Shield size={13} aria-hidden="true" />
              <span className="hidden md:inline">Lobby</span>
            </button>
          ) : null}
        </>
      }
    >
      <div className="flex h-[calc(100vh-44px)] min-h-0 text-ink">
        {/* -- Left sidebar: scenes + initiative --------------------------- */}
        <aside
          className="flex min-h-0 shrink-0 flex-col gap-2 border-r border-line bg-canvas p-2"
          style={{ width: 272 }}
        >
          <div className="min-h-0 flex-[3]">
            <SceneTreePanel
              campaignId={campaignId}
              scenes={scenes}
              activeSceneId={activeSceneId}
              selectedSceneId={displayScene?.id ?? null}
              isGm={isGm}
              onSelectScene={(scene) => openScene(scene.id)}
              onActivateScene={(sceneId) => socket.activateScene(sceneId, true, true)}
              onDeleteScene={(sceneId) => {
                void scenesApi.delete(campaignId, sceneId).catch(() => undefined);
              }}
              onOpenVisibility={(scene) =>
                setVisibility({
                  targetType: 'scene',
                  targetId: scene.id,
                  targetLabel: scene.name,
                })
              }
              onCreateScene={(input: CreateSceneInput) =>
                scenesApi.create(campaignId, {
                  grid: DEFAULT_GRID,
                  ...input,
                })
              }
            />
          </div>
          <div className="min-h-0 flex-[2]">
            <TurnTrackerPanel
              tracker={tracker}
              entities={serverEntities}
              isGm={isGm}
              onChange={(next) => {
                if (isGm) socket.updateTurnTracker(next);
              }}
            />
          </div>
        </aside>

        {/* -- Center viewport: toolbar + Konva stage ---------------------- */}
        <section className="flex min-w-0 flex-1 flex-col gap-2 p-2">
          {lastError ? (
            <div
              role="alert"
              className="border border-danger/40 bg-danger-soft px-2.5 py-1 font-mono text-[10px] text-danger"
            >
              {lastError}
            </div>
          ) : null}
          <MapToolbar
            isGm={isGm}
            canDraw={campaign?.settings.allowPlayerDrawing === true}
            tool={tool}
            onToolChange={(next) => {
              setTool(next);
              if (next !== 'pin') setPinDraft(null);
            }}
            scene={displayScene}
            activeSceneId={activeSceneId}
            drawColor={drawColor}
            onDrawColorChange={setDrawColor}
            strokeWidth={strokeWidth}
            onStrokeWidthChange={setStrokeWidth}
            fogBrushRadius={fogBrushRadius}
            onFogBrushRadiusChange={setFogBrushRadius}
            fogEnabled={displayScene?.fog.enabled ?? false}
            onFogToggle={toggleFog}
            onFogResetHidden={resetFog}
            onGridChange={updateGrid}
            onFitView={() => setFitViewSignal((signal) => signal + 1)}
            onSyncDisplayViewport={syncDisplayViewport}
            onActivateScene={(sceneId) => socket.activateScene(sceneId, true, true)}
          />

          <div
            ref={stagePaneRef}
            className="relative min-h-0 flex-1 overflow-hidden border border-line bg-canvas"
          >
            <MapStage
              scene={displayScene}
              isGm={isGm}
              currentUserId={user?.id ?? null}
              tool={tool}
              drawColor={drawColor}
              strokeWidth={strokeWidth}
              fogBrushRadius={fogBrushRadius}
              selectedTokenId={selectedTokenId}
              fitViewSignal={fitViewSignal}
              onViewportChange={(view) => {
                viewportRef.current = view;
              }}
              onSelectToken={(token) => setSelectedTokenId(token?.id ?? null)}
              onMoveToken={(tokenId, x, y) => {
                if (displayScene) socket.moveToken(displayScene.id, tokenId, x, y);
              }}
              onAddDrawing={(drawing) => {
                if (displayScene) socket.addDrawing(displayScene.id, drawing);
              }}
              onDeleteDrawing={(drawingId) => {
                if (displayScene) socket.deleteDrawing(displayScene.id, drawingId);
              }}
              onPlacePin={openPinDraft}
              onFogOperation={(operation) => {
                if (displayScene) socket.sendFogOp(displayScene.id, operation);
              }}
              onOpenPinScene={(pin) => {
                if (pin.targetSceneId) openScene(pin.targetSceneId);
              }}
              onOpenPinEntity={openEntityForPin}
              onEditPin={(pin) =>
                isGm &&
                setVisibility({
                  targetType: 'map_pin',
                  targetId: pin.id,
                  targetLabel: pin.label,
                })
              }
            />

            {/* Selected-token quick actions (GM). */}
            {isGm && selectedToken && displayScene ? (
              <div className="absolute top-2 left-2 z-30 flex items-center gap-1 border border-line bg-surface/95 px-2 py-1 shadow-xl">
                <MapPin size={11} className="text-gm" aria-hidden="true" />
                <span className="max-w-[160px] truncate text-[11px] font-medium text-ink">
                  {selectedToken.name}
                </span>
                <button
                  type="button"
                  className="tactical-btn tactical-btn-ghost min-h-0 px-1.5 py-0.5"
                  title="Token visibility rules"
                  onClick={() =>
                    setVisibility({
                      targetType: 'token',
                      targetId: selectedToken.id,
                      targetLabel: selectedToken.name,
                    })
                  }
                >
                  <Eye size={11} aria-hidden="true" />
                  Visibility
                </button>
                <button
                  type="button"
                  className="tactical-btn tactical-btn-ghost min-h-0 px-1.5 py-0.5"
                  title={selectedToken.locked ? 'Unlock token' : 'Lock token'}
                  onClick={() => toggleTokenLock(selectedToken)}
                >
                  {selectedToken.locked ? (
                    <Unlock size={11} aria-hidden="true" />
                  ) : (
                    <Lock size={11} aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  className="tactical-btn tactical-btn-ghost min-h-0 px-1.5 py-0.5 text-danger"
                  title="Remove token"
                  onClick={() => {
                    socket.deleteToken(displayScene.id, selectedToken.id);
                    setSelectedTokenId(null);
                  }}
                >
                  <Trash2 size={11} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5"
                  title="Deselect token"
                  onClick={() => setSelectedTokenId(null)}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </div>
            ) : null}

            {/* Compact inline pin-creator popover (GM, Pin tool). */}
            {isGm && pinDraft && displayScene ? (
              <div
                className="absolute z-40 w-64 border border-line bg-panel p-2.5 shadow-2xl"
                style={{
                  left: Math.max(
                    8,
                    Math.min(
                      pinDraft.screenX,
                      (stagePaneRef.current?.clientWidth ?? 640) - 268,
                    ),
                  ),
                  top: Math.max(
                    8,
                    Math.min(
                      pinDraft.screenY,
                      (stagePaneRef.current?.clientHeight ?? 480) - 260,
                    ),
                  ),
                }}
                role="dialog"
                aria-label="Create map pin"
              >
                <div className="mb-2 flex items-center justify-between border-b border-line pb-1.5">
                  <span className="tactical-label">New Pin</span>
                  <button
                    type="button"
                    className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5"
                    aria-label="Cancel pin creation"
                    onClick={() => {
                      setPinDraft(null);
                      setTool('select');
                    }}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </div>
                <div className="grid gap-2">
                  <label className="block text-[10px] text-ink-dim">
                    Label
                    <input
                      aria-label="Pin label"
                      autoFocus
                      className="tactical-input mt-1 min-h-0 py-1 text-[12px]"
                      value={pinForm.label}
                      maxLength={120}
                      placeholder="Crypt Entrance"
                      onChange={(event) =>
                        setPinForm((form) => ({ ...form, label: event.target.value }))
                      }
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') commitPin();
                        if (event.key === 'Escape') {
                          setPinDraft(null);
                          setTool('select');
                        }
                      }}
                    />
                  </label>
                  <label className="block text-[10px] text-ink-dim">
                    Links to
                    <select
                      aria-label="Pin link type"
                      className="tactical-input mt-1 min-h-0 py-1 text-[12px]"
                      value={pinForm.linkType}
                      onChange={(event) =>
                        setPinForm((form) => ({
                          ...form,
                          linkType: event.target.value as PinLinkType,
                        }))
                      }
                    >
                      <option value="none">Nothing (note only)</option>
                      <option value="scene">Scene</option>
                      <option value="entity">Entity</option>
                    </select>
                  </label>
                  {pinForm.linkType === 'scene' ? (
                    <select
                      aria-label="Target scene"
                      className="tactical-input min-h-0 py-1 text-[12px]"
                      value={pinForm.targetSceneId}
                      onChange={(event) =>
                        setPinForm((form) => ({
                          ...form,
                          targetSceneId: event.target.value,
                        }))
                      }
                    >
                      <option value="">— pick a scene —</option>
                      {scenes
                        .filter((scene) => scene.id !== displayScene.id)
                        .map((scene) => (
                          <option key={scene.id} value={scene.id}>
                            {scene.name}
                          </option>
                        ))}
                    </select>
                  ) : null}
                  {pinForm.linkType === 'entity' ? (
                    <select
                      aria-label="Target entity"
                      className="tactical-input min-h-0 py-1 text-[12px]"
                      value={pinForm.targetEntityId}
                      onChange={(event) =>
                        setPinForm((form) => ({
                          ...form,
                          targetEntityId: event.target.value,
                        }))
                      }
                    >
                      <option value="">— pick an entity —</option>
                      {serverEntities.map((entity) => (
                        <option key={entity.id} value={entity.id}>
                          {entity.name}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  <div className="flex items-center justify-between gap-2">
                    <select
                      aria-label="Pin visibility mode"
                      className="tactical-input min-h-0 flex-1 py-1 text-[12px]"
                      value={pinForm.visibilityMode}
                      onChange={(event) =>
                        setPinForm((form) => ({
                          ...form,
                          visibilityMode: event.target.value as VisibilityMode,
                        }))
                      }
                    >
                      <option value="gm_only">GM only</option>
                      <option value="all_players">All players</option>
                      <option value="custom">Custom rules</option>
                    </select>
                    <label className="flex items-center gap-1 text-[10px] text-ink-dim">
                      <input
                        type="checkbox"
                        aria-label="Pin visible on table display"
                        className="h-3.5 w-3.5 accent-amber-500"
                        checked={pinForm.visibleOnDisplay}
                        onChange={(event) =>
                          setPinForm((form) => ({
                            ...form,
                            visibleOnDisplay: event.target.checked,
                          }))
                        }
                      />
                      TV
                    </label>
                  </div>
                  <button
                    type="button"
                    className="tactical-btn tactical-btn-gm justify-center"
                    disabled={!pinForm.label.trim()}
                    onClick={commitPin}
                  >
                    <MapPin size={12} aria-hidden="true" />
                    Place Pin
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </section>

        {/* -- Right sidebar: entity roster --------------------------------- */}
        <aside
          className="flex min-h-0 shrink-0 flex-col border-l border-line bg-canvas p-2"
          style={{ width: 320 }}
        >
          <EntityListPanel
            entities={serverEntities}
            templates={templates}
            isGm={isGm}
            currentUserId={user?.id ?? ''}
            onSelectEntity={(entity) => setSheet({ entity })}
            onCreateEntity={() => setSheet({ entity: null })}
            onOpenTemplates={() => openTemplates(null)}
            onSpawnToken={isGm ? spawnTokenForEntity : undefined}
            onOpenVisibility={(entity) =>
              setVisibility({
                targetType: 'entity',
                targetId: entity.id,
                targetLabel: entity.name,
              })
            }
          />
        </aside>
      </div>

      {/* -- Modals ---------------------------------------------------------- */}
      {sheet ? (
        <EntitySheetModal
          campaignId={campaignId}
          entity={sheet.entity}
          templates={templates}
          members={members}
          isGm={isGm}
          currentUserId={user?.id ?? ''}
          onClose={() => setSheet(null)}
          onSaved={() => undefined}
          onDeleted={(id) => {
            if (sheet.entity?.id === id) setSheet(null);
          }}
          onOpenVisibility={(entity) =>
            setVisibility({
              targetType: 'entity',
              targetId: entity.id,
              targetLabel: entity.name,
            })
          }
        />
      ) : null}

      {templatesOpen ? (
        <TemplateEditorModal
          campaignId={campaignId}
          templates={templates}
          initialTemplate={templateEdit}
          onClose={() => setTemplatesOpen(false)}
          onSaved={(template) =>
            setTemplateUpserts((current) => [
              ...current.filter((item) => item.id !== template.id),
              template,
            ])
          }
          onDeleted={(id) => setTemplateRemovals((current) => [...current, id])}
        />
      ) : null}

      {visibility ? (
        <VisibilityModal
          campaignId={campaignId}
          targetType={visibility.targetType}
          targetId={visibility.targetId}
          targetLabel={visibility.targetLabel}
          members={members}
          onClose={() => setVisibility(null)}
          onSaved={() => undefined}
        />
      ) : null}

      {settingsOpen && campaign ? (
        <CampaignSettingsModal
          campaign={campaign}
          isGm={isGm}
          onClose={() => setSettingsOpen(false)}
          onUpdated={() => undefined}
        />
      ) : null}
    </LayoutShell>
  );
}
