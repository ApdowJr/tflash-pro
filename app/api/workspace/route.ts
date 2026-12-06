import { readBoundedJson } from "@/lib/bounded-json";
import { getRequestD1Database } from "@/lib/cloudflare/auth";
import { readOwnedWorkspace, writeOwnedWorkspaceIfUnchanged } from "@/lib/cloudflare/workspace-store";
import { readVercelWorkspace, vercelWorkspaceEnabled, writeVercelWorkspace } from "@/lib/vercel-workspace-store";
import { currentPrincipal } from "@/lib/identity";
import { serverSupabase } from "@/lib/supabase/server";
import { workspaceSchema } from "@/lib/workspace";
import { apiRoute } from "@/lib/http/api-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };
const MAX_BODY_BYTES = 200_000;
const EXPECTED_USER_HEADER = "x-tflash-expected-user-id";
const EXPECTED_KIND_HEADER = "x-tflash-expected-account-kind";
function accountMismatch(request: Request, principal: { id: string; kind: string }): boolean {
  const user = request.headers.get(EXPECTED_USER_HEADER);
  const kind = request.headers.get(EXPECTED_KIND_HEADER);
  return (user !== null && user !== principal.id) || (kind !== null && kind !== principal.kind);
}
const CONFLICT_MESSAGE = "Workspace changed elsewhere. Choose which copy to keep before syncing.";

function conflictResponse(): Response {
  return Response.json({ error: CONFLICT_MESSAGE }, { status: 409, headers: noStore });
}

function nextUpdatedAt(expectedUpdatedAt: string | null): string {
  const previous = expectedUpdatedAt === null ? 0 : Date.parse(expectedUpdatedAt);
  return new Date(Math.max(Date.now(), previous + 1)).toISOString();
}

async function handleGet(request: Request): Promise<Response> {
  const principal = await currentPrincipal();
  if (!principal) return Response.json({ error: "Sign in to continue." }, { status: 401, headers: noStore });
  if (accountMismatch(request, principal)) return conflictResponse();
  // New Better Auth identities use D1. Legacy Vercel workspace records are
  // read only as a migration fallback until the first successful D1 write.
  if (principal.kind === "vercel" && !principal.authUserId && !vercelWorkspaceEnabled()) return Response.json({ storage: "browser", workspace: null, updatedAt: null }, { headers: noStore });
  if (request.headers.get(EXPECTED_USER_HEADER) !== principal.id) return conflictResponse();
  let data: { workspace: unknown; updated_at: unknown } | null;
  try {
    if (principal.kind === "vercel" && principal.authUserId) {
      const saved = await readOwnedWorkspace(getRequestD1Database() as never, principal.authUserId);
      data = saved ? { workspace: saved.workspace, updated_at: new Date(saved.updatedAt).toISOString() }
        : (vercelWorkspaceEnabled() ? await readVercelWorkspace(principal.id) : null);
    } else if (principal.kind === "vercel") data = await readVercelWorkspace(principal.id);
    else {
      const supabase = await serverSupabase();
      const result = await supabase.from("tflash_workspaces").select("workspace, updated_at").eq("user_id", principal.id).maybeSingle();
      if (result.error) throw new Error("Workspace unavailable.");
      data = result.data;
    }
  } catch { return Response.json({ error: "Workspace cloud sync is unavailable." }, { status: 503, headers: noStore }); }
  if (!data) return Response.json({ storage: "cloud", workspace: null, updatedAt: null }, { headers: noStore });
  const parsed = workspaceSchema.safeParse(data.workspace);
  if (!parsed.success || (typeof data.updated_at !== "string" && typeof data.updated_at !== "number")) {
    return Response.json({ error: "Saved workspace is invalid; local data was not overwritten." }, { status: 503, headers: noStore });
  }
  const updatedAt = typeof data.updated_at === "number" ? new Date(data.updated_at).toISOString() : data.updated_at;
  if (!Number.isFinite(Date.parse(updatedAt))) return Response.json({ error: "Saved workspace is invalid; local data was not overwritten." }, { status: 503, headers: noStore });
  return Response.json({ storage: "cloud", workspace: parsed.data, updatedAt }, { headers: noStore });
}

async function handlePut(request: Request): Promise<Response> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return Response.json({ error: "Expected JSON." }, { status: 415, headers: noStore });
  }
  const principal = await currentPrincipal();
  if (!principal) return Response.json({ error: "Sign in to continue." }, { status: 401, headers: noStore });
  if (accountMismatch(request, principal)) return conflictResponse();
  if (principal.kind === "vercel" && !principal.authUserId && !vercelWorkspaceEnabled()) return Response.json({ storage: "browser" }, { headers: noStore });
  if (request.headers.get(EXPECTED_USER_HEADER) !== principal.id) return conflictResponse();
  const body = await readBoundedJson(request, MAX_BODY_BYTES);
  if (!body.ok) return Response.json({ error: body.error }, { status: body.status, headers: noStore });
  const input = body.value;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return Response.json({ error: "Workspace data is invalid." }, { status: 400, headers: noStore });
  }
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "workspace" && key !== "expectedUpdatedAt")) {
    return Response.json({ error: "Workspace data is invalid." }, { status: 400, headers: noStore });
  }
  const parsed = workspaceSchema.safeParse(record.workspace);
  const expectedUpdatedAt = record.expectedUpdatedAt;
  if (
    !parsed.success ||
    (expectedUpdatedAt !== null &&
      (typeof expectedUpdatedAt !== "string" ||
        expectedUpdatedAt.length > 64 ||
        !Number.isFinite(Date.parse(expectedUpdatedAt)) ||
        Date.parse(expectedUpdatedAt) >= 8_640_000_000_000_000))
  ) {
    return Response.json({ error: "Workspace data is invalid." }, { status: 400, headers: noStore });
  }

  const updatedAt = nextUpdatedAt(expectedUpdatedAt);
  if (principal.kind === "vercel" && principal.authUserId) {
    try {
      const db = getRequestD1Database();
      const current = await readOwnedWorkspace(db as never, principal.authUserId);
      let expectedRevision = expectedUpdatedAt === null ? null : Date.parse(expectedUpdatedAt);
      if (expectedUpdatedAt !== null && (!Number.isFinite(expectedRevision) || !Number.isSafeInteger(expectedRevision))) return Response.json({ error: "Workspace data is invalid." }, { status: 400, headers: noStore });
      if (!current && expectedRevision !== null) {
        // Preserve existing optional Vercel workspace data during the one-time
        // move. Only import if its exact revision still matches the client.
        if (!vercelWorkspaceEnabled()) return conflictResponse();
        const legacy = await readVercelWorkspace(principal.id);
        if (!legacy || legacy.updated_at !== expectedUpdatedAt) return conflictResponse();
        expectedRevision = null;
      } else if (current && expectedRevision !== current.updatedAt) {
        return conflictResponse();
      }
      const writtenAt = await writeOwnedWorkspaceIfUnchanged(db as never, principal.authUserId, parsed.data, expectedRevision);
      if (writtenAt === null) return conflictResponse();
      const savedAt = new Date(writtenAt).toISOString();
      return Response.json({ ok: true, storage: "cloud", updatedAt: savedAt }, { headers: noStore });
    } catch { return Response.json({ error: "Could not save workspace to the signed-in account." }, { status: 503, headers: noStore }); }
  }
  if (principal.kind === "vercel") {
    try {
      const written = await writeVercelWorkspace(principal.id, parsed.data, expectedUpdatedAt, updatedAt);
      return written ? Response.json({ ok: true, storage: "cloud", updatedAt }, { headers: noStore }) : conflictResponse();
    } catch { return Response.json({ error: "Could not save workspace to the signed-in account." }, { status: 503, headers: noStore }); }
  }
  const supabase = await serverSupabase();
  if (expectedUpdatedAt === null) {
    const { error } = await supabase.from("tflash_workspaces").insert({
      user_id: principal.id,
      workspace: parsed.data,
      updated_at: updatedAt,
    });
    if (error?.code === "23505") return conflictResponse();
    if (error) return Response.json({ error: "Could not save workspace to the signed-in account." }, { status: 503, headers: noStore });
  } else {
    const { data, error } = await supabase.from("tflash_workspaces")
      .update({ workspace: parsed.data, updated_at: updatedAt })
      .eq("user_id", principal.id)
      .eq("updated_at", expectedUpdatedAt)
      .select("updated_at")
      .maybeSingle();
    if (error) return Response.json({ error: "Could not save workspace to the signed-in account." }, { status: 503, headers: noStore });
    if (!data) return conflictResponse();
  }
  return Response.json({ ok: true, storage: "cloud", updatedAt }, { headers: noStore });
}

export const GET = apiRoute("workspace", handleGet);
export const PUT = apiRoute("workspace", handlePut);
