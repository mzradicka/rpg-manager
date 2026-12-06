/**
 * Environment / runtime configuration (spec Section 4 contracts, Section 7.2).
 *
 * `SESSION_SECRET` auto-generates and persists a secret to
 * `${DATA_DIR}/.session-secret` when unset so a single `docker compose up`
 * keeps sessions valid across restarts instead of crashing or silently
 * invalidating every cookie.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ServerConfig {
  /** HTTP port. Default `3000`. */
  port: number;
  /** Host to bind. Default `0.0.0.0`. */
  host: string;
  /** Absolute path of the data directory (SQLite + uploads + secrets). */
  dataDir: string;
  /** Absolute path of the SQLite database file (`${dataDir}/rpg-manager.db`). */
  dbPath: string;
  /** Absolute path of the uploads root (`${dataDir}/uploads`). */
  uploadsRoot: string;
  /** HMAC secret used to sign session cookies. */
  sessionSecret: string;
  /** Whether non-first users may register as `'gm'`. Default `false`. */
  allowGmSignup: boolean;
  /** Mark the session cookie `Secure`. Default `false`. */
  cookieSecure: boolean;
  /** Upload size limit in megabytes. Default `20`. */
  maxUploadMb: number;
  /** Absolute path of the built SPA to serve statically. */
  clientDistDir: string;
  /** Trust `X-Forwarded-*` headers from a reverse proxy. Default `true`. */
  trustProxy: boolean;
  /** Disable auth rate limiting. Defaults to `true` when `NODE_ENV=test`. */
  disableRateLimit: boolean;
  /**
   * Auto-import the bundled Cyberpunk RED demo campaign when the very first
   * user registers as GM (issue #19). Defaults to `true` outside `test`.
   */
  autoSeedDemo: boolean;
  /**
   * Absolute path of the bundled demo campaign ZIP. Default
   * `${repoRoot}/server/bundled/cyberpunk-red-starter.zip`.
   */
  bundledDemoPath: string;
}

export interface LoadConfigOptions extends Partial<ServerConfig> {
  /** Environment map, defaults to `process.env`. Handy in tests. */
  env?: Record<string, string | undefined>;
}

const SESSION_SECRET_FILE = '.session-secret';
const SESSION_SECRET_BYTES = 32;

/** `server/dist/config.js` -> repository root. */
function repoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', '..');
}

function parsePort(raw: string | undefined, fallback: number): number {
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new Error(`Invalid PORT: ${JSON.stringify(raw)}`);
  }
  return value;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  label: string,
): number {
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(raw)}`);
  }
  return value;
}

function parseBool(
  raw: string | undefined,
  fallback: boolean,
): boolean {
  if (raw === undefined) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '') return fallback;
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  return fallback;
}

function resolvePath(value: string, base: string): string {
  return isAbsolute(value) ? value : resolve(base, value);
}

/**
 * Reads (or creates and persists) the HMAC session secret for `dataDir`.
 */
function loadOrCreateSessionSecret(dataDir: string): string {
  const secretPath = resolve(dataDir, SESSION_SECRET_FILE);
  if (existsSync(secretPath)) {
    const existing = readFileSync(secretPath, 'utf8').trim();
    if (existing) return existing;
  }
  const secret = randomBytes(SESSION_SECRET_BYTES).toString('hex');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(secretPath, `${secret}\n`, { encoding: 'utf8', mode: 0o600 });
  return secret;
}

/**
 * Builds the server configuration. Explicit `options` win over environment
 * variables, which win over the documented defaults.
 */
export function loadConfig(options: LoadConfigOptions = {}): ServerConfig {
  const env = options.env ?? process.env;

  const dataDir = resolvePath(
    options.dataDir ?? env.DATA_DIR ?? './data',
    process.cwd(),
  );
  mkdirSync(dataDir, { recursive: true });

  const sessionSecret =
    options.sessionSecret?.trim() ||
    env.SESSION_SECRET?.trim() ||
    loadOrCreateSessionSecret(dataDir);

  const clientDistDir = resolvePath(
    options.clientDistDir ??
      env.CLIENT_DIST_DIR ??
      resolve(repoRoot(), 'client', 'dist'),
    process.cwd(),
  );

  const defaultDisableRateLimit =
    (env.NODE_ENV ?? process.env.NODE_ENV) === 'test';
  const trustProxy =
    options.trustProxy !== undefined
      ? options.trustProxy
      : parseBool(env.TRUST_PROXY, true);
  const disableRateLimit =
    options.disableRateLimit !== undefined
      ? options.disableRateLimit
      : parseBool(env.DISABLE_RATE_LIMIT, defaultDisableRateLimit);
  // Issue #19: ship friends a playable campaign out of the box, but never
  // surprise the automated test suites with an implicit demo import.
  const defaultAutoSeedDemo =
    (env.NODE_ENV ?? process.env.NODE_ENV) !== 'test';
  const autoSeedDemo =
    options.autoSeedDemo !== undefined
      ? options.autoSeedDemo
      : parseBool(env.AUTO_SEED_DEMO, defaultAutoSeedDemo);
  const bundledDemoPath = resolvePath(
    options.bundledDemoPath ??
      env.BUNDLED_DEMO_PATH ??
      resolve(repoRoot(), 'server', 'bundled', 'cyberpunk-red-starter.zip'),
    process.cwd(),
  );

  const config: ServerConfig = {
    port: parsePort(env.PORT, options.port ?? 3000),
    host: options.host ?? env.HOST ?? '0.0.0.0',
    dataDir,
    dbPath: resolvePath(options.dbPath ?? joinDb(dataDir), process.cwd()),
    uploadsRoot: resolvePath(
      options.uploadsRoot ?? joinUploads(dataDir),
      process.cwd(),
    ),
    sessionSecret,
    allowGmSignup: parseBool(env.ALLOW_GM_SIGNUP, options.allowGmSignup ?? false),
    cookieSecure: parseBool(env.COOKIE_SECURE, options.cookieSecure ?? false),
    maxUploadMb: parsePositiveInt(
      env.MAX_UPLOAD_MB,
      options.maxUploadMb ?? 20,
      'MAX_UPLOAD_MB',
    ),
    clientDistDir,
    trustProxy,
    disableRateLimit,
    autoSeedDemo,
    bundledDemoPath,
  };

  return config;
}

function joinDb(dataDir: string): string {
  return `${dataDir.replace(/[/\\]+$/, '')}/rpg-manager.db`;
}

function joinUploads(dataDir: string): string {
  return `${dataDir.replace(/[/\\]+$/, '')}/uploads`;
}

/** Maximum uploaded asset size in bytes. */
export function maxUploadBytes(config: ServerConfig): number {
  return config.maxUploadMb * 1024 * 1024;
}

/** Directory that stores a campaign's uploaded binaries. */
export function campaignUploadDir(config: ServerConfig, campaignId: string): string {
  return `${config.uploadsRoot}/${campaignId}`;
}

/** Absolute path of a stored asset given its `<campaignId>/<file>` rel path. */
export function assetDiskPath(config: ServerConfig, storageRelPath: string): string {
  return `${config.uploadsRoot}/${storageRelPath}`;
}
