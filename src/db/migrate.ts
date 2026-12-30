import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");

/**
 * Applies migrations/*.sql in numeric order, tracked via PRAGMA user_version.
 * Each migration runs inside one transaction. Returns the resulting version.
 */
export async function runMigrations(db: SqliteDatabase, opts: { dir?: string } = {}): Promise<number> {
  const dir = opts.dir ?? MIGRATIONS_DIR;
  const files = (await readdir(dir)).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
  const currentRow = await db.get<{ user_version: number }>("PRAGMA user_version");
  let version = Number(currentRow?.user_version ?? 0);
  for (const file of files) {
    const target = Number.parseInt(file.slice(0, 4), 10);
    if (!Number.isFinite(target)) throw new Error(`Bad migration filename: ${file}`);
    if (target <= version) continue;
    const sql = await readFile(path.join(dir, file), "utf8");
    await db.transaction(async (tx) => {
      // Split on statement boundaries is not needed: bun:sqlite exec() runs multiple statements.
      await tx.exec(sql);
      await tx.exec(`PRAGMA user_version = ${target}`);
    });
    version = target;
  }
  return version;
}
