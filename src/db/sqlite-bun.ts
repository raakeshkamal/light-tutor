import { Database, type Statement } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";

/** Serial queue mirroring chord's SQLite adapter: one operation at a time, async work holds the queue. */
class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  run<T>(operation: () => T): Promise<T> {
    if (this.pending > 0) return this.enqueue(operation);
    try {
      return Promise.resolve(operation());
    } catch (error) {
      return Promise.reject(error);
    }
  }

  runAsync<T>(operation: () => Promise<T>): Promise<T> {
    if (this.pending > 0) return this.enqueue(operation);
    this.pending++;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tail = barrier;
    let started: Promise<T>;
    try {
      started = operation();
    } catch (error) {
      started = Promise.reject(error);
    }
    return started.finally(() => {
      this.pending--;
      release();
    });
  }

  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    this.pending++;
    return this.release(this.tail.then(operation));
  }

  private release<T>(operation: Promise<T>): Promise<T> {
    const settled = operation.finally(() => {
      this.pending--;
    });
    this.tail = settled.then(
      () => {},
      () => {},
    );
    return settled;
  }
}

const STATEMENT_CACHE_LIMIT = 256;

abstract class BunExecutor implements SqliteExecutor {
  protected readonly database: Database;
  protected readonly statements: Map<string, Statement>;

  constructor(database: Database, statements: Map<string, Statement>) {
    this.database = database;
    this.statements = statements;
  }

  exec(sql: string): Promise<void> {
    return this.runOperation(() => {
      this.database.exec(sql);
    });
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.runOperation(() => {
      this.statement(sql).run(...this.bind(params));
    });
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.runOperation(() => Number(this.statement(sql).run(...this.bind(params)).changes));
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.runOperation(() => {
      const row = this.statement(sql).get(...this.bind(params)) as T | null | undefined;
      return row === null ? undefined : row;
    });
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.runOperation(() => this.statement(sql).all(...this.bind(params)) as T[]);
  }

  protected bind(params: SqliteValue[]): (null | number | bigint | string | Uint8Array)[] {
    return params as (null | number | bigint | string | Uint8Array)[];
  }

  protected abstract runOperation<T>(operation: () => T): Promise<T>;

  private statement(sql: string): Statement {
    const statements = this.statements;
    let statement = statements.get(sql);
    if (statement !== undefined) {
      if (statements.size > STATEMENT_CACHE_LIMIT / 2) {
        statements.delete(sql);
        statements.set(sql, statement);
      }
      return statement;
    }
    statement = this.database.prepare(sql);
    statements.set(sql, statement);
    if (statements.size > STATEMENT_CACHE_LIMIT) statements.delete(statements.keys().next().value!);
    return statement;
  }
}

class BunTransaction extends BunExecutor {
  private readonly scope: { active: boolean };

  constructor(database: Database, statements: Map<string, Statement>, scope: { active: boolean }) {
    super(database, statements);
    this.scope = scope;
  }

  protected async runOperation<T>(operation: () => T): Promise<T> {
    if (!this.scope.active) throw new Error("SQLite transaction handle is no longer active");
    return operation();
  }
}

class BunSqliteDatabase extends BunExecutor implements SqliteDatabase {
  private readonly access = new SerialQueue();
  private closed = false;

  constructor(database: Database) {
    super(database, new Map());
  }

  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.access.runAsync(async () => {
      this.database.exec("BEGIN IMMEDIATE");
      const scope = { active: true };
      try {
        const result = await callback(new BunTransaction(this.database, this.statements, scope));
        scope.active = false;
        this.database.exec("COMMIT");
        return result;
      } catch (error) {
        scope.active = false;
        try {
          this.database.exec("ROLLBACK");
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], "SQLite transaction failed and rollback failed");
        }
        throw error;
      }
    });
  }

  close(): Promise<void> {
    return this.access.run(() => {
      if (this.closed) return;
      this.closed = true;
      this.statements.clear();
      try {
        this.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        this.database.close();
      }
    });
  }

  protected runOperation<T>(operation: () => T): Promise<T> {
    return this.access.run(operation);
  }
}

/** Open a file-backed (or :memory:) SQLite adapter over Bun's built-in bun:sqlite with the chord SqliteDatabase contract. */
export async function openBunSqliteDatabase(
  dbPath: string,
  opts: { busyTimeoutMs?: number } = {},
): Promise<SqliteDatabase> {
  if (dbPath !== ":memory:") await mkdir(path.dirname(dbPath), { recursive: true });
  const database = new Database(dbPath, { create: true });
  const adapter = new BunSqliteDatabase(database);
  try {
    await adapter.exec("PRAGMA journal_mode = WAL");
    await adapter.exec("PRAGMA busy_timeout = " + Math.max(0, Math.floor(opts.busyTimeoutMs ?? 30_000)));
    return adapter;
  } catch (error) {
    await adapter.close().catch(() => {});
    throw error;
  }
}
