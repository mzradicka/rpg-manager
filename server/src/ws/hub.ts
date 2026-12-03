/**
 * Campaign WebSocket hub (spec Section 4 `/ws` protocol).
 *
 * Upgrade authentication: a `?displayToken=` matching the campaign's
 * `display_token` connects a read-only table display; anything else must
 * carry a valid `rpg_session` cookie for a campaign member (GM or player).
 * Invalid upgrades are rejected with `401`/`403` before `handleUpgrade`.
 *
 * Every frame sent to a socket is projected for *that* socket's viewer:
 * hidden scenes, fogged tokens/pins and GM secrets never cross the wire.
 * `token:move` is the one protocol message with extra teeth — when a token
 * crosses an active fog boundary, non-GM sockets receive a freshly
 * projected `scene:updated` instead of `token:moved` so fogged coordinates
 * can never be reconstructed from the wire format.
 */

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import {
  canViewerSeeItem,
  isPointFogged,
  type ClientWsMessage,
  type FogState,
  type ServerWsMessage,
  type TurnTrackerState,
  type ViewerContext,
} from '@rpg-manager/shared';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { verifySessionToken } from '../auth/crypto.js';
import {
  campaignExists,
  findUserById,
  getCampaignMemberRole,
  matchesDisplayToken,
  SESSION_COOKIE_NAME,
} from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import { DEFAULT_TURN_TRACKER } from '../db/schema.js';
import {
  jsonToSql,
  number as numCol,
  optionalText,
  parseJson,
  sqlToBool,
  type Database,
  type SqlRow,
} from '../db/sqlite.js';
import {
  filterTurnTrackerFor,
  loadVisibilityRules,
  projectCampaignState,
  projectSceneDetail,
  readVisibilityModeFromRow,
  ruleForViewer,
  visibleActiveSceneId,
} from '../services/projection.js';
import {
  addSceneDrawing,
  activateSceneRow,
  applySceneFogOperation,
  coerceTurnTracker,
  deleteSceneDrawing,
  deleteScenePin,
  deleteSceneToken,
  hasEditRule,
  loadSceneRow,
  SceneActionError,
  sceneFogOf,
  setSceneFog,
  upsertScenePin,
  upsertSceneToken,
  type SceneCaller,
} from '../routes/scenes.js';

/* --------------------------------------------------------------------------
 * Public hub surface
 * ------------------------------------------------------------------------ */

/** What REST routes need to trigger broadcasts on their mutations. */
export interface CampaignWsBroadcaster {
  broadcastCampaignSnapshot(campaignId: string): void;
  broadcastSceneUpdated(campaignId: string, sceneId: string): void;
}

export interface CampaignWsHub extends CampaignWsBroadcaster {
  broadcastEntityUpdated(campaignId: string, entityId: string): void;
  close(): void;
}

interface HubSocket {
  ws: WebSocket;
  campaignId: string;
  viewer: ViewerContext;
  /** GM staging scene (`gm:watch_scene`); never shared with clients. */
  watchedSceneId: string | null;
}

/* --------------------------------------------------------------------------
 * Helpers
 * ------------------------------------------------------------------------ */

function rejectUpgrade(socket: Duplex, statusLine: string): void {
  try {
    // `end()` flushes the response bytes before the FIN — a bare
    // `destroy()` can drop them and hang the client.
    socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
  } catch {
    /* the client may already be gone */
  }
}

/** Minimal cookie reader for raw upgrade requests (no Fastify cookies). */
function cookieValue(header: string | undefined, name: string): string | undefined {
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      const value = part.slice(index + 1).trim();
      return value ? decodeURIComponent(value) : undefined;
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireFinite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new SceneActionError(400, 'invalid_payload', `${label} must be a finite number`);
  }
  return value;
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) {
    throw new SceneActionError(400, 'invalid_payload', `${label} is required`);
  }
  return value;
}

function currentTurnTracker(db: Database, campaignId: string): TurnTrackerState {
  const row = db.get('SELECT turn_tracker_json FROM campaigns WHERE id = ?', campaignId);
  return parseJson<TurnTrackerState>(row?.turn_tracker_json, DEFAULT_TURN_TRACKER);
}

/* --------------------------------------------------------------------------
 * Hub implementation
 * ------------------------------------------------------------------------ */

export function attachWebSocketHub(
  fastify: FastifyInstance,
  db: Database,
  config: ServerConfig,
): CampaignWsHub {
  const secret = config.sessionSecret;
  const sockets = new Set<HubSocket>();
  const wss = new WebSocketServer({ noServer: true });
  wss.on('error', () => {
    /* never let a socket error take the process down */
  });

  function sendTo(entry: HubSocket, message: ServerWsMessage): void {
    if (entry.ws.readyState !== WebSocket.OPEN) return;
    try {
      entry.ws.send(JSON.stringify(message));
    } catch {
      /* broken pipe: the close handler will drop the entry */
    }
  }

  function sendError(entry: HubSocket, code: string, message: string): void {
    sendTo(entry, { type: 'error', code, message });
  }

  function entriesFor(campaignId: string): HubSocket[] {
    const out: HubSocket[] = [];
    for (const entry of sockets) {
      if (entry.campaignId === campaignId) out.push(entry);
    }
    return out;
  }

  function callerFor(viewer: ViewerContext): SceneCaller | null {
    if (viewer.kind === 'gm') return { userId: viewer.userId ?? '', isGm: true };
    if (viewer.kind === 'player') return { userId: viewer.userId, isGm: false };
    return null; // the table display is read-only
  }

  function requireGmEntry(entry: HubSocket, action: string): void {
    if (entry.viewer.kind !== 'gm') {
      throw new SceneActionError(403, 'gm_only', `Only the campaign GM may ${action}`);
    }
  }

  function activeSceneIdFor(entry: HubSocket): string | null {
    return visibleActiveSceneId(db, entry.campaignId, entry.viewer);
  }

  /** Per-viewer scene refresh; sockets that cannot see the scene get nothing. */
  function sendSceneUpdateFor(entry: HubSocket, sceneId: string): void {
    const scene = projectSceneDetail(db, entry.campaignId, sceneId, entry.viewer);
    if (!scene) return;
    sendTo(entry, {
      type: 'scene:updated',
      scene,
      activeSceneId: activeSceneIdFor(entry),
    });
  }

  /* -- Broadcaster API (used by REST routes) ---------------------------- */

  function broadcastCampaignSnapshot(campaignId: string): void {
    for (const entry of entriesFor(campaignId)) {
      const state = projectCampaignState(
        db,
        campaignId,
        entry.viewer,
        entry.watchedSceneId,
      );
      if (state) sendTo(entry, { type: 'state:snapshot', state });
    }
  }

  function broadcastSceneUpdated(campaignId: string, sceneId: string): void {
    for (const entry of entriesFor(campaignId)) {
      sendSceneUpdateFor(entry, sceneId);
    }
  }

  function broadcastEntityUpdated(campaignId: string, entityId: string): void {
    const row = db.get(
      'SELECT * FROM entities WHERE id = ? AND campaign_id = ?',
      entityId,
      campaignId,
    );
    if (row) {
      const entity = {
        visibilityMode: readVisibilityModeFromRow(row),
        visibleOnDisplay: sqlToBool(row.visible_on_display),
        ownerUserId: optionalText(row, 'owner_user_id'),
      };
      const rules = loadVisibilityRules(db, campaignId);
      for (const entry of entriesFor(campaignId)) {
        if (
          entry.viewer.kind === 'gm' ||
          canViewerSeeItem(
            entry.viewer,
            entity,
            ruleForViewer(rules, 'entity', entityId, entry.viewer),
          )
        ) {
          sendTo(entry, { type: 'entity:updated', entityId });
        }
      }
      return;
    }
    // A deleted entity leaves no data to leak — tell everyone to resync.
    for (const entry of entriesFor(campaignId)) {
      sendTo(entry, { type: 'entity:updated', entityId });
    }
  }

  /* -- C2S dispatch ------------------------------------------------------ */

  function handleTokenMove(
    entry: HubSocket,
    msg: Extract<ClientWsMessage, { type: 'token:move' }>,
  ): void {
    const { campaignId, viewer } = entry;
    if (viewer.kind === 'display') {
      throw new SceneActionError(403, 'read_only', 'The table display is read-only');
    }
    const caller = callerFor(viewer)!;
    const sceneId = requireId(msg.sceneId, 'sceneId');
    const tokenId = requireId(msg.tokenId, 'tokenId');
    const x = requireFinite(msg.x, 'x');
    const y = requireFinite(msg.y, 'y');

    const scene = loadSceneRow(db, campaignId, sceneId);
    if (!scene) {
      throw new SceneActionError(404, 'scene_not_found', 'Scene not found in this campaign');
    }
    const token: SqlRow | undefined = db.get(
      'SELECT * FROM tokens WHERE id = ? AND scene_id = ? AND campaign_id = ?',
      tokenId,
      sceneId,
      campaignId,
    );
    if (!token) {
      throw new SceneActionError(404, 'token_not_found', 'Token not found in this scene');
    }

    if (!caller.isGm) {
      if (sqlToBool(token.locked)) {
        throw new SceneActionError(423, 'token_locked', 'The GM locked this token');
      }
      const owner = optionalText(token, 'owner_user_id');
      if (owner !== caller.userId && !hasEditRule(db, campaignId, 'token', tokenId, caller.userId)) {
        throw new SceneActionError(
          403,
          'forbidden_token',
          'Only the GM or an editor granted by a visibility rule may move this token',
        );
      }
    }

    const fog: FogState = sceneFogOf(scene);
    const wasFogged = isPointFogged(numCol(token, 'x'), numCol(token, 'y'), fog);
    const nowFogged = isPointFogged(x, y, fog);

    db.prepare('UPDATE tokens SET x = ?, y = ?, updated_at = ? WHERE id = ?').run(
      x,
      y,
      new Date().toISOString(),
      tokenId,
    );

    const tokenLike = {
      visibilityMode: readVisibilityModeFromRow(token),
      visibleOnDisplay: sqlToBool(token.visible_on_display),
      ownerUserId: optionalText(token, 'owner_user_id'),
    };
    const rules = loadVisibilityRules(db, campaignId);

    for (const target of entriesFor(campaignId)) {
      const canSee = canViewerSeeItem(
        target.viewer,
        tokenLike,
        ruleForViewer(rules, 'token', tokenId, target.viewer),
      );
      if (target.viewer.kind === 'gm' || !fog.enabled || (!wasFogged && !nowFogged)) {
        if (canSee) {
          sendTo(target, { type: 'token:moved', sceneId, tokenId, x, y });
        }
      } else if (wasFogged !== nowFogged) {
        // Fog boundary crossing: hand the non-GM socket a freshly projected
        // scene instead of the raw coordinates.
        sendSceneUpdateFor(target, sceneId);
      }
      // Moving within fog sends non-GM sockets nothing at all.
    }
  }

  function dispatch(entry: HubSocket, msg: ClientWsMessage): void {
    const { campaignId, viewer } = entry;
    const caller = callerFor(viewer);

    switch (msg.type) {
      case 'ping':
        return sendTo(entry, { type: 'pong' });

      case 'gm:watch_scene': {
        if (viewer.kind !== 'gm') {
          throw new SceneActionError(403, 'gm_only', 'Only the campaign GM may stage scenes');
        }
        const sceneId =
          typeof msg.sceneId === 'string' && msg.sceneId ? msg.sceneId : null;
        entry.watchedSceneId = sceneId;
        // Staging is a private preview: only this socket hears about it.
        const scene = sceneId
          ? projectSceneDetail(db, campaignId, sceneId, viewer)
          : null;
        return sendTo(entry, {
          type: 'scene:updated',
          scene,
          activeSceneId: activeSceneIdFor(entry),
        });
      }

      case 'scene:activate': {
        requireGmEntry(entry, 'activate scenes');
        activateSceneRow(db, campaignId, requireId(msg.sceneId, 'sceneId'), {
          publishToPlayers: msg.publishToPlayers,
          publishToDisplay: msg.publishToDisplay,
        });
        return broadcastCampaignSnapshot(campaignId);
      }

      case 'token:upsert': {
        if (!caller) {
          throw new SceneActionError(403, 'read_only', 'The table display is read-only');
        }
        const sceneId = requireId(msg.sceneId, 'sceneId');
        upsertSceneToken(db, campaignId, sceneId, caller, msg.token);
        return broadcastSceneUpdated(campaignId, sceneId);
      }

      case 'token:move':
        return handleTokenMove(entry, msg);

      case 'token:delete': {
        requireGmEntry(entry, 'delete tokens');
        const sceneId = requireId(msg.sceneId, 'sceneId');
        deleteSceneToken(db, campaignId, sceneId, requireId(msg.tokenId, 'tokenId'));
        return broadcastSceneUpdated(campaignId, sceneId);
      }

      case 'drawing:add': {
        if (!caller) {
          throw new SceneActionError(403, 'read_only', 'The table display is read-only');
        }
        const sceneId = requireId(msg.sceneId, 'sceneId');
        addSceneDrawing(db, campaignId, sceneId, caller, msg.drawing);
        return broadcastSceneUpdated(campaignId, sceneId);
      }

      case 'drawing:delete': {
        if (!caller) {
          throw new SceneActionError(403, 'read_only', 'The table display is read-only');
        }
        const sceneId = requireId(msg.sceneId, 'sceneId');
        deleteSceneDrawing(
          db,
          campaignId,
          sceneId,
          requireId(msg.drawingId, 'drawingId'),
          caller,
        );
        return broadcastSceneUpdated(campaignId, sceneId);
      }

      case 'pin:upsert': {
        requireGmEntry(entry, 'edit pins');
        const sceneId = requireId(msg.sceneId, 'sceneId');
        upsertScenePin(db, campaignId, sceneId, msg.pin);
        return broadcastSceneUpdated(campaignId, sceneId);
      }

      case 'pin:delete': {
        requireGmEntry(entry, 'delete pins');
        const sceneId = requireId(msg.sceneId, 'sceneId');
        deleteScenePin(db, campaignId, sceneId, requireId(msg.pinId, 'pinId'));
        return broadcastSceneUpdated(campaignId, sceneId);
      }

      case 'fog:op': {
        requireGmEntry(entry, 'paint fog');
        const sceneId = requireId(msg.sceneId, 'sceneId');
        applySceneFogOperation(db, campaignId, sceneId, msg.operation);
        return broadcastSceneUpdated(campaignId, sceneId);
      }

      case 'fog:update': {
        requireGmEntry(entry, 'change fog');
        const sceneId = requireId(msg.sceneId, 'sceneId');
        setSceneFog(db, campaignId, sceneId, {
          enabled: msg.enabled,
          defaultHidden: msg.defaultHidden,
          operations: msg.operations,
        });
        return broadcastSceneUpdated(campaignId, sceneId);
      }

      case 'turn_tracker:update': {
        requireGmEntry(entry, 'update the turn tracker');
        const tracker = coerceTurnTracker(
          msg.tracker,
          currentTurnTracker(db, campaignId),
        );
        db.prepare(
          'UPDATE campaigns SET turn_tracker_json = ?, updated_at = ? WHERE id = ?',
        ).run(jsonToSql(tracker), new Date().toISOString(), campaignId);
        for (const target of entriesFor(campaignId)) {
          sendTo(target, {
            type: 'turn_tracker:updated',
            tracker: filterTurnTrackerFor(tracker, target.viewer),
          });
        }
        return;
      }

      case 'display:viewport': {
        requireGmEntry(entry, 'steer the display');
        const viewport = {
          type: 'display:viewport' as const,
          sceneId: requireId(msg.sceneId, 'sceneId'),
          x: requireFinite(msg.x, 'x'),
          y: requireFinite(msg.y, 'y'),
          scale: requireFinite(msg.scale, 'scale'),
        };
        for (const target of entriesFor(campaignId)) {
          if (target.viewer.kind === 'display') sendTo(target, viewport);
        }
        return;
      }

      default:
        return sendError(entry, 'unknown_message', 'Unknown message type');
    }
  }

  function handleRawMessage(entry: HubSocket, data: RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      return sendError(entry, 'invalid_json', 'Message is not valid JSON');
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string') {
      return sendError(entry, 'invalid_message', 'Message must be an object with a type');
    }
    try {
      dispatch(entry, parsed as ClientWsMessage);
    } catch (error) {
      if (error instanceof SceneActionError) {
        return sendError(entry, error.code, error.message);
      }
      return sendError(entry, 'internal_error', 'Unexpected server error');
    }
  }

  /* -- HTTP upgrade ------------------------------------------------------ */

  function completeUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    campaignId: string,
    viewer: ViewerContext,
  ): void {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const entry: HubSocket = { ws, campaignId, viewer, watchedSceneId: null };
      sockets.add(entry);
      ws.on('close', () => {
        sockets.delete(entry);
      });
      ws.on('error', () => {
        sockets.delete(entry);
      });
      ws.on('message', (data: RawData) => {
        handleRawMessage(entry, data);
      });

      // Spec: every client immediately receives its projected snapshot.
      const state = projectCampaignState(db, campaignId, viewer, null);
      if (state) {
        sendTo(entry, { type: 'state:snapshot', state });
      } else {
        sendError(entry, 'campaign_unavailable', 'Campaign state is unavailable');
        ws.close();
      }
    });
  }

  function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://rpg-manager.local');
    } catch {
      return rejectUpgrade(socket, '400 Bad Request');
    }
    if (url.pathname !== '/ws') {
      return rejectUpgrade(socket, '404 Not Found');
    }

    const campaignId = url.searchParams.get('campaignId') ?? '';
    if (!campaignId) return rejectUpgrade(socket, '401 Unauthorized');
    if (!campaignExists(db, campaignId)) {
      return rejectUpgrade(socket, '404 Not Found');
    }

    const displayToken =
      url.searchParams.get('displayToken') ?? url.searchParams.get('token') ?? '';
    if (displayToken && matchesDisplayToken(db, campaignId, displayToken)) {
      return completeUpgrade(req, socket, head, campaignId, {
        kind: 'display',
        campaignId,
      });
    }

    const sessionToken = cookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
    const payload = sessionToken ? verifySessionToken(sessionToken, secret) : null;
    const user = payload ? findUserById(db, payload.userId) : null;
    if (payload && user) {
      const role = getCampaignMemberRole(db, campaignId, user.id);
      if (role === 'gm') {
        return completeUpgrade(req, socket, head, campaignId, {
          kind: 'gm',
          userId: user.id,
        });
      }
      if (role === 'player') {
        return completeUpgrade(req, socket, head, campaignId, {
          kind: 'player',
          userId: user.id,
        });
      }
      // Valid session, but not a member of this campaign.
      return rejectUpgrade(socket, '403 Forbidden');
    }
    return rejectUpgrade(socket, displayToken ? '403 Forbidden' : '401 Unauthorized');
  }

  fastify.server.on('upgrade', onUpgrade);

  return {
    broadcastCampaignSnapshot,
    broadcastSceneUpdated,
    broadcastEntityUpdated,
    close(): void {
      fastify.server.removeListener('upgrade', onUpgrade);
      for (const entry of sockets) {
        try {
          entry.ws.terminate();
        } catch {
          /* ignore */
        }
      }
      sockets.clear();
      try {
        wss.close();
      } catch {
        /* ignore */
      }
    },
  };
}
