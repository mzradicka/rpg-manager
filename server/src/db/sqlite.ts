/**
 * Thin, typed wrapper around Node 26's built-in `node:sqlite`
 * (`DatabaseSync`) — zero native compilation.
 *
 * Adds:
 *  - the spec's PRAGMAs on open (WAL, foreign keys, busy timeout),
 *  - `transaction<T>(fn)` with `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`
 *    (nested calls use `SAVEPOINT`s),
 *  - small typed accessors so routes never cast `unknown` by hand.
 */

import { DatabaseSync } from 'node:sqlite';
import type {
  SQLInputValue,
  SQLOutputValue,
  StatementSync,
} from 'node:sqlite';

/** Values SQLite accepts as bound parameters. */
export type SqlParam = SQLInputValue;
/** Values SQLite can hand back. */
export type SqlValue = SQLOutputValue;
/** A single result row. `node:sqlite` returns prototype-less objects. */
export type SqlRow = Record<string, SqlValue>;

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface PreparedStatement {
  all(...params: SqlParam[]): SqlRow[];
  get(...params: SqlParam[]): SqlRow | undefined;
  iterate(...params: SqlParam[]): IterableIterator<SqlRow>;
  run(...params: SqlParam[]): RunResult;
  /** The underlying `node:sqlite` statement. */
  readonly raw: StatementSync;
}

export interface Database {
  readonly handle: DatabaseSync;
  readonly path: string;
  exec(sql: string): void;
  prepare(sql: string): PreparedStatement;
  all(sql: string, ...params: SqlParam[]): SqlRow[];
  get(sql: string, ...params: SqlParam[]): SqlRow | undefined;
  run(sql: string, ...params: SqlParam[]): RunResult;
  /** Number of rows matching a query, `0` when the query returns nothing. */
  count(sql: string, ...params: SqlParam[]): number;
  transaction<T>(fn: (trx: Database) => T): T;
  inTransaction(): boolean;
  close(): void;
}

const OPEN_PRAGMAS = [
  'PRAGMA journal_mode = WAL;',
  'PRAGMA foreign_keys = ON;',
  'PRAGMA busy_timeout = 5000;',
];

function toNumber(value: number | bigint): number {
  return typeof value === 'bigint' ? Number(value) : value;
}

function wrapStatement(raw: StatementSync): PreparedStatement {
  return {
    all(...params: SqlParam[]): SqlRow[] {
      return raw.all(...params) as SqlRow[];
    },
    get(...params: SqlParam[]): SqlRow | undefined {
      return raw.get(...params) as SqlRow | undefined;
    },
    iterate(...params: SqlParam[]): IterableIterator<SqlRow> {
      return raw.iterate(...params) as IterableIterator<SqlRow>;
    },
    run(...params: SqlParam[]): RunResult {
      const result = raw.run(...params);
      return {
        changes: toNumber(result.changes),
        lastInsertRowid: toNumber(result.lastInsertRowid),
      };
    },
    raw,
  };
}

export interface OpenDatabaseOptions {
  /** Skip WAL (used by `:memory:` databases in tests). */
  disableWal?: boolean;
  timeoutMs?: number;
}

/**
 * Opens (creating the file when needed) a SQLite database and applies the
 * connection pragmas required by the spec.
 */
export function openDatabase(
  path: string,
  options: OpenDatabaseOptions = {},
): Database {
  const handle = new DatabaseSync(path, {
    enableForeignKeyConstraints: true,
    timeout: options.timeoutMs ?? 5000,
  });

  for (const pragma of OPEN_PRAGMAS) {
    if (options.disableWal && pragma.startsWith('PRAGMA journal_mode')) {
      continue;
    }
    handle.exec(pragma);
  }

  let depth = 0;

  const db: Database = {
    handle,
    path,
    exec(sql: string): void {
      handle.exec(sql);
    },
    prepare(sql: string): PreparedStatement {
      return wrapStatement(handle.prepare(sql));
    },
    all(sql: string, ...params: SqlParam[]): SqlRow[] {
      return wrapStatement(handle.prepare(sql)).all(...params);
    },
    get(sql: string, ...params: SqlParam[]): SqlRow | undefined {
      return wrapStatement(handle.prepare(sql)).get(...params);
    },
    run(sql: string, ...params: SqlParam[]): RunResult {
      return wrapStatement(handle.prepare(sql)).run(...params);
    },
    count(sql: string, ...params: SqlParam[]): number {
      const row = db.get(sql, ...params);
      if (!row) return 0;
      const first = Object.values(row)[0];
      if (typeof first === 'number') return first;
      if (typeof first === 'bigint') return Number(first);
      return 0;
    },
    transaction<T>(fn: (trx: Database) => T): T {
      if (depth === 0) {
        handle.exec('BEGIN IMMEDIATE');
        depth += 1;
        try {
          const result = fn(db);
          handle.exec('COMMIT');
          return result;
        } catch (error) {
          try {
            handle.exec('ROLLBACK');
          } catch {
            /* the transaction was already rolled back / aborted by SQLite */
          }
          throw error;
        } finally {
          depth -= 1;
        }
      }

      const savepoint = `rpg_sp_${depth}`;
      handle.exec(`SAVEPOINT ${savepoint}`);
      depth += 1;
      try {
        const result = fn(db);
        handle.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (error) {
        try {
          handle.exec(`ROLLBACK TO ${savepoint}`);
          handle.exec(`RELEASE ${savepoint}`);
        } catch {
          /* preserve the original error */
        }
        throw error;
      } finally {
        depth -= 1;
      }
    },
    inTransaction(): boolean {
      return depth > 0;
    },
    close(): void {
      handle.close();
    },
  };

  return db;
}

/* --------------------------------------------------------------------------
 * Column helpers
 * ------------------------------------------------------------------------ */

/** Booleans are stored as `0`/`1` integers. */
export function boolToSql(value: boolean | undefined | null): number {
  return value ? 1 : 0;
}

export function sqlToBool(value: SqlValue | undefined): boolean {
  if (typeof value === 'bigint') return value !== 0n;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value === '1' || value.toLowerCase() === 'true';
  return false;
}

export function text(row: SqlRow | undefined, column: string): string {
  const value = row?.[column];
  if (typeof value !== 'string') {
    throw new Error(`Expected string column ${JSON.stringify(column)}, got ${typeof value}`);
  }
  return value;
}

export function optionalText(
  row: SqlRow | undefined,
  column: string,
): string | null {
  const value = row?.[column];
  return typeof value === 'string' ? value : null;
}

export function number(row: SqlRow | undefined, column: string): number {
  const value = row?.[column];
  if (typeof value === 'bigint') return Number(value);
  if (typeof value !== 'number') {
    throw new Error(`Expected numeric column ${JSON.stringify(column)}, got ${typeof value}`);
  }
  return value;
}

export function optionalNumber(
  row: SqlRow | undefined,
  column: string,
): number | null {
  const value = row?.[column];
  if (typeof value === 'bigint') return Number(value);
  return typeof value === 'number' ? value : null;
}

/** Serialises a JSON column, refusing `undefined`. */
export function jsonToSql(value: unknown): string {
  return JSON.stringify(value ?? null);
}

/** Parses a JSON column, falling back when the stored blob is corrupt. */
export function parseJson<T>(raw: SqlValue | undefined, fallback: T): T {
  if (typeof raw !== 'string' || raw === '') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
