declare module "bun:sqlite" {
  export type SqliteParam = null | number | bigint | string | Uint8Array;

  export class Statement {
    run(...params: SqliteParam[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    get(...params: SqliteParam[]): unknown;
    all(...params: SqliteParam[]): unknown[];
  }

  export class Database {
    constructor(
      filename?: string,
      options?: { readwrite?: boolean; create?: boolean; readonly?: boolean; safeIntegers?: boolean; strict?: boolean },
    );
    exec(sql: string): void;
    prepare(sql: string): Statement;
    close(): void;
  }
}
