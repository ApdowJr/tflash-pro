import { parseChatStreamEvent, type ChatStreamEvent } from "@/lib/cloudflare/chat-protocol";

type SqlCursor<T> = { toArray(): T[]; one(): T };
type SqlStorage = { exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T> };
type ChatStreamState = {
  storage: {
    sql: SqlStorage;
    setAlarm(when: Date | number): Promise<void>;
    deleteAll(): Promise<void>;
  };
};
type StreamMeta = {
  owner_id: string;
  session_id: string;
  status: "active" | "completed" | "error" | "cancelled" | "expired";
  created_at: number;
  expires_at: number;
};
type EventRow = { sequence: number; event_json: string; byte_length: number };
type ChatStreamEnv = Record<string, never>;

const MAX_BODY_BYTES = 1_000_000;
const MAX_EVENTS = 10_000;
const MAX_STREAM_BYTES = 16_000_000;
const STREAM_TTL_MS = 24 * 60 * 60 * 1000;
const INTERNAL_HEADERS = { "cache-control": "no-store", "content-type": "application/json; charset=utf-8" };

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: INTERNAL_HEADERS });
}

function validOwner(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}

async function readBounded(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new TypeError("Request too large.");
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) throw new TypeError("Request too large.");
  return JSON.parse(text) as unknown;
}

/**
 * One SQLite-backed Durable Object per chat stream. It is only reachable through
 * the Worker's CHAT_STREAMS binding; browser requests must pass the authenticated
 * chat API before reaching this class.
 */
export class ChatStream {
  private readonly sql: SqlStorage;

  constructor(private readonly ctx: ChatStreamState, _env: ChatStreamEnv) {
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS stream_meta (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        owner_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','completed','error','cancelled','expired')),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS stream_events (
        sequence INTEGER PRIMARY KEY CHECK(sequence > 0),
        event_type TEXT NOT NULL,
        event_json TEXT NOT NULL,
        byte_length INTEGER NOT NULL CHECK(byte_length > 0),
        created_at INTEGER NOT NULL
      )
    `);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/events") return this.append(request);
    if (request.method === "GET" && url.pathname === "/events") return this.list(url);
    if (request.method === "POST" && url.pathname === "/cancel") return this.cancel(request);
    if (request.method === "GET" && url.pathname === "/status") return this.status(url);
    return json({ error: "Not found." }, 404);
  }

  private async append(request: Request): Promise<Response> {
    let body: unknown;
    try { body = await readBounded(request); } catch { return json({ error: "Invalid event payload." }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Invalid event payload." }, 400);
    const input = body as { ownerId?: unknown; event?: unknown };
    if (!validOwner(input.ownerId)) return json({ error: "Invalid stream owner." }, 400);
    let event: ChatStreamEvent;
    try { event = parseChatStreamEvent(input.event); } catch { return json({ error: "Invalid stream event." }, 400); }

    const meta = this.meta();
    if (!meta) {
      if (event.type !== "stream.started" || event.sequence !== 1) return json({ error: "Stream must start with sequence 1." }, 409);
      const now = Date.now();
      this.sql.exec(
        "INSERT INTO stream_meta(singleton,owner_id,session_id,status,created_at,expires_at) VALUES(1,?,?, 'active', ?, ?)",
        input.ownerId, event.sessionId, now, now + STREAM_TTL_MS,
      );
      await this.ctx.storage.setAlarm(now + STREAM_TTL_MS);
    } else if (meta.owner_id !== input.ownerId || meta.session_id !== event.sessionId) {
      return json({ error: "Stream not found." }, 404);
    } else if (meta.status !== "active") {
      return json({ error: "Stream is already terminal." }, 409);
    }

    const existing = this.sql.exec<EventRow>(
      "SELECT sequence,event_json,byte_length FROM stream_events WHERE sequence=?",
      event.sequence,
    ).toArray()[0];
    const serialized = JSON.stringify(event);
    const byteLength = new TextEncoder().encode(serialized).byteLength;
    if (existing) {
      if (existing.event_json === serialized) return json({ accepted: true, duplicate: true, sequence: event.sequence });
      return json({ error: "Stream sequence conflict." }, 409);
    }

    const stats = this.sql.exec<{ count: number; bytes: number; last_sequence: number | null }>(
      "SELECT COUNT(*) AS count, COALESCE(SUM(byte_length),0) AS bytes, MAX(sequence) AS last_sequence FROM stream_events",
    ).one();
    const expected = (stats.last_sequence ?? 0) + 1;
    if (event.sequence !== expected) return json({ error: "Stream sequence is out of order.", expected }, 409);
    if (stats.count >= MAX_EVENTS || stats.bytes + byteLength > MAX_STREAM_BYTES) {
      return json({ error: "Stream event capacity reached." }, 413);
    }

    this.sql.exec(
      "INSERT INTO stream_events(sequence,event_type,event_json,byte_length,created_at) VALUES(?,?,?,?,?)",
      event.sequence, event.type, serialized, byteLength, Date.now(),
    );
    if (event.type === "stream.completed" || event.type === "message.completed" && event.finishReason === "stop") {
      this.sql.exec("UPDATE stream_meta SET status='completed' WHERE singleton=1");
    } else if (event.type === "stream.error") {
      this.sql.exec("UPDATE stream_meta SET status='error' WHERE singleton=1");
    } else if (event.type === "stream.cancelled") {
      this.sql.exec("UPDATE stream_meta SET status='cancelled' WHERE singleton=1");
    }
    return json({ accepted: true, duplicate: false, sequence: event.sequence });
  }

  private list(url: URL): Response {
    const ownerId = url.searchParams.get("ownerId");
    const after = Number(url.searchParams.get("after") ?? "0");
    const limit = Number(url.searchParams.get("limit") ?? "200");
    if (!validOwner(ownerId) || !Number.isSafeInteger(after) || after < 0 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      return json({ error: "Invalid stream cursor." }, 400);
    }
    const meta = this.meta();
    if (!meta || meta.owner_id !== ownerId) return json({ error: "Stream not found." }, 404);
    const events = this.sql.exec<EventRow>(
      "SELECT sequence,event_json,byte_length FROM stream_events WHERE sequence>? ORDER BY sequence ASC LIMIT ?",
      after, limit,
    ).toArray();
    try {
      return json({
        status: meta.status,
        sessionId: meta.session_id,
        events: events.map((row) => parseChatStreamEvent(JSON.parse(row.event_json))),
        lastSequence: events.at(-1)?.sequence ?? after,
      });
    } catch {
      return json({ error: "Stored stream data is invalid." }, 500);
    }
  }

  private cancel(request: Request): Promise<Response> {
    return readBounded(request).then((body) => {
      const ownerId = body && typeof body === "object" && !Array.isArray(body)
        ? (body as { ownerId?: unknown }).ownerId : undefined;
      if (!validOwner(ownerId)) return json({ error: "Invalid stream owner." }, 400);
      const meta = this.meta();
      if (!meta || meta.owner_id !== ownerId) return json({ error: "Stream not found." }, 404);
      if (meta.status !== "active") return json({ cancelled: false, status: meta.status });
      const sequence = (this.sql.exec<{ last_sequence: number | null }>(
        "SELECT MAX(sequence) AS last_sequence FROM stream_events",
      ).one().last_sequence ?? 0) + 1;
      const event: ChatStreamEvent = {
        version: 1, type: "stream.cancelled", streamId: this.streamIdFromRequest(request),
        sessionId: meta.session_id, sequence,
      };
      const serialized = JSON.stringify(event);
      this.sql.exec(
        "INSERT INTO stream_events(sequence,event_type,event_json,byte_length,created_at) VALUES(?,?,?,?,?)",
        sequence, event.type, serialized, new TextEncoder().encode(serialized).byteLength, Date.now(),
      );
      this.sql.exec("UPDATE stream_meta SET status='cancelled' WHERE singleton=1 AND status='active'");
      return json({ cancelled: true, event });
    }).catch(() => json({ error: "Invalid cancellation request." }, 400));
  }

  private status(url: URL): Response {
    const ownerId = url.searchParams.get("ownerId");
    if (!validOwner(ownerId)) return json({ error: "Invalid stream owner." }, 400);
    const meta = this.meta();
    if (!meta || meta.owner_id !== ownerId) return json({ error: "Stream not found." }, 404);
    const lastSequence = this.sql.exec<{ last_sequence: number | null }>(
      "SELECT MAX(sequence) AS last_sequence FROM stream_events",
    ).one().last_sequence ?? 0;
    return json({ status: meta.status, sessionId: meta.session_id, lastSequence, expiresAt: meta.expires_at });
  }

  async alarm(): Promise<void> {
    const meta = this.meta();
    if (!meta || meta.expires_at > Date.now()) return;
    this.sql.exec("DELETE FROM stream_events");
    this.sql.exec("UPDATE stream_meta SET status='expired' WHERE singleton=1");
    await this.ctx.storage.deleteAll();
  }

  private meta(): StreamMeta | undefined {
    return this.sql.exec<StreamMeta>(
      "SELECT owner_id,session_id,status,created_at,expires_at FROM stream_meta WHERE singleton=1",
    ).toArray()[0];
  }

  private streamIdFromRequest(request: Request): string {
    // The stream ID is supplied by the caller's binding-derived object name in
    // the URL host, never accepted from a browser-provided request body.
    return new URL(request.url).searchParams.get("streamId") ?? "";
  }
}
