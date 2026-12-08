import type { PermissionD1Database, D1PermissionOwner } from "@/lib/cloudflare/permission-store";

export type D1ChatSummary = { id: string; title: string | null; createdAt: number; updatedAt: number };
export type D1ChatMessage = {
  id: string; sequence: number; role: "user" | "assistant" | "system" | "tool";
  content: string; parts: unknown[] | null; createdAt: number;
};
type ChatRow = { session_id: string; title: string | null; created_at: number; updated_at: number };
type MessageRow = { id: string; sequence: number; role: D1ChatMessage["role"]; content: string; parts_json: string | null; created_at: number };
const MAX_CHAT_TITLE = 120;
const MAX_MESSAGE_BYTES = 1_000_000;
const MAX_PARTS_BYTES = 1_000_000;
const MAX_CHAT_PAGE = 100;

export type D1CloudflareChatOwner = { id: string; kind: "supabase" | "vercel"; sessionId: string };
type CloudflareChatRow = { session_id: string; title: string | null; created_at: number; updated_at: number };
function assertCloudflareOwner(owner: D1CloudflareChatOwner): void {
  if (!owner || (owner.kind !== "supabase" && owner.kind !== "vercel") ||
      typeof owner.id !== "string" || owner.id.length < 1 || owner.id.length > 512 ||
      typeof owner.sessionId !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(owner.sessionId)) {
    throw new TypeError("Invalid Cloudflare chat owner.");
  }
}

/** Cloudflare-native sessions intentionally do not depend on Better Auth's user table. */
export async function d1CreateCloudflareChat(
  db: PermissionD1Database, owner: D1CloudflareChatOwner, title: string | null = null,
): Promise<boolean> {
  assertCloudflareOwner(owner);
  if (title !== null && (typeof title !== "string" || !title.trim() || title.length > MAX_CHAT_TITLE)) {
    throw new TypeError("Invalid chat title.");
  }
  const now = Date.now();
  const result = await db.prepare(`INSERT INTO tflash_cf_chats(session_id,owner_id,owner_kind,title,created_at,updated_at,deleted_at)
    VALUES(?,?,?,?,?,?,NULL) ON CONFLICT(session_id) DO NOTHING`)
    .bind(owner.sessionId, owner.id, owner.kind, title?.trim() ?? null, now, now).run();
  if (result.success === false) fail();
  return (result.meta?.changes ?? 0) === 1;
}

export async function d1ListCloudflareChats(
  db: PermissionD1Database, ownerId: string, ownerKind: "supabase" | "vercel", limit = 50,
): Promise<D1ChatSummary[]> {
  if ((ownerKind !== "supabase" && ownerKind !== "vercel") ||
      typeof ownerId !== "string" || ownerId.length < 1 || ownerId.length > 512 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CHAT_PAGE) {
    throw new TypeError("Invalid Cloudflare chat query.");
  }
  const result = await db.prepare(`SELECT session_id,title,created_at,updated_at FROM tflash_cf_chats
    WHERE owner_kind=? AND owner_id=? AND deleted_at IS NULL
    ORDER BY updated_at DESC,session_id DESC LIMIT ?`)
    .bind(ownerKind, ownerId, limit).all<CloudflareChatRow>();
  if (result.success === false || !Array.isArray(result.results)) fail();
  return result.results.map(row => ({
    id: row.session_id, title: row.title, createdAt: row.created_at, updatedAt: row.updated_at,
  }));
}

export async function d1GetCloudflareChat(
  db: PermissionD1Database, owner: D1CloudflareChatOwner,
): Promise<D1ChatSummary | null> {
  assertCloudflareOwner(owner);
  const row = await db.prepare(`SELECT session_id,title,created_at,updated_at FROM tflash_cf_chats
    WHERE session_id=? AND owner_id=? AND owner_kind=? AND deleted_at IS NULL LIMIT 1`)
    .bind(owner.sessionId, owner.id, owner.kind).first<CloudflareChatRow>();
  return row ? { id: row.session_id, title: row.title, createdAt: row.created_at, updatedAt: row.updated_at } : null;
}

function fail(): never { throw new Error("Chat storage unavailable."); }
function assertOwner(owner: D1PermissionOwner): void {
  if (!owner || typeof owner.id !== "string" || owner.id.length < 1 || owner.id.length > 512 ||
      typeof owner.sessionId !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(owner.sessionId)) {
    throw new TypeError("Invalid chat owner.");
  }
}
function parseParts(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  let json: string;
  try { json = JSON.stringify(value); } catch { throw new TypeError("Invalid message parts."); }
  if (typeof json !== "string" || json.length > MAX_PARTS_BYTES) throw new TypeError("Message parts are too large.");
  return json;
}
function mapMessage(row: MessageRow): D1ChatMessage {
  let parts: unknown[] | null = null;
  if (row.parts_json !== null) {
    try {
      const parsed: unknown = JSON.parse(row.parts_json);
      if (!Array.isArray(parsed)) fail();
      parts = parsed;
    } catch { fail(); }
  }
  if (!Number.isSafeInteger(row.sequence) || row.sequence < 0 ||
      !["user", "assistant", "system", "tool"].includes(row.role) ||
      typeof row.content !== "string" || row.content.length > MAX_MESSAGE_BYTES ||
      !Number.isSafeInteger(row.created_at)) fail();
  return { id: row.id, sequence: row.sequence, role: row.role, content: row.content, parts, createdAt: row.created_at };
}
export async function d1CreateChat(db: PermissionD1Database, owner: D1PermissionOwner, title: string | null = null): Promise<boolean> {
  assertOwner(owner);
  if (title !== null && (typeof title !== "string" || !title.trim() || title.length > MAX_CHAT_TITLE)) throw new TypeError("Invalid chat title.");
  const now = Date.now();
  const result = await db.prepare(`INSERT INTO tflash_chats(session_id,owner_id,title,created_at,updated_at,deleted_at)
    VALUES(?,?,?,?,?,NULL) ON CONFLICT(session_id) DO NOTHING`)
    .bind(owner.sessionId, owner.id, title?.trim() ?? null, now, now).run();
  if (result.success === false) fail();
  return (result.meta?.changes ?? 0) === 1;
}
export async function d1ListChats(db: PermissionD1Database, ownerId: string, limit = 50): Promise<D1ChatSummary[]> {
  if (typeof ownerId !== "string" || ownerId.length < 1 || ownerId.length > 512 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CHAT_PAGE) throw new TypeError("Invalid chat query.");
  const result = await db.prepare(`SELECT session_id,title,created_at,updated_at FROM tflash_chats
    WHERE owner_id=? AND deleted_at IS NULL ORDER BY updated_at DESC,session_id DESC LIMIT ?`)
    .bind(ownerId, limit).all<ChatRow>();
  if (result.success === false || !Array.isArray(result.results)) fail();
  return result.results.map(row => ({ id: row.session_id, title: row.title, createdAt: row.created_at, updatedAt: row.updated_at }));
}
export async function d1GetChat(db: PermissionD1Database, owner: D1PermissionOwner): Promise<D1ChatSummary | null> {
  assertOwner(owner);
  const row = await db.prepare(`SELECT session_id,title,created_at,updated_at FROM tflash_chats
    WHERE session_id=? AND owner_id=? AND deleted_at IS NULL LIMIT 1`)
    .bind(owner.sessionId, owner.id).first<ChatRow>();
  return row ? { id: row.session_id, title: row.title, createdAt: row.created_at, updatedAt: row.updated_at } : null;
}
export async function d1UpdateChat(db: PermissionD1Database, owner: D1PermissionOwner, title: string | null): Promise<boolean> {
  assertOwner(owner);
  if (title !== null && (typeof title !== "string" || !title.trim() || title.length > MAX_CHAT_TITLE)) throw new TypeError("Invalid chat title.");
  const result = await db.prepare(`UPDATE tflash_chats SET title=?,updated_at=?
    WHERE session_id=? AND owner_id=? AND deleted_at IS NULL`)
    .bind(title?.trim() ?? null, Date.now(), owner.sessionId, owner.id).run();
  if (result.success === false) fail();
  return (result.meta?.changes ?? 0) === 1;
}
export async function d1SoftDeleteChat(db: PermissionD1Database, owner: D1PermissionOwner): Promise<boolean> {
  assertOwner(owner);
  const result = await db.prepare(`UPDATE tflash_chats SET deleted_at=?,updated_at=?
    WHERE session_id=? AND owner_id=? AND deleted_at IS NULL`)
    .bind(Date.now(), Date.now(), owner.sessionId, owner.id).run();
  if (result.success === false) fail();
  return (result.meta?.changes ?? 0) === 1;
}
/**
 * Sequence allocation and insertion are one SQL statement. If concurrent
 * writers collide on (session_id, sequence), retry the atomic insert a bounded
 * number of times; never silently drop or reorder a message.
 */
export async function d1AppendMessage(
  db: PermissionD1Database, owner: D1PermissionOwner,
  input: { role: D1ChatMessage["role"]; content: string; parts?: unknown },
): Promise<D1ChatMessage> {
  assertOwner(owner);
  if (!input || !["user", "assistant", "system", "tool"].includes(input.role) ||
      typeof input.content !== "string" || input.content.length > MAX_MESSAGE_BYTES) throw new TypeError("Invalid chat message.");
  const partsJson = parseParts(input.parts);
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  // A concurrent append can calculate the same next sequence. The unique
  // constraint rejects one writer; retry the same atomic INSERT so it observes
  // the committed MAX(sequence) rather than dropping or reordering the message.
  let inserted = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await db.prepare(`INSERT INTO tflash_messages(id,session_id,owner_id,sequence,role,content,parts_json,created_at)
      SELECT ?,c.session_id,c.owner_id,COALESCE((SELECT MAX(sequence)+1 FROM tflash_messages WHERE session_id=c.session_id),0),?,?,?,?
      FROM tflash_chats c WHERE c.session_id=? AND c.owner_id=? AND c.deleted_at IS NULL
      ON CONFLICT(session_id, sequence) DO NOTHING`)
      .bind(id, input.role, input.content, partsJson, createdAt, owner.sessionId, owner.id).run();
    if (result.success === false) fail();
    if ((result.meta?.changes ?? 0) === 1) {
      inserted = true;
      break;
    }
    const chat = await db.prepare(`SELECT session_id FROM tflash_chats
      WHERE session_id=? AND owner_id=? AND deleted_at IS NULL LIMIT 1`)
      .bind(owner.sessionId, owner.id).first<{ session_id: string }>();
    if (!chat) throw new Error("Conversation not available.");
  }
  if (!inserted) throw new Error("Concurrent message append could not be serialized; retry the request.");
  const row = await db.prepare(`SELECT id,sequence,role,content,parts_json,created_at FROM tflash_messages
    WHERE id=? AND owner_id=? AND session_id=? LIMIT 1`)
    .bind(id, owner.id, owner.sessionId).first<MessageRow>();
  if (!row) fail();
  return mapMessage(row);
}
export async function d1ListMessages(
  db: PermissionD1Database, owner: D1PermissionOwner, limit = 200,
): Promise<D1ChatMessage[]> {
  assertOwner(owner);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new TypeError("Invalid message limit.");
  const result = await db.prepare(`SELECT m.id,m.sequence,m.role,m.content,m.parts_json,m.created_at
    FROM tflash_messages m JOIN tflash_chats c ON c.session_id=m.session_id AND c.owner_id=m.owner_id
    WHERE m.session_id=? AND m.owner_id=? AND c.deleted_at IS NULL
    ORDER BY m.sequence DESC LIMIT ?`)
    .bind(owner.sessionId, owner.id, limit).all<MessageRow>();
  if (result.success === false || !Array.isArray(result.results)) fail();
  return result.results.reverse().map(mapMessage);
}
