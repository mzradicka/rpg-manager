/**
 * Auth routes + the public health probe (spec Section 4 table, Section 7.1-7.3).
 *
 * Session state lives entirely in the signed `rpg_session` httpOnly cookie.
 */

// Side-effect import: pulls in the `@fastify/cookie` module augmentation that
// types `reply.cookie()` / `reply.clearCookie()` (the plugin itself is
// registered by the server bootstrap).
import '@fastify/cookie';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { AuthStatusDTO, UserDTO, UserRole } from '@rpg-manager/shared';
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
  requireAuth,
} from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import { seedBundledDemoCampaign } from '../services/demoSeed.js';
import { text, type Database } from '../db/sqlite.js';

export interface AuthRouteOptions {
  db: Database;
  config: ServerConfig;
  /**
   * Sliding-window limiter for `POST /api/auth/login` + `POST /api/auth/register`
   * (#16). Bypassed entirely while `config.disableRateLimit === true`.
   */
  rateLimit?: { maxAttempts?: number; windowMs?: number };
}

const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{3,32}$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 200;

const DEFAULT_MAX_ATTEMPTS = 10;
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;

interface RateDecision {
  allowed: boolean;
  retryAfterSeconds?: number;
}

/**
 * Sliding-window auth-attempt limiter keyed by client IP. Each accepted
 * attempt records its timestamp; once the window holds `maxAttempts` entries
 * the caller is blocked until the oldest entry ages out. Blocked attempts do
 * not extend the window, so an attacker cannot keep a bucket pinned forever.
 */
function createSlidingWindowLimiter(
  maxAttempts: number,
  windowMs: number,
): (key: string) => RateDecision {
  const attempts = new Map<string, number[]>();
  return (key: string): RateDecision => {
    const now = Date.now();
    const cutoff = now - windowMs;
    const history = (attempts.get(key) ?? []).filter((ts) => ts > cutoff);

    if (history.length >= maxAttempts) {
      attempts.set(key, history);
      const oldest = history[0] ?? now;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((oldest + windowMs - now) / 1000),
        ),
      };
    }

    history.push(now);
    attempts.set(key, history);
    // Opportunistic sweep so the map stays bounded under rotating IPs.
    if (attempts.size > 1_000) {
      for (const [ip, times] of attempts) {
        if (times.every((ts) => ts <= cutoff)) attempts.delete(ip);
      }
    }
    return { allowed: true };
  };
}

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
  options,
) => {
  const { db, config } = options;
  const checkAuthRate = createSlidingWindowLimiter(
    options.rateLimit?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    options.rateLimit?.windowMs ?? DEFAULT_WINDOW_MS,
  );

  /**
   * IP rate limit for credential endpoints (#16). Runs as a preHandler so the
   * check happens **before** any `scryptSync` work in the route bodies.
   */
  const authRateGuard = async (
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<unknown> => {
    if (config.disableRateLimit) return undefined;
    const decision = checkAuthRate(req.ip || 'unknown');
    if (!decision.allowed) {
      reply.header('Retry-After', String(decision.retryAfterSeconds ?? 1));
      return fail(
        reply,
        429,
        'rate_limited',
        'Too many authentication attempts. Please try again later.',
      );
    }
    return undefined;
  };

  // Liveness + DB readiness probe (spec 4.5): 503 once SQLite is unqueryable.
  app.get('/api/health', async (_req, reply) => {
    try {
      db.get('SELECT 1 AS ok');
      return { ok: true, status: 'ready', db: 'ok' };
    } catch {
      return reply
        .code(503)
        .send({ ok: false, status: 'degraded', error: 'db_unavailable' });
    }
  });

  // Public bootstrap probe for the sign-up screen (#14): no auth, no secrets.
  app.get('/api/auth/status', async () => ({
    initialized: countUsers(db) > 0,
    allowGmSignup: config.allowGmSignup,
    cookieSecure: config.cookieSecure,
  } satisfies AuthStatusDTO));

  app.post('/api/auth/register', { preHandler: [authRateGuard] }, async (req, reply) => {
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

    // Issue #19: the very first GM gets the bundled Cyberpunk RED demo so a
    // fresh friend-server lands on a playable campaign. Strictly non-fatal —
    // registration has already succeeded and must still answer `201 { user }`
    // whether the bundle is missing, corrupt or the import otherwise fails.
    if (userCount === 0 && role === 'gm' && config.autoSeedDemo) {
      try {
        await seedBundledDemoCampaign(db, config, user.id, req.log);
      } catch (error) {
        req.log.warn({ err: error }, 'bundled demo campaign auto-seed failed');
      }
    }

    return reply.code(201).send({ user });
  });

  app.post('/api/auth/login', { preHandler: [authRateGuard] }, async (req, reply) => {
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

  // Password change for the signed-in user (#14): verify the current
  // password against the stored hash before accepting a new one.
  app.post(
    '/api/auth/password',
    { preHandler: [requireAuth(db, config.sessionSecret)] },
    async (req, reply) => {
      const user = req.authUser;
      if (!user) {
        return fail(reply, 401, 'unauthorized', 'Authentication required');
      }

      const body = readBody(req.body);
      const currentPassword =
        typeof body.currentPassword === 'string' ? body.currentPassword : '';
      const newPassword =
        typeof body.newPassword === 'string' ? body.newPassword : '';

      const row = db.get(
        'SELECT password_hash FROM users WHERE id = ?',
        user.id,
      );
      const storedHash = row ? text(row, 'password_hash') : '';
      if (!storedHash || !verifyPassword(currentPassword, storedHash)) {
        return fail(
          reply,
          401,
          'invalid_credentials',
          'Current password is incorrect',
        );
      }

      if (
        newPassword.length < MIN_PASSWORD_LENGTH ||
        newPassword.length > MAX_PASSWORD_LENGTH
      ) {
        return fail(
          reply,
          400,
          'invalid_password',
          `Passwords must be ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} characters`,
        );
      }

      db.run(
        'UPDATE users SET password_hash = ? WHERE id = ?',
        hashPassword(newPassword),
        user.id,
      );
      // Refresh the session cookie so the caller keeps a live session.
      setSessionCookie(reply, config, user);
      return { ok: true };
    },
  );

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
