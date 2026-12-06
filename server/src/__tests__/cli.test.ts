/**
 * Task 28 gate: operator admin CLI (spec §4.3). Pure helpers are driven
 * against an in-memory database; `runCli` is checked for exit codes, error
 * reporting and — hard invariant #3 — never leaking `password_hash` to
 * stdout/stderr.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../auth/crypto.js';
import {
  CLI_USAGE,
  createGmUser,
  listUsers,
  resetUserPassword,
  runCli,
  setUserRole,
} from '../cli.js';
import { initSchema } from '../db/schema.js';
import { openDatabase, type Database } from '../db/sqlite.js';

let db: Database;

beforeEach(() => {
  db = openDatabase(':memory:', { disableWal: true });
  initSchema(db);
});

afterEach(() => {
  db.close();
});

function seedUser(
  username: string,
  options: {
    role?: 'gm' | 'player';
    password?: string;
    passwordHash?: string;
    createdAt?: string;
  } = {},
): string {
  const id = randomUUID();
  db.run(
    'INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
    id,
    username,
    options.passwordHash ??
      (options.password
        ? hashPassword(options.password)
        : 'a'.repeat(32) + ':' + 'b'.repeat(128)),
    options.role ?? 'player',
    options.createdAt ?? new Date().toISOString(),
  );
  return id;
}

function storedHash(username: string): string {
  const row = db.get(
    'SELECT password_hash FROM users WHERE username = ? COLLATE NOCASE',
    username,
  );
  expect(row).toBeDefined();
  return String(row!.password_hash);
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    joinedOut: () => out.join('\n'),
    joinedErr: () => err.join('\n'),
    deps: {
      db,
      stdout: (line: string) => void out.push(line),
      stderr: (line: string) => void err.push(line),
    },
  };
}

/* --------------------------------------------------------------------------
 * listUsers
 * ------------------------------------------------------------------------ */

describe('listUsers', () => {
  it('returns UserDTOs ordered by created_at ASC without password_hash', () => {
    const id = seedUser('alice', {
      role: 'gm',
      password: 'correct-horse',
      createdAt: '2024-01-01T00:00:00.000Z',
    });
    seedUser('bob', { createdAt: '2024-01-02T00:00:00.000Z' });

    const users = listUsers(db);
    expect(users.map((u) => u.username)).toEqual(['alice', 'bob']);
    expect(users[0]).toEqual({
      id,
      username: 'alice',
      role: 'gm',
      createdAt: '2024-01-01T00:00:00.000Z',
    });
    for (const user of users) {
      expect(user).not.toHaveProperty('password_hash');
      expect(Object.keys(user).sort()).toEqual([
        'createdAt',
        'id',
        'role',
        'username',
      ]);
    }
  });

  it('returns an empty array for an empty users table', () => {
    expect(listUsers(db)).toEqual([]);
  });
});

/* --------------------------------------------------------------------------
 * setUserRole
 * ------------------------------------------------------------------------ */

describe('setUserRole', () => {
  it('promotes a player to gm and persists the change', () => {
    seedUser('alice');
    const user = setUserRole(db, 'alice', 'gm');
    expect(user.role).toBe('gm');
    expect(listUsers(db).find((u) => u.username === 'alice')?.role).toBe('gm');
  });

  it('demotes a gm to player', () => {
    seedUser('boss', { role: 'gm' });
    const user = setUserRole(db, 'boss', 'player');
    expect(user.role).toBe('player');
    expect(listUsers(db).find((u) => u.username === 'boss')?.role).toBe(
      'player',
    );
  });

  it('matches usernames case-insensitively and never exposes the hash', () => {
    seedUser('Alice', { role: 'player', password: 'secret-pass' });
    const user = setUserRole(db, 'ALICE', 'gm');
    expect(user).toEqual({
      id: expect.any(String),
      username: 'Alice',
      role: 'gm',
      createdAt: expect.any(String),
    });
    expect(user).not.toHaveProperty('password_hash');
  });

  it('throws "User not found" for unknown usernames', () => {
    expect(() => setUserRole(db, 'ghost', 'gm')).toThrow(
      'User not found: ghost',
    );
  });
});

/* --------------------------------------------------------------------------
 * createGmUser
 * ------------------------------------------------------------------------ */

describe('createGmUser', () => {
  it('creates a gm account whose password verifies through scrypt', () => {
    const user = createGmUser(db, 'new_gm-1', 'strongpassword');
    expect(user.username).toBe('new_gm-1');
    expect(user.role).toBe('gm');
    expect(user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(user.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(verifyPassword('strongpassword', storedHash('new_gm-1'))).toBe(true);
  });

  it('rejects duplicates case-insensitively', () => {
    seedUser('Alice');
    expect(() => createGmUser(db, 'alice', 'strongpassword')).toThrow(
      /already exists/i,
    );
    expect(() => createGmUser(db, 'ALICE', 'strongpassword')).toThrow(
      /already exists/i,
    );
  });

  it('rejects invalid usernames', () => {
    expect(() => createGmUser(db, 'ab', 'strongpassword')).toThrow(
      /invalid username/i,
    );
    expect(() => createGmUser(db, 'a'.repeat(33), 'strongpassword')).toThrow(
      /invalid username/i,
    );
    expect(() => createGmUser(db, 'bad name!', 'strongpassword')).toThrow(
      /invalid username/i,
    );
  });

  it('rejects out-of-range passwords', () => {
    expect(() => createGmUser(db, 'validname', 'short7!')).toThrow(
      /invalid password/i,
    );
    expect(() => createGmUser(db, 'validname', 'p'.repeat(201))).toThrow(
      /invalid password/i,
    );
    expect(db.count('SELECT COUNT(*) FROM users')).toBe(0);
  });
});

/* --------------------------------------------------------------------------
 * resetUserPassword
 * ------------------------------------------------------------------------ */

describe('resetUserPassword', () => {
  it('replaces the hash so verifyPassword succeeds with the new password only', () => {
    seedUser('alice', { password: 'old-password' });
    const before = storedHash('alice');

    const user = resetUserPassword(db, 'alice', 'brand-new-password');
    expect(user).toEqual({
      id: expect.any(String),
      username: 'alice',
      role: 'player',
      createdAt: expect.any(String),
    });
    expect(user).not.toHaveProperty('password_hash');

    const after = storedHash('alice');
    expect(after).not.toBe(before);
    expect(verifyPassword('brand-new-password', after)).toBe(true);
    expect(verifyPassword('old-password', after)).toBe(false);
  });

  it('looks usernames up case-insensitively', () => {
    seedUser('Alice', { password: 'old-password' });
    const user = resetUserPassword(db, 'aLiCe', 'brand-new-password');
    expect(user.username).toBe('Alice');
    expect(verifyPassword('brand-new-password', storedHash('alice'))).toBe(true);
  });

  it('rejects short passwords before touching the database', () => {
    seedUser('alice', { password: 'old-password' });
    const before = storedHash('alice');
    expect(() => resetUserPassword(db, 'alice', 'short')).toThrow(
      /invalid password/i,
    );
    expect(storedHash('alice')).toBe(before);
  });

  it('throws "User not found" for unknown usernames', () => {
    expect(() =>
      resetUserPassword(db, 'ghost', 'brand-new-password'),
    ).toThrow('User not found: ghost');
  });
});

/* --------------------------------------------------------------------------
 * runCli
 * ------------------------------------------------------------------------ */

describe('runCli', () => {
  it('list-users exits 0 and never prints password_hash or hashes', () => {
    seedUser('alice', { role: 'gm', password: 'correct-horse' });
    seedUser('bob', { password: 'battery-staple' });
    const c = capture();

    expect(runCli(['list-users'], c.deps)).toBe(0);
    const output = c.joinedOut();
    expect(output).toContain('alice');
    expect(output).toContain('bob');
    expect(output).not.toContain('password_hash');
    expect(output).not.toContain(storedHash('alice'));
    expect(output).not.toContain(storedHash('bob'));
    expect(c.err).toEqual([]);
  });

  it('list-users on an empty database reports 0 users', () => {
    const c = capture();
    expect(runCli(['list-users'], c.deps)).toBe(0);
    expect(c.joinedOut()).toMatch(/no users/i);
  });

  it('promote/demote exit 0 and change the stored role', () => {
    seedUser('alice');
    const c = capture();
    expect(runCli(['promote', 'alice'], c.deps)).toBe(0);
    expect(listUsers(db).find((u) => u.username === 'alice')?.role).toBe('gm');
    expect(c.joinedOut()).toContain('alice');

    expect(runCli(['demote', 'ALICE'], c.deps)).toBe(0);
    expect(listUsers(db).find((u) => u.username === 'alice')?.role).toBe(
      'player',
    );
  });

  it('create-gm exits 0 on success and 1 on validation errors', () => {
    const c = capture();
    expect(runCli(['create-gm', 'new_gm', 'strongpassword'], c.deps)).toBe(0);
    expect(listUsers(db).find((u) => u.username === 'new_gm')?.role).toBe('gm');
    expect(c.joinedOut()).not.toContain('strongpassword');
    expect(c.joinedOut()).not.toContain('password_hash');

    expect(runCli(['create-gm', 'new_gm', 'another-password'], c.deps)).toBe(1);
    expect(c.joinedErr()).toMatch(/already exists/i);
    expect(runCli(['create-gm', 'x', 'strongpassword'], c.deps)).toBe(1);
    expect(runCli(['create-gm', 'okname', 'tiny'], c.deps)).toBe(1);
    expect(c.joinedErr()).not.toContain('password_hash');
  });

  it('reset-password exits 0 and the new password works afterwards', () => {
    seedUser('alice', { password: 'old-password' });
    const c = capture();
    expect(runCli(['reset-password', 'alice', 'brand-new-password'], c.deps)).toBe(0);
    expect(verifyPassword('brand-new-password', storedHash('alice'))).toBe(true);
    expect(c.joinedOut()).not.toContain('brand-new-password');

    expect(runCli(['reset-password', 'ghost', 'brand-new-password'], c.deps)).toBe(1);
    expect(c.joinedErr()).toMatch(/User not found/i);
  });

  it('exits 1 on missing arguments, unknown commands and missing users', () => {
    seedUser('alice');
    const c = capture();

    expect(runCli([], c.deps)).toBe(1);
    expect(runCli(['promote'], c.deps)).toBe(1);
    expect(runCli(['demote', 'alice', 'extra'], c.deps)).toBe(1);
    expect(runCli(['create-gm', 'onlyname'], c.deps)).toBe(1);
    expect(runCli(['reset-password', 'onlyname'], c.deps)).toBe(1);
    expect(runCli(['frobnicate'], c.deps)).toBe(1);
    expect(runCli(['promote', 'ghost'], c.deps)).toBe(1);

    expect(c.joinedErr()).toContain(CLI_USAGE);
    expect(c.joinedErr()).toMatch(/User not found: ghost/);
    expect(c.out).toEqual([]);
  });

  it('exits 0 for help and prints usage to stdout', () => {
    const c = capture();
    expect(runCli(['help'], c.deps)).toBe(0);
    expect(c.joinedOut()).toContain(CLI_USAGE);
  });

  it('does not close an injected database', () => {
    seedUser('alice');
    const c = capture();
    expect(runCli(['list-users'], c.deps)).toBe(0);
    expect(runCli(['promote', 'alice'], c.deps)).toBe(0);
    expect(listUsers(db)).toHaveLength(1);
  });

  it('opens loadConfig().dbPath and closes it when no db is injected', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'rpg-manager-cli-'));
    const previous = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
    const out: string[] = [];
    const err: string[] = [];
    try {
      const code = runCli(['create-gm', 'operator', 'operator-pass'], {
        stdout: (line: string) => void out.push(line),
        stderr: (line: string) => void err.push(line),
      });
      expect(code).toBe(0);
      expect(err).toEqual([]);
      expect(out.join('\n')).toContain('operator');
      expect(existsSync(join(dataDir, 'rpg-manager.db'))).toBe(true);

      // Re-opening the same file works (previous handle was closed) and the
      // created account is visible.
      const second: string[] = [];
      expect(
        runCli(['list-users'], {
          stdout: (line: string) => void second.push(line),
          stderr: (line: string) => void err.push(line),
        }),
      ).toBe(0);
      expect(second.join('\n')).toContain('operator');
      expect(second.join('\n')).not.toContain('password_hash');
    } finally {
      if (previous === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = previous;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
