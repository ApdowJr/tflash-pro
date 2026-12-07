import { routeAgentRequest } from "agents/routing";
import { createAuth, type AuthD1Binding } from "@/lib/auth";
import { vercelPrincipal } from "@/lib/auth-vercel";
import { requestSupabase } from "@/lib/supabase/request";
import { d1GetChat } from "@/lib/cloudflare/chat-store";
import { verifyChatOwnership } from "@/lib/security/chat-ownership";
import { OWNER_PROOF_HEADER } from "@/lib/security/chat-ownership-wire";

type ChatAgentWorkerEnv = {
  readonly DB: AuthD1Binding;
  readonly ChatAgent: DurableObjectNamespace;
};

type AgentRoute = { readonly className: string; readonly name: string };

function reject(status: 401 | 403 | 404): Response {
  return Response.json(
    { error: status === 401 ? "Sign in to continue." : "Conversation not available." },
    { status, headers: { "cache-control": "no-store" } },
  );
}

/**
 * Authenticate before either HTTP requests or WebSocket upgrades reach the
 * Durable Object. The URL's instance name is the chat session ID, not a user ID.
 */
async function authorize(
  request: Request,
  route: AgentRoute,
  env: ChatAgentWorkerEnv,
): Promise<Request | Response> {
  if (route.className !== "ChatAgent" ||
      !/^[a-zA-Z0-9_-]{1,200}$/.test(route.name)) {
    return reject(404);
  }

  const origin = request.headers.get("origin");
  if (!origin || origin !== new URL(request.url).origin) return reject(403);

  const url = new URL(request.url);
  const proof = request.headers.get(OWNER_PROOF_HEADER) ??
    url.searchParams.get("ownerProof");

  let ownerId: string;
  let accountKind: "supabase" | "vercel";

  const auth = createAuth(env.DB);
  const vercel = await vercelPrincipal(request.headers, auth);

  if (vercel) {
    if (!vercel.authUserId || !verifyChatOwnership(vercel.id, route.name, proof)) {
      return reject(404);
    }
    try {
      const chat = await d1GetChat(env.DB as never, {
        id: vercel.authUserId,
        sessionId: route.name,
      });
      if (!chat) return reject(404);
    } catch {
      return Response.json(
        { error: "Conversation service is unavailable." },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
    ownerId = vercel.id;
    accountKind = "vercel";
  } else {
    const supabase = requestSupabase(request);
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user) return reject(401);

    const { data: chat, error: lookupError } = await supabase
      .from("tflash_chats")
      .select("owner_proof")
      .eq("session_id", route.name)
      .eq("user_id", data.user.id)
      .maybeSingle();

    if (lookupError || !chat ||
        !verifyChatOwnership(data.user.id, route.name, chat.owner_proof)) {
      return reject(404);
    }
    ownerId = data.user.id;
    accountKind = "supabase";
  }

  // Never trust identity headers supplied by the browser. Only this Worker
  // can inject these values because the Durable Object is not publicly bound.
  const headers = new Headers(request.headers);
  headers.set("x-tflash-owner-id", ownerId);
  headers.set("x-tflash-account-kind", accountKind);
  return new Request(request, { headers });
}

export async function routeChatAgent(
  request: Request,
  env: ChatAgentWorkerEnv,
): Promise<Response | null> {
  if (!new URL(request.url).pathname.startsWith("/agents/")) return null;

  return routeAgentRequest(request, env, {
    onBeforeConnect: (incoming, route) => authorize(incoming, route, env),
    onBeforeRequest: (incoming, route) => authorize(incoming, route, env),
  });
}
