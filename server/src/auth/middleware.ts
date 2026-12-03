/**
 * Authentication + authorization middleware (spec Sections 4 and 7).
 *
 * Every guard is a plain factory so tests and `app.ts` can wire the same
 * handlers against any Fastify instance:
 *
 * ```ts
 * app.get('/x', { preHandler: [requireAuth(db, config.sessionSecret)] }, handler);
 * app.get('/api/campaigns/:id', { preHandler: [requireCampaignMember(db, secret)] }, handler);
 * ```
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { UserDTO, UserRole } from '@rpg-manager/shared';
import { verifySessionToken } from './crypto.js';
import { optionalText, text, type Database } from '../db/sqlite.js';

export const SESSION_COOKIE_NAME = 'rpg_session';
export const DISPLAY_TOKEN_HEADER = 'x-display-token';
export const DISPLAY_TOKEN_QUERY_PARAM = 'displayToken';

export type ViewerContext =
  | { kind: 'display'; campaignId: string }
  | { kind: 'gm'; userId: string }
  | { kind: 'player'; userId: string };

declare module 'fastify' {
  interface FastifyRequest {
    /** Populated by `requireAuth` / `requireCampaign*` guards. */
    authUser?: UserDTO;
    /** The caller's role inside the routed campaign. */
    campaignMemberRole?: UserRole;
    /** Campaign id resolved by the campaign guards. */
    campaignId?: string;
  }
}

export interface AuthedRequest extends FastifyRequest {
  authUser: UserDTO;
  campaignMemberRole?: UserRole;
}

/* --------------------------------------------------------------------------
 * Small param readers
 * ------------------------------------------------------------------------ */

function readString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function paramsOf(req: FastifyRequest): Record<string, unknown> {
  return (req.params ?? {}) as Record<string, unknown>;
}

function queryOf(req: FastifyRequest): Record<string, unknown> {
  return (req.query ?? {}) as Record<string, unknown>;
}

/** Route param holding the campaign id (`:id` on campaign routes, `:campaignId` elsewhere). */
export function campaignIdFromRequest(req: FastifyRequest): string | undefined {
  const params = paramsOf(req);
  return (
    readString(params.campaignId) ??
    readString(params.id) ??
    readString(req.campaignId)
  );
}

/* --------------------------------------------------------------------------
 * Sessions
 * ------------------------------------------------------------------------ */

export function toUserDto(row: {
  id: string;
  username: string;
  role: string;
  createdAt: string;
}): UserDTO {
  return {
    id: row.id,
    username: row.username,
    role: row.role === 'gm' ? 'gm' : 'player',
    createdAt: row.createdAt,
  };
}

export function findUserById(db: Database, userId: string): UserDTO | null {
  const row = db.get(
    'SELECT id, username, role, created_at FROM users WHERE id = ?',
    userId,
  );
  if (!row) return null;
  return toUserDto({
    id: text(row, 'id'),
    username: text(row, 'username'),
    role: text(row, 'role'),
    createdAt: text(row, 'created_at'),
  });
}

export function findUserByUsername(
  db: Database,
  username: string,
): UserDTO | null {
  const row = db.get(
    'SELECT id, username, role, created_at FROM users WHERE username = ? COLLATE NOCASE',
    username,
  );
  if (!row) return null;
  return toUserDto({
    id: text(row, 'id'),
    username: text(row, 'username'),
    role: text(row, 'role'),
    createdAt: text(row, 'created_at'),
  });
}

/** Extracts the raw session token from the cookie (or a Bearer header). */
export function readSessionToken(req: FastifyRequest): string | undefined {
  const cookies = (req as { cookies?: Record<string, string | undefined> })
    .cookies;
  const fromCookie = cookies?.[SESSION_COOKIE_NAME];
  if (typeof fromCookie === 'string' && fromCookie.length > 0) {
    return fromCookie;
  }
  const header = req.headers.authorization;
  if (typeof header === 'string' && /^bearer\s+/i.test(header)) {
    return header.replace(/^bearer\s+/i, '').trim() || undefined;
  }
  return undefined;
}

/**
 * Resolves the session user: the cookie token must both verify and point at an
 * existing `users` row (deleted users are logged out implicitly).
 */
export function getSessionUser(
  req: FastifyRequest,
  db: Database,
  secret: string,
): UserDTO | null {
  const token = readSessionToken(req);
  if (!token) return null;
  const payload = verifySessionToken(token, secret);
  if (!payload) return null;
  return findUserById(db, payload.userId);
}

/* --------------------------------------------------------------------------
 * Campaign membership
 * ------------------------------------------------------------------------ */

/** `gm` / `player` role of `userId` inside a campaign, `null` when not a member. */
export function getCampaignMemberRole(
  db: Database,
  campaignId: string,
  userId: string,
): UserRole | null {
  const member = db.get(
    'SELECT role FROM campaign_members WHERE campaign_id = ? AND user_id = ?',
    campaignId,
    userId,
  );
  if (member) {
    const role = optionalText(member, 'role');
    return role === 'gm' ? 'gm' : 'player';
  }
  const owned = db.get(
    'SELECT id FROM campaigns WHERE id = ? AND owner_gm_id = ?',
    campaignId,
    userId,
  );
  return owned ? 'gm' : null;
}

export function campaignExists(db: Database, campaignId: string): boolean {
  return Boolean(db.get('SELECT id FROM campaigns WHERE id = ?', campaignId));
}

/** Display tokens are compared through a fixed-length digest. */
function digestEquals(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

/** `true` when `token` is the campaign's current table-display token. */
export function matchesDisplayToken(
  db: Database,
  campaignId: string,
  token: string,
): boolean {
  const row = db.get(
    'SELECT display_token FROM campaigns WHERE id = ?',
    campaignId,
  );
  if (!row) return false;
  const stored = optionalText(row, 'display_token');
  if (!stored) return false;
  return digestEquals(stored, token);
}

/**
 * Resolves who is asking for a campaign's state:
 * 1. a valid table-display token (`?displayToken=` / `x-display-token`), else
 * 2. an authenticated GM member, else
 * 3. an authenticated player member, else `null`.
 */
export function resolveDisplayOrMemberViewer(
  req: FastifyRequest,
  db: Database,
  secret: string,
  campaignId: string,
): ViewerContext | null {
  const displayToken =
    readString(queryOf(req)[DISPLAY_TOKEN_QUERY_PARAM]) ??
    readString(queryOf(req).token) ??
    readString(req.headers[DISPLAY_TOKEN_HEADER]) ??
    (Array.isArray(req.headers[DISPLAY_TOKEN_HEADER])
      ? req.headers[DISPLAY_TOKEN_HEADER][0]
      : undefined);

  if (displayToken && matchesDisplayToken(db, campaignId, displayToken)) {
    return { kind: 'display', campaignId };
  }

  const user = getSessionUser(req, db, secret);
  if (!user) return null;
  const role = getCampaignMemberRole(db, campaignId, user.id);
  if (!role) return null;
  return role === 'gm'
    ? { kind: 'gm', userId: user.id }
    : { kind: 'player', userId: user.id };
}

/* --------------------------------------------------------------------------
 * Guards
 * ------------------------------------------------------------------------ */

function errorBody(code: string, message: string): { error: string; message: string } {
  return { error: code, message };
}

function reject(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send(errorBody(code, message));
}

interface MemberResolution {
  user: UserDTO;
  campaignId: string;
  role: UserRole;
}

type GuardFailure = { status: number; code: string; message: string };

function resolveSessionUser(
  req: FastifyRequest,
  db: Database,
  secret: string,
): { user: UserDTO } | { failure: GuardFailure } {
  const user = getSessionUser(req, db, secret);
  if (!user) {
    return { failure: { status: 401, code: 'unauthorized', message: 'Authentication required' } };
  }
  return { user };
}

function resolveCampaignMember(
  req: FastifyRequest,
  db: Database,
  secret: string,
): MemberResolution | { failure: GuardFailure } {
  const resolved = resolveSessionUser(req, db, secret);
  if ('failure' in resolved) return resolved;

  const campaignId = campaignIdFromRequest(req);
  if (!campaignId || !campaignExists(db, campaignId)) {
    return { failure: { status: 404, code: 'campaign_not_found', message: 'Campaign not found' } };
  }
  const role = getCampaignMemberRole(db, campaignId, resolved.user.id);
  if (!role) {
    return { failure: { status: 403, code: 'not_a_member', message: 'You are not a member of this campaign' } };
  }
  return { user: resolved.user, campaignId, role };
}

/** Attaches `req.authUser` or answers `401`. */
export function requireAuth(db: Database, secret: string) {
  return async function preHandler(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<unknown> {
    const resolved = resolveSessionUser(req, db, secret);
    if ('failure' in resolved) {
      return reject(reply, resolved.failure.status, resolved.failure.code, resolved.failure.message);
    }
    req.authUser = resolved.user;
  };
}

/** Attaches `req.authUser` + `req.campaignMemberRole`; `401` / `404` / `403`. */
export function requireCampaignMember(db: Database, secret: string) {
  return async function preHandler(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<unknown> {
    const resolved = resolveCampaignMember(req, db, secret);
    if ('failure' in resolved) {
      return reject(reply, resolved.failure.status, resolved.failure.code, resolved.failure.message);
    }
    req.authUser = resolved.user;
    req.campaignMemberRole = resolved.role;
    req.campaignId = resolved.campaignId;
  };
}

/** Requires the caller to be a GM (global role) with a live session. */
export function requireGmUser(db: Database, secret: string) {
  return async function preHandler(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<unknown> {
    const resolved = resolveSessionUser(req, db, secret);
    if ('failure' in resolved) {
      return reject(reply, resolved.failure.status, resolved.failure.code, resolved.failure.message);
    }
    if (resolved.user.role !== 'gm') {
      return reject(reply, 403, 'gm_only', 'A Game Master account is required');
    }
    req.authUser = resolved.user;
  };
}

/** Requires a `'gm'` member role in the routed campaign. */
export function requireCampaignGm(db: Database, secret: string) {
  return async function preHandler(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<unknown> {
    const resolved = resolveCampaignMember(req, db, secret);
    if ('failure' in resolved) {
      return reject(reply, resolved.failure.status, resolved.failure.code, resolved.failure.message);
    }
    if (resolved.role !== 'gm') {
      return reject(
        reply,
        403,
        'gm_only',
        'Only the campaign Game Master may do this',
      );
    }
    req.authUser = resolved.user;
    req.campaignMemberRole = 'gm';
    req.campaignId = resolved.campaignId;
  };
}

