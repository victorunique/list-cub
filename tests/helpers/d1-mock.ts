import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

/**
 * Lightweight D1Database adapter backed by better-sqlite3 for fast, exact
 * transactional unit & integration testing (with PRAGMA foreign_keys = ON).
 */
export function createTestD1(): D1Database & { rawDb: Database.Database; close(): void } {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');

  const migrationsDir = path.resolve(process.cwd(), 'migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    db.exec(sql);
  }

  function normalizeArgs(args: unknown[]): unknown[] {
    return args.map((arg) => {
      if (arg === undefined) return null;
      if (arg instanceof Uint8Array && !Buffer.isBuffer(arg)) {
        return Buffer.from(arg.buffer, arg.byteOffset, arg.byteLength);
      }
      if (arg instanceof ArrayBuffer) {
        return Buffer.from(arg);
      }
      if (typeof arg === 'boolean') {
        return arg ? 1 : 0;
      }
      return arg;
    });
  }

  function prepareWithD1Bindings(query: string, boundArgs: unknown[]): { sql: string; params: unknown[] | Record<string, unknown> } {
    if (/\?\d+/.test(query)) {
      const named: Record<string, unknown> = {};
      const sql = query.replace(/\?(\d+)/g, (_, numStr: string) => {
        const idx = Number(numStr) - 1;
        const key = `p${numStr}`;
        named[key] = idx < boundArgs.length ? boundArgs[idx] : null;
        return `@${key}`;
      });
      return { sql, params: named };
    }
    return { sql: query, params: boundArgs };
  }

  function makePrepared(query: string, boundArgs: unknown[] = []): D1PreparedStatement {
    const stmtObj = {
      _query: query,
      _args: boundArgs,
      bind(...values: unknown[]) {
        return makePrepared(query, normalizeArgs(values));
      },
      async first<T = unknown>(colName?: string): Promise<T | null> {
        const { sql, params } = prepareWithD1Bindings(query, boundArgs);
        const stmt = db.prepare(sql);
        const row = (Array.isArray(params) ? stmt.get(...params) : stmt.get(params)) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName !== undefined) {
          return (row[colName] as T) ?? null;
        }
        return row as T;
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const { sql, params } = prepareWithD1Bindings(query, boundArgs);
        const stmt = db.prepare(sql);
        const results = (Array.isArray(params) ? stmt.all(...params) : stmt.all(params)) as T[];
        return {
          results,
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: results.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const { sql, params } = prepareWithD1Bindings(query, boundArgs);
        const stmt = db.prepare(sql);
        const info = Array.isArray(params) ? stmt.run(...params) : stmt.run(params);
        return {
          results: [] as T[],
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: info.changes,
            last_row_id: Number(info.lastInsertRowid),
            changed_db: info.changes > 0,
            changes: info.changes,
          },
        };
      },
      async raw<T = unknown[]>(): Promise<T[]> {
        const { sql, params } = prepareWithD1Bindings(query, boundArgs);
        const stmt = db.prepare(sql).raw(true);
        return (Array.isArray(params) ? stmt.all(...params) : stmt.all(params)) as T[];
      },
    };
    return stmtObj as unknown as D1PreparedStatement;
  }

  const d1 = {
    rawDb: db,
    close() {
      db.close();
    },
    prepare(query: string) {
      return makePrepared(query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const runBatch = db.transaction(() => {
        const results: D1Result<T>[] = [];
        for (const s of statements as unknown as Array<{ _query: string; _args: unknown[] }>) {
          const { sql, params } = prepareWithD1Bindings(s._query, s._args);
          const stmt = db.prepare(sql);
          if (stmt.reader) {
            const rows = (Array.isArray(params) ? stmt.all(...params) : stmt.all(params)) as T[];
            results.push({
              results: rows,
              success: true,
              meta: {
                duration: 0,
                size_after: 0,
                rows_read: rows.length,
                rows_written: 0,
                last_row_id: 0,
                changed_db: false,
                changes: 0,
              },
            });
          } else {
            const info = Array.isArray(params) ? stmt.run(...params) : stmt.run(params);
            results.push({
              results: [] as T[],
              success: true,
              meta: {
                duration: 0,
                size_after: 0,
                rows_read: 0,
                rows_written: info.changes,
                last_row_id: Number(info.lastInsertRowid),
                changed_db: info.changes > 0,
                changes: info.changes,
              },
            });
          }
        }
        return results;
      });
      return runBatch();
    },
    async exec(query: string): Promise<D1ExecResult> {
      db.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump(): Promise<ArrayBuffer> {
      return new ArrayBuffer(0);
    },
  };

  return d1 as unknown as D1Database & { rawDb: Database.Database; close(): void };
}
