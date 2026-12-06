/**
 * Operator admin CLI (spec §4.3, issue #14): manage user accounts directly
 * against the SQLite file while the server is stopped — no HTTP involved.
 *
 * Every command mutates or reads the `users` table through small, exported,
 * pure-ish helpers so tests can drive them against an in-memory database
 * without ever touching the filesystem. `password_hash` is never selected by
 * any output path.
 *
 * Usage (after `npm run build`):
 *
 * ```bash
 * npm run admin -- list-users
 * npm run admin -- promote <username>
 * npm run admin -- demote <username>
 * npm run admin -- create-gm <username> <password>
 * npm run admin -- reset-password <username> <password>
 * ```
 */

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { UserDTO, UserRole } from '@rpg-manager/shared';
import { generateId, hashPassword } from './auth/crypto.js';
import { findUserByUsername } from './auth/middleware.js';
import { loadConfig } from './config.js';
import { initSchema } from './db/schema.js';
import { openDatabase, text, type Database, type SqlRow } from './db/sqlite.js';

const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{3,32}$/;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 200;

type Writer = (line: string) => void;

export interface CliDeps {
  /** Pre-opened database (tests). Omitted → open `loadConfig().dbPath`. */
  db?: Database;
  stdout?: Writer;
  stderr?: Writer;
}

export const CLI_USAGE = [
  'rpg-manager operator admin CLI',
  '',
  'Usage: npm run admin -- <command> [arguments]',
  '',
  'Commands:',
  '  list-users                            List users (id, username, role, created at)',
  '  promote <username>                     Grant the global GM role',
  '  demote <username>                      Revoke GM — the account becomes a player',
  '  create-gm <username> <password>        Create a GM account',
  '  reset-password <username> <password>   Set a new password for an account',
  '',
  'Passwords are never printed. Exits 0 on success, 1 on usage/validation errors.',
].join('\n');

/* --------------------------------------------------------------------------
 * Helpers
 * ------------------------------------------------------------------------ */

/** Maps a `users` row (id/username/role/created_at only) to a `UserDTO`. */
function rowToUser(row: SqlRow): UserDTO {
  return {
    id: text(row, 'id'),
    username: text(row, 'username'),
    role: text(row, 'role') === 'gm' ? 'gm' : 'player',
    createdAt: text(row, 'created_at'),
  };
}

const USER_COLUMNS = 'SELECT id, username, role, created_at FROM users';

function validateUsername(username: string): void {
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error(
      'Invalid username: must be 3-32 characters of a-z, A-Z, 0-9, "_" or "-"',
    );
  }
}

function validatePassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    throw new Error(
      `Invalid password: must be ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} characters`,
    );
  }
}

/** All users, oldest first. Never includes `password_hash`. */
export function listUsers(db: Database): UserDTO[] {
  return db
    .all(`${USER_COLUMNS} ORDER BY created_at ASC`)
    .map(rowToUser);
}

/** Sets the global role of `username` (case-insensitive). Throws if missing. */
export function setUserRole(
  db: Database,
  username: string,
  role: UserRole,
): UserDTO {
  const row = db.get(
    `${USER_COLUMNS} WHERE username = ? COLLATE NOCASE`,
    username,
  );
  if (!row) throw new Error(`User not found: ${username}`);

  const id = text(row, 'id');
  db.run('UPDATE users SET role = ? WHERE id = ?', role, id);

  const updated = db.get(`${USER_COLUMNS} WHERE id = ?`, id);
  if (!updated) throw new Error(`User not found: ${username}`);
  return rowToUser(updated);
}

/** Creates a new account with role `'gm'` (username unique, case-insensitive). */
export function createGmUser(
  db: Database,
  username: string,
  password: string,
): UserDTO {
  validateUsername(username);
  validatePassword(password);

  if (findUserByUsername(db, username)) {
    throw new Error(`User already exists: ${username}`);
  }

  const id = generateId();
  db.run(
    'INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
    id,
    username,
    hashPassword(password),
    'gm',
    new Date().toISOString(),
  );

  const row = db.get(`${USER_COLUMNS} WHERE id = ?`, id);
  if (!row) throw new Error('Failed to persist user');
  return rowToUser(row);
}

/** Replaces the password hash of `username` (case-insensitive lookup). */
export function resetUserPassword(
  db: Database,
  username: string,
  password: string,
): UserDTO {
  validatePassword(password);

  const row = db.get(
    `${USER_COLUMNS} WHERE username = ? COLLATE NOCASE`,
    username,
  );
  if (!row) throw new Error(`User not found: ${username}`);

  const id = text(row, 'id');
  db.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(password), id);

  const updated = db.get(`${USER_COLUMNS} WHERE id = ?`, id);
  if (!updated) throw new Error(`User not found: ${username}`);
  return rowToUser(updated);
}

/* --------------------------------------------------------------------------
 * Command dispatch
 * ------------------------------------------------------------------------ */

function failUsage(stderr: Writer, reason?: string): number {
  if (reason) stderr(reason);
  stderr(CLI_USAGE);
  return 1;
}

function dispatch(
  db: Database,
  argv: string[],
  stdout: Writer,
  stderr: Writer,
): number {
  const [command, ...args] = argv;

  switch (command) {
    case 'list-users': {
      if (args.length > 0) {
        return failUsage(stderr, `list-users takes no arguments, got ${args.length}`);
      }
      const users = listUsers(db);
      if (users.length === 0) {
        stdout('No users found.');
        return 0;
      }
      stdout(['ID', 'USERNAME', 'ROLE', 'CREATED_AT'].join('\t'));
      for (const user of users) {
        stdout([user.id, user.username, user.role, user.createdAt].join('\t'));
      }
      stdout(`${users.length} user(s).`);
      return 0;
    }

    case 'promote': {
      if (args.length !== 1) return failUsage(stderr, 'promote requires exactly one <username>');
      const user = setUserRole(db, args[0], 'gm');
      stdout(`Promoted ${user.username} to gm.`);
      return 0;
    }

    case 'demote': {
      if (args.length !== 1) return failUsage(stderr, 'demote requires exactly one <username>');
      const user = setUserRole(db, args[0], 'player');
      stdout(`Demoted ${user.username} to player.`);
      return 0;
    }

    case 'create-gm': {
      if (args.length !== 2) return failUsage(stderr, 'create-gm requires <username> <password>');
      const user = createGmUser(db, args[0], args[1]);
      stdout(`Created GM user ${user.username} (${user.id}).`);
      return 0;
    }

    case 'reset-password': {
      if (args.length !== 2) {
        return failUsage(stderr, 'reset-password requires <username> <password>');
      }
      const user = resetUserPassword(db, args[0], args[1]);
      stdout(`Password reset for ${user.username}.`);
      return 0;
    }

    case 'help':
    case '--help':
    case '-h':
      stdout(CLI_USAGE);
      return 0;

    default:
      return failUsage(
        stderr,
        command ? `Unknown command: ${command}` : 'Missing command.',
      );
  }
}

/**
 * Runs one CLI invocation and returns the process exit code (`0` success,
 * `1` usage/validation/missing-user/other errors). When `deps.db` is omitted
 * the database at `loadConfig().dbPath` is opened (schema initialised) and
 * closed again before returning; an injected `deps.db` is never closed.
 */
export function runCli(argv: string[], deps: CliDeps = {}): number {
  const stdout: Writer =
    deps.stdout ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const stderr: Writer =
    deps.stderr ?? ((line: string) => void process.stderr.write(`${line}\n`));

  const ownsDb = deps.db === undefined;
  let db = deps.db;
  try {
    if (!db) {
      db = openDatabase(loadConfig().dbPath);
      initSchema(db);
    }
    return dispatch(db, argv, stdout, stderr);
  } catch (error) {
    stderr(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    if (ownsDb && db) db.close();
  }
}

/* --------------------------------------------------------------------------
 * Entrypoint guard — importing this module (e.g. from Vitest) must never
 * trigger `process.exit`; only `node dist/cli.js …` runs the CLI.
 * ------------------------------------------------------------------------ */

function isMainEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  let resolved: string;
  try {
    resolved = realpathSync(entry);
  } catch {
    resolved = resolve(entry);
  }
  return import.meta.url === pathToFileURL(resolved).href;
}

if (isMainEntrypoint()) {
  process.exit(runCli(process.argv.slice(2)));
}
