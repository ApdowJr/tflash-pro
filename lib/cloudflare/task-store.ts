import { taskDefinitionSchema, type TaskDefinition, type TrackedTask } from "@/lib/tracked-task";
import { d1PermissionEpoch, type D1PermissionOwner, type PermissionD1Database } from "@/lib/cloudflare/permission-store";

function fail(): never { throw new Error("Task storage unavailable."); }
function assertRevision(value: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) throw new TypeError("Invalid task revision.");
}
function mapTask(row: Record<string, unknown>): TrackedTask {
  const parsed = taskDefinitionSchema.safeParse({
    objective: row.objective, path: row.path, sha256: row.sha256,
    continuationBudget: row.continuation_budget,
  });
  if (!parsed.success || typeof row.revision !== "string" ||
      !["awaiting_evidence", "criterion_matched", "cancelled"].includes(String(row.state)) ||
      (row.verified_at !== null && !Number.isSafeInteger(row.verified_at)) ||
      (row.reason !== null && typeof row.reason !== "string")) throw new Error("Invalid stored task.");
  return {
    ...parsed.data, revision: row.revision, state: row.state as TrackedTask["state"],
    verifiedAt: typeof row.verified_at === "number" ? new Date(row.verified_at).toISOString() : null,
    reason: row.reason as string | null,
  };
}
export async function d1GetTask(db: PermissionD1Database, owner: D1PermissionOwner): Promise<TrackedTask | null> {
  await d1PermissionEpoch(db, owner);
  const row = await db.prepare(`SELECT revision,objective,path,sha256,continuation_budget,state,verified_at,reason
    FROM tflash_tracked_tasks WHERE owner_id=? AND session_id=? LIMIT 1`)
    .bind(owner.id, owner.sessionId).first<Record<string, unknown>>();
  return row ? mapTask(row) : null;
}
/** Insert or compare-and-swap the reviewed task revision. */
export async function d1SetTask(
  db: PermissionD1Database, owner: D1PermissionOwner, input: TaskDefinition, expectedRevision: string | null,
): Promise<boolean> {
  const task = taskDefinitionSchema.parse(input);
  await d1PermissionEpoch(db, owner);
  const revision = crypto.randomUUID();
  const values = [task.objective, task.path, task.sha256, task.continuationBudget];
  const query = expectedRevision === null
    ? db.prepare(`INSERT INTO tflash_tracked_tasks(owner_id,session_id,revision,objective,path,sha256,continuation_budget,state,verified_at,reason)
      SELECT ?,?,?,?,?,?,?,'awaiting_evidence',NULL,NULL FROM tflash_permission_epochs
      WHERE owner_id=? AND session_id=? ON CONFLICT(owner_id,session_id) DO NOTHING`)
      .bind(owner.id, owner.sessionId, revision, ...values, owner.id, owner.sessionId)
    : (() => {
        assertRevision(expectedRevision);
        return db.prepare(`UPDATE tflash_tracked_tasks SET revision=?,objective=?,path=?,sha256=?,continuation_budget=?,
          state='awaiting_evidence',verified_at=NULL,reason=NULL
          WHERE owner_id=? AND session_id=? AND revision=?`)
          .bind(revision, ...values, owner.id, owner.sessionId, expectedRevision);
      })();
  const result = await query.run();
  if (result.success === false) fail();
  return (result.meta?.changes ?? 0) === 1;
}
/** Revision and state CAS prevents stale verification from overwriting a newer task. */
export async function d1SettleTask(
  db: PermissionD1Database, owner: D1PermissionOwner, revision: string,
  state: "criterion_matched" | "awaiting_evidence" | "cancelled", reason: string | null,
): Promise<boolean> {
  assertRevision(revision);
  if (reason !== null && (typeof reason !== "string" || reason.length > 1000)) throw new TypeError("Invalid task reason.");
  const now = Date.now();
  const result = await db.prepare(`UPDATE tflash_tracked_tasks SET revision=?,state=?,reason=?,verified_at=?
    WHERE owner_id=? AND session_id=? AND revision=? AND state IN ('awaiting_evidence','criterion_matched')`)
    .bind(crypto.randomUUID(), state, reason, state === "criterion_matched" ? now : null,
      owner.id, owner.sessionId, revision).run();
  if (result.success === false) fail();
  return (result.meta?.changes ?? 0) === 1;
}
