import { homepageOrigin } from "@/lib/permission-scope";

export type D1PermissionOwner = { id: string; sessionId: string };
/** UUID revisions deliberately match the existing permission API contract. */
export type D1WebGrant = { origin: string; expiresAt: string; revision: string };
export interface PermissionD1Result<T = Record<string, unknown>> { results?: T[]; success?: boolean; meta?: { changes?: number } }
export interface PermissionD1Statement {
  bind(...values: unknown[]): PermissionD1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<PermissionD1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<PermissionD1Result<T>>;
}
export interface PermissionD1Database {
  prepare(query: string): PermissionD1Statement;
  batch<T = unknown>(statements: PermissionD1Statement[]): Promise<PermissionD1Result<T>[]>;
}
const MAX_GRANTS = 1_000, MAX_DECISIONS = 2_000, MAX_CALL_ID = 200, GRANT_TTL_MS = 3_600_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function fail(): never { throw new Error("Permission storage unavailable."); }
function assertOwner(o: D1PermissionOwner) {
  if (!o || typeof o.id !== "string" || o.id.length < 1 || o.id.length > 512 ||
      typeof o.sessionId !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(o.sessionId))
    throw new TypeError("Invalid permission owner.");
}
function validCall(id: unknown): id is string { return typeof id === "string" && id.length > 0 && id.length <= MAX_CALL_ID; }
function validRevision(value: unknown): value is string { return typeof value === "string" && UUID_RE.test(value); }

/** Read/create the session epoch using the same opaque UUID contract as Supabase. */
export async function d1PermissionEpoch(db: PermissionD1Database, owner: D1PermissionOwner): Promise<string> {
  assertOwner(owner);
  await db.prepare(`INSERT INTO tflash_permission_epochs(owner_id,session_id,revision)
    SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM tflash_chats WHERE owner_id=? AND session_id=? AND deleted_at IS NULL)
    ON CONFLICT(owner_id,session_id) DO NOTHING`).bind(owner.id,owner.sessionId,crypto.randomUUID(),owner.id,owner.sessionId).run();
  const row = await db.prepare("SELECT revision FROM tflash_permission_epochs WHERE owner_id=? AND session_id=?")
    .bind(owner.id,owner.sessionId).first<{revision:string}>();
  if (!row || !validRevision(row.revision)) fail();
  return row.revision;
}

/** Invalidate every old decision and grant snapshot with one epoch change. */
export async function d1RevokeAllWeb(db: PermissionD1Database, owner: D1PermissionOwner): Promise<void> {
  assertOwner(owner);
  await d1PermissionEpoch(db, owner);
  const r = await db.batch([
    db.prepare("UPDATE tflash_permission_epochs SET revision=? WHERE owner_id=? AND session_id=?")
      .bind(crypto.randomUUID(),owner.id,owner.sessionId),
    db.prepare("UPDATE tflash_permission_grants SET expires_at=0 WHERE owner_id=? AND session_id=?")
      .bind(owner.id,owner.sessionId),
  ]);
  if (r.some(x=>x.success===false)) fail();
}
export async function d1ListWebGrants(db: PermissionD1Database, owner: D1PermissionOwner): Promise<D1WebGrant[]> {
  assertOwner(owner);
  const r=await db.prepare("SELECT origin,expires_at,revision FROM tflash_permission_grants WHERE owner_id=? AND session_id=? ORDER BY origin LIMIT ?")
    .bind(owner.id,owner.sessionId,MAX_GRANTS+1).all<{origin:string;expires_at:number;revision:string}>();
  if(r.success===false || !Array.isArray(r.results) || r.results.length>MAX_GRANTS) fail();
  return r.results.map(x=>{
    if(typeof x.origin!=="string" || !Number.isFinite(x.expires_at) || !validRevision(x.revision)) fail();
    return {origin:x.origin,expiresAt:new Date(x.expires_at).toISOString(),revision:x.revision};
  });
}
export async function d1HasWebGrant(db: PermissionD1Database, owner: D1PermissionOwner, url: unknown): Promise<boolean> {
  assertOwner(owner); const origin=homepageOrigin(url); if(!origin)return false;
  const r=await db.prepare(`SELECT 1 AS ok FROM tflash_permission_grants g JOIN tflash_permission_epochs e USING(owner_id,session_id)
    WHERE g.owner_id=? AND g.session_id=? AND g.origin=? AND g.expires_at>? LIMIT 1`)
    .bind(owner.id,owner.sessionId,origin,Date.now()).first<{ok:number}>();
  return r?.ok===1;
}
const decisionQuery=`SELECT 1 AS ok FROM tflash_web_call_decisions d
 JOIN tflash_permission_grants g ON g.owner_id=d.owner_id AND g.session_id=d.session_id AND g.origin=d.origin AND g.revision=d.grant_revision
 JOIN tflash_permission_epochs e ON e.owner_id=d.owner_id AND e.session_id=d.session_id AND e.revision=d.epoch_revision
 WHERE d.owner_id=? AND d.session_id=? AND d.call_id=? AND d.origin=? AND d.consumed=0 AND g.expires_at>?
 AND NOT EXISTS(SELECT 1 FROM tflash_task_continuation_attempts a WHERE a.owner_id=d.owner_id AND a.session_id=d.session_id AND a.state<>'reviewed') LIMIT 1`;
export async function d1IssueWebDecision(db: PermissionD1Database, owner: D1PermissionOwner, url: unknown, callId: unknown): Promise<boolean> {
  assertOwner(owner); const origin=homepageOrigin(url); if(!origin||!validCall(callId))return false;
  const epoch=await d1PermissionEpoch(db,owner);
  const result=await db.prepare(`INSERT INTO tflash_web_call_decisions(owner_id,session_id,call_id,origin,grant_revision,epoch_revision,consumed)
    SELECT ?,?,?,g.origin,g.revision,e.revision,0 FROM tflash_permission_grants g JOIN tflash_permission_epochs e USING(owner_id,session_id)
    WHERE g.owner_id=? AND g.session_id=? AND g.origin=? AND g.expires_at>? AND e.revision=?
    AND (SELECT COUNT(*) FROM tflash_web_call_decisions WHERE owner_id=? AND session_id=?)<?
    AND NOT EXISTS(SELECT 1 FROM tflash_task_continuation_attempts a WHERE a.owner_id=? AND a.session_id=? AND a.state<>'reviewed')
    ON CONFLICT(owner_id,session_id,call_id) DO NOTHING`)
    .bind(owner.id,owner.sessionId,callId,owner.id,owner.sessionId,origin,Date.now(),epoch,owner.id,owner.sessionId,MAX_DECISIONS,owner.id,owner.sessionId).run();
  if(result.success===false)fail();
  const row=await db.prepare(decisionQuery).bind(owner.id,owner.sessionId,callId,origin,Date.now()).first<{ok:number}>();
  return row?.ok===1;
}
export async function d1HasWebDecision(db: PermissionD1Database, owner: D1PermissionOwner, url: unknown, callId: unknown): Promise<boolean> {
  assertOwner(owner);const origin=homepageOrigin(url);if(!origin||!validCall(callId))return false;
  const r=await db.prepare(decisionQuery).bind(owner.id,owner.sessionId,callId,origin,Date.now()).first<{ok:number}>();
  return r?.ok===1;
}
export async function d1ConsumeWebDecision(db: PermissionD1Database, owner: D1PermissionOwner, url: unknown, callId: unknown): Promise<boolean> {
  assertOwner(owner);const origin=homepageOrigin(url);if(!origin||!validCall(callId))return false;
  const r=await db.prepare(`UPDATE tflash_web_call_decisions AS d SET consumed=1 WHERE d.owner_id=? AND d.session_id=? AND d.call_id=? AND d.origin=? AND d.consumed=0
    AND EXISTS(SELECT 1 FROM tflash_permission_epochs e WHERE e.owner_id=d.owner_id AND e.session_id=d.session_id AND e.revision=d.epoch_revision)
    AND EXISTS(SELECT 1 FROM tflash_permission_grants g WHERE g.owner_id=d.owner_id AND g.session_id=d.session_id AND g.origin=d.origin AND g.revision=d.grant_revision AND g.expires_at>?)
    AND NOT EXISTS(SELECT 1 FROM tflash_task_continuation_attempts a WHERE a.owner_id=d.owner_id AND a.session_id=d.session_id AND a.state<>'reviewed')`)
    .bind(owner.id,owner.sessionId,callId,origin,Date.now()).run();
  if(r.success===false)fail();return (r.meta?.changes??0)===1;
}
export async function d1ChangeWebGrant(db: PermissionD1Database, owner: D1PermissionOwner, originInput: string, revision: string|null, epoch: string, revoke: boolean): Promise<boolean> {
  assertOwner(owner);const origin=homepageOrigin(originInput);
  if(!origin||origin!==originInput||!validRevision(epoch)||
    (revision!==null&&!validRevision(revision))||(revoke&&revision===null))return false;
  const expires=revoke?0:Date.now()+GRANT_TTL_MS;
  const nextRevision=crypto.randomUUID();
  const q=revision===null
    ? db.prepare(`INSERT INTO tflash_permission_grants(owner_id,session_id,origin,expires_at,revision)
      SELECT ?,?,?,?,? FROM tflash_permission_epochs WHERE owner_id=? AND session_id=? AND revision=?
      ON CONFLICT(owner_id,session_id,origin) DO NOTHING`).bind(owner.id,owner.sessionId,origin,expires,nextRevision,owner.id,owner.sessionId,epoch)
    : db.prepare(`UPDATE tflash_permission_grants SET expires_at=?,revision=? WHERE owner_id=? AND session_id=? AND origin=? AND revision=?
      AND EXISTS(SELECT 1 FROM tflash_permission_epochs WHERE owner_id=? AND session_id=? AND revision=?)`).bind(expires,nextRevision,owner.id,owner.sessionId,origin,revision,owner.id,owner.sessionId,epoch);
  const r=await q.run();if(r.success===false)fail();return (r.meta?.changes??0)===1;
}
