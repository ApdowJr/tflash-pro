/**
 * Owner-scoped D1 persistence primitives for TFlash conversations.
 *
 * This module accepts a D1 binding rather than reading global runtime state so
 * callers can pass the request's Cloudflare binding and tests can use a fake DB.
 * Every read/write is scoped by owner_id; callers must still authenticate the
 * owner before invoking these functions.
 */
export interface D1Result<T> {
  readonly results?: T[];
  readonly success?: boolean;
  readonly meta?: { readonly changes?: number; readonly last_row_id?: number };
}

export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface TflashD1Database {
  prepare(query: string): D1Statement;
}

export type ChatRecord = {
  session_id: string;
  owner_id: string;
  title: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
};

export type MessageRecord = {
  id: string;
  session_id: string;
  owner_id: string;
  sequence: number;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  parts_json: string | null;
  created_at: number;
};

const CHAT_ID = /^[a-zA-Z0-9_-]{1,200}$/;
const MESSAGE_ID = /^[a-zA-Z0-9_-]{1,200}$/;
const MAX_TITLE = 120;
const MAX_CONTENT = 1_000_000;

function assertOwner(ownerId: string): void {
  if (!ownerId || ownerId.length > 200) throw new TypeError("Invalid chat owner.");
}

function assertSessionId(sessionId: string): void {
  if (!CHAT_ID.test(sessionId)) throw new TypeError("Invalid session id.");
}

function assertMessageId(messageId: string): void {
  if (!MESSAGE_ID.test(messageId)) throw new TypeError("Invalid message id.");
}

export async function listOwnedChats(
  db: TflashD1Database,
  ownerId: string,
  limit = 100,
): Promise<ChatRecord[]> {
  assertOwner(ownerId);
  const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const result = await db.prepare(
    `SELECT session_id, owner_id, title, created_at, updated_at, deleted_at
       FROM tflash_chats
      WHERE owner_id = ? AND deleted_at IS NULL
      ORDER BY updated_at DESC
      LIMIT ?`,
  ).bind(ownerId, boundedLimit).all<ChatRecord>();
  if (result.success === false) throw new Error("Chat storage unavailable.");
  return result.results ?? [];
}

export async function getOwnedChat(
  db: TflashD1Database,
  ownerId: string,
  sessionId: string,
): Promise<ChatRecord | null> {
  assertOwner(ownerId);
  assertSessionId(sessionId);
  return db.prepare(
    `SELECT session_id, owner_id, title, created_at, updated_at, deleted_at
       FROM tflash_chats
      WHERE owner_id = ? AND session_id = ? AND deleted_at IS NULL
      LIMIT 1`,
  ).bind(ownerId, sessionId).first<ChatRecord>();
}

export async function createOwnedChat(
  db: TflashD1Database,
  ownerId: string,
  sessionId: string,
  title: string | null = null,
): Promise<ChatRecord> {
  assertOwner(ownerId);
  assertSessionId(sessionId);
  const normalizedTitle = title?.trim() || null;
  if (normalizedTitle && normalizedTitle.length > MAX_TITLE) {
    throw new TypeError("Chat title is too long.");
  }
  const now = Date.now();
  const row = await db.prepare(
    `INSERT INTO tflash_chats (session_id, owner_id, title, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     RETURNING session_id, owner_id, title, created_at, updated_at, deleted_at`,
  ).bind(sessionId, ownerId, normalizedTitle, now, now).first<ChatRecord>();
  if (!row) throw new Error("Chat could not be created.");
  return row;
}

/** Atomic title initialization prevents a second device overwriting a name. */
export async function updateOwnedChat(
  db: TflashD1Database,
  ownerId: string,
  sessionId: string,
  input: { title?: string; activity?: boolean },
): Promise<ChatRecord | null> {
  assertOwner(ownerId);
  assertSessionId(sessionId);
  if (input.title !== undefined && (!input.title.trim() || input.title.trim().length > MAX_TITLE)) {
    throw new TypeError("Invalid chat title.");
  }
  if (input.title === undefined && input.activity !== true) {
    throw new TypeError("No chat update supplied.");
  }
  const title = input.title?.trim() ?? null;
  const now = Date.now();
  const row = await db.prepare(
    `UPDATE tflash_chats
        SET title = CASE
              WHEN ? = 1 THEN COALESCE(title, ?)
              WHEN ? = 1 THEN ?
              ELSE title
            END,
            updated_at = ?
      WHERE owner_id = ? AND session_id = ? AND deleted_at IS NULL
      RETURNING session_id, owner_id, title, created_at, updated_at, deleted_at`,
  ).bind(
    input.activity === true ? 1 : 0,
    title,
    input.title !== undefined && input.activity !== true ? 1 : 0,
    title,
    now,
    ownerId,
    sessionId,
  ).first<ChatRecord>();
  return row;
}

/** Soft-delete is deliberate: a stale client cannot recreate a removed chat. */
export async function softDeleteOwnedChat(
  db: TflashD1Database,
  ownerId: string,
  sessionId: string,
): Promise<boolean> {
  assertOwner(ownerId);
  assertSessionId(sessionId);
  const result = await db.prepare(
    `UPDATE tflash_chats
        SET deleted_at = ?, updated_at = ?
      WHERE owner_id = ? AND session_id = ? AND deleted_at IS NULL`,
  ).bind(Date.now(), Date.now(), ownerId, sessionId).run();
  if (result.success === false) throw new Error("Chat storage unavailable.");
  return (result.meta?.changes ?? 0) === 1;
}

export async function listOwnedMessages(
  db: TflashD1Database,
  ownerId: string,
  sessionId: string,
  limit = 500,
): Promise<MessageRecord[]> {
  assertOwner(ownerId);
  assertSessionId(sessionId);
  const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const result = await db.prepare(
    `SELECT m.id, m.session_id, m.owner_id, m.sequence, m.role, m.content, m.parts_json, m.created_at
       FROM tflash_messages AS m
       INNER JOIN tflash_chats AS c
         ON c.session_id = m.session_id AND c.owner_id = m.owner_id
      WHERE m.owner_id = ? AND m.session_id = ? AND c.deleted_at IS NULL
      ORDER BY m.sequence ASC
      LIMIT ?`,
  ).bind(ownerId, sessionId, boundedLimit).all<MessageRecord>();
  if (result.success === false) throw new Error("Chat storage unavailable.");
  return result.results ?? [];
}

/**
 * Allocate sequence and insert in one SQLite statement. D1 serializes writes;
 * the unique(session_id, sequence) constraint is the final concurrency guard.
 */
export async function appendOwnedMessage(
  db: TflashD1Database,
  input: {
    ownerId: string;
    sessionId: string;
    messageId: string;
    role: MessageRecord["role"];
    content: string;
    parts?: unknown;
  },
): Promise<MessageRecord> {
  assertOwner(input.ownerId);
  assertSessionId(input.sessionId);
  assertMessageId(input.messageId);
  if (!["user", "assistant", "system", "tool"].includes(input.role)) {
    throw new TypeError("Invalid message role.");
  }
  if (typeof input.content !== "string" || input.content.length > MAX_CONTENT) {
    throw new TypeError("Message content is invalid.");
  }
  const serializedParts = input.parts === undefined ? null : JSON.stringify(input.parts);
  if (input.parts !== undefined && typeof serializedParts !== "string") {
    throw new TypeError("Message parts are invalid.");
  }
  const partsJson = serializedParts ?? null;
  if (partsJson !== null && partsJson.length > MAX_CONTENT) {
    throw new TypeError("Message parts are too large.");
  }
  const row = await db.prepare(
    `INSERT INTO tflash_messages
       (id, session_id, owner_id, sequence, role, content, parts_json, created_at)
     SELECT ?, c.session_id, c.owner_id,
            COALESCE((
              SELECT MAX(m.sequence) + 1
                FROM tflash_messages AS m
               WHERE m.owner_id = c.owner_id AND m.session_id = c.session_id
            ), 0),
            ?, ?, ?, ?
       FROM tflash_chats AS c
      WHERE c.owner_id = ? AND c.session_id = ? AND c.deleted_at IS NULL
     RETURNING id, session_id, owner_id, sequence, role, content, parts_json, created_at`,
  ).bind(
    input.messageId,
    input.role,
    input.content,
    partsJson,
    Date.now(),
    input.ownerId,
    input.sessionId,
  ).first<MessageRecord>();
  if (!row) throw new Error("Chat not available.");
  return row;
}
