/**
 * Real-time campaign hub (spec Section 4, "WebSocket Protocol").
 *
 * One `ws` server is attached to the Fastify HTTP server's `'upgrade'`
 * event on pathname `/ws`. Upgrades are authenticated either via a table
 * display token (`?displayToken=`) or the signed `rpg_session` cookie of a
 * campaign member; anything else is rejected before the WebSocket handshake
 * completes.
 *
 * Every outbound frame is produced by the projection service, so players
 * and displays can never receive hidden scenes, private GM data, or
 * fog-of-war coordinates: `token:move` across a fog boundary degrades into
 * a freshly projected `scene:updated` instead of leaking the destination.
 */

import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type {
  ClientWsMessage,
  FogOperation,
  FogState,
  ServerWsMessage,
  ViewerContext,
} from '@rpg-manager/shared';
import { canViewerSeeItem, isPointFogged } from '@rpg-manager/shared';
import { WebSocket, WebSocketServer } from 'ws';
import { generateId, verifySessionToken } from '../auth/crypto.js';
import {
  findUserById,
  getCampaignMemberRole,
  matchesDisplayToken,
  SESSION_COOKIE_NAME,
} from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import { DEFAULT_FOG_STATE, DEFAULT_TURN_TRACKER } from '../db/schema.js';
import {
  boolToSql,
  jsonToSql,
  number as sqlNumber,
  optionalText,
  parseJson,
  sqlToBool,
  text,
  type Database,
  type SqlParam,
  type SqlRow,
} from '../db/sqlite.js';
import {
  activateScene,
  campaignAllowsPlayerDrawing,
  coerceVisibilityMode,
  isDrawingKind,
  isPinLinkType,
  isVisibilityMode,
  isValidFogOperation,
  loadPlayerVisibilityRules,
  normalizeDrawingData,
  normalizeFogState,
  normalizeTurnTracker,
  projectCampaignState,
  projectSceneDetail,
  projectTurnTrackerForViewer,
} from '../services/projection.js';

/* --------------------------------------------------------------------------
 * Public contracts (routes import these to fan REST mutations out)
 * ------------------------------------------------------------------------ */

/** Fan-out surface REST routes need; a subset of {@link CampaignWsHub}. */
export interface CampaignWsBroadcaster {
  /** Pushes a freshly projected `state:snapshot` to every campaign socket. */
  broadcastCampaignSnapshot(campaignId: string): void;
  /**
   * Pushes a freshly projected `scene:updated` to every campaign socket
   * currently viewing `sceneId` (GM staging view or the live active scene).
   */
  broadcastSceneUpdated(campaignId: string, sceneId: string): void;
}

export interface CampaignWsHub extends CampaignWsBroadcaster {
  /** Notifies every campaign socket that an entity changed. */
  broadcastEntityUpdated(campaignId: string, entityId: string): void;
  /** Detaches the upgrade listener and tears down every socket. */
  close(): void;
}

/** Per-socket bookkeeping. */
interface HubClient {
  ws: WebSocket;
  campaignId: string;
  viewer: ViewerContext;
  /** GM staging scene (`gm:watch_scene`); players/displays never stage. */
  watchedSceneId: string | null;
  alive: boolean;
}

/* --------------------------------------------------------------------------
 * Hub
 * ------------------------------------------------------------------------ */

export function attachWebSocketHub(
  fastify: FastifyInstance,
  db: Database,
  config: ServerConfig,
): CampaignWsHub {
  const secret = config.sessionSecret;
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<HubClient>();

  /* -- outbound helpers ------------------------------------------------- */

  function send(client: HubClient, message: ServerWsMessage): void {
    if (client.ws.readyState !== WebSocket.OPEN) return;
    try {
      client.ws.send(JSON.stringify(message));
    } catch {
      /* socket died mid-write; the close handler reaps it */
    }
  }

  function sendError(client: HubClient, code: string, message: string): void {
    send(client, { type: 'error', code, message });
  }

  function activeSceneIdOf(campaignId: string): string | null {
    const row = db.get(
      'SELECT active_scene_id FROM campaigns WHERE id = ?',
      campaignId,
    );
    return row ? optionalText(row, 'active_scene_id') : null;
  }

  function loadSceneRow(campaignId: string, sceneId: string): SqlRow | undefined {
    return db.get(
      'SELECT * FROM scenes WHERE id = ? AND campaign_id = ?',
      sceneId,
      campaignId,
    );
  }

  function turnTrackerOf(campaignId: string) {
    const row = db.get(
      'SELECT turn_tracker_json FROM campaigns WHERE id = ?',
      campaignId,
    );
    return normalizeTurnTracker(
      parseJson<unknown>(row?.turn_tracker_json, DEFAULT_TURN_TRACKER),
    );
  }

  /** The scene a socket is currently looking at. */
  function clientViewsScene(
    client: HubClient,
    sceneId: string,
    activeSceneId: string | null,
  ): boolean {
    if (client.viewer.kind === 'gm') {
      return (client.watchedSceneId ?? activeSceneId) === sceneId;
    }
    return activeSceneId === sceneId;
  }

  /* -- broadcasters ------------------------------------------------------ */

  function broadcastCampaignSnapshot(campaignId: string): void {
    for (const client of clients) {
      if (client.campaignId !== campaignId) continue;
      const state = projectCampaignState(
        db,
        campaignId,
        client.viewer,
        client.watchedSceneId,
      );
      if (!state) continue;
      send(client, { type: 'state:snapshot', state });
    }
  }

  function broadcastSceneUpdated(campaignId: string, sceneId: string): void {
    const activeSceneId = activeSceneIdOf(campaignId);
    for (const client of clients) {
      if (client.campaignId !== campaignId) continue;
      if (!clientViewsScene(client, sceneId, activeSceneId)) continue;
      send(client, {
        type: 'scene:updated',
        scene: projectSceneDetail(db, campaignId, sceneId, client.viewer),
        activeSceneId,
      });
    }
  }

  function broadcastEntityUpdated(campaignId: string, entityId: string): void {
    for (const client of clients) {
      if (client.campaignId !== campaignId) continue;
      send(client, { type: 'entity:updated', entityId });
    }
  }

  function broadcastTurnTracker(campaignId: string): void {
    const tracker = turnTrackerOf(campaignId);
    for (const client of clients) {
      if (client.campaignId !== campaignId) continue;
      send(client, {
        type: 'turn_tracker:updated',
        tracker: projectTurnTrackerForViewer(tracker, client.viewer),
      });
    }
  }

  /* -- permissions ------------------------------------------------------- */

  function actorIdOf(client: HubClient): string | null {
    if (client.viewer.kind === 'player') return client.viewer.userId;
    if (client.viewer.kind === 'gm') return client.viewer.userId ?? null;
    return null;
  }

  /** GM, or a player who owns the token / holds a `can_edit` rule. */
  function canEditToken(client: HubClient, tokenRow: SqlRow): boolean {
    if (client.viewer.kind === 'gm') return true;
    if (client.viewer.kind !== 'player') return false;
    if (optionalText(tokenRow, 'owner_user_id') === client.viewer.userId) {
      return true;
    }
    return loadPlayerVisibilityRules(
      db,
      client.campaignId,
      client.viewer.userId,
    ).canEdit('token', text(tokenRow, 'id'));
  }

  /** Permission-only visibility of a token row for a socket's viewer. */
  function tokenVisibleToViewer(target: HubClient, tokenRow: SqlRow): boolean {
    const item = {
      visibilityMode: coerceVisibilityMode(
        optionalText(tokenRow, 'visibility_mode'),
      ),
      visibleOnDisplay: sqlToBool(tokenRow.visible_on_display),
      ownerUserId: optionalText(tokenRow, 'owner_user_id'),
    };
    const customRule =
      target.viewer.kind === 'player'
        ? {
            canView: loadPlayerVisibilityRules(
              db,
              target.campaignId,
              target.viewer.userId,
            ).canView('token', text(tokenRow, 'id')),
          }
        : undefined;
    return canViewerSeeItem(target.viewer, item, customRule);
  }

  /* -- message plumbing --------------------------------------------------- */

  function handleMessage(client: HubClient, raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      sendError(client, 'bad_message', 'Message is not valid JSON');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendError(client, 'bad_message', 'Expected a JSON message object');
      return;
    }
    try {
      dispatch(client, parsed as ClientWsMessage);
    } catch (error) {
      fastify.log.error({ err: error }, 'ws message handling failed');
      sendError(client, 'internal_error', 'Failed to handle the message');
    }
  }

  function requireGm(client: HubClient, action: string): boolean {
    if (client.viewer.kind === 'gm') return true;
    sendError(client, 'gm_only', `Only the Game Master may ${action}`);
    return false;
  }

  function requireSceneId(
    client: HubClient,
    sceneId: unknown,
  ): string | null {
    if (typeof sceneId !== 'string' || sceneId === '') {
      sendError(client, 'invalid_message', 'A sceneId is required');
      return null;
    }
    return sceneId;
  }

  function dispatch(client: HubClient, message: ClientWsMessage): void {
    switch (message.type) {
      case 'ping':
        send(client, { type: 'pong' });
        return;
      case 'gm:watch_scene':
        handleWatchScene(client, message);
        return;
      case 'scene:activate':
        handleSceneActivate(client, message);
        return;
      case 'token:upsert':
        handleTokenUpsert(client, message);
        return;
      case 'token:move':
        handleTokenMove(client, message);
        return;
      case 'token:delete':
        handleTokenDelete(client, message);
        return;
      case 'drawing:add':
        handleDrawingAdd(client, message);
        return;
      case 'drawing:delete':
        handleDrawingDelete(client, message);
        return;
      case 'pin:upsert':
        handlePinUpsert(client, message);
        return;
      case 'pin:delete':
        handlePinDelete(client, message);
        return;
      case 'fog:op':
        handleFogOp(client, message);
        return;
      case 'fog:update':
        handleFogUpdate(client, message);
        return;
      case 'turn_tracker:update':
        handleTurnTrackerUpdate(client, message);
        return;
      case 'display:viewport':
        handleDisplayViewport(client, message);
        return;
      default:
        sendError(
          client,
          'unknown_message',
          `Unsupported message type ${JSON.stringify(
            (message as { type: string }).type,
          )}`,
        );
    }
  }

  /* -- GM staging --------------------------------------------------------- */

  function handleWatchScene(
    client: HubClient,
    message: Extract<ClientWsMessage, { type: 'gm:watch_scene' }>,
  ): void {
    if (!requireGm(client, 'stage scenes')) return;
    const sceneId =
      typeof message.sceneId === 'string' && message.sceneId !== ''
        ? message.sceneId
        : null;
    client.watchedSceneId = sceneId;

    const activeSceneId = activeSceneIdOf(client.campaignId);
    const target = sceneId ?? activeSceneId;
    const scene = target
      ? projectSceneDetail(db, client.campaignId, target, client.viewer)
      : null;
    // Staging is private: only this socket hears about it.
    send(client, { type: 'scene:updated', scene, activeSceneId });
  }

  /* -- scene activation --------------------------------------------------- */

  function handleSceneActivate(
    client: HubClient,
    message: Extract<ClientWsMessage, { type: 'scene:activate' }>,
  ): void {
    if (!requireGm(client, 'activate scenes')) return;
    if (typeof message.sceneId !== 'string' || message.sceneId === '') {
      sendError(client, 'invalid_message', 'A sceneId is required');
      return;
    }
    const applied = activateScene(
      db,
      client.campaignId,
      message.sceneId,
      message.publishToPlayers !== false,
      message.publishToDisplay !== false,
    );
    if (!applied) {
      sendError(client, 'scene_not_found', 'Scene not found');
      return;
    }
    broadcastCampaignSnapshot(client.campaignId);
  }

  /* -- tokens ------------------------------------------------------------- */

  function handleTokenUpsert(
    client: HubClient,
    message: Extract<ClientWsMessage, { type: 'token:upsert' }>,
  ): void {
    if (client.viewer.kind === 'display') {
      sendError(client, 'forbidden', 'Table displays are read-only');
      return;
    }
    const sceneId = requireSceneId(client, message.sceneId);
    if (!sceneId) return;
    const sceneRow = loadSceneRow(client.campaignId, sceneId);
    if (!sceneRow) {
      sendError(client, 'scene_not_found', 'Scene not found');
      return;
    }

    const input = message.token;
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      typeof input.name !== 'string' ||
      !input.name.trim()
    ) {
      sendError(client, 'invalid_token', 'A token name is required');
      return;
    }
    const x = typeof input.x === 'number' && Number.isFinite(input.x) ? input.x : null;
    const y = typeof input.y === 'number' && Number.isFinite(input.y) ? input.y : null;

    const isGm = client.viewer.kind === 'gm';
    const actorId = actorIdOf(client);
    const now = new Date().toISOString();

    if (typeof input.id === 'string' && input.id !== '') {
      const existing = db.get(
        'SELECT * FROM tokens WHERE id = ? AND scene_id = ?',
        input.id,
        sceneId,
      );
      if (!existing) {
        sendError(client, 'token_not_found', 'Token not found');
        return;
      }
      if (!canEditToken(client, existing)) {
        sendError(client, 'forbidden', 'You cannot edit this token');
        return;
      }

      const updates: string[] = [];
      const params: SqlParam[] = [];
      if (input.name.trim() !== '') {
        updates.push('name = ?');
        params.push(input.name.trim().slice(0, 120));
      }
      if (x !== null) {
        updates.push('x = ?');
        params.push(x);
      }
      if (y !== null) {
        updates.push('y = ?');
        params.push(y);
      }
      if (typeof input.sizeCells === 'number' && Number.isFinite(input.sizeCells) && input.sizeCells > 0) {
        updates.push('size_cells = ?');
        params.push(input.sizeCells);
      }
      if (typeof input.rotation === 'number' && Number.isFinite(input.rotation)) {
        updates.push('rotation = ?');
        params.push(input.rotation);
      }
      if (typeof input.color === 'string' && input.color !== '') {
        updates.push('color = ?');
        params.push(input.color.slice(0, 32));
      }
      if (typeof input.showLabel === 'boolean') {
        updates.push('show_label = ?');
        params.push(boolToSql(input.showLabel));
      }
      if (typeof input.locked === 'boolean') {
        updates.push('locked = ?');
        params.push(boolToSql(input.locked));
      }
      if (input.meta && typeof input.meta === 'object' && !Array.isArray(input.meta)) {
        updates.push('meta_json = ?');
        params.push(jsonToSql(input.meta));
      }
      if (input.entityId === null || typeof input.entityId === 'string') {
        updates.push('entity_id = ?');
        params.push(input.entityId);
      }
      if (input.imageAssetId === null || typeof input.imageAssetId === 'string') {
        updates.push('image_asset_id = ?');
        params.push(input.imageAssetId);
      }
      if (isGm) {
        if (isVisibilityMode(input.visibilityMode)) {
          updates.push('visibility_mode = ?');
          params.push(input.visibilityMode);
        }
        if (typeof input.visibleOnDisplay === 'boolean') {
          updates.push('visible_on_display = ?');
          params.push(boolToSql(input.visibleOnDisplay));
        }
        if (input.ownerUserId === null || typeof input.ownerUserId === 'string') {
          updates.push('owner_user_id = ?');
          params.push(input.ownerUserId);
        }
      }
      updates.push('updated_at = ?');
      params.push(now);
      db.prepare(`UPDATE tokens SET ${updates.join(', ')} WHERE id = ?`).run(
        ...params,
        input.id,
      );
    } else {
      if (x === null || y === null) {
        sendError(client, 'invalid_token', 'Token coordinates must be finite numbers');
        return;
      }
      const id = generateId();
      // Players always own what they create; a GM may attribute ownership.
      const ownerUserId = isGm
        ? typeof input.ownerUserId === 'string' && input.ownerUserId !== ''
          ? input.ownerUserId
          : null
        : actorId;
      db.prepare(
        `INSERT INTO tokens
           (id, campaign_id, scene_id, entity_id, owner_user_id, name,
            image_asset_id, x, y, size_cells, rotation, color, show_label, locked,
            visibility_mode, visible_on_display, meta_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        client.campaignId,
        sceneId,
        typeof input.entityId === 'string' && input.entityId !== '' ? input.entityId : null,
        ownerUserId,
        input.name.trim().slice(0, 120),
        typeof input.imageAssetId === 'string' && input.imageAssetId !== '' ? input.imageAssetId : null,
        x,
        y,
        typeof input.sizeCells === 'number' && Number.isFinite(input.sizeCells) && input.sizeCells > 0
          ? input.sizeCells
          : 1,
        typeof input.rotation === 'number' && Number.isFinite(input.rotation) ? input.rotation : 0,
        typeof input.color === 'string' && input.color !== '' ? input.color.slice(0, 32) : '#38bdf8',
        boolToSql(input.showLabel !== false),
        boolToSql(input.locked === true),
        isGm && isVisibilityMode(input.visibilityMode)
          ? input.visibilityMode
          : 'gm_only',
        boolToSql(isGm && input.visibleOnDisplay === true),
        jsonToSql(
          input.meta && typeof input.meta === 'object' && !Array.isArray(input.meta)
            ? input.meta
            : {},
        ),
        now,
        now,
      );
    }

    broadcastSceneUpdated(client.campaignId, sceneId);
  }

  /**
   * Fog-boundary safety: a GM (or a viewer for whom neither endpoint is
   * fogged and who may see the token) receives a cheap `token:moved`. When
   * the move crosses a fog boundary for a non-GM socket, the server sends a
   * freshly projected `scene:updated` instead, so hidden coordinates never
   * leak through a `token:moved` frame.
   */
  function handleTokenMove(
    client: HubClient,
    message: Extract<ClientWsMessage, { type: 'token:move' }>,
  ): void {
    const sceneId = requireSceneId(client, message.sceneId);
    if (!sceneId) return;
    if (typeof message.tokenId !== 'string' || message.tokenId === '') {
      sendError(client, 'invalid_message', 'A tokenId is required');
      return;
    }
    if (
      typeof message.x !== 'number' ||
      !Number.isFinite(message.x) ||
      typeof message.y !== 'number' ||
      !Number.isFinite(message.y)
    ) {
      sendError(client, 'invalid_move', 'Coordinates must be finite numbers');
      return;
    }

    const sceneRow = loadSceneRow(client.campaignId, sceneId);
    if (!sceneRow) {
      sendError(client, 'scene_not_found', 'Scene not found');
      return;
    }
    const tokenRow = db.get(
      'SELECT * FROM tokens WHERE id = ? AND scene_id = ?',
      message.tokenId,
      sceneId,
    );
    if (!tokenRow) {
      sendError(client, 'token_not_found', 'Token not found');
      return;
    }
    if (!canEditToken(client, tokenRow)) {
      sendError(client, 'forbidden', 'You cannot move this token');
      return;
    }
    if (sqlToBool(tokenRow.locked) && client.viewer.kind !== 'gm') {
      sendError(client, 'token_locked', 'That token is locked');
      return;
    }

    const fog = normalizeFogState(
      parseJson<unknown>(sceneRow.fog_json, DEFAULT_FOG_STATE),
    );
    const wasFogged = isPointFogged(sqlNumber(tokenRow, 'x'), sqlNumber(tokenRow, 'y'), fog);
    const nowFogged = isPointFogged(message.x, message.y, fog);

    db.prepare('UPDATE tokens SET x = ?, y = ?, updated_at = ? WHERE id = ?').run(
      message.x,
      message.y,
      new Date().toISOString(),
      message.tokenId,
    );

    const activeSceneId = activeSceneIdOf(client.campaignId);

    for (const target of clients) {
      if (target.campaignId !== client.campaignId) continue;

      if (target.viewer.kind === 'gm') {
        send(target, {
          type: 'token:moved',
          sceneId,
          tokenId: message.tokenId,
          x: message.x,
          y: message.y,
        });
        continue;
      }

      if (!fog.enabled || (!wasFogged && !nowFogged)) {
        // Both endpoints are visible terrain: stream the cheap delta, but
        // only to viewers allowed to see this token at all.
        if (tokenVisibleToViewer(target, tokenRow)) {
          send(target, {
            type: 'token:moved',
            sceneId,
            tokenId: message.tokenId,
            x: message.x,
            y: message.y,
          });
        }
        continue;
      }

      if (wasFogged !== nowFogged && clientViewsScene(target, sceneId, activeSceneId)) {
        // Fog visibility flipped: re-project so the token appears/disappears
        // cleanly without disclosing where it went.
        send(target, {
          type: 'scene:updated',
          scene: projectSceneDetail(db, client.campaignId, sceneId, target.viewer),
          activeSceneId,
        });
      }
      // Both endpoints fogged: the viewer never saw the token — send nothing.
    }
  }

  function handleTokenDelete(
    client: HubClient,
    message: Extract<ClientWsMessage, { type: 'token:delete' }>,
  ): void {
    if (!requireGm(client, 'delete tokens')) return;
    const sceneId = requireSceneId(client, message.sceneId);
    if (!sceneId) return;
    if (typeof message.tokenId !== 'string' || message.tokenId === '') {
      sendError(client, 'invalid_message', 'A tokenId is required');
      return;
    }
    const result = db.run(
      'DELETE FROM tokens WHERE id = ? AND scene_id = ?',
      message.tokenId,
      sceneId,
    );
    if (result.changes === 0) {
      sendError(client, 'token_not_found', 'Token not found');
      return;
    }
    broadcastSceneUpdated(client.campaignId, sceneId);
  }

  /* -- drawings ----------------------------------------------------------- */

  function handleDrawingAdd(
    client: HubClient,
    message: Extract<ClientWsMessage, { type: 'drawing:add' }>,
  ): void {
    if (client.viewer.kind === 'display') {
      sendError(client, 'forbidden', 'Table displays are read-only');
      return;
    }
    const sceneId = requireSceneId(client, message.sceneId);
    if (!sceneId) return;
    const sceneRow = loadSceneRow(client.campaignId, sceneId);
    if (!sceneRow) {
      sendError(client, 'scene_not_found', 'Scene not found');
      return;
    }
    if (
      client.viewer.kind === 'player' &&
      !campaignAllowsPlayerDrawing(db, client.campaignId)
    ) {
      sendError(client, 'drawing_disabled', 'Player drawing is disabled');
      return;
    }

    const input = message.drawing;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      sendError(client, 'invalid_drawing', 'A drawing payload is required');
      return;
    }
    if (!isDrawingKind(input.kind)) {
      sendError(client, 'invalid_drawing', 'kind must be a drawing kind');
      return;
    }
    const data = normalizeDrawingData(input.data);
    if (!data) {
      sendError(client, 'invalid_drawing', 'data.stroke is required');
      return;
    }

    const isGm = client.viewer.kind === 'gm';
    const id = generateId();
    db.prepare(
      `INSERT INTO drawings
         (id, campaign_id, scene_id, created_by_user_id, kind, data_json,
          visibility_mode, visible_on_display, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      client.campaignId,
      sceneId,
      actorIdOf(client),
      input.kind,
      jsonToSql(data),
      isGm && isVisibilityMode(input.visibilityMode)
        ? input.visibilityMode
        : 'all_players',
      boolToSql(isGm ? input.visibleOnDisplay !== false : true),
      new Date().toISOString(),
    );
    broadcastSceneUpdated(client.campaignId, sceneId);
  }

  function handleDrawingDelete(
    client: HubClient,
    message: Extract<ClientWsMessage, { type: 'drawing:delete' }>,
  ): void {
    if (client.viewer.kind === 'display') {
      sendError(client, 'forbidden', 'Table displays are read-only');
      return;
    }
    const sceneId = requireSceneId(client, message.sceneId);
    if (!sceneId) return;
    if (typeof message.drawingId !== 'string' || message.drawingId === '') {
      sendError(client, 'invalid_message', 'A drawingId is required');
      return;
    }
    const row = db.get(
      'SELECT * FROM drawings WHERE id = ? AND scene_id = ?',
      message.drawingId,
      sceneId,
    );
    if (!row) {
      sendError(client, 'drawing_not_found', 'Drawing not found');
      return;
    }
    const actorId = actorIdOf(client);
    if (client.viewer.kind !== 'gm' && optionalText(row, 'created_by_user_id') !== actorId) {
      sendError(client, 'forbidden', 'Only the GM or the creator may delete it');
      return;
    }
    db.run('DELETE FROM drawings WHERE id = ?', message.drawingId);
    broadcastSceneUpdated(client.campaignId, sceneId);
  }

  /* -- pins --------------------------------------------------------------- */

  function handlePinUpsert(
    client: HubClient,
    message: Extract<ClientWsMessage, { type: 'pin:upsert' }>,
  ): void {
    if (!requireGm(client, 'edit pins')) return;
    const sceneId = requireSceneId(client, message.sceneId);
    if (!sceneId) return;
    const sceneRow = loadSceneRow(client.campaignId, sceneId);
    if (!sceneRow) {
      sendError(client, 'scene_not_found', 'Scene not found');
      return;
    }

    const input = message.pin;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      sendError(client, 'invalid_pin', 'A pin payload is required');
      return;
    }
    const x = typeof input.x === 'number' && Number.isFinite(input.x) ? input.x : null;
    const y = typeof input.y === 'number' && Number.isFinite(input.y) ? input.y : null;
    const label =
      typeof input.label === 'string' ? input.label.trim().slice(0, 120) : '';

    if (typeof input.id === 'string' && input.id !== '') {
      const existing = db.get(
        'SELECT * FROM map_pins WHERE id = ? AND scene_id = ?',
        input.id,
        sceneId,
      );
      if (!existing) {
        sendError(client, 'pin_not_found', 'Pin not found');
        return;
      }
      const updates: string[] = [];
      const params: SqlParam[] = [];
      if (x !== null) {
        updates.push('x = ?');
        params.push(x);
      }
      if (y !== null) {
        updates.push('y = ?');
        params.push(y);
      }
      if (label !== '') {
        updates.push('label = ?');
        params.push(label);
      }
      if (typeof input.description === 'string') {
        updates.push('description = ?');
        params.push(input.description.slice(0, 2000));
      }
      if (typeof input.icon === 'string' && input.icon !== '') {
        updates.push('icon = ?');
        params.push(input.icon.slice(0, 64));
      }
      if (typeof input.color === 'string' && input.color !== '') {
        updates.push('color = ?');
        params.push(input.color.slice(0, 32));
      }
      if (isPinLinkType(input.linkType)) {
        updates.push('link_type = ?');
        params.push(input.linkType);
      }
      if (input.targetSceneId === null || typeof input.targetSceneId === 'string') {
        updates.push('target_scene_id = ?');
        params.push(input.targetSceneId);
      }
      if (input.targetEntityId === null || typeof input.targetEntityId === 'string') {
        updates.push('target_entity_id = ?');
        params.push(input.targetEntityId);
      }
      if (isVisibilityMode(input.visibilityMode)) {
        updates.push('visibility_mode = ?');
        params.push(input.visibilityMode);
      }
      if (typeof input.visibleOnDisplay === 'boolean') {
        updates.push('visible_on_display = ?');
        params.push(boolToSql(input.visibleOnDisplay));
      }
      if (updates.length > 0) {
        db.prepare(`UPDATE map_pins SET ${updates.join(', ')} WHERE id = ?`).run(
          ...params,
          input.id,
        );
      }
    } else {
      if (x === null || y === null) {
        sendError(client, 'invalid_pin', 'Pin x and y must be finite numbers');
        return;
      }
      if (label === '') {
        sendError(client, 'invalid_pin', 'A pin label is required');
        return;
      }
      const id = generateId();
      db.prepare(
        `INSERT INTO map_pins
           (id, campaign_id, scene_id, x, y, label, description, icon, color,
            link_type, target_scene_id, target_entity_id, visibility_mode,
            visible_on_display, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        client.campaignId,
        sceneId,
        x,
        y,
        label,
        typeof input.description === 'string' ? input.description.slice(0, 2000) : '',
        typeof input.icon === 'string' && input.icon !== '' ? input.icon.slice(0, 64) : 'pin',
        typeof input.color === 'string' && input.color !== '' ? input.color.slice(0, 32) : '#f59e0b',
        isPinLinkType(input.linkType) ? input.linkType : 'none',
        typeof input.targetSceneId === 'string' && input.targetSceneId !== ''
          ? input.targetSceneId
          : null,
        typeof input.targetEntityId === 'string' && input.targetEntityId !== ''
          ? input.targetEntityId
          : null,
        isVisibilityMode(input.visibilityMode) ? input.visibilityMode : 'gm_only',
        boolToSql(input.visibleOnDisplay === true),
        new Date().toISOString(),
      );
    }
    broadcastSceneUpdated(client.campaignId, sceneId);
  }

  function handlePinDelete(
    client: HubClient,
    message: Extract<ClientWsMessage, { type: 'pin:delete' }>,
  ): void {
    if (!requireGm(client, 'delete pins')) return;
    const sceneId = requireSceneId(client, message.sceneId);
    if (!sceneId) return;
    if (typeof message.pinId !== 'string' || message.pinId === '') {
      sendError(client, 'invalid_message', 'A pinId is required');
      return;
    }
    const result = db.run(
      'DELETE FROM map_pins WHERE id = ? AND scene_id = ?',
      message.pinId,
      sceneId,
    );
    if (result.changes === 0) {
      sendError(client, 'pin_not_found', 'Pin not found');
      return;
    }
    broadcastSceneUpdated(client.campaignId, sceneId);
  }

  /* -- fog ---------------------------------------------------------------- */

  function handleFogOp(
    client: HubClient,
    message: Extract<ClientWsMessage, { type: 'fog:op' }>,
  ): void {
    if (!requireGm(client, 'paint fog')) return;
    const sceneId = requireSceneId(client, message.sceneId);
    if (!sceneId) return;
    const sceneRow = loadSceneRow(client.campaignId, sceneId);
    if (!sceneRow) {
      sendError(client, 'scene_not_found', 'Scene not found');
      return;
    }
    if (!isValidFogOperation(message.operation)) {
      sendError(client, 'invalid_fog_operation', 'The fog operation is malformed');
      return;
    }
    const fog = normalizeFogState(
      parseJson<unknown>(sceneRow.fog_json, DEFAULT_FOG_STATE),
    );
    const operation = { ...(message.operation as FogOperation) };
    if (typeof operation.id !== 'string' || operation.id === '') {
      operation.id = generateId();
    }
    fog.operations.push(operation);
    db.prepare('UPDATE scenes SET fog_json = ?, updated_at = ? WHERE id = ?').run(
      jsonToSql(fog),
      new Date().toISOString(),
      sceneId,
    );
    broadcastSceneUpdated(client.campaignId, sceneId);
  }

  function handleFogUpdate(
    client: HubClient,
    message: Extract<ClientWsMessage, { type: 'fog:update' }>,
  ): void {
    if (!requireGm(client, 'update fog')) return;
    const sceneId = requireSceneId(client, message.sceneId);
    if (!sceneId) return;
    const sceneRow = loadSceneRow(client.campaignId, sceneId);
    if (!sceneRow) {
      sendError(client, 'scene_not_found', 'Scene not found');
      return;
    }
    const existing = normalizeFogState(
      parseJson<unknown>(sceneRow.fog_json, DEFAULT_FOG_STATE),
    );
    const fog: FogState = {
      enabled: message.enabled === true,
      defaultHidden: message.defaultHidden === true,
      operations:
        message.operations === undefined
          ? existing.operations
          : normalizeFogState({ operations: message.operations }).operations,
    };
    db.prepare('UPDATE scenes SET fog_json = ?, updated_at = ? WHERE id = ?').run(
      jsonToSql(fog),
      new Date().toISOString(),
      sceneId,
    );
    broadcastSceneUpdated(client.campaignId, sceneId);
  }

  /* -- turn tracker & display viewport -------------------------------------- */

  function handleTurnTrackerUpdate(
    client: HubClient,
    message: Extract<ClientWsMessage, { type: 'turn_tracker:update' }>,
  ): void {
    if (!requireGm(client, 'update the turn tracker')) return;
    if (!message.tracker || typeof message.tracker !== 'object' || Array.isArray(message.tracker)) {
      sendError(client, 'invalid_tracker', 'A turn tracker state is required');
      return;
    }
    const tracker = normalizeTurnTracker(message.tracker);
    db.prepare(
      'UPDATE campaigns SET turn_tracker_json = ?, updated_at = ? WHERE id = ?',
    ).run(
      jsonToSql(tracker),
      new Date().toISOString(),
      client.campaignId,
    );
    broadcastTurnTracker(client.campaignId);
  }

  function handleDisplayViewport(
    client: HubClient,
    message: Extract<ClientWsMessage, { type: 'display:viewport' }>,
  ): void {
    if (!requireGm(client, 'drive the display viewport')) return;
    const sceneId = requireSceneId(client, message.sceneId);
    if (!sceneId) return;
    if (
      typeof message.x !== 'number' ||
      !Number.isFinite(message.x) ||
      typeof message.y !== 'number' ||
      !Number.isFinite(message.y) ||
      typeof message.scale !== 'number' ||
      !Number.isFinite(message.scale)
    ) {
      sendError(client, 'invalid_viewport', 'x, y and scale must be finite numbers');
      return;
    }
    for (const target of clients) {
      if (target.campaignId !== client.campaignId) continue;
      if (target.viewer.kind !== 'display') continue;
      send(target, {
        type: 'display:viewport',
        sceneId,
        x: message.x,
        y: message.y,
        scale: message.scale,
      });
    }
  }

  /* -- connection lifecycle ------------------------------------------------ */

  function registerClient(
    ws: WebSocket,
    campaignId: string,
    viewer: ViewerContext,
  ): void {
    const client: HubClient = {
      ws,
      campaignId,
      viewer,
      watchedSceneId: null,
      alive: true,
    };
    clients.add(client);

    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('message', (data: { toString(): string }) => {
      handleMessage(client, data.toString());
    });
    ws.on('close', () => {
      clients.delete(client);
    });
    ws.on('error', () => {
      clients.delete(client);
      try {
        ws.terminate();
      } catch {
        /* already dead */
      }
    });

    // Spec: a connection opens with the caller's projected snapshot.
    const state = projectCampaignState(db, campaignId, viewer, null);
    if (state) {
      send(client, { type: 'state:snapshot', state });
    }
  }

  function rejectUpgrade(socket: Duplex, status: string): void {
    socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
    socket.destroy();
  }

  /** Minimal cookie reader for the raw upgrade request. */
  function readSessionCookie(req: IncomingMessage): string | undefined {
    const raw = req.headers.cookie;
    if (typeof raw !== 'string' || raw === '') return undefined;
    for (const part of raw.split(';')) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      if (part.slice(0, eq).trim() !== SESSION_COOKIE_NAME) continue;
      const value = part.slice(eq + 1).trim();
      return value === '' ? undefined : value;
    }
    return undefined;
  }

  function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      rejectUpgrade(socket, '404 Not Found');
      return;
    }
    if (url.pathname !== '/ws') {
      rejectUpgrade(socket, '404 Not Found');
      return;
    }

    const campaignId = url.searchParams.get('campaignId') ?? '';
    if (campaignId === '') {
      rejectUpgrade(socket, '401 Unauthorized');
      return;
    }
    if (!db.get('SELECT id FROM campaigns WHERE id = ?', campaignId)) {
      rejectUpgrade(socket, '404 Not Found');
      return;
    }

    const displayToken = url.searchParams.get('displayToken');
    let viewer: ViewerContext | null = null;

    if (displayToken !== null && displayToken !== '') {
      if (!matchesDisplayToken(db, campaignId, displayToken)) {
        rejectUpgrade(socket, '403 Forbidden');
        return;
      }
      viewer = { kind: 'display', campaignId };
    } else {
      const token = readSessionCookie(req);
      if (token === undefined) {
        rejectUpgrade(socket, '401 Unauthorized');
        return;
      }
      const payload = verifySessionToken(token, secret);
      if (!payload) {
        rejectUpgrade(socket, '401 Unauthorized');
        return;
      }
      const user = findUserById(db, payload.userId);
      if (!user) {
        rejectUpgrade(socket, '401 Unauthorized');
        return;
      }
      const role = getCampaignMemberRole(db, campaignId, user.id);
      if (!role) {
        rejectUpgrade(socket, '403 Forbidden');
        return;
      }
      viewer =
        role === 'gm'
          ? { kind: 'gm', userId: user.id }
          : { kind: 'player', userId: user.id };
    }

    const resolvedViewer = viewer;
    wss.handleUpgrade(req, socket, head, (ws) => {
      registerClient(ws, campaignId, resolvedViewer);
    });
  }

  const httpServer = fastify.server as HttpServer;
  httpServer.on('upgrade', onUpgrade);

  // Drop sockets that stopped answering protocol-level pings.
  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) {
        clients.delete(client);
        try {
          client.ws.terminate();
        } catch {
          /* already dead */
        }
        continue;
      }
      client.alive = false;
      try {
        client.ws.ping();
      } catch {
        /* socket is closing */
      }
    }
  }, 30_000);
  heartbeat.unref();

  return {
    broadcastCampaignSnapshot,
    broadcastSceneUpdated,
    broadcastEntityUpdated,
    close(): void {
      clearInterval(heartbeat);
      httpServer.off('upgrade', onUpgrade);
      for (const client of clients) {
        clients.delete(client);
        try {
          client.ws.terminate();
        } catch {
          /* already dead */
        }
      }
      wss.close();
    },
  };
}
