/**
 * Password hashing + signed session tokens (spec Section 4 / 7).
 *
 * - Passwords: `scryptSync` with a 16-byte random salt, stored as
 *   `"<saltHex>:<hashHex>"`.
 * - Sessions: compact `header.payload.signature` base64url tokens signed with
 *   HMAC-SHA256 — no JWT dependency, verified with `timingSafeEqual`.
 */

import {
  createHmac,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import type { UserRole } from '@rpg-manager/shared';

const SALT_BYTES = 16;
const SCRYPT_KEYLEN = 64;

/** 30 days. */
export const DEFAULT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

const SESSION_HEADER = base64urlJson({ alg: 'HS256', typ: 'JWT' });

/** Roles that may own campaigns. */
export const USER_ROLES: readonly UserRole[] = ['gm', 'player'] as const;

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** New v4 UUID used for every primary key. */
export function generateId(): string {
  return randomUUID();
}

/** Cryptographically random lowercase hex string (`bytes * 2` chars). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}

/**
 * Unambiguous 8-character invite code: uppercase letters and digits with the
 * easily-confused `I`, `O`, `0`, `1` removed.
 */
export function generateInviteCode(length = 8): string {
  // Exactly 32 symbols, so `byte % 32` stays uniform over random bytes.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const size = Math.max(4, Math.min(32, Math.floor(length)));
  let code = '';
  for (const byte of randomBytes(size)) {
    code += alphabet[byte % alphabet.length];
  }
  return code;
}

/** Table-Display secret. */
export function generateDisplayToken(): string {
  return randomToken(16);
}

/**
 * `<16-byte-hex-salt>:<64-byte-hex-scrypt>` — never store plaintext.
 */
export function hashPassword(password: string): string {
  const salt = randomBytes(SALT_BYTES);
  const hash = scryptSync(password, salt, SCRYPT_KEYLEN);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  if (typeof stored !== 'string') return false;
  const [saltHex, hashHex, extra] = stored.split(':');
  if (!saltHex || !hashHex || extra !== undefined) return false;

  let expected: Buffer;
  try {
    expected = Buffer.from(hashHex, 'hex');
  } catch {
    return false;
  }
  if (expected.length !== SCRYPT_KEYLEN) return false;

  const salt = Buffer.from(saltHex, 'hex');
  if (salt.length !== SALT_BYTES) return false;

  const actual = scryptSync(password, salt, expected.length);
  return timingSafeEqual(actual, expected);
}

export interface SessionTokenPayload {
  userId: string;
  role: UserRole;
  /** Issued-at, seconds since epoch. */
  iat: number;
  /** Expiry, seconds since epoch. */
  exp: number;
}

/**
 * Signs a `header.payload.signature` session token.
 */
export function signSessionToken(
  payload: { userId: string; role: UserRole },
  secret: string,
  ttlSeconds: number = DEFAULT_SESSION_TTL_SECONDS,
): string {
  const now = Math.floor(Date.now() / 1000);
  // A non-positive TTL is honoured rather than clamped away: callers can mint an
  // already-expired token, and `verifySessionToken` must reject it.
  const ttl = Number.isFinite(ttlSeconds)
    ? Math.floor(ttlSeconds)
    : DEFAULT_SESSION_TTL_SECONDS;
  const body: SessionTokenPayload = {
    userId: payload.userId,
    role: payload.role,
    iat: now,
    exp: now + ttl,
  };
  const encodedPayload = base64urlJson(body);
  const signingInput = `${SESSION_HEADER}.${encodedPayload}`;
  const signature = hmac(signingInput, secret);
  return `${signingInput}.${signature}`;
}

/**
 * Verifies signature + expiry. Returns `null` for any invalid, malformed or
 * expired token (never throws).
 */
export function verifySessionToken(
  token: string,
  secret: string,
): SessionTokenPayload | null {
  if (typeof token !== 'string' || !token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  if (!header || !payload || !signature) return null;

  if (!constantTimeEquals(hmac(`${header}.${payload}`, secret), signature)) {
    return null;
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!decoded || typeof decoded !== 'object') return null;

  const body = decoded as Partial<SessionTokenPayload>;
  if (
    typeof body.userId !== 'string' ||
    (body.role !== 'gm' && body.role !== 'player') ||
    typeof body.exp !== 'number'
  ) {
    return null;
  }
  if (Math.floor(Date.now() / 1000) >= body.exp) return null;

  return {
    userId: body.userId,
    role: body.role,
    iat: typeof body.iat === 'number' ? body.iat : 0,
    exp: body.exp,
  };
}

function hmac(input: string, secret: string): string {
  return createHmac('sha256', secret).update(input).digest('base64url');
}
