/**
 * Option A floating glass canvas workspace (spec Sections 1 and 4.5).
 *
 * One edge-to-edge `MapStage` fills the viewport and hosts every floating
 * glass island: a centered translucent top pill dock (lobby nav, campaign
 * chip, scene hierarchy breadcrumb, staging `Push Live`, `Cast TV` and the
 * compact utility cluster), a left vertical tool rail with its contextual
 * flyout, a single collapsible right inspector drawer with the Party /
 * Scenes / Turns / AI segmented tabs, a bottom-left dice pill and the
 * bottom-center visual scene filmstrip with its quick-create trigger.
 *
 * Every reversible map mutation (fog ops, token moves/spawns/deletes,
 * drawings, pins) flows through `useUndoRedo` with client-generated UUIDs so
 * undo/redo restores or removes the exact row. Keyboard shortcuts (`Ctrl+Z`,
 * `Ctrl+Y`, `V`/`H`/`M`/`F`, `Delete`, `Escape`, `?`) are suppressed while
 * typing or while any modal is open.
 *
 * All live state flows through `useCampaignSocket` — the server is the only
 * author of `state:snapshot` / `scene:updated` frames, so hidden scenes,
 * fogged tokens and GM notes can never leak into this projection. Modals
 * (entity sheet, template editor, visibility, campaign settings, account,
 * AI provider) are wired here and perform their own REST mutations; the WS
 * hub mirrors the result to every connected client.
 *
 * Resilience (issue #17): a `campaignsApi.get` probe guards the socket
 * handshake (`401` -> `auth.refresh()`, `403`/`404` -> glass recovery card),
 * a crashed `<MapStage />` is contained by an `ErrorBoundary` that resets
 * on scene switches, and a lost link surfaces a glass banner with a manual
 * `Reconnect` while the hook's own backoff retries run.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  Eye,
  FileText,
  HelpCircle,
  KeyRound,
  Layers,
  Lock,
  LogOut,
  MapPin,
  MonitorPlay,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Radio,
  RotateCw,
  Settings,
  Sparkles,
  Trash2,
  Unlock,
  WifiOff,
  X,
} from 'lucide-react';
import type {
  CampaignMemberDTO,
  CreateDrawingInput,
  DrawingDTO,
  EntityDTO,
  EntityTemplateDTO,
  FogOperation,
  FogState,
  MapPinDTO,
  PinLinkType,
  ProjectedCampaignState,
  SceneDetailDTO,
  SceneSummaryDTO,
  TokenDTO,
  TurnTrackerState,
  UpsertPinInput,
  UpsertTokenInput,
  VisibilityMode,
  VisibilityTargetType,
} from '@rpg-manager/shared';
import {
  assetsApi,
  campaignsApi,
  isApiError,
  scenesApi,
  type CreateSceneInput,
} from '../api/client';
import { resolveEntityIconId } from '../assets/tokenIcons';
import { AccountModal } from '../components/AccountModal';
import { AiAssistantPanel } from '../components/AiAssistantPanel';
import { AiSettingsModal } from '../components/AiSettingsModal';
import { CampaignSettingsModal } from '../components/CampaignSettingsModal';
import { DiceRollerPopover } from '../components/DiceRollerPopover';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { LayoutShell, type ConnectionStatus } from '../components/LayoutShell';
import { TurnTrackerPanel } from '../components/TurnTrackerPanel';
import { EntityListPanel } from '../components/entities/EntityListPanel';
import { EntitySheetModal } from '../components/entities/EntitySheetModal';
import { TemplateEditorModal } from '../components/entities/TemplateEditorModal';
import {
  MapStage,
  type DraggedEntityPayload,
  type FogPolyState,
  type MapTool,
  type MapViewport,
} from '../components/map/MapStage';
import { MapToolbar } from '../components/map/MapToolbar';
import { SceneTreePanel } from '../components/map/SceneTreePanel';
import { VisibilityModal } from '../components/VisibilityModal';
import { TutorialModal, hasSeenTutorial } from '../components/TutorialModal';
import { useCampaignSocket } from '../hooks/useCampaignSocket';
import { useUndoRedo, type UndoableCommand } from '../hooks/useUndoRedo';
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

/** Right inspector drawer tabs (segmented control in the glass drawer). */
type RightTab = 'entities' | 'scenes' | 'turns' | 'ai';

const EMPTY_TRACKER: TurnTrackerState = {
  round: 1,
  visibleToPlayers: true,
  visibleOnDisplay: true,
  entries: [],
};

/** Compact connection dot metadata for the top pill dock status indicator. */
const STATUS_META: Record<ConnectionStatus, { label: string; dot: string }> = {
  connected: { label: 'Connected', dot: 'bg-success' },
  connecting: { label: 'Connecting', dot: 'bg-warning animate-pulse' },
  reconnecting: { label: 'Reconnecting', dot: 'bg-warning animate-pulse' },
  disconnected: { label: 'Offline', dot: 'bg-ink-faint' },
  error: { label: 'Link error', dot: 'bg-danger' },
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

/** Quick-bar token scales (grid cells). */
const TOKEN_SCALES = [0.5, 1, 2, 3] as const;

/**
 * Client-generated UUID. Tokens, drawings and pins are created with these so
 * undo/redo can remove or restore the exact row instead of a look-alike.
 */
function newClientId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  return `local-${Math.random().toString(36).slice(2, 10)}`;
}

/** Full-fidelity upsert payload so an undone delete restores the exact token. */
function tokenToUpsertInput(token: TokenDTO): UpsertTokenInput & {
  id: string;
} {
  return {
    id: token.id,
    entityId: token.entityId,
    ownerUserId: token.ownerUserId,
    name: token.name,
    imageAssetId: token.imageAssetId,
    x: token.x,
    y: token.y,
    sizeCells: token.sizeCells,
    rotation: token.rotation,
    color: token.color,
    showLabel: token.showLabel,
    locked: token.locked,
    visibilityMode: token.visibilityMode,
    visibleOnDisplay: token.visibleOnDisplay,
    meta: token.meta,
  };
}

/** Re-create payload for a deleted drawing. */
function drawingToCreateInput(
  drawing: DrawingDTO,
): CreateDrawingInput & { id: string } {
  return {
    id: drawing.id,
    kind: drawing.kind,
    data: drawing.data,
    visibilityMode: drawing.visibilityMode,
    visibleOnDisplay: drawing.visibleOnDisplay,
  };
}

/** Re-create payload for a deleted pin. */
function pinToUpsertInput(pin: MapPinDTO): UpsertPinInput & { id: string } {
  return {
    id: pin.id,
    x: pin.x,
    y: pin.y,
    label: pin.label,
    description: pin.description,
    icon: pin.icon,
    color: pin.color,
    linkType: pin.linkType,
    targetSceneId: pin.targetSceneId,
    targetEntityId: pin.targetEntityId,
    visibilityMode: pin.visibilityMode,
    visibleOnDisplay: pin.visibleOnDisplay,
  };
}

/** Legacy clipboard fallback for browsers without the async clipboard API. */
function legacyCopyText(value: string): void {
  const area = document.createElement('textarea');
  area.value = value;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  const copied = document.execCommand('copy');
  document.body.removeChild(area);
  if (!copied) throw new Error('Clipboard copy failed');
}

/**
 * Chain of parent scenes for `current`, ordered root-first. Cycle-safe: a
 * `Set` of visited ids stops parent loops (including loops that route back
 * through the current scene) instead of spinning forever.
 */
export function buildSceneAncestors(
  scenes: SceneSummaryDTO[],
  current: SceneDetailDTO | null,
): SceneSummaryDTO[] {
  if (!current) return [];
  const byId = new Map<string, SceneSummaryDTO>();
  for (const scene of scenes) byId.set(scene.id, scene);

  const ancestors: SceneSummaryDTO[] = [];
  const visited = new Set<string>([current.id]);
  let parentId = current.parentSceneId;
  while (parentId != null && !visited.has(parentId)) {
    const parent = byId.get(parentId);
    if (!parent) break;
    visited.add(parent.id);
    ancestors.unshift(parent);
    parentId = parent.parentSceneId;
  }
  return ancestors;
}

/** Compact grid summary for the breadcrumb bar badge. */
function gridBadgeFor(grid: SceneDetailDTO['grid']): string {
  if (grid.type === 'none') return 'GRIDLESS';
  const shape = grid.type === 'square' ? 'SQUARE' : 'HEX';
  return `${shape} ${grid.cellSize}px`;
}

/**
 * Friendly message for the glass recovery card shown when the initial
 * campaign probe fails (`403` / `404` / network) with no live projection.
 */
function probeErrorMessage(error: unknown): string {
  if (isApiError(error)) {
    if (error.status === 403) {
      return 'You do not have access to this campaign.';
    }
    if (error.status === 404) {
      return 'Campaign not found — it may have been deleted.';
    }
    return error.message;
  }
  if (error instanceof Error && error.message) return error.message;
  return 'The campaign could not be loaded. Check your connection and retry.';
}

export function CampaignWorkspace({
  campaignId,
  onBackToLobby,
}: CampaignWorkspaceProps) {
  const auth = useAuth();
  const user = auth.user;

  /* -- session probe & roster override -------------------------------------
   *
   * One `campaignsApi.get` probe guards the socket handshake on every
   * campaign / load attempt. `401` hands recovery to `auth.refresh()`; other
   * failures surface the glass recovery card below — but only while no live
   * projection exists, so the socket (not HTTP) stays the source of truth.
   */

  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [authFailed, setAuthFailed] = useState(false);
  /** Opens the account (change password) modal from the pill dock. */
  const [accountOpen, setAccountOpen] = useState(false);
  /**
   * Fresh REST roster for the settings modal after member mutations; the
   * next WS `state:snapshot` clears it and takes over as the authority.
   */
  const [membersOverride, setMembersOverride] = useState<
    CampaignMemberDTO[] | null
  >(null);

  /** Latest WS projection, read by the probe without re-triggering it. */
  const stateRef = useRef<ProjectedCampaignState | null>(null);
  /** Latest `auth.refresh`, read by the probe without re-triggering it. */
  const authRefreshRef = useRef(auth.refresh);

  const socket = useCampaignSocket({
    campaignId,
    enabled: !authFailed && !loadError,
  });
  const { status, state, viewedScene, lastError } = socket;

  const isGm = state?.viewerRole === 'gm';
  const campaign = state?.campaign ?? null;
  const scenes: SceneSummaryDTO[] = state?.scenes ?? [];
  const members = state?.members ?? [];
  const activeSceneId = state?.activeSceneId ?? campaign?.activeSceneId ?? null;
  const tracker = campaign?.turnTracker ?? EMPTY_TRACKER;

  // Keep the refresh callback current without ever re-running the probe.
  useEffect(() => {
    authRefreshRef.current = auth.refresh;
  }, [auth.refresh]);

  // A fresh server projection is authoritative: stale HTTP errors and REST
  // roster overrides are dropped so the socket remains the single source of
  // truth for campaign state and members.
  useEffect(() => {
    stateRef.current = state;
    if (state) {
      setLoadError(null);
      setMembersOverride(null);
    }
  }, [state]);

  /**
   * Session & access probe. `401` flips `authFailed` (parking the socket)
   * and defers to `auth.refresh()` — the provider reroutes to the sign-in
   * screen once the session is really gone. `403` / `404` / network failures
   * only matter while no live projection exists: socket-driven harnesses
   * that never mock HTTP must stay green.
   */
  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        await campaignsApi.get(campaignId);
        if (!cancelled) setAuthFailed(false);
      } catch (caught) {
        if (cancelled) return;
        if (isApiError(caught) && caught.status === 401) {
          setAuthFailed(true);
          void authRefreshRef.current();
          return;
        }
        if (!stateRef.current) setLoadError(probeErrorMessage(caught));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [campaignId, loadAttempt]);

  /* -- undo/redo stack (reset whenever the campaign table changes) -------- */
  const {
    canUndo,
    canRedo,
    push: pushUndoCommand,
    undo: undoCommand,
    redo: redoCommand,
    clear: clearUndoStack,
  } = useUndoRedo();

  /* -- template overlay: template routes have no WS broadcast yet --------- */
  const [templateUpserts, setTemplateUpserts] = useState<EntityTemplateDTO[]>(
    [],
  );
  const [templateRemovals, setTemplateRemovals] = useState<string[]>([]);
  const templates = useMemo(() => {
    const byId = new Map<string, EntityTemplateDTO>();
    for (const template of state?.templates ?? []) byId.set(template.id, template);
    for (const template of templateUpserts) byId.set(template.id, template);
    for (const id of templateRemovals) byId.delete(id);
    return [...byId.values()];
  }, [state?.templates, templateUpserts, templateRemovals]);

  /* -- entity overlay: entities created through the AI panel appear ------- */
  const [entityUpserts, setEntityUpserts] = useState<EntityDTO[]>([]);
  const entities: EntityDTO[] = useMemo(() => {
    const byId = new Map<string, EntityDTO>();
    for (const entity of state?.entities ?? []) byId.set(entity.id, entity);
    for (const entity of entityUpserts) byId.set(entity.id, entity);
    return [...byId.values()];
  }, [state?.entities, entityUpserts]);

  /* -- local UI state ------------------------------------------------------ */
  const [tool, setTool] = useState<MapTool>('select');
  const [drawColor, setDrawColor] = useState('#f59e0b');
  const [strokeWidth, setStrokeWidth] = useState(3);
  const [fogBrushRadius, setFogBrushRadius] = useState(40);
  const [selectedTokenId, setSelectedTokenId] = useState<string | null>(null);
  const [fitViewSignal, setFitViewSignal] = useState(0);
  const [rightDrawerOpen, setRightDrawerOpen] = useState(true);
  const [rightTab, setRightTab] = useState<RightTab>('entities');
  /** Bumped by the filmstrip `+` pill to open the drawer's New Scene form. */
  const [openSceneFormSignal, setOpenSceneFormSignal] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [templateEdit, setTemplateEdit] = useState<EntityTemplateDTO | null>(null);
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [visibility, setVisibility] = useState<VisibilityTarget | null>(null);
  const [pinDraft, setPinDraft] = useState<PinDraft | null>(null);
  const [pinForm, setPinForm] = useState<PinFormState>(EMPTY_PIN_FORM);
  const [browseScene, setBrowseScene] = useState<SceneDetailDTO | null>(null);
  const [tutorialOpen, setTutorialOpen] = useState(false);
  const [aiSettingsOpen, setAiSettingsOpen] = useState(false);
  /** Bumped after every AI settings save so the assistant reloads config. */
  const [aiConfigVersion, setAiConfigVersion] = useState(0);
  const [measureUnitsPerCell, setMeasureUnitsPerCell] = useState(5);
  const [measureUnitLabel, setMeasureUnitLabel] = useState('ft');
  const [finishFogPolySignal, setFinishFogPolySignal] = useState(0);
  const [cancelFogPolySignal, setCancelFogPolySignal] = useState(0);
  const [activeFogPoly, setActiveFogPoly] = useState<FogPolyState | null>(null);
  const [inviteCopied, setInviteCopied] = useState(false);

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
    // Leaving the campaign (or a reconnect to a different table) resets
    // browse state, the selection and the undo/redo history.
    setBrowseScene(null);
    setSelectedTokenId(null);
    setPinDraft(null);
    setEntityUpserts([]);
    clearUndoStack();
  }, [campaignId, clearUndoStack]);

  // First visit per browser: the field manual opens automatically until the
  // user dismisses it; the header `?`/Tutorial trigger reopens it later.
  useEffect(() => {
    if (!hasSeenTutorial()) setTutorialOpen(true);
  }, []);

  const displayScene: SceneDetailDTO | null = useMemo(() => {
    if (viewedScene) return viewedScene;
    if (browseScene) return browseScene;
    return state?.activeScene ?? null;
  }, [viewedScene, browseScene, state?.activeScene]);

  const staging = isGm && displayScene != null && displayScene.id !== activeSceneId;

  /* -- scene hierarchy breadcrumb bar ------------------------------------- */
  const sceneAncestors = buildSceneAncestors(scenes, displayScene);
  const sceneIsLive = displayScene != null && displayScene.id === activeSceneId;

  /** Bottom filmstrip roster: every scene visible to the viewer, ordered. */
  const filmstripScenes = useMemo(() => {
    const visible = (scene: SceneSummaryDTO): boolean =>
      isGm ||
      scene.visibilityMode === 'all_players' ||
      scene.id === activeSceneId;
    return scenes
      .filter(visible)
      .sort(
        (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name),
      );
  }, [scenes, isGm, activeSceneId]);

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

  /** Filmstrip `+` pill: open the drawer on Scenes with a fresh form. */
  const handleQuickCreateScene = useCallback(() => {
    setRightDrawerOpen(true);
    setRightTab('scenes');
    setOpenSceneFormSignal((signal) => signal + 1);
  }, []);

  /** Drawer scene-tree background upload: asset + scene patch round-trip. */
  const handleUploadSceneBackground = useCallback(
    async (sceneId: string, file: File) => {
      try {
        const { asset } = await assetsApi.upload(campaignId, file);
        await scenesApi.update(campaignId, sceneId, {
          backgroundAssetId: asset.id,
        });
      } catch {
        // Graceful no-op: the live snapshot surfaces the authoritative state.
      }
    },
    [campaignId],
  );

  /* -- tool switching ------------------------------------------------------- */

  const selectTool = useCallback((next: MapTool) => {
    setTool(next);
    if (next !== 'pin') setPinDraft(null);
  }, []);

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

  const spawnTokenAt = useCallback(
    (scene: SceneDetailDTO, token: UpsertTokenInput & { id: string }) => {
      socket.upsertToken(scene.id, token);
      pushUndoCommand({
        kind: 'token:create',
        sceneId: scene.id,
        token,
      });
    },
    [socket, pushUndoCommand],
  );

  const spawnTokenForEntity = useCallback(
    (entity: EntityDTO) => {
      const scene = displayScene;
      if (!scene) return;
      const center = canvasCenter() ?? {
        x: Math.round(scene.width / 2),
        y: Math.round(scene.height / 2),
      };
      const live = scene.id === activeSceneId;
      spawnTokenAt(scene, {
        id: newClientId(),
        name: entity.name,
        entityId: entity.id,
        imageAssetId: entity.portraitAssetId,
        ownerUserId: entity.ownerUserId,
        meta: { icon: resolveEntityIconId(entity) },
        x: Math.round(center.x),
        y: Math.round(center.y),
        sizeCells: 1,
        visibilityMode: live ? 'all_players' : 'gm_only',
        visibleOnDisplay: live && entity.visibleOnDisplay,
      });
    },
    [displayScene, activeSceneId, canvasCenter, spawnTokenAt],
  );

  /** HTML5 entity drop from the sidebar roster onto the map (GM). */
  const handleDropEntity = useCallback(
    (payload: DraggedEntityPayload, x: number, y: number) => {
      const scene = displayScene;
      if (!scene) return;
      const entity =
        entities.find((item) => item.id === payload.entityId) ?? null;
      const live = scene.id === activeSceneId;
      spawnTokenAt(scene, {
        id: newClientId(),
        name: entity?.name ?? (payload.name || 'Token'),
        entityId: payload.entityId,
        imageAssetId: entity?.portraitAssetId ?? payload.portraitAssetId,
        ownerUserId: payload.ownerUserId,
        ...(entity ? { meta: { icon: resolveEntityIconId(entity) } } : {}),
        x,
        y,
        sizeCells: 1,
        visibilityMode: live ? 'all_players' : 'gm_only',
        visibleOnDisplay: live && (entity?.visibleOnDisplay ?? true),
      });
    },
    [displayScene, entities, activeSceneId, spawnTokenAt],
  );

  /** Double click on a token opens the linked entity's sheet when it exists. */
  const openTokenSheet = useCallback(
    (token: TokenDTO) => {
      if (!token.entityId) return;
      const entity = entities.find((item) => item.id === token.entityId);
      if (entity) setSheet({ entity });
    },
    [entities],
  );

  /** REST patch for quick-bar token mutations (scale, rotation, lock). */
  const patchToken = useCallback(
    (token: TokenDTO, patch: Partial<UpsertTokenInput>) => {
      const scene = displayScene;
      if (!scene) return;
      void scenesApi
        .upsertToken(scene.campaignId ?? campaignId, scene.id, {
          id: token.id,
          name: token.name,
          x: token.x,
          y: token.y,
          ...patch,
        })
        .catch(() => undefined);
    },
    [displayScene, campaignId],
  );

  const toggleTokenLock = useCallback(
    (token: TokenDTO) => {
      patchToken(token, { locked: !token.locked });
    },
    [patchToken],
  );

  /** Undoable token removal (quick bar + Delete/Backspace shortcut). */
  const deleteToken = useCallback(
    (token: TokenDTO) => {
      const scene = displayScene;
      if (!scene) return;
      socket.deleteToken(scene.id, token.id);
      pushUndoCommand({
        kind: 'token:delete',
        sceneId: scene.id,
        token,
      });
      setSelectedTokenId(null);
    },
    [displayScene, socket, pushUndoCommand],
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
    const pin: UpsertPinInput & { id: string } = {
      id: newClientId(),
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
    };
    socket.upsertPin(scene.id, pin);
    pushUndoCommand({ kind: 'pin:create', sceneId: scene.id, pin });
    setPinDraft(null);
    setTool('select');
  }, [displayScene, pinDraft, pinForm, socket, pushUndoCommand]);

  const openEntityForPin = useCallback(
    (pin: MapPinDTO) => {
      const entity = entities.find((item) => item.id === pin.targetEntityId);
      if (entity) setSheet({ entity });
    },
    [entities],
  );

  /* -- fog + grid ------------------------------------------------------------- */

  const toggleFog = useCallback(
    (enabled: boolean) => {
      const scene = displayScene;
      if (!scene) return;
      const prev = scene.fog;
      socket.updateFog(scene.id, enabled, prev.defaultHidden !== false);
      pushUndoCommand({
        kind: 'fog',
        sceneId: scene.id,
        prev,
        next: { ...prev, enabled },
      });
    },
    [displayScene, socket, pushUndoCommand],
  );

  const revealAllFog = useCallback(() => {
    const scene = displayScene;
    if (!scene) return;
    const prev = scene.fog;
    const next: FogState = {
      enabled: true,
      defaultHidden: false,
      operations: [],
    };
    socket.updateFog(scene.id, true, false, []);
    pushUndoCommand({ kind: 'fog', sceneId: scene.id, prev, next });
  }, [displayScene, socket, pushUndoCommand]);

  const resetFog = useCallback(() => {
    const scene = displayScene;
    if (!scene) return;
    const prev = scene.fog;
    const next: FogState = {
      enabled: true,
      defaultHidden: true,
      operations: [],
    };
    socket.updateFog(scene.id, true, true, []);
    pushUndoCommand({ kind: 'fog', sceneId: scene.id, prev, next });
  }, [displayScene, socket, pushUndoCommand]);

  const handleFogOperation = useCallback(
    (operation: FogOperation) => {
      const scene = displayScene;
      if (!scene) return;
      const prev = scene.fog;
      socket.sendFogOp(scene.id, operation);
      pushUndoCommand({
        kind: 'fog',
        sceneId: scene.id,
        prev,
        next: { ...prev, operations: [...prev.operations, operation] },
      });
    },
    [displayScene, socket, pushUndoCommand],
  );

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

  /* -- undo/redo application -------------------------------------------------- */

  const applyCommand = useCallback(
    (command: UndoableCommand, direction: 'undo' | 'redo') => {
      const undoing = direction === 'undo';
      switch (command.kind) {
        case 'fog': {
          const fog = undoing ? command.prev : command.next;
          socket.updateFog(command.sceneId, fog.enabled, fog.defaultHidden, fog.operations);
          return;
        }
        case 'token:move':
          socket.moveToken(
            command.sceneId,
            command.tokenId,
            undoing ? command.prev.x : command.next.x,
            undoing ? command.prev.y : command.next.y,
          );
          return;
        case 'token:create':
          if (undoing) socket.deleteToken(command.sceneId, command.token.id);
          else socket.upsertToken(command.sceneId, command.token);
          return;
        case 'token:delete':
          if (undoing) {
            socket.upsertToken(command.sceneId, tokenToUpsertInput(command.token));
          } else {
            socket.deleteToken(command.sceneId, command.token.id);
          }
          return;
        case 'drawing:add':
          if (undoing) socket.deleteDrawing(command.sceneId, command.drawing.id);
          else socket.addDrawing(command.sceneId, command.drawing);
          return;
        case 'drawing:delete':
          if (undoing) {
            socket.addDrawing(command.sceneId, drawingToCreateInput(command.drawing));
          } else {
            socket.deleteDrawing(command.sceneId, command.drawing.id);
          }
          return;
        case 'pin:create':
          if (undoing) socket.deletePin(command.sceneId, command.pin.id);
          else socket.upsertPin(command.sceneId, command.pin);
          return;
        case 'pin:delete':
          if (undoing) socket.upsertPin(command.sceneId, pinToUpsertInput(command.pin));
          else socket.deletePin(command.sceneId, command.pin.id);
          return;
      }
    },
    [socket],
  );

  const handleUndo = useCallback(() => {
    const command = undoCommand();
    if (command) applyCommand(command, 'undo');
  }, [undoCommand, applyCommand]);

  const handleRedo = useCallback(() => {
    const command = redoCommand();
    if (command) applyCommand(command, 'redo');
  }, [redoCommand, applyCommand]);

  const handleMoveToken = useCallback(
    (tokenId: string, x: number, y: number) => {
      const scene = displayScene;
      if (!scene) return;
      const before = scene.tokens.find((token) => token.id === tokenId);
      if (!before || (before.x === x && before.y === y)) return;
      socket.moveToken(scene.id, tokenId, x, y);
      pushUndoCommand({
        kind: 'token:move',
        sceneId: scene.id,
        tokenId,
        prev: { x: before.x, y: before.y },
        next: { x, y },
      });
    },
    [displayScene, socket, pushUndoCommand],
  );

  const handleAddDrawing = useCallback(
    (drawing: CreateDrawingInput) => {
      const scene = displayScene;
      if (!scene) return;
      const withId: CreateDrawingInput & { id: string } = {
        ...drawing,
        id: drawing.id ?? newClientId(),
      };
      socket.addDrawing(scene.id, withId);
      pushUndoCommand({ kind: 'drawing:add', sceneId: scene.id, drawing: withId });
    },
    [displayScene, socket, pushUndoCommand],
  );

  const handleDeleteDrawing = useCallback(
    (drawingId: string) => {
      const scene = displayScene;
      if (!scene) return;
      const drawing = scene.drawings.find((item) => item.id === drawingId);
      if (!drawing) return;
      socket.deleteDrawing(scene.id, drawingId);
      pushUndoCommand({ kind: 'drawing:delete', sceneId: scene.id, drawing });
    },
    [displayScene, socket, pushUndoCommand],
  );

  /* -- selected token -------------------------------------------------------- */

  const selectedToken: TokenDTO | null =
    displayScene?.tokens.find((token) => token.id === selectedTokenId) ?? null;

  const deleteSelectedToken = useCallback(() => {
    if (!isGm || !selectedToken) return;
    deleteToken(selectedToken);
  }, [isGm, selectedToken, deleteToken]);

  /* -- keyboard shortcuts ------------------------------------------------------ */

  const anyModalOpen =
    settingsOpen ||
    templatesOpen ||
    aiSettingsOpen ||
    accountOpen ||
    tutorialOpen ||
    sheet !== null ||
    visibility !== null;

  useEffect(() => {
    if (anyModalOpen) return;

    const isTypingTarget = (target: EventTarget | null): boolean =>
      target instanceof HTMLElement &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable);

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (isTypingTarget(event.target)) return;
      const mod = event.ctrlKey || event.metaKey;

      if (mod) {
        const lower = event.key.toLowerCase();
        if (lower === 'z') {
          event.preventDefault();
          if (event.shiftKey) handleRedo();
          else handleUndo();
        } else if (lower === 'y') {
          event.preventDefault();
          handleRedo();
        }
        // Any other chord (Ctrl+C, Ctrl+F, …) stays with the browser.
        return;
      }

      switch (event.key) {
        case 'v':
        case 'V':
          event.preventDefault();
          selectTool('select');
          return;
        case 'h':
        case 'H':
          event.preventDefault();
          selectTool('pan');
          return;
        case 'm':
        case 'M':
          event.preventDefault();
          selectTool('measure');
          return;
        case 'f':
        case 'F':
          event.preventDefault();
          setFitViewSignal((signal) => signal + 1);
          return;
        case 'Delete':
        case 'Backspace':
          event.preventDefault();
          deleteSelectedToken();
          return;
        case 'Escape':
          event.preventDefault();
          setPinDraft(null);
          setSelectedTokenId(null);
          selectTool('select');
          return;
        case '?':
          setTutorialOpen(true);
          return;
        default:
          return;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    anyModalOpen,
    deleteSelectedToken,
    handleRedo,
    handleUndo,
    selectTool,
  ]);

  /* -- AI panel plumbing -------------------------------------------------------- */

  const handleAiEntityCreated = useCallback((entity: EntityDTO) => {
    // Surface the AI-created entity immediately; the server's entity:updated
    // broadcast refreshes the authoritative roster for every connected client.
    setEntityUpserts((current) => [
      ...current.filter((item) => item.id !== entity.id),
      entity,
    ]);
  }, []);

  /* -- top pill dock ---------------------------------------------------------- */

  const statusMeta = STATUS_META[status];

  /** True once the live link is down with a loaded campaign (banner state). */
  const linkDown =
    campaign != null && (status === 'disconnected' || status === 'error');

  const handleLogout = useCallback(() => {
    void auth.logout().then(() => onBackToLobby());
  }, [auth, onBackToLobby]);

  /**
   * Settings-modal member mutation: refetch the roster over REST so the
   * table updates immediately; the next WS `state:snapshot` (broadcast by
   * the server right after the mutation) clears the override and takes over.
   */
  const handleMembersChanged = useCallback(() => {
    void campaignsApi
      .get(campaignId)
      .then(({ members: fresh }) => setMembersOverride(fresh))
      .catch(() => undefined);
  }, [campaignId]);

  /** Recovery-card Retry: drop the stale error, re-probe, re-open the link. */
  const handleRetryLoad = useCallback(() => {
    setLoadError(null);
    setLoadAttempt((attempt) => attempt + 1);
    socket.reconnect();
  }, [socket]);

  const openTemplates = useCallback((template: EntityTemplateDTO | null) => {
    setTemplateEdit(template);
    setTemplatesOpen(true);
  }, []);

  const inviteCode = campaign?.inviteCode ?? null;
  const displayToken = campaign?.displayToken ?? null;
  const displayUrl =
    campaign && displayToken
      ? `${window.location.origin}/display/${campaign.id}?token=${encodeURIComponent(displayToken)}`
      : '';

  const copyInviteCode = useCallback(async () => {
    if (!inviteCode) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(inviteCode);
      } else {
        legacyCopyText(inviteCode);
      }
      setInviteCopied(true);
      window.setTimeout(() => setInviteCopied(false), 1600);
    } catch {
      // Clipboard blocked: the code stays readable in campaign settings.
    }
  }, [inviteCode]);

  return (
    <LayoutShell variant="canvas">
      {/* -- Edge-to-edge floating glass canvas ------------------------------- */}
      <div
        ref={stagePaneRef}
        className="relative h-screen w-screen overflow-hidden bg-[#07090d]"
      >
        <div className="absolute inset-0 flex items-center justify-center overflow-hidden">
          <ErrorBoundary
            title="Map stage error"
            resetKey={displayScene?.id ?? campaignId}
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
              measureUnitLabel={measureUnitLabel}
              measureUnitsPerCell={measureUnitsPerCell}
              finishFogPolySignal={finishFogPolySignal}
              cancelFogPolySignal={cancelFogPolySignal}
              onFogPolyStateChange={setActiveFogPoly}
              onViewportChange={(view) => {
                viewportRef.current = view;
              }}
              onSelectToken={(token) => setSelectedTokenId(token?.id ?? null)}
              onMoveToken={handleMoveToken}
              onDropEntity={isGm ? handleDropEntity : undefined}
              onDoubleClickToken={openTokenSheet}
              onAddDrawing={handleAddDrawing}
              onDeleteDrawing={handleDeleteDrawing}
              onPlacePin={openPinDraft}
              onFogOperation={handleFogOperation}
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
              rightInsetPx={rightDrawerOpen ? 324 : 0}
              defaultMinimapCollapsed
            />
          </ErrorBoundary>
        </div>

        {/* -- Glass recovery card: HTTP probe failed with no live state ----- */}
        {!campaign && loadError ? (
          <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/60 p-4">
            <div
              role="alert"
              aria-labelledby="workspace-load-error-heading"
              className="glass-surface-strong mx-auto flex w-full max-w-md flex-col gap-3 rounded-2xl p-5 text-left"
            >
              <div className="flex items-start gap-3">
                <AlertTriangle
                  size={18}
                  className="mt-0.5 shrink-0 text-danger"
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <h2
                    id="workspace-load-error-heading"
                    className="text-base font-semibold tracking-tight"
                  >
                    Campaign unavailable
                  </h2>
                  <p className="mt-1 text-[12px] leading-relaxed text-ink-dim">
                    {loadError}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  className="tactical-btn"
                  onClick={handleRetryLoad}
                >
                  <RotateCw size={12} aria-hidden="true" />
                  Retry
                </button>
                <button
                  type="button"
                  className="tactical-btn tactical-btn-ghost"
                  onClick={onBackToLobby}
                >
                  <ArrowLeft size={12} aria-hidden="true" />
                  Back to Lobby
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {linkDown ? (
          <div
            role="status"
            data-testid="connection-banner"
            aria-label={`Connection lost: ${statusMeta.label}`}
            title={`Live sync is down — ${statusMeta.label.toLowerCase()}`}
            className="glass-surface absolute top-[78px] left-1/2 z-40 flex max-w-[calc(100vw-32px)] -translate-x-1/2 items-center gap-2 overflow-x-auto scrollbar-none rounded-full border-warning/40 px-3.5 py-1.5 text-[11px] whitespace-nowrap"
          >
            <WifiOff
              size={12}
              className="shrink-0 text-warning"
              aria-hidden="true"
            />
            <span className="shrink-0 font-semibold text-warning">
              {statusMeta.label}
            </span>
            <span className="hidden md:inline shrink-0 text-ink-dim">
              Live sync is down — the map may be stale.
            </span>
            {lastError ? (
              <span className="max-w-[260px] shrink truncate font-mono text-[10px] text-danger">
                {lastError}
              </span>
            ) : null}
            <button
              type="button"
              className="tactical-btn tactical-btn-ghost min-h-0 shrink-0 px-2 py-0.5 text-[11px]"
              title="Reconnect live sync"
              onClick={socket.reconnect}
            >
              <RotateCw size={11} aria-hidden="true" />
              Reconnect
            </button>
          </div>
        ) : lastError ? (
          <div
            role="alert"
            className="glass-surface absolute top-[78px] left-1/2 z-40 -translate-x-1/2 rounded-full border-danger/40 px-3.5 py-1.5 font-mono text-[10px] text-danger whitespace-nowrap"
          >
            {lastError}
          </div>
        ) : null}

        {/* -- Top Floating Pill Dock ------------------------------------------ */}
        <div className="glass-surface absolute top-[18px] left-1/2 z-30 flex h-12 max-w-[calc(100vw-32px)] -translate-x-1/2 items-center gap-2 overflow-x-auto scrollbar-none rounded-full px-2.5 whitespace-nowrap">
          {/* Back to the campaign lobby. */}
          <button
            type="button"
            aria-label="Campaign lobby"
            title="Back to campaign lobby"
            onClick={onBackToLobby}
            className="glass-pill flex h-9 shrink-0 items-center gap-1.5 px-3 text-[11px] font-medium text-ink-dim transition-colors hover:text-ink"
          >
            <ArrowLeft size={13} aria-hidden="true" />
            <span className="hidden sm:inline">Campaigns</span>
          </button>

          {/* Campaign name chip. */}
          {campaign ? (
            <span
              className="glass-chip flex h-9 max-w-[150px] shrink-0 items-center truncate px-2.5 text-[11px] font-semibold text-ink"
              title={campaign.name}
            >
              {campaign.name}
            </span>
          ) : (
            <span className="shrink-0 px-1 text-[11px] text-ink-faint">
              Loading campaign…
            </span>
          )}

          {/* -- Scene hierarchy breadcrumb bar -------------------------------- */}
          <nav
            data-testid="scene-breadcrumb-bar"
            aria-label="Scene hierarchy"
            className="flex min-w-0 items-center gap-1.5"
          >
            {displayScene ? (
              <>
                {sceneAncestors.map((ancestor) => (
                  <span
                    key={ancestor.id}
                    className="flex min-w-0 items-center gap-1.5"
                  >
                    <button
                      type="button"
                      className="max-w-[150px] truncate rounded-full px-1.5 py-0.5 text-[11px] text-ink-dim transition-colors hover:bg-white/[0.07] hover:text-ink"
                      title={`Open scene ${ancestor.name}`}
                      onClick={() => openScene(ancestor.id)}
                    >
                      {ancestor.name} ({ancestor.mapType})
                    </button>
                    <ChevronRight
                      size={11}
                      className="shrink-0 text-ink-faint"
                      aria-hidden="true"
                    />
                  </span>
                ))}
                <span
                  aria-current="page"
                  className="max-w-[170px] truncate text-[11px] font-semibold text-ink"
                >
                  {displayScene.name} ({displayScene.mapType})
                </span>
                {sceneIsLive ? (
                  <span className="shrink-0 text-[10px] font-bold tracking-[0.14em] text-success uppercase">
                    LIVE FOR PLAYERS
                  </span>
                ) : isGm ? (
                  <span className="shrink-0 text-[10px] font-bold tracking-[0.14em] text-gm uppercase">
                    GM STAGING ONLY
                  </span>
                ) : null}
                <span className="tnum shrink-0 text-[10px] text-ink-dim">
                  {displayScene.width}×{displayScene.height}
                </span>
                <span className="glass-chip shrink-0 px-1.5 py-0.5 text-[9px] tracking-[0.08em] text-ink-dim uppercase">
                  {gridBadgeFor(displayScene.grid)}
                </span>
              </>
            ) : (
              <span className="px-1 text-[11px] text-ink-faint">
                No scene loaded
              </span>
            )}
          </nav>

          {/* Staging scene: push it live for players + table display. */}
          {staging && displayScene ? (
            <button
              type="button"
              aria-label="Push Scene Live"
              title="Push Scene Live"
              className="flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-gm/50 bg-gm-soft px-3 text-[11px] font-semibold text-gm transition-colors hover:bg-gm/20"
              onClick={() => socket.activateScene(displayScene.id, true, true)}
            >
              <Radio size={12} aria-hidden="true" />
              Push Live
            </button>
          ) : null}

          {/* Cast the table display in a new tab. */}
          {isGm && campaign ? (
            <button
              type="button"
              aria-label="Open table display"
              title="Open table display in a new tab"
              disabled={!displayToken}
              className="glass-pill flex h-9 shrink-0 items-center gap-1.5 px-3 text-[11px] font-medium text-ink-dim transition-colors hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
              onClick={() => {
                if (displayUrl) {
                  window.open(displayUrl, '_blank', 'noopener,noreferrer');
                }
              }}
            >
              <MonitorPlay size={13} aria-hidden="true" />
              <span className="hidden xl:inline">Cast TV</span>
            </button>
          ) : null}

          {/* -- Compact right utility cluster -------------------------------- */}
          <span className="h-4 w-px shrink-0 bg-white/10" aria-hidden="true" />
          <span
            role="status"
            aria-label={`Connection status: ${statusMeta.label}`}
            title={`Connection: ${statusMeta.label}`}
            className="flex h-9 shrink-0 items-center px-0.5"
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${statusMeta.dot}`}
              aria-hidden="true"
            />
          </span>
          {isGm && inviteCode ? (
            <button
              type="button"
              aria-label="Copy invite code"
              title="Copy invite code"
              className="glass-pill flex h-9 shrink-0 items-center gap-1.5 px-3 text-[11px] font-medium text-ink-dim transition-colors hover:text-ink"
              onClick={() => void copyInviteCode()}
            >
              {inviteCopied ? (
                <Check size={13} className="text-success" aria-hidden="true" />
              ) : (
                <Copy size={13} aria-hidden="true" />
              )}
              <span className="hidden xl:inline">
                {inviteCopied ? 'Copied' : 'Invite'}
              </span>
            </button>
          ) : null}
          <button
            type="button"
            aria-label="AI settings"
            title="AI provider settings (BYOK)"
            className="glass-pill flex h-9 shrink-0 items-center gap-1.5 px-3 text-[11px] font-medium text-ink-dim transition-colors hover:text-ink"
            onClick={() => setAiSettingsOpen(true)}
          >
            <Sparkles size={13} aria-hidden="true" />
            <span className="hidden xl:inline">AI</span>
          </button>
          {campaign ? (
            <button
              type="button"
              aria-label="Campaign settings"
              title="Campaign settings, invite code & table display"
              className="glass-pill flex h-9 shrink-0 items-center gap-1.5 px-3 text-[11px] font-medium text-ink-dim transition-colors hover:text-ink"
              onClick={() => setSettingsOpen(true)}
            >
              <Settings size={13} aria-hidden="true" />
              <span className="hidden xl:inline">Settings</span>
            </button>
          ) : null}
          {isGm ? (
            <button
              type="button"
              aria-label="Manage entity templates"
              title="Manage entity templates"
              className="glass-pill flex h-9 shrink-0 items-center gap-1.5 px-3 text-[11px] font-medium text-ink-dim transition-colors hover:text-ink"
              onClick={() => openTemplates(null)}
            >
              <Layers size={13} aria-hidden="true" />
              <span className="hidden xl:inline">Templates</span>
            </button>
          ) : null}
          <button
            type="button"
            aria-label="Tutorial"
            title="Open Tutorial (?)"
            className="glass-pill flex h-9 shrink-0 items-center gap-1.5 px-3 text-[11px] font-medium text-ink-dim transition-colors hover:text-ink"
            onClick={() => setTutorialOpen(true)}
          >
            <HelpCircle size={13} aria-hidden="true" />
            <span className="hidden xl:inline">Tutorial</span>
          </button>
          <button
            type="button"
            aria-label="Change password"
            title="Change password"
            className="glass-pill flex h-9 shrink-0 items-center gap-1.5 px-3 text-[11px] font-medium text-ink-dim transition-colors hover:text-ink"
            onClick={() => setAccountOpen(true)}
          >
            <KeyRound size={13} aria-hidden="true" />
            <span className="hidden xl:inline">Change password</span>
          </button>
          <button
            type="button"
            aria-label="Sign out"
            title="Sign out"
            className="glass-pill flex h-9 shrink-0 items-center gap-1.5 px-3 text-[11px] font-medium text-ink-dim transition-colors hover:text-ink"
            onClick={handleLogout}
          >
            <LogOut size={13} aria-hidden="true" />
            <span className="hidden xl:inline">Sign out</span>
          </button>
        </div>

        {/* -- Left vertical tool rail + contextual flyout --------------------- */}
        <div className="pointer-events-none absolute left-5 top-1/2 z-30 -translate-y-1/2">
          <MapToolbar
            hideStagingBanner
            isGm={isGm}
            canDraw={campaign?.settings.allowPlayerDrawing === true}
            tool={tool}
            onToolChange={selectTool}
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
            onFogRevealAll={revealAllFog}
            onFogResetHidden={resetFog}
            onGridChange={updateGrid}
            onFitView={() => setFitViewSignal((signal) => signal + 1)}
            onSyncDisplayViewport={syncDisplayViewport}
            onActivateScene={(sceneId) => socket.activateScene(sceneId, true, true)}
            canUndo={canUndo}
            canRedo={canRedo}
            onUndo={handleUndo}
            onRedo={handleRedo}
            activeFogPoly={activeFogPoly}
            onFinishPolygon={() => setFinishFogPolySignal((signal) => signal + 1)}
            onCancelPolygon={() => setCancelFogPolySignal((signal) => signal + 1)}
            measureUnitsPerCell={measureUnitsPerCell}
            measureUnitLabel={measureUnitLabel}
            onMeasureConfigChange={(unitsPerCell, unitLabel) => {
              setMeasureUnitsPerCell(unitsPerCell);
              setMeasureUnitLabel(unitLabel);
            }}
          />
        </div>

        {/* -- Floating selected-token quick bar (GM) --------------------------- */}
        {isGm && selectedToken && displayScene ? (
          <div
            data-testid="token-quick-bar"
            className="glass-surface-strong absolute top-[78px] left-1/2 z-30 flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1.5 shadow-2xl"
          >
            <MapPin size={11} className="text-gm" aria-hidden="true" />
            <span className="max-w-[160px] truncate text-[11px] font-medium text-ink">
              {selectedToken.name}
            </span>
            <span
              className="flex items-center gap-0.5 border-l border-white/10 pl-1"
              aria-label="Token scale"
            >
              {TOKEN_SCALES.map((scale) => (
                <button
                  key={scale}
                  type="button"
                  className={`tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5 text-[10px] ${
                    selectedToken.sizeCells === scale ? 'text-gm' : ''
                  }`}
                  title={`Scale ${scale}x`}
                  aria-label={`Scale ${scale}x`}
                  aria-pressed={selectedToken.sizeCells === scale}
                  onClick={() => patchToken(selectedToken, { sizeCells: scale })}
                >
                  {scale}×
                </button>
              ))}
            </span>
            <button
              type="button"
              className="tactical-btn tactical-btn-ghost min-h-0 px-1.5 py-0.5"
              title="Rotate +45°"
              aria-label="Rotate 45 degrees"
              onClick={() =>
                patchToken(selectedToken, {
                  rotation: (selectedToken.rotation + 45) % 360,
                })
              }
            >
              <RotateCw size={11} aria-hidden="true" />
              +45°
            </button>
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
              aria-label="Toggle token lock"
              onClick={() => toggleTokenLock(selectedToken)}
            >
              {selectedToken.locked ? (
                <Unlock size={11} aria-hidden="true" />
              ) : (
                <Lock size={11} aria-hidden="true" />
              )}
            </button>
            {selectedToken.entityId ? (
              <button
                type="button"
                className="tactical-btn tactical-btn-ghost min-h-0 px-1.5 py-0.5"
                title="Open entity sheet"
                aria-label="Open entity sheet"
                onClick={() => openTokenSheet(selectedToken)}
              >
                <FileText size={11} aria-hidden="true" />
                Sheet
              </button>
            ) : null}
            <button
              type="button"
              className="tactical-btn tactical-btn-ghost min-h-0 px-1.5 py-0.5 text-danger"
              title="Remove token"
              aria-label="Delete token"
              onClick={() => deleteToken(selectedToken)}
            >
              <Trash2 size={11} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="tactical-btn tactical-btn-ghost min-h-0 px-1 py-0.5"
              title="Deselect token"
              aria-label="Deselect token"
              onClick={() => setSelectedTokenId(null)}
            >
              <X size={11} aria-hidden="true" />
            </button>
          </div>
        ) : null}

        {/* -- Floating pin draft dialog (GM, Pin tool) ------------------------- */}
        {isGm && pinDraft && displayScene ? (
          <div
            className="glass-surface-strong absolute z-40 w-64 rounded-2xl p-2.5 shadow-2xl"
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
            <div className="mb-2 flex items-center justify-between border-b border-white/10 pb-1.5">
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
                  className="tactical-input mt-1 min-h-0 rounded-xl py-1 text-[12px]"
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
                  className="tactical-input mt-1 min-h-0 rounded-xl py-1 text-[12px]"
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
                  className="tactical-input min-h-0 rounded-xl py-1 text-[12px]"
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
                  className="tactical-input min-h-0 rounded-xl py-1 text-[12px]"
                  value={pinForm.targetEntityId}
                  onChange={(event) =>
                    setPinForm((form) => ({
                      ...form,
                      targetEntityId: event.target.value,
                    }))
                  }
                >
                  <option value="">— pick an entity —</option>
                  {entities.map((entity) => (
                    <option key={entity.id} value={entity.id}>
                      {entity.name}
                    </option>
                  ))}
                </select>
              ) : null}
              <div className="flex items-center justify-between gap-2">
                <select
                  aria-label="Pin visibility mode"
                  className="tactical-input min-h-0 flex-1 rounded-xl py-1 text-[12px]"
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

        {/* -- Single collapsible right floating glass drawer ------------------- */}
        {rightDrawerOpen ? (
          <aside
            data-testid="inspector-drawer"
            className="glass-surface absolute top-[84px] right-5 bottom-[84px] z-30 flex w-[304px] flex-col gap-3 rounded-[20px] p-3.5"
          >
            <div className="flex items-center justify-between gap-2">
              <div
                role="tablist"
                aria-label="Inspector panels"
                className="glass-seg"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === 'entities'}
                  title="Party roster"
                  className={`glass-seg-tab px-2.5 text-[11px] ${
                    rightTab === 'entities' ? 'text-player' : ''
                  }`}
                  onClick={() => setRightTab('entities')}
                >
                  Party
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === 'scenes'}
                  title="Scene hierarchy"
                  className={`glass-seg-tab px-2.5 text-[11px] ${
                    rightTab === 'scenes' ? 'text-player' : ''
                  }`}
                  onClick={() => setRightTab('scenes')}
                >
                  Scenes
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === 'turns'}
                  title="Turn tracker"
                  className={`glass-seg-tab px-2.5 text-[11px] ${
                    rightTab === 'turns' ? 'text-player' : ''
                  }`}
                  onClick={() => setRightTab('turns')}
                >
                  Turns
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === 'ai'}
                  title="AI Co-GM assistant"
                  className={`glass-seg-tab px-2.5 text-[11px] ${
                    rightTab === 'ai' ? 'text-gm' : ''
                  }`}
                  onClick={() => setRightTab('ai')}
                >
                  AI
                </button>
              </div>
              <button
                type="button"
                aria-label="Collapse inspector drawer"
                title="Collapse inspector drawer"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-white/10 text-ink-dim transition-colors hover:bg-white/[0.07] hover:text-ink"
                onClick={() => setRightDrawerOpen(false)}
              >
                <PanelRightClose size={14} aria-hidden="true" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-hidden">
              {rightTab === 'entities' ? (
                <EntityListPanel
                  entities={entities}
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
              ) : null}
              {rightTab === 'scenes' ? (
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
                  openFormSignal={openSceneFormSignal}
                  onUploadBackground={handleUploadSceneBackground}
                />
              ) : null}
              {rightTab === 'turns' ? (
                <TurnTrackerPanel
                  tracker={tracker}
                  entities={entities}
                  isGm={isGm}
                  onChange={(next) => {
                    if (isGm) socket.updateTurnTracker(next);
                  }}
                />
              ) : null}
              {rightTab === 'ai' ? (
                <AiAssistantPanel
                  campaignId={campaignId}
                  templates={templates}
                  isGm={isGm}
                  configVersion={aiConfigVersion}
                  onOpenSettings={() => setAiSettingsOpen(true)}
                  onEntityCreated={handleAiEntityCreated}
                />
              ) : null}
            </div>
          </aside>
        ) : (
          <button
            type="button"
            aria-label="Expand inspector drawer"
            title="Expand inspector drawer"
            className="glass-surface absolute top-[84px] right-5 z-30 flex items-center gap-2 rounded-full px-3.5 py-2 text-[11px] font-semibold text-ink-dim transition-colors hover:text-ink"
            onClick={() => setRightDrawerOpen(true)}
          >
            <PanelRightOpen size={14} aria-hidden="true" />
            Inspector
          </button>
        )}

        {/* -- Bottom-left dice pill --------------------------------------------- */}
        <div className="absolute bottom-5 left-5 z-30">
          <DiceRollerPopover placement="bottom-left" />
        </div>

        {/* -- Bottom-center visual scene filmstrip ----------------------------- */}
        {filmstripScenes.length > 0 || isGm ? (
          <nav
            data-testid="scene-filmstrip"
            aria-label="Scene filmstrip"
            className="glass-surface absolute bottom-5 left-1/2 z-30 flex max-w-[calc(100vw-340px)] md:max-w-[calc(100vw-400px)] xl:max-w-[min(900px,calc(100vw-480px))] -translate-x-1/2 items-center gap-1.5 overflow-x-auto scrollbar-none rounded-2xl p-1.5"
          >
            {filmstripScenes.map((scene) => {
              const live = scene.id === activeSceneId;
              const viewed = scene.id === (displayScene?.id ?? null);
              return (
                <button
                  key={scene.id}
                  type="button"
                  aria-label={scene.name}
                  aria-current={viewed ? 'true' : undefined}
                  title={`Open scene ${scene.name} (${scene.mapType})`}
                  className={`flex h-[34px] shrink-0 items-center gap-1.5 rounded-xl border px-1.5 transition-colors ${
                    viewed
                      ? 'border-player/50 bg-player-soft text-ink'
                      : 'border-white/10 bg-white/[0.045] text-ink-dim hover:bg-white/[0.08] hover:text-ink'
                  }`}
                  onClick={() => openScene(scene.id)}
                >
                  <img
                    src={
                      scene.backgroundAssetId
                        ? assetsApi.url(scene.backgroundAssetId)
                        : '/art/empty-map.jpg'
                    }
                    alt=""
                    width={38}
                    height={26}
                    draggable={false}
                    className="h-[26px] w-[38px] shrink-0 rounded-[7px] border border-white/10 object-cover"
                  />
                  <span className="max-w-[110px] truncate text-[11px] font-medium">
                    {scene.name}
                  </span>
                  {live ? (
                    <span className="rounded-full bg-success/15 px-1.5 py-0.5 text-[8px] font-bold tracking-[0.12em] text-success uppercase">
                      Live
                    </span>
                  ) : null}
                </button>
              );
            })}
            {isGm ? (
              <button
                type="button"
                aria-label="Quick create scene"
                title="Create new scene"
                className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-xl border border-gm/40 bg-gm-soft text-gm transition-colors hover:bg-gm/25"
                onClick={handleQuickCreateScene}
              >
                <Plus size={14} aria-hidden="true" />
              </button>
            ) : null}
          </nav>
        ) : null}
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
          members={membersOverride ?? members}
          currentUserId={user?.id}
          onMembersChanged={handleMembersChanged}
          onDeleted={onBackToLobby}
          onClose={() => setSettingsOpen(false)}
          onUpdated={() => undefined}
          onOpenAiSettings={() => setAiSettingsOpen(true)}
        />
      ) : null}

      {aiSettingsOpen ? (
        <AiSettingsModal
          isOpen
          onClose={() => setAiSettingsOpen(false)}
          onSaved={() => setAiConfigVersion((version) => version + 1)}
        />
      ) : null}

      <TutorialModal
        isOpen={tutorialOpen}
        defaultRole={isGm ? 'gm' : 'player'}
        onClose={() => setTutorialOpen(false)}
      />

      {user ? (
        <AccountModal
          isOpen={accountOpen}
          user={user}
          onClose={() => setAccountOpen(false)}
        />
      ) : null}
    </LayoutShell>
  );
}
