/**
 * Auto-reconnecting campaign WebSocket client (spec Section 4) plus the small
 * `useAssetImage` loader shared by every Konva map layer.
 *
 * The hook owns the authoritative client-side projection: `state` is only ever
 * replaced by server frames (`state:snapshot` / `scene:updated`), while local
 * edits (token drags) are applied optimistically and confirmed by the server
 * echo a few frames later.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ClientWsMessage,
  CreateDrawingInput,
  FogOperation,
  ProjectedCampaignState,
  SceneDetailDTO,
  ServerWsMessage,
  TurnTrackerState,
  UpsertPinInput,
  UpsertTokenInput,
} from '@rpg-manager/shared';
import { assetsApi, entitiesApi } from '../api/client';

/* --------------------------------------------------------------------------
 * Connection status & display viewport
 * ------------------------------------------------------------------------ */

export type SocketStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

/** Viewport pushed by the GM to every table display socket. */
export interface DisplayViewport {
  sceneId: string;
  x: number;
  y: number;
  scale: number;
}

/** First retry after 1s, doubling per attempt, capped at 15s. */
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 15000;

/* --------------------------------------------------------------------------
 * Socket URL helper (pure, testable)
 * ------------------------------------------------------------------------ */

export function buildCampaignSocketUrl(
  campaignId: string,
  displayToken?: string,
): string {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const params = new URLSearchParams({ campaignId });
  if (displayToken) params.set('displayToken', displayToken);
  return `${proto}://${window.location.host}/ws?${params.toString()}`;
}

/* --------------------------------------------------------------------------
 * Hook options & result
 * ------------------------------------------------------------------------ */

export interface UseCampaignSocketOptions {
  campaignId: string;
  /** Table display auth token; omit for cookie-authenticated sockets. */
  displayToken?: string;
  /** Default `true`. When false the hook stays fully disconnected. */
  enabled?: boolean;
  /**
   * Lightweight refresh callback for `entity:updated`. When omitted (and the
   * socket is cookie-authenticated) the hook refetches the entity list.
   */
  onEntityUpdated?: (entityId: string) => void;
}

export interface UseCampaignSocketResult {
  status: SocketStatus;
  state: ProjectedCampaignState | null;
  viewedScene: SceneDetailDTO | null;
  displayViewport: DisplayViewport | null;
  lastError: string | null;
  /** Increments on every `entity:updated` frame. */
  entityRevision: number;
  send(msg: ClientWsMessage): void;
  /**
   * Manual reconnect: clears `lastError` and tears the socket down for a
   * fresh connection attempt (used by the workspace banner's Reconnect).
   */
  reconnect(): void;
  watchScene(sceneId: string | null): void;
  activateScene(
    sceneId: string,
    publishToPlayers?: boolean,
    publishToDisplay?: boolean,
  ): void;
  moveToken(sceneId: string, tokenId: string, x: number, y: number): void;
  upsertToken(sceneId: string, token: UpsertTokenInput): void;
  deleteToken(sceneId: string, tokenId: string): void;
  addDrawing(sceneId: string, drawing: CreateDrawingInput): void;
  deleteDrawing(sceneId: string, drawingId: string): void;
  upsertPin(sceneId: string, pin: UpsertPinInput): void;
  deletePin(sceneId: string, pinId: string): void;
  sendFogOp(sceneId: string, operation: FogOperation): void;
  updateFog(
    sceneId: string,
    enabled: boolean,
    defaultHidden: boolean,
    operations?: FogOperation[],
  ): void;
  updateTurnTracker(tracker: TurnTrackerState): void;
  syncDisplayViewport(sceneId: string, x: number, y: number, scale: number): void;
}

/* --------------------------------------------------------------------------
 * Hook
 * ------------------------------------------------------------------------ */

export function useCampaignSocket(
  options: UseCampaignSocketOptions,
): UseCampaignSocketResult {
  const { campaignId, displayToken, enabled = true } = options;

  const [status, setStatus] = useState<SocketStatus>(
    enabled && campaignId ? 'connecting' : 'disconnected',
  );
  const [state, setState] = useState<ProjectedCampaignState | null>(null);
  const [viewedScene, setViewedScene] = useState<SceneDetailDTO | null>(null);
  const [displayViewport, setDisplayViewport] =
    useState<DisplayViewport | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [entityRevision, setEntityRevision] = useState(0);
  /** Bumped by `reconnect()`; restarts the socket lifecycle effect. */
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  /** Client-side staging watch (`gm:watch_scene`); re-sent after reconnects. */
  const watchSceneIdRef = useRef<string | null>(null);
  const entitiesInFlightRef = useRef(false);
  const onEntityUpdatedRef = useRef(options.onEntityUpdated);

  useEffect(() => {
    onEntityUpdatedRef.current = options.onEntityUpdated;
  });

  /** Optimistically patch a token in whichever scene view contains it. */
  const patchSceneTokens = useCallback(
    (sceneId: string, tokenId: string, x: number, y: number) => {
      const patch = (
        scene: SceneDetailDTO | null,
      ): SceneDetailDTO | null => {
        if (!scene || scene.id !== sceneId) return scene;
        if (!scene.tokens.some((token) => token.id === tokenId)) return scene;
        return {
          ...scene,
          tokens: scene.tokens.map((token) =>
            token.id === tokenId ? { ...token, x, y } : token,
          ),
        };
      };

      setViewedScene((prev) => patch(prev));
      setState((prev) =>
        prev ? { ...prev, activeScene: patch(prev.activeScene) } : prev,
      );
    },
    [],
  );

  const applyTurnTracker = useCallback((tracker: TurnTrackerState) => {
    setState((prev) =>
      prev
        ? { ...prev, campaign: { ...prev.campaign, turnTracker: tracker } }
        : prev,
    );
  }, []);

  const refetchEntities = useCallback(
    (entityId: string) => {
      setEntityRevision((revision) => revision + 1);

      const callback = onEntityUpdatedRef.current;
      if (callback) {
        callback(entityId);
        return;
      }

      // Displays authenticate via token, not cookies: no REST refetch there.
      if (displayToken || !campaignId || entitiesInFlightRef.current) return;
      entitiesInFlightRef.current = true;
      entitiesApi
        .list(campaignId)
        .then(({ entities }) =>
          setState((prev) => (prev ? { ...prev, entities } : prev)),
        )
        .catch(() => undefined)
        .finally(() => {
          entitiesInFlightRef.current = false;
        });
    },
    [campaignId, displayToken],
  );

  const handleMessage = useCallback(
    (msg: ServerWsMessage) => {
      switch (msg.type) {
        case 'pong':
          return;

        case 'state:snapshot': {
          setState(msg.state);
          setLastError(null);
          const watched =
            msg.state.watchedSceneId ?? watchSceneIdRef.current;
          if (
            watched == null ||
            (msg.state.activeScene != null &&
              msg.state.activeScene.id === watched)
          ) {
            setViewedScene(msg.state.activeScene);
          }
          return;
        }

        case 'scene:updated': {
          const scene = msg.scene;
          const activeSceneId = msg.activeSceneId;
          const watched = watchSceneIdRef.current;
          const staging = watched != null && watched !== activeSceneId;

          setViewedScene((prev) => {
            if (scene == null) {
              // View reset signal (scene deleted). Never drop a GM staging view
              // unless it was the watched scene that vanished.
              return staging && prev != null && prev.id !== watched
                ? prev
                : null;
            }
            if (!staging) return scene;
            if (scene.id === watched) return scene;
            if (prev != null && scene.id === prev.id) return scene;
            return prev; // active-scene broadcast must not clobber a GM staging view
          });

          setState((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              activeSceneId,
              activeScene:
                scene != null && scene.id === activeSceneId
                  ? scene
                  : prev.activeScene,
            };
          });
          return;
        }

        case 'token:moved':
          patchSceneTokens(msg.sceneId, msg.tokenId, msg.x, msg.y);
          return;

        case 'turn_tracker:updated':
          applyTurnTracker(msg.tracker);
          return;

        case 'entity:updated':
          refetchEntities(msg.entityId);
          return;

        case 'display:viewport':
          setDisplayViewport({
            sceneId: msg.sceneId,
            x: msg.x,
            y: msg.y,
            scale: msg.scale,
          });
          return;

        case 'error':
          setLastError(`${msg.code || 'ws_error'}: ${msg.message}`);
          return;

        default:
          return;
      }
    },
    [applyTurnTracker, patchSceneTokens, refetchEntities],
  );

  /* -- connection lifecycle ------------------------------------------------ */

  useEffect(() => {
    if (!enabled || !campaignId) {
      wsRef.current = null;
      setStatus('disconnected');
      return;
    }

    let closed = false;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;

    const scheduleReconnect = () => {
      if (closed) return;
      const delay = Math.min(
        BACKOFF_BASE_MS * 2 ** attempts,
        BACKOFF_MAX_MS,
      );
      attempts += 1;
      setStatus('reconnecting');
      timer = setTimeout(connect, delay);
    };

    const connect = () => {
      if (closed) return;
      setStatus(attempts === 0 ? 'connecting' : 'reconnecting');
      try {
        socket = new WebSocket(
          buildCampaignSocketUrl(campaignId, displayToken),
        );
      } catch {
        scheduleReconnect();
        return;
      }
      wsRef.current = socket;

      socket.addEventListener('open', () => {
        if (closed) return;
        attempts = 0;
        setStatus('connected');
        // Restore a GM staging watch after a reconnect.
        const watched = watchSceneIdRef.current;
        if (watched != null) {
          rawSend(socket, { type: 'gm:watch_scene', sceneId: watched });
        }
      });

      socket.addEventListener('message', (event: MessageEvent<string>) => {
        if (closed) return;
        try {
          handleMessage(JSON.parse(event.data) as ServerWsMessage);
        } catch {
          // Malformed frames are dropped; the server resyncs via snapshots.
        }
      });

      socket.addEventListener('close', () => {
        if (closed) return;
        if (wsRef.current === socket) wsRef.current = null;
        scheduleReconnect();
      });

      socket.addEventListener('error', () => {
        if (closed) return;
        setStatus('error');
      });
    };

    connect();

    return () => {
      closed = true;
      if (timer != null) clearTimeout(timer);
      if (socket != null && socket.readyState !== WebSocket.CLOSED) {
        socket.close();
      }
      if (wsRef.current === socket) wsRef.current = null;
    };
  }, [campaignId, displayToken, enabled, handleMessage, reconnectNonce]);

  /* -- typed dispatchers ---------------------------------------------------- */

  const send = useCallback((msg: ClientWsMessage) => {
    rawSend(wsRef.current, msg);
  }, []);

  const reconnect = useCallback(() => {
    setLastError(null);
    setReconnectNonce((nonce) => nonce + 1);
  }, []);

  const watchScene = useCallback((sceneId: string | null) => {
    watchSceneIdRef.current = sceneId;
    rawSend(wsRef.current, { type: 'gm:watch_scene', sceneId });
  }, []);

  const activateScene = useCallback(
    (sceneId: string, publishToPlayers?: boolean, publishToDisplay?: boolean) => {
      rawSend(wsRef.current, {
        type: 'scene:activate',
        sceneId,
        ...(publishToPlayers !== undefined ? { publishToPlayers } : {}),
        ...(publishToDisplay !== undefined ? { publishToDisplay } : {}),
      });
    },
    [],
  );

  const moveToken = useCallback(
    (sceneId: string, tokenId: string, x: number, y: number) => {
      // Optimistic local move while awaiting the authoritative `token:moved`.
      patchSceneTokens(sceneId, tokenId, x, y);
      rawSend(wsRef.current, { type: 'token:move', sceneId, tokenId, x, y });
    },
    [patchSceneTokens],
  );

  const upsertToken = useCallback((sceneId: string, token: UpsertTokenInput) => {
    rawSend(wsRef.current, { type: 'token:upsert', sceneId, token });
  }, []);

  const deleteToken = useCallback((sceneId: string, tokenId: string) => {
    rawSend(wsRef.current, { type: 'token:delete', sceneId, tokenId });
  }, []);

  const addDrawing = useCallback(
    (sceneId: string, drawing: CreateDrawingInput) => {
      rawSend(wsRef.current, { type: 'drawing:add', sceneId, drawing });
    },
    [],
  );

  const deleteDrawing = useCallback((sceneId: string, drawingId: string) => {
    rawSend(wsRef.current, { type: 'drawing:delete', sceneId, drawingId });
  }, []);

  const upsertPin = useCallback((sceneId: string, pin: UpsertPinInput) => {
    rawSend(wsRef.current, { type: 'pin:upsert', sceneId, pin });
  }, []);

  const deletePin = useCallback((sceneId: string, pinId: string) => {
    rawSend(wsRef.current, { type: 'pin:delete', sceneId, pinId });
  }, []);

  const sendFogOp = useCallback((sceneId: string, operation: FogOperation) => {
    rawSend(wsRef.current, { type: 'fog:op', sceneId, operation });
  }, []);

  const updateFog = useCallback(
    (sceneId: string, enabled: boolean, defaultHidden: boolean, operations?: FogOperation[]) => {
      rawSend(wsRef.current, {
        type: 'fog:update',
        sceneId,
        enabled,
        defaultHidden,
        ...(operations !== undefined ? { operations } : {}),
      });
    },
    [],
  );

  const updateTurnTracker = useCallback((tracker: TurnTrackerState) => {
    rawSend(wsRef.current, { type: 'turn_tracker:update', tracker });
  }, []);

  const syncDisplayViewport = useCallback(
    (sceneId: string, x: number, y: number, scale: number) => {
      rawSend(wsRef.current, {
        type: 'display:viewport',
        sceneId,
        x,
        y,
        scale,
      });
    },
    [],
  );

  return useMemo<UseCampaignSocketResult>(
    () => ({
      status,
      state,
      viewedScene,
      displayViewport,
      lastError,
      entityRevision,
      send,
      reconnect,
      watchScene,
      activateScene,
      moveToken,
      upsertToken,
      deleteToken,
      addDrawing,
      deleteDrawing,
      upsertPin,
      deletePin,
      sendFogOp,
      updateFog,
      updateTurnTracker,
      syncDisplayViewport,
    }),
    [
      status,
      state,
      viewedScene,
      displayViewport,
      lastError,
      entityRevision,
      send,
      reconnect,
      watchScene,
      activateScene,
      moveToken,
      upsertToken,
      deleteToken,
      addDrawing,
      deleteDrawing,
      upsertPin,
      deletePin,
      sendFogOp,
      updateFog,
      updateTurnTracker,
      syncDisplayViewport,
    ],
  );
}

function rawSend(socket: WebSocket | null, msg: ClientWsMessage): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(msg));
  return true;
}

/* --------------------------------------------------------------------------
 * Asset image loader (shared by map layers)
 * ------------------------------------------------------------------------ */

/**
 * Loads an uploaded asset into a browser `Image` via `assetsApi.url`, passing
 * the display token for table-display authentication when provided. Returns
 * `null` until the image decodes (layers render fallbacks meanwhile).
 */
export function useAssetImage(
  assetId?: string | null,
  displayToken?: string,
): HTMLImageElement | null {
  const [image, setImage] = useState<HTMLImageElement | null>(null);

  useEffect(() => {
    if (!assetId) {
      setImage(null);
      return;
    }

    let cancelled = false;
    const loader = new window.Image();
    loader.onload = () => {
      if (!cancelled) setImage(loader);
    };
    loader.onerror = () => {
      if (!cancelled) setImage(null);
    };
    loader.src = assetsApi.url(assetId, displayToken);

    return () => {
      cancelled = true;
      loader.onload = null;
      loader.onerror = null;
    };
  }, [assetId, displayToken]);

  return image;
}
