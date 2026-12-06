/** Owner-scoped D1 persistence for the user's workspace configuration. */
export interface WorkspaceD1Statement {
  bind(...values: unknown[]): WorkspaceD1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<{ success?: boolean; meta?: { changes?: number } }>;
}
export interface WorkspaceD1Database {
  prepare(query: string): WorkspaceD1Statement;
}
export type WorkspaceRecord = {
  owner_id: string;
  workspace_json: string;
  updated_at: number;
};

const MAX_WORKSPACE_BYTES = 250_000;

function assertOwner(ownerId: string): void {
  if (typeof ownerId !== "string" || ownerId.length < 1 || ownerId.length > 200) {
    throw new TypeError("Invalid workspace owner.");
  }
}

function serializeWorkspace(value: unknown): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Workspace must be a JSON object.");
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new TypeError("Workspace is not valid JSON.");
  }
  if (typeof serialized !== "string" || serialized.length > MAX_WORKSPACE_BYTES) {
    throw new TypeError("Workspace is too large.");
  }
  return serialized;
}

export async function readOwnedWorkspace(
  db: WorkspaceD1Database,
  ownerId: string,
): Promise<{ workspace: Record<string, unknown>; updatedAt: number } | null> {
  assertOwner(ownerId);
  const row = await db.prepare(
    `SELECT owner_id, workspace_json, updated_at
       FROM tflash_workspaces
      WHERE owner_id = ?
      LIMIT 1`,
  ).bind(ownerId).first<WorkspaceRecord>();
  if (!row) return null;
  let workspace: unknown;
  try {
    workspace = JSON.parse(row.workspace_json);
  } catch {
    throw new Error("Workspace storage is invalid.");
  }
  if (!workspace || typeof workspace !== "object" || Array.isArray(workspace)) {
    throw new Error("Workspace storage is invalid.");
  }
  return { workspace: workspace as Record<string, unknown>, updatedAt: row.updated_at };
}

export async function writeOwnedWorkspace(
  db: WorkspaceD1Database,
  ownerId: string,
  workspace: unknown,
): Promise<number> {
  assertOwner(ownerId);
  const serialized = serializeWorkspace(workspace);
  const updatedAt = Date.now();
  const result = await db.prepare(
    `INSERT INTO tflash_workspaces (owner_id, workspace_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(owner_id) DO UPDATE SET
       workspace_json = excluded.workspace_json,
       updated_at = excluded.updated_at`,
  ).bind(ownerId, serialized, updatedAt).run();
  if (result.success === false) throw new Error("Workspace storage unavailable.");
  return updatedAt;
}

/**
 * Compare-and-set workspace write. A null expected revision creates only;
 * a numeric revision updates only the exact row version supplied by the client.
 */
export async function writeOwnedWorkspaceIfUnchanged(
  db: WorkspaceD1Database,
  ownerId: string,
  workspace: unknown,
  expectedUpdatedAt: number | null,
): Promise<number | null> {
  assertOwner(ownerId);
  if (expectedUpdatedAt !== null && (!Number.isSafeInteger(expectedUpdatedAt) || expectedUpdatedAt < 0)) {
    throw new TypeError("Invalid workspace revision.");
  }
  const serialized = serializeWorkspace(workspace);
  const updatedAt = Math.max(Date.now(), (expectedUpdatedAt ?? 0) + 1);
  const statement = expectedUpdatedAt === null
    ? db.prepare(`INSERT INTO tflash_workspaces (owner_id, workspace_json, updated_at)
        VALUES (?, ?, ?) ON CONFLICT(owner_id) DO NOTHING`).bind(ownerId, serialized, updatedAt)
    : db.prepare(`UPDATE tflash_workspaces SET workspace_json=?,updated_at=?
        WHERE owner_id=? AND updated_at=?`).bind(serialized, updatedAt, ownerId, expectedUpdatedAt);
  const result = await statement.run();
  if (result.success === false) throw new Error("Workspace storage unavailable.");
  return (result.meta?.changes ?? 0) === 1 ? updatedAt : null;
}
