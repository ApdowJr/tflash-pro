import { apiRoute } from "@/lib/http/api-route";
import { getRequestD1Database } from "@/lib/cloudflare/auth";
import { d1CreateCloudflareChat, d1ListCloudflareChats } from "@/lib/cloudflare/chat-store";
import { currentPrincipal } from "@/lib/identity";
import { guardRateLimit } from "@/lib/security/rate-limits";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const noStore = { "cache-control": "no-store" };

function expectedIdentityMatches(request: Request, principal: { id: string; kind: string }): boolean {
  const expectedId = request.headers.get("x-tflash-expected-user-id");
  const expectedKind = request.headers.get("x-tflash-expected-account-kind");
  return (expectedId === null || expectedId === principal.id) &&
    (expectedKind === null || expectedKind === principal.kind);
}

/** D1 owner keys are authenticated account IDs, never browser-provided values. */
function d1OwnerId(principal: { id: string; kind: string; authUserId?: string }): string | null {
  if (principal.kind === "vercel") {
    return typeof principal.authUserId === "string" && principal.authUserId.length > 0
      ? principal.authUserId
      : null;
  }
  return principal.kind === "supabase" ? principal.id : null;
}

async function handleGet(request: Request): Promise<Response> {
  const principal = await currentPrincipal();
  if (!principal) return Response.json({ error: "Sign in to continue." }, { status: 401, headers: noStore });
  if (!expectedIdentityMatches(request, principal)) {
    return Response.json({ error: "Account changed. Reload to continue." }, { status: 409, headers: noStore });
  }

  const ownerId = d1OwnerId(principal);
  if (!ownerId) return Response.json({ error: "Conversation storage is unavailable for this account." }, { status: 503, headers: noStore });

  try {
    const chats = await d1ListCloudflareChats(getRequestD1Database() as never, ownerId, principal.kind as "supabase" | "vercel", 100);
    return Response.json({ chats, storage: "account", runtime: "cloudflare" }, { headers: noStore });
  } catch {
    return Response.json({ error: "Could not load conversations." }, { status: 503, headers: noStore });
  }
}

async function handlePost(request: Request): Promise<Response> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return Response.json({ error: "Expected JSON." }, { status: 415, headers: noStore });
  }

  const principal = await currentPrincipal();
  if (!principal) return Response.json({ error: "Sign in to continue." }, { status: 401, headers: noStore });
  if (!expectedIdentityMatches(request, principal)) {
    return Response.json({ error: "Account changed. Reload to continue." }, { status: 409, headers: noStore });
  }

  const ownerId = d1OwnerId(principal);
  if (!ownerId) return Response.json({ error: "Conversation storage is unavailable for this account." }, { status: 503, headers: noStore });

  const limited = guardRateLimit("chatCreate", request, principal.id);
  if (limited) return limited;

  try {
    // The random session ID is generated server-side and stored before it is
    // returned. The Worker independently verifies the authenticated owner
    // against this D1 row on every HTTP and WebSocket connection.
    const sessionId = crypto.randomUUID();
    const created = await d1CreateCloudflareChat(getRequestD1Database() as never, { id: ownerId, kind: principal.kind as "supabase" | "vercel", sessionId }, null);
    if (!created) return Response.json({ error: "Could not start a conversation." }, { status: 503, headers: noStore });
    return Response.json({ sessionId }, { status: 201, headers: noStore });
  } catch {
    return Response.json({ error: "Conversation service is unavailable." }, { status: 503, headers: noStore });
  }
}

export const GET = apiRoute("cloudflare-chats", handleGet);
export const POST = apiRoute("cloudflare-chats", handlePost);
