import { z } from "zod";
import { readBoundedJson } from "@/lib/bounded-json";
import { ownedChat } from "@/lib/security/owned-chat";
import { taskDefinitionSchema } from "@/lib/tracked-task";
import { getTask, setTask, settleTask } from "@/lib/tracked-task-store";
import { getRequestD1Database } from "@/lib/cloudflare/auth";
import { d1GetTask, d1SetTask, d1SettleTask } from "@/lib/cloudflare/task-store";
import type { D1PermissionOwner } from "@/lib/cloudflare/permission-store";
import { apiRoute } from "@/lib/http/api-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "cache-control": "no-store" };
type Context = { params: Promise<{ sessionId: string }> };
type Owner = { kind: "supabase" | "vercel"; id: string; sessionId: string; authUserId?: string };
const reply = (body: object, status = 200) => Response.json(body, { status, headers });
async function ownerFor(req: Request, ctx: Context): Promise<Owner | null> {
  const { sessionId } = await ctx.params;
  const o = await ownedChat(req, sessionId);
  return o ? { kind: o.kind, id: o.userId, sessionId, ...(o.kind === "vercel" && o.authUserId && !o.legacy ? { authUserId: o.authUserId } : {}) } : null;
}
function d1Owner(o: Owner): D1PermissionOwner | null {
  return o.kind === "vercel" && o.authUserId ? { id: o.authUserId, sessionId: o.sessionId } : null;
}
async function handleGet(req: Request, ctx: Context) {
  const o = await ownerFor(req, ctx);
  if (!o) return reply({ error: "Conversation not available.", changeNotStarted: true }, 404);
  try {
    const d1 = d1Owner(o);
    return reply({ task: d1 ? await d1GetTask(getRequestD1Database() as never, d1) : await getTask(o) });
  } catch { return reply({ error: "Task storage unavailable." }, 503); }
}
async function handlePut(req: Request, ctx: Context) {
  if (req.headers.get("origin") !== new URL(req.url).origin) return reply({ error: "Same-origin request required.", changeNotStarted: true }, 403);
  if (!req.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return reply({ error: "Expected JSON.", changeNotStarted: true }, 415);
  const o = await ownerFor(req, ctx);
  if (!o) return reply({ error: "Conversation not available.", changeNotStarted: true }, 404);
  const body = await readBoundedJson(req);
  if (!body.ok) return reply({ error: body.error, changeNotStarted: true }, body.status);
  const p = z.object({ task: taskDefinitionSchema, expectedRevision: z.uuid().nullable() }).strict().safeParse(body.value);
  if (!p.success) return reply({ error: "Invalid task.", changeNotStarted: true }, 400);
  try {
    const d1 = d1Owner(o);
    const saved = d1
      ? await d1SetTask(getRequestD1Database() as never, d1, p.data.task, p.data.expectedRevision)
      : await setTask(o, p.data.task, p.data.expectedRevision);
    if (!saved) return reply({ error: "Task changed elsewhere; refresh before replacing it.", changeNotStarted: true }, 409);
    const task = d1 ? await d1GetTask(getRequestD1Database() as never, d1) : await getTask(o);
    return reply({ task });
  } catch { return reply({ error: "Task storage unavailable." }, 503); }
}
async function handleDelete(req: Request, ctx: Context) {
  if (req.headers.get("origin") !== new URL(req.url).origin) return reply({ error: "Same-origin request required.", changeNotStarted: true }, 403);
  const o = await ownerFor(req, ctx);
  if (!o) return reply({ error: "Conversation not available.", changeNotStarted: true }, 404);
  const body = await readBoundedJson(req);
  if (!body.ok) return reply({ error: body.error, changeNotStarted: true }, body.status);
  const parsed = z.object({ expectedRevision: z.uuid() }).strict().safeParse(body.value);
  if (!parsed.success) return reply({ error: "Invalid task revision.", changeNotStarted: true }, 400);
  try {
    const d1 = d1Owner(o);
    const saved = d1
      ? await d1SettleTask(getRequestD1Database() as never, d1, parsed.data.expectedRevision, "cancelled", "Cancelled by the user.")
      : await settleTask(o, parsed.data.expectedRevision, "cancelled", "Cancelled by the user.");
    if (!saved) return reply({ error: "Task changed; refresh.", changeNotStarted: true }, 409);
    const task = d1 ? await d1GetTask(getRequestD1Database() as never, d1) : await getTask(o);
    return reply({ task });
  } catch { return reply({ error: "Task storage unavailable." }, 503); }
}

export const GET = apiRoute("chats:task", handleGet);
export const PUT = apiRoute("chats:task", handlePut);
export const DELETE = apiRoute("chats:task", handleDelete);
