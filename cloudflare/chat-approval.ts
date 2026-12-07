import type { ModelMessage, ToolSet } from "ai";

export interface ChatApprovalSql {
  exec<T = Record<string, unknown>>(
    query: string,
    ...bindings: (string | number | null)[]
  ): { toArray(): T[] };
}

export type ChatApprovalIdentity = {
  ownerId: string;
  ownerKind: "supabase" | "vercel";
  sessionId: string;
};

type ApprovalBinding = {
  toolCallId: string;
  toolName: string;
  scope: string;
  input: unknown;
};

type ApprovalRow = {
  owner_id: string;
  owner_kind: "supabase" | "vercel";
  session_id: string;
  tool_call_id: string;
  tool_name: string;
  resource_scope: string;
  input_digest: string;
  epoch_revision: string;
  state: "pending" | "approved" | "consumed";
  expires_at: number;
};

type ToolCallLike = {
  toolCallId: string;
  toolName: string;
  input: unknown;
};

const SAFE_WITHOUT_APPROVAL = new Set(["update_plan", "create_artifact"]);
const MAX_CALL_ID = 200;
const MAX_TOOL_NAME = 128;
const MAX_SCOPE = 512;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_RECORDS_PER_SESSION = 1_000;
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1_000;

function fail(): never {
  throw new Error("Tool approval storage unavailable.");
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !/[\x00-\x1f\x7f]/.test(value);
}

function assertIdentity(identity: ChatApprovalIdentity): void {
  if (
    !identity ||
    !validText(identity.ownerId, 512) ||
    !validText(identity.sessionId, 512) ||
    (identity.ownerKind !== "supabase" && identity.ownerKind !== "vercel")
  ) {
    throw new TypeError("Invalid approval identity.");
  }
}

function assertBinding(binding: ApprovalBinding): void {
  if (
    !validText(binding.toolCallId, MAX_CALL_ID) ||
    !/^[a-zA-Z0-9_-]+$/.test(binding.toolCallId) ||
    !validText(binding.toolName, MAX_TOOL_NAME) ||
    !/^[a-zA-Z0-9_-]+$/.test(binding.toolName) ||
    !validText(binding.scope, MAX_SCOPE)
  ) {
    throw new TypeError("Invalid tool approval binding.");
  }
}

/** Canonical JSON prevents property-order changes from changing an approval digest. */
export function canonicalizeApprovalInput(value: unknown): string {
  let size = 0;

  const visit = (item: unknown, depth: number): string => {
    if (depth > 16) throw new TypeError("Approval input is too deeply nested.");
    let result: string;

    if (item === null) {
      result = "null";
    } else if (typeof item === "string") {
      result = JSON.stringify(item);
    } else if (typeof item === "boolean") {
      result = item ? "true" : "false";
    } else if (typeof item === "number" && Number.isFinite(item)) {
      result = JSON.stringify(item);
    } else if (Array.isArray(item)) {
      if (item.length > 100) throw new TypeError("Approval input has too many array items.");
      result = "[" + item.map((entry) => visit(entry, depth + 1)).join(",") + "]";
    } else if (
      typeof item === "object" &&
      (Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null)
    ) {
      const entries = Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
        a.localeCompare(b),
      );
      if (entries.length > 100) throw new TypeError("Approval input has too many fields.");
      result = "{" + entries.map(([key, entry]) =>
        JSON.stringify(key) + ":" + visit(entry, depth + 1)
      ).join(",") + "}";
    } else {
      throw new TypeError("Approval input must be JSON data.");
    }

    size += new TextEncoder().encode(result).byteLength;
    if (size > MAX_INPUT_BYTES) throw new TypeError("Approval input is too large.");
    return result;
  };

  return visit(value, 0);
}

export async function approvalInputDigest(input: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizeApprovalInput(input));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function ensureApprovalSchema(sql: ChatApprovalSql): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS tflash_chat_approval_secret (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      secret TEXT NOT NULL
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS tflash_chat_approval_epoch (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      revision TEXT NOT NULL
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS tflash_chat_tool_approvals (
      owner_id TEXT NOT NULL,
      owner_kind TEXT NOT NULL CHECK(owner_kind IN ('supabase','vercel')),
      session_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      resource_scope TEXT NOT NULL,
      input_digest TEXT NOT NULL,
      epoch_revision TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','approved','consumed')),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      PRIMARY KEY(owner_id, owner_kind, session_id, tool_call_id)
    )
  `);
  sql.exec(`
    CREATE INDEX IF NOT EXISTS idx_tflash_chat_tool_approvals_expiry
    ON tflash_chat_tool_approvals(expires_at)
  `);
}

/** A per-DO HMAC key signs AI SDK approval requests; it never leaves SQLite. */
export function getChatApprovalSecret(sql: ChatApprovalSql): string {
  ensureApprovalSchema(sql);
  const existing = sql.exec<{ secret: string }>(
    "SELECT secret FROM tflash_chat_approval_secret WHERE singleton=1",
  ).toArray()[0];
  if (existing && /^[0-9a-f]{64}$/.test(existing.secret)) return existing.secret;
  if (existing) fail();

  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  sql.exec(
    "INSERT OR IGNORE INTO tflash_chat_approval_secret(singleton,secret) VALUES(1,?)",
    secret,
  );
  const persisted = sql.exec<{ secret: string }>(
    "SELECT secret FROM tflash_chat_approval_secret WHERE singleton=1",
  ).toArray()[0];
  if (!persisted || !/^[0-9a-f]{64}$/.test(persisted.secret)) fail();
  return persisted.secret;
}

function currentApprovalEpoch(sql: ChatApprovalSql): string {
  sql.exec(
    "INSERT OR IGNORE INTO tflash_chat_approval_epoch(singleton,revision) VALUES(1,?)",
    crypto.randomUUID(),
  );
  const row = sql.exec<{ revision: string }>(
    "SELECT revision FROM tflash_chat_approval_epoch WHERE singleton=1",
  ).toArray()[0];
  if (!row || !/^[0-9a-f-]{36}$/i.test(row.revision)) fail();
  return row.revision;
}

/** Invalidate every outstanding approval in this chat session. */
export function revokeChatApprovals(sql: ChatApprovalSql): void {
  ensureApprovalSchema(sql);
  sql.exec(
    "UPDATE tflash_chat_approval_epoch SET revision=? WHERE singleton=1",
    crypto.randomUUID(),
  );
}

async function recordPendingApproval(
  sql: ChatApprovalSql,
  identity: ChatApprovalIdentity,
  binding: ApprovalBinding,
): Promise<boolean> {
  assertIdentity(identity);
  assertBinding(binding);
  ensureApprovalSchema(sql);
  const digest = await approvalInputDigest(binding.input);
  const epoch = currentApprovalEpoch(sql);
  const now = Date.now();

  // Keep expired and consumed rows as tombstones: deleting a call ID would let
  // an old signed approval be replayed if a client reused that same ID later.
  // The per-session cap intentionally fails closed instead of pruning history.
  const count = sql.exec<{ count: number }>(
    "SELECT COUNT(*) AS count FROM tflash_chat_tool_approvals WHERE owner_id=? AND owner_kind=? AND session_id=?",
    identity.ownerId,
    identity.ownerKind,
    identity.sessionId,
  ).toArray()[0];
  if (!count || count.count >= MAX_RECORDS_PER_SESSION) return false;

  sql.exec(
    `INSERT OR IGNORE INTO tflash_chat_tool_approvals(
      owner_id,owner_kind,session_id,tool_call_id,tool_name,resource_scope,
      input_digest,epoch_revision,state,created_at,expires_at
    ) VALUES(?,?,?,?,?,?,?,?,'pending',?,?)`,
    identity.ownerId,
    identity.ownerKind,
    identity.sessionId,
    binding.toolCallId,
    binding.toolName,
    binding.scope,
    digest,
    epoch,
    now,
    now + APPROVAL_TTL_MS,
  );

  const row = sql.exec<ApprovalRow>(
    `SELECT owner_id,owner_kind,session_id,tool_call_id,tool_name,resource_scope,
      input_digest,epoch_revision,state,expires_at
     FROM tflash_chat_tool_approvals
     WHERE owner_id=? AND owner_kind=? AND session_id=? AND tool_call_id=?`,
    identity.ownerId,
    identity.ownerKind,
    identity.sessionId,
    binding.toolCallId,
  ).toArray()[0];

  return !!row &&
    row.owner_id === identity.ownerId &&
    row.owner_kind === identity.ownerKind &&
    row.session_id === identity.sessionId &&
    row.tool_name === binding.toolName &&
    row.resource_scope === binding.scope &&
    row.input_digest === digest &&
    row.epoch_revision === epoch &&
    row.state === "pending" &&
    row.expires_at > now;
}

async function hasMatchingApprovedResponse(
  messages: readonly ModelMessage[],
  binding: ApprovalBinding,
): Promise<boolean> {
  const calls = new Map<string, { toolName: string; input: unknown }>();
  const requests = new Map<string, string>();
  const approvedIds = new Set<string>();

  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!part || typeof part !== "object") continue;
      const item = part as Record<string, unknown>;

      if (message.role === "assistant" && item.type === "tool-call" &&
          typeof item.toolCallId === "string" && typeof item.toolName === "string") {
        calls.set(item.toolCallId, { toolName: item.toolName, input: item.input });
      } else if (message.role === "assistant" && item.type === "tool-approval-request" &&
          typeof item.approvalId === "string" && typeof item.toolCallId === "string" &&
          typeof item.signature === "string") {
        requests.set(item.approvalId, item.toolCallId);
      } else if (message.role === "tool" && item.type === "tool-approval-response" &&
          item.approved === true && typeof item.approvalId === "string") {
        approvedIds.add(item.approvalId);
      }
    }
  }

  const expected = await approvalInputDigest(binding.input);
  for (const approvalId of approvedIds) {
    const toolCallId = requests.get(approvalId);
    if (toolCallId !== binding.toolCallId) continue;
    const call = calls.get(toolCallId);
    if (!call || call.toolName !== binding.toolName) continue;
    if (await approvalInputDigest(call.input) === expected) return true;
  }
  return false;
}

async function markApprovalApproved(
  sql: ChatApprovalSql,
  identity: ChatApprovalIdentity,
  binding: ApprovalBinding,
): Promise<boolean> {
  assertIdentity(identity);
  assertBinding(binding);
  ensureApprovalSchema(sql);
  const digest = await approvalInputDigest(binding.input);
  const epoch = currentApprovalEpoch(sql);
  const now = Date.now();

  const updated = sql.exec<{ tool_call_id: string }>(
    `UPDATE tflash_chat_tool_approvals SET state='approved'
     WHERE owner_id=? AND owner_kind=? AND session_id=? AND tool_call_id=?
       AND tool_name=? AND resource_scope=? AND input_digest=? AND epoch_revision=?
       AND state='pending' AND expires_at>?
     RETURNING tool_call_id`,
    identity.ownerId,
    identity.ownerKind,
    identity.sessionId,
    binding.toolCallId,
    binding.toolName,
    binding.scope,
    digest,
    epoch,
    now,
  ).toArray();
  if (updated.length === 1) return true;

  const existing = sql.exec<ApprovalRow>(
    `SELECT owner_id,owner_kind,session_id,tool_call_id,tool_name,resource_scope,
      input_digest,epoch_revision,state,expires_at
     FROM tflash_chat_tool_approvals
     WHERE owner_id=? AND owner_kind=? AND session_id=? AND tool_call_id=?`,
    identity.ownerId,
    identity.ownerKind,
    identity.sessionId,
    binding.toolCallId,
  ).toArray()[0];
  return !!existing &&
    existing.owner_id === identity.ownerId &&
    existing.owner_kind === identity.ownerKind &&
    existing.session_id === identity.sessionId &&
    existing.tool_name === binding.toolName &&
    existing.resource_scope === binding.scope &&
    existing.input_digest === digest &&
    existing.epoch_revision === epoch &&
    existing.state === "approved" &&
    existing.expires_at > now;
}

async function consumeApprovedApproval(
  sql: ChatApprovalSql,
  identity: ChatApprovalIdentity,
  binding: ApprovalBinding,
): Promise<boolean> {
  assertIdentity(identity);
  assertBinding(binding);
  ensureApprovalSchema(sql);
  const digest = await approvalInputDigest(binding.input);
  const epoch = currentApprovalEpoch(sql);
  const now = Date.now();

  const consumed = sql.exec<{ tool_call_id: string }>(
    `UPDATE tflash_chat_tool_approvals SET state='consumed',consumed_at=?
     WHERE owner_id=? AND owner_kind=? AND session_id=? AND tool_call_id=?
       AND tool_name=? AND resource_scope=? AND input_digest=? AND epoch_revision=?
       AND state='approved' AND expires_at>?
     RETURNING tool_call_id`,
    now,
    identity.ownerId,
    identity.ownerKind,
    identity.sessionId,
    binding.toolCallId,
    binding.toolName,
    binding.scope,
    digest,
    epoch,
    now,
  ).toArray();
  return consumed.length === 1;
}

/**
 * Bind web retrieval approvals to the normalized HTTPS origin as well as the
 * exact input digest. The digest still distinguishes paths, queries and
 * formats; the origin scope makes the security boundary explicit in storage.
 *
 * This is approval scoping only, not an SSRF defense. A future network tool
 * must independently enforce destination/IP and redirect protections.
 */
export function chatToolResourceScope(toolName: string, input: unknown): string {
  if (toolName !== "web_fetch") return `tool:${toolName}`;

  if (!input || typeof input !== "object" || Array.isArray(input) ||
      typeof (input as Record<string, unknown>).url !== "string") {
    throw new TypeError("Web retrieval approval requires an absolute HTTPS URL.");
  }

  let url: URL;
  try {
    url = new URL((input as { url: string }).url);
  } catch {
    throw new TypeError("Web retrieval approval requires an absolute HTTPS URL.");
  }

  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.port) {
    throw new TypeError("Web retrieval approval only supports HTTPS on the default port.");
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") ||
      hostname.startsWith("[") || /^\d+(?:\.\d+){3}$/.test(hostname)) {
    throw new TypeError("Web retrieval approval does not support local or IP-literal hosts.");
  }
  url.hostname = hostname;

  return `https-origin:${url.origin}`;
}

type ApprovalCallbackOptions = {
  toolCall: ToolCallLike;
  messages: ModelMessage[];
};

/**
 * Safe tools are explicitly allowlisted. Every other server tool defaults to
 * approval and must pass the one-time execution guard below.
 */
export function createChatToolApproval(
  sql: ChatApprovalSql,
  identity: ChatApprovalIdentity,
): (options: ApprovalCallbackOptions) => Promise<
  "not-applicable" | "approved" | "denied" | "user-approval" |
  { type: "user-approval" | "denied"; reason: string }
> {
  return async ({ toolCall, messages }) => {
    const binding: ApprovalBinding = {
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName,
      scope: chatToolResourceScope(toolCall.toolName, toolCall.input),
      input: toolCall.input,
    };

    if (SAFE_WITHOUT_APPROVAL.has(toolCall.toolName)) return "not-applicable";

    if (await hasMatchingApprovedResponse(messages, binding)) {
      return await markApprovalApproved(sql, identity, binding)
        ? "approved"
        : { type: "denied", reason: "Approval is expired, revoked, or already used." };
    }

    return await recordPendingApproval(sql, identity, binding)
      ? { type: "user-approval", reason: "This tool action requires your explicit approval." }
      : { type: "denied", reason: "A secure approval request could not be created." };
  };
}

/** Wrap every non-allowlisted executable tool with an atomic one-time consume. */
export function guardChatTools<T extends ToolSet>(
  tools: T,
  sql: ChatApprovalSql,
  identity: ChatApprovalIdentity,
): T {
  const guarded: Record<string, unknown> = Object.create(null);

  for (const [name, definition] of Object.entries(tools)) {
    const candidate = definition as {
      execute?: (input: unknown, options: { toolCallId: string }) => unknown;
    };
    if (SAFE_WITHOUT_APPROVAL.has(name) || typeof candidate.execute !== "function") {
      guarded[name] = definition;
      continue;
    }

    const execute = candidate.execute;
    guarded[name] = {
      ...candidate,
      execute: async (input: unknown, options: { toolCallId: string }) => {
        const binding: ApprovalBinding = {
          toolCallId: options.toolCallId,
          toolName: name,
          scope: chatToolResourceScope(name, input),
          input,
        };
        if (!await consumeApprovedApproval(sql, identity, binding)) {
          throw new Error("Tool approval is missing, expired, revoked, or already used.");
        }
        return execute(input, options);
      },
    };
  }

  return guarded as T;
}
