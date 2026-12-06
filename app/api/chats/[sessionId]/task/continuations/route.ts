import { z } from "zod";
import { readBoundedJson } from "@/lib/bounded-json";
import { ownedChat } from "@/lib/security/owned-chat";
import { continuationMutation, pendingContinuation, reviewedContinuations } from "@/lib/continuation-store";
import { parseContinuationSnapshot } from "@/lib/continuation-snapshot";
import { getRequestD1Database } from "@/lib/cloudflare/auth";
import {
  d1BeginContinuation, d1HoldContinuation, d1PendingContinuation,
  d1ReserveContinuation, d1ResolveContinuation, d1ReviewedContinuations,
} from "@/lib/cloudflare/continuation-store";
import type { D1PermissionOwner } from "@/lib/cloudflare/permission-store";
import { apiRoute } from "@/lib/http/api-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const reply = (body: object, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
type Context = { params: Promise<{ sessionId: string }> };
type Owner = { kind: "supabase" | "vercel"; id: string; sessionId: string; authUserId?: string };
async function owner(req: Request, ctx: Context): Promise<Owner | null> {
  const { sessionId } = await ctx.params;
  const o = await ownedChat(req, sessionId);
  return o ? { kind: o.kind, id: o.userId, sessionId, ...(o.kind === "vercel" && o.authUserId && !o.legacy ? { authUserId: o.authUserId } : {}) } : null;
}
function d1Owner(o: Owner): D1PermissionOwner | null {
  return o.kind === "vercel" && o.authUserId ? { id: o.authUserId, sessionId: o.sessionId } : null;
}
async function handleGet(req: Request, ctx: Context) {
  const o = await owner(req, ctx);
  if (!o) return reply({ error: "Conversation not available.", continuationNotStarted: true }, 404);
  try {
    const d1 = d1Owner(o);
    const [attempt, history] = d1
      ? await Promise.all([
          d1PendingContinuation(getRequestD1Database() as never, d1, req.signal),
          d1ReviewedContinuations(getRequestD1Database() as never, d1, req.signal),
        ])
      : await Promise.all([pendingContinuation(o, req.signal), reviewedContinuations(o, req.signal)]);
    const snapshot = parseContinuationSnapshot({ attempt, history });
    if (!snapshot) throw new Error("Invalid continuation snapshot.");
    return reply(snapshot);
  } catch { return reply({ error: "Continuation storage unavailable." }, 503); }
}
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("reserve"), attemptId: z.uuid(), revision: z.uuid() }).strict(),
  z.object({ action: z.literal("begin"), attemptId: z.uuid() }).strict(),
  z.object({ action: z.literal("hold"), attemptId: z.uuid(), expectedRevision: z.uuid(), note: z.string().trim().min(10).max(1000) }).strict(),
  z.object({ action: z.literal("resolve"), attemptId: z.uuid(), expectedRevision: z.uuid(), reviewed: z.literal(true), note: z.string().trim().min(10).max(1000) }).strict(),
]);
async function handlePost(req: Request, ctx: Context) {
  if (req.headers.get("origin") !== new URL(req.url).origin) return reply({ error: "Same-origin request required.", continuationNotStarted: true }, 403);
  if (!req.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return reply({ error: "Expected JSON.", continuationNotStarted: true }, 415);
  const o = await owner(req, ctx);
  if (!o) return reply({ error: "Conversation not available.", continuationNotStarted: true }, 404);
  const body = await readBoundedJson(req);
  if (!body.ok) return reply({ error: body.error, continuationNotStarted: true }, body.status);
  const p = input.safeParse(body.value);
  if (!p.success) return reply({ error: "Invalid continuation request.", continuationNotStarted: true }, 400);
  try {
    const d1 = d1Owner(o);
    let ok: boolean;
    if (d1) {
      const db = getRequestD1Database() as never;
      switch (p.data.action) {
        case "reserve": ok = await d1ReserveContinuation(db, d1, p.data.revision, p.data.attemptId); break;
        case "begin": ok = await d1BeginContinuation(db, d1, p.data.attemptId); break;
        case "hold": ok = await d1HoldContinuation(db, d1, p.data.attemptId, p.data.expectedRevision, p.data.note); break;
        case "resolve": ok = await d1ResolveContinuation(db, d1, p.data.attemptId, p.data.expectedRevision, p.data.note); break;
      }
    } else {
      ok = await continuationMutation(
        o, p.data.action, p.data.attemptId,
        p.data.action === "reserve" ? p.data.revision : p.data.action === "hold" || p.data.action === "resolve" ? p.data.expectedRevision : undefined,
        p.data.action === "hold" || p.data.action === "resolve" ? p.data.note : undefined,
        req.signal,
      );
    }
    return ok ? reply({ ok: true }) : reply({ error: "Continuation changed; refresh and review.", continuationNotStarted: true }, 409);
  } catch { return reply({ error: "Continuation state unconfirmed. Refresh and review before trying again." }, 503); }
}

export const GET = apiRoute("chats:task:continuations", handleGet);
export const POST = apiRoute("chats:task:continuations", handlePost);
