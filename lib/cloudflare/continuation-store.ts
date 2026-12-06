import {
  parseContinuationAttempt, parseContinuationHistory,
  type ContinuationAttempt, type ContinuationHistoryEntry,
} from "@/lib/continuation-snapshot";
import { d1PermissionEpoch, type D1PermissionOwner, type PermissionD1Database } from "@/lib/cloudflare/permission-store";

const MAX_ATTEMPTS = 2_000;
function fail(): never { throw new Error("Continuation storage unavailable."); }
function validUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
function validNote(value: unknown): value is string {
  return typeof value === "string" && value.trim().length >= 10 && value.length <= 1_000;
}
function mapAttempt(row: Record<string, unknown>): ContinuationAttempt {
  const parsed = parseContinuationAttempt({
    attemptId: row.attempt_id, state: row.state,
    createdAt: typeof row.created_at === "number" ? new Date(row.created_at).toISOString() : row.created_at,
    reviewRevision: row.review_revision, holdNote: row.hold_note,
    holdAt: typeof row.hold_at === "number" ? new Date(row.hold_at).toISOString() : row.hold_at,
  });
  if (!parsed) throw new Error("Invalid continuation record.");
  return parsed;
}
export async function d1PendingContinuation(
  db: PermissionD1Database, owner: D1PermissionOwner, signal?: AbortSignal,
): Promise<ContinuationAttempt | null> {
  signal?.throwIfAborted();
  await d1PermissionEpoch(db, owner);
  signal?.throwIfAborted();
  const row = await db.prepare(`SELECT attempt_id,state,created_at,review_revision,hold_note,hold_at
    FROM tflash_task_continuation_attempts WHERE owner_id=? AND session_id=? AND state IN ('reserved','dispatching') LIMIT 1`)
    .bind(owner.id, owner.sessionId).first<Record<string, unknown>>();
  signal?.throwIfAborted();
  return row ? mapAttempt(row) : null;
}
export async function d1ReviewedContinuations(
  db: PermissionD1Database, owner: D1PermissionOwner, signal?: AbortSignal,
): Promise<ContinuationHistoryEntry[]> {
  signal?.throwIfAborted();
  const result = await db.prepare(`SELECT attempt_id,reviewed_at,review_note FROM tflash_task_continuation_attempts
    WHERE owner_id=? AND session_id=? AND state='reviewed' ORDER BY reviewed_at DESC LIMIT 21`)
    .bind(owner.id, owner.sessionId).all<Record<string, unknown>>();
  signal?.throwIfAborted();
  if (result.success === false || !Array.isArray(result.results) || result.results.length > 20) fail();
  const parsed = parseContinuationHistory(result.results.map(row => ({
    attemptId: row.attempt_id,
    reviewedAt: typeof row.reviewed_at === "number" ? new Date(row.reviewed_at).toISOString() : row.reviewed_at,
    note: row.review_note,
  })));
  if (!parsed) throw new Error("Invalid continuation history.");
  return parsed;
}
/**
 * Reserve spends one continuation budget and fences all earlier web decisions.
 * The D1 batch is one transaction; both writes are conditional on the same
 * reviewed task revision and the attempt ID has a permanent tombstone.
 */
export async function d1ReserveContinuation(
  db: PermissionD1Database, owner: D1PermissionOwner, taskRevision: string, attemptId: string,
): Promise<boolean> {
  if (!validUuid(taskRevision) || !validUuid(attemptId)) return false;
  await d1PermissionEpoch(db, owner);
  const nextTaskRevision = crypto.randomUUID();
  const reviewRevision = crypto.randomUUID();
  const now = Date.now();
  const results = await db.batch([
    db.prepare(`UPDATE tflash_tracked_tasks SET revision=?,continuation_budget=continuation_budget-1
      WHERE owner_id=? AND session_id=? AND revision=? AND state='awaiting_evidence' AND continuation_budget>0
        AND (SELECT COUNT(*) FROM tflash_task_continuation_attempts WHERE owner_id=? AND session_id=?)<?
        AND NOT EXISTS(SELECT 1 FROM tflash_task_continuation_attempts WHERE owner_id=? AND session_id=? AND attempt_id=?)
        AND NOT EXISTS(SELECT 1 FROM tflash_task_continuation_attempts WHERE owner_id=? AND session_id=? AND state<>'reviewed')`)
      .bind(nextTaskRevision, owner.id, owner.sessionId, taskRevision,
        owner.id, owner.sessionId, MAX_ATTEMPTS, owner.id, owner.sessionId, attemptId,
        owner.id, owner.sessionId),
    db.prepare(`INSERT INTO tflash_task_continuation_attempts
      (owner_id,session_id,attempt_id,task_revision,state,created_at,reviewed_at,review_note,review_revision,hold_note,hold_at)
      SELECT ?,?,?,?,'reserved',?,NULL,NULL,?,NULL,NULL FROM tflash_tracked_tasks
      WHERE owner_id=? AND session_id=? AND revision=? ON CONFLICT(owner_id,session_id,attempt_id) DO NOTHING`)
      .bind(owner.id, owner.sessionId, attemptId, nextTaskRevision, now, reviewRevision,
        owner.id, owner.sessionId, nextTaskRevision),
    db.prepare(`UPDATE tflash_permission_epochs SET revision=revision+1
      WHERE owner_id=? AND session_id=? AND EXISTS(SELECT 1 FROM tflash_task_continuation_attempts
        WHERE owner_id=? AND session_id=? AND attempt_id=? AND state='reserved')`)
      .bind(owner.id, owner.sessionId, owner.id, owner.sessionId, attemptId),
  ]);
  if (results.some(r => r.success === false)) fail();
  return (results[0]?.meta?.changes ?? 0) === 1 &&
    (results[1]?.meta?.changes ?? 0) === 1 && (results[2]?.meta?.changes ?? 0) === 1;
}
export async function d1BeginContinuation(
  db: PermissionD1Database, owner: D1PermissionOwner, attemptId: string,
): Promise<boolean> {
  if (!validUuid(attemptId)) return false;
  const result = await db.prepare(`UPDATE tflash_task_continuation_attempts AS a
    SET state='dispatching',review_revision=?
    WHERE a.owner_id=? AND a.session_id=? AND a.attempt_id=? AND a.state='reserved' AND a.hold_at IS NULL
      AND EXISTS(SELECT 1 FROM tflash_tracked_tasks t WHERE t.owner_id=a.owner_id AND t.session_id=a.session_id
        AND t.revision=a.task_revision AND t.state='awaiting_evidence')`)
    .bind(crypto.randomUUID(), owner.id, owner.sessionId, attemptId).run();
  if (result.success === false) fail();
  return (result.meta?.changes ?? 0) === 1;
}
export async function d1HoldContinuation(
  db: PermissionD1Database, owner: D1PermissionOwner, attemptId: string, expectedRevision: string, note: string,
): Promise<boolean> {
  if (!validUuid(attemptId) || !validUuid(expectedRevision) || !validNote(note)) return false;
  const result = await db.prepare(`UPDATE tflash_task_continuation_attempts
    SET hold_note=?,hold_at=?,review_revision=?
    WHERE owner_id=? AND session_id=? AND attempt_id=? AND state IN ('reserved','dispatching')
      AND review_revision=?`)
    .bind(note.trim(), Date.now(), crypto.randomUUID(), owner.id, owner.sessionId, attemptId, expectedRevision).run();
  if (result.success === false) fail();
  return (result.meta?.changes ?? 0) === 1;
}
export async function d1ResolveContinuation(
  db: PermissionD1Database, owner: D1PermissionOwner, attemptId: string, expectedRevision: string, note: string,
): Promise<boolean> {
  if (!validUuid(attemptId) || !validUuid(expectedRevision) || !validNote(note)) return false;
  const result = await db.prepare(`UPDATE tflash_task_continuation_attempts
    SET state='reviewed',reviewed_at=?,review_note=?,review_revision=?
    WHERE owner_id=? AND session_id=? AND attempt_id=? AND state IN ('reserved','dispatching')
      AND review_revision=?`)
    .bind(Date.now(), note.trim(), crypto.randomUUID(), owner.id, owner.sessionId, attemptId, expectedRevision).run();
  if (result.success === false) fail();
  return (result.meta?.changes ?? 0) === 1;
}
