/**
 * Auth routes + the public health probe (spec Section 4 table, Section 7.1-7.3).
 *
 * Session state lives entirely in the signed `rpg_session` httpOnly cookie.
 */

// Side-effect import: pulls in the `@fastify/cookie` module augmentation that
// types `reply.cookie()` / `reply.clearCookie()` (the plugin itself is
// registered by the server bootstrap).
import '@fastify/cookie';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { UserDTO, UserRole } from '@rpg-manager/shared';
import {
  DEFAULT_SESSION_TTL_SECONDS,
  generateId,
  hashPassword,
  signSessionToken,
  verifyPassword,
} from '../auth/crypto.js';
import {
  SESSION_COOKIE_NAME,
  findUserByUsername,
  getSessionUser,
} from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import { text, type Database } from '../db/sqlite.js';

export interface AuthRouteOptions {
  db: Database;
  config: ServerConfig;
}

const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{3,32}$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 200;

export interface ErrorBody {
  error: string;
  message: string;
}

function fail(reply: FastifyReply, status: number, error: string, message: string) {
  return reply.code(status).send({ error, message } satisfies ErrorBody);
}

function readBody(body: unknown): Record<string, unknown> {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return {};
}

function normalizeRole(value: unknown): 'gm' | 'player' | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === 'gm' || value === 'GM') return 'gm';
  if (value === 'player' || value === 'PLAYER') return 'player';
  return undefined;
}

function cookieOptions(config: ServerConfig) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    path: '/',
    secure: config.cookieSecure,
    maxAge: DEFAULT_SESSION_TTL_SECONDS,
  };
}

/** Issues a fresh signed session cookie for `user`. */
export function setSessionCookie(
  reply: FastifyReply,
  config: ServerConfig,
  user: UserDTO,
): FastifyReply {
  const token = signSessionToken(
    { userId: user.id, role: user.role },
    config.sessionSecret,
  );
  return reply.cookie(SESSION_COOKIE_NAME, token, cookieOptions(config));
}

function mapUserRow(row: {
  id: string;
  username: string;
  role: string;
  created_at: string;
}): UserDTO {
  return {
    id: row.id,
    username: row.username,
    role: row.role === 'gm' ? 'gm' : 'player',
    createdAt: row.created_at,
  };
}

function insertUser(
  db: Database,
  input: { username: string; password: string; role: UserRole },
): UserDTO {
  const now = new Date().toISOString();
  const id = generateId();
  db.prepare(
    'INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(id, input.username, hashPassword(input.password), input.role, now);

  const row = db.get(
    'SELECT id, username, role, created_at FROM users WHERE id = ?',
    id,
  );
  if (!row) throw new Error('Failed to persist user');
  return mapUserRow({
    id: text(row, 'id'),
    username: text(row, 'username'),
    role: text(row, 'role'),
    created_at: text(row, 'created_at'),
  });
}

export const authRoutes: FastifyPluginAsync<AuthRouteOptions> = async (
  app,
  { db, config },
) => {
  app.get('/api/health', async () => ({ ok: true, status: 'ready' }));

  app.post('/api/auth/register', async (req, reply) => {
    const body = readBody(req.body);
    const username =
      typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const requestedRole = normalizeRole(body.role);

    if (!USERNAME_PATTERN.test(username)) {
      return fail(
        reply,
        400,
        'invalid_username',
        'Usernames must be 3-32 characters of a-z, A-Z, 0-9, "_" or "-"',
      );
    }
    if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
      return fail(
        reply,
        400,
        'invalid_password',
        `Passwords must be at least ${MIN_PASSWORD_LENGTH} characters`,
      );
    }

    const userCount = countUsers(db);
    // The very first account bootstraps the instance as GM (spec 7.1);
    // afterwards GM sign-up is gated by ALLOW_GM_SIGNUP.
    const role: 'gm' | 'player' =
      requestedRole ?? (userCount === 0 ? 'gm' : 'player');

    if (role === 'gm' && userCount > 0 && !config.allowGmSignup) {
      return fail(
        reply,
        403,
        'gm_signup_disabled',
        'Game Master sign-up is disabled on this instance',
      );
    }

    const clash = findUserByUsername(db, username);
    if (clash) {
      return fail(reply, 409, 'username_taken', 'That username is already taken');
    }

    let user: UserDTO;
    try {
      user = db.transaction(() =>
        insertUser(db, { username, password, role }),
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        return fail(
          reply,
          409,
          'username_taken',
          'That username is already taken',
        );
      }
      throw error;
    }

    setSessionCookie(reply, config, user);
    return reply.code(201).send({ user });
  });

  app.post('/api/auth/login', async (req, reply) => {
    const body = readBody(req.body);
    const username =
      typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!username || !password) {
      return fail(reply, 400, 'invalid_credentials', 'Username and password are required');
    }

    const row = db.get(
      'SELECT id, username, role, created_at, password_hash FROM users WHERE username = ? COLLATE NOCASE',
      username,
    );
    // Constant-time-ish on unknown users too, so probing usernames is not free.
    const storedHash = row ? text(row, 'password_hash') : hashPassword('decoy');
    const matches = verifyPassword(password, storedHash);

    if (!row || !matches) {
      return fail(reply, 401, 'invalid_credentials', 'Invalid username or password');
    }

    const user = mapUserRow({
      id: text(row, 'id'),
      username: text(row, 'username'),
      role: text(row, 'role'),
      created_at: text(row, 'created_at'),
    });
    setSessionCookie(reply, config, user);
    return { user };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    reply.clearCookie(SESSION_COOKIE_NAME, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: config.cookieSecure,
    });
    return { ok: true };
  });

  app.get('/api/auth/me', async (req, reply) => {
    const user = getSessionUser(req, db, config.sessionSecret);
    if (!user) {
      return fail(reply, 401, 'unauthorized', 'Authentication required');
    }
    return { user };
  });
};

function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /UNIQUE constraint failed/i.test(message);
}

/** Total registered accounts — `0` means this instance is not yet claimed. */
export function countUsers(db: Database): number {
  return db.count('SELECT COUNT(*) FROM users');
}
