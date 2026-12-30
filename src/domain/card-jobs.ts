import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import type { Db } from "../db/database.js";

export type CardJobStatus = "queued" | "writing" | "done" | "failed" | "cancelled";

export interface CardJobRow {
  job_id: string;
  path_id: string;
  kp_id: string;
  objective_fingerprint: string;
  requested_counts_json: string;
  status: CardJobStatus;
  pi_task_id: string | null;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface RequestedCounts {
  choice: number;
  qualitative: number;
}

export async function getCardJob(tx: Pick<SqliteExecutor, "get">, jobId: string): Promise<CardJobRow | undefined> {
  return tx.get<CardJobRow>("SELECT * FROM card_jobs WHERE job_id = ?", jobId);
}

export async function enqueueCardJob(
  tx: Pick<SqliteExecutor, "runCounted">,
  input: {
    job_id: string;
    path_id: string;
    kp_id: string;
    objective_fingerprint: string;
    requested_counts: RequestedCounts;
    now?: number;
  },
): Promise<boolean> {
  const now = input.now ?? Date.now() / 1000;
  // OR IGNORE relies on one_active_card_job_per_kp partial unique index.
  const changes = await tx.runCounted(
    `INSERT OR IGNORE INTO card_jobs
      (job_id, path_id, kp_id, objective_fingerprint, requested_counts_json, status, pi_task_id, attempts, last_error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'queued', NULL, 0, NULL, ?, ?)`,
    input.job_id,
    input.path_id,
    input.kp_id,
    input.objective_fingerprint,
    JSON.stringify(input.requested_counts),
    now,
    now,
  );
  return changes === 1;
}

export async function setCardJobPiTask(db: Db, jobId: string, piTaskId: string, now = Date.now() / 1000): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.run("UPDATE card_jobs SET pi_task_id = ?, updated_at = ? WHERE job_id = ?", piTaskId, now, jobId);
  });
}

export async function markCardJobWriting(
  tx: Pick<SqliteExecutor, "runCounted">,
  jobId: string,
  now = Date.now() / 1000,
): Promise<boolean> {
  const changes = await tx.runCounted(
    "UPDATE card_jobs SET status = 'writing', updated_at = ? WHERE job_id = ? AND status IN ('queued', 'writing')",
    now,
    jobId,
  );
  return changes === 1;
}

export async function markCardJobDone(tx: Pick<SqliteExecutor, "runCounted">, jobId: string, now = Date.now() / 1000): Promise<void> {
  await tx.runCounted("UPDATE card_jobs SET status = 'done', last_error = NULL, updated_at = ? WHERE job_id = ?", now, jobId);
}

export async function markCardJobFailed(
  tx: Pick<SqliteExecutor, "runCounted">,
  jobId: string,
  error: string,
  now = Date.now() / 1000,
): Promise<void> {
  await tx.runCounted(
    "UPDATE card_jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE job_id = ? AND status IN ('queued', 'writing')",
    error.slice(0, 2000),
    now,
    jobId,
  );
}

export async function recordCardJobAttemptFailure(
  tx: Pick<SqliteExecutor, "runCounted">,
  jobId: string,
  error: string,
  now = Date.now() / 1000,
): Promise<number> {
  await tx.runCounted(
    "UPDATE card_jobs SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE job_id = ? AND status IN ('queued', 'writing')",
    error.slice(0, 2000),
    now,
    jobId,
  );
  const row = await (tx as unknown as { get: <T extends object>(sql: string, ...p: string[]) => Promise<T | undefined> }).get<{ attempts: number }>(
    "SELECT attempts FROM card_jobs WHERE job_id = ?",
    jobId,
  );
  return row?.attempts ?? 0;
}

/** Marks all queued/writing jobs on a path cancelled (frees the active-job slots). */
export async function cancelCardJobsForPath(
  db: Db,
  pathId: string,
  opts: { kpId?: string; now?: number } = {},
): Promise<{ cancelled: number; piTaskIds: string[] }> {
  const now = opts.now ?? Date.now() / 1000;
  return db.transaction(async (tx) => {
    const rows = await tx.all<{ job_id: string; pi_task_id: string | null }>(
      opts.kpId
        ? "SELECT job_id, pi_task_id FROM card_jobs WHERE path_id = ? AND kp_id = ? AND status IN ('queued', 'writing')"
        : "SELECT job_id, pi_task_id FROM card_jobs WHERE path_id = ? AND status IN ('queued', 'writing')",
      ...(opts.kpId ? [pathId, opts.kpId] : [pathId]),
    );
    let cancelled = 0;
    const piTaskIds: string[] = [];
    for (const row of rows) {
      cancelled += await tx.runCounted(
        "UPDATE card_jobs SET status = 'cancelled', updated_at = ? WHERE job_id = ? AND status IN ('queued', 'writing')",
        now,
        row.job_id,
      );
      if (row.pi_task_id) piTaskIds.push(row.pi_task_id);
    }
    return { cancelled, piTaskIds };
  });
}

export async function listActiveCardJobs(db: Db, pathId: string): Promise<CardJobRow[]> {
  return db.all<CardJobRow>(
    "SELECT * FROM card_jobs WHERE path_id = ? AND status IN ('queued', 'writing') ORDER BY created_at ASC",
    pathId,
  );
}

export async function listQueuedCardJobs(db: Db, limit = 20): Promise<CardJobRow[]> {
  return db.all<CardJobRow>(
    "SELECT * FROM card_jobs WHERE status = 'queued' ORDER BY created_at ASC LIMIT ?",
    limit,
  );
}
