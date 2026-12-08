import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, _context, nextResolve) {
    if (specifier === "agents/routing") return {
      url: "data:text/javascript,export async function routeAgentRequest(request,env,options){globalThis.__cfRouteOptions=options;return new Response('routed');}",
      shortCircuit: true,
    };
    if (specifier === "@/lib/auth") return { url: "data:text/javascript,export function createAuth(){return {};}", shortCircuit: true };
    if (specifier === "@/lib/auth-vercel") return { url: "data:text/javascript,export async function vercelPrincipal(){return globalThis.__cfVercelPrincipal;}", shortCircuit: true };
    if (specifier === "@/lib/supabase/request") return { url: "data:text/javascript,export function requestSupabase(){return {auth:{getUser:async()=>({data:{user:globalThis.__cfSupabaseUser},error:null})}};}", shortCircuit: true };
    if (specifier === "@/lib/cloudflare/chat-store") return { url: "data:text/javascript,export async function d1GetCloudflareChat(_db,owner){globalThis.__cfLookupOwner=owner;return globalThis.__cfChatExists?{id:owner.sessionId}:null;}", shortCircuit: true };
    if (specifier.startsWith("@/")) return { url: new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, shortCircuit: true };
    return nextResolve(specifier);
  },
});

const { routeChatAgent } = await import("../cloudflare/agent-auth.ts");

function request(path = "/agents/ChatAgent/session-a", origin = "https://app.test") {
  return new Request(`https://app.test${path}`, { headers: origin ? { origin } : {} });
}
async function authorize(req) {
  const routed = await routeChatAgent(req, { DB: {}, ChatAgent: {} });
  assert.equal(routed.status, 200);
  const options = globalThis.__cfRouteOptions;
  return options.onBeforeConnect(req, { className: "ChatAgent", name: "session-a" });
}

afterEach(() => {
  globalThis.__cfVercelPrincipal = null;
  globalThis.__cfSupabaseUser = null;
  globalThis.__cfChatExists = true;
  globalThis.__cfLookupOwner = null;
  globalThis.__cfRouteOptions = null;
});

test("only agent routes are delegated to the Durable Object router", async () => {
  assert.equal(await routeChatAgent(request("/api/health"), {}), null);
});

test("Supabase sessions require an authenticated user and matching D1 ownership", async () => {
  globalThis.__cfSupabaseUser = { id: "supabase-user-a" };
  globalThis.__cfChatExists = true;
  const authorized = await authorize(request());
  assert.ok(authorized instanceof Request);
  assert.equal(globalThis.__cfLookupOwner.id, "supabase-user-a");
  assert.equal(globalThis.__cfLookupOwner.sessionId, "session-a");\n  assert.equal(globalThis.__cfLookupOwner.kind, "supabase");
  assert.equal(authorized.headers.get("x-tflash-owner-id"), "supabase-user-a");
  assert.equal(authorized.headers.get("x-tflash-d1-owner-id"), "supabase-user-a");
  assert.equal(authorized.headers.get("x-tflash-account-kind"), "supabase");

  globalThis.__cfChatExists = false;
  const missing = await authorize(request());
  assert.equal(missing.status, 404);
});

test("Vercel sessions use the verified Better Auth user for D1 ownership", async () => {
  globalThis.__cfVercelPrincipal = { id: "vercel:alice", authUserId: "better-auth-user-a" };
  const authorized = await authorize(request());
  assert.ok(authorized instanceof Request);
  assert.equal(globalThis.__cfLookupOwner.id, "better-auth-user-a");\n  assert.equal(globalThis.__cfLookupOwner.kind, "vercel");
  assert.equal(authorized.headers.get("x-tflash-owner-id"), "vercel:alice");
  assert.equal(authorized.headers.get("x-tflash-d1-owner-id"), "better-auth-user-a");
  assert.equal(authorized.headers.get("x-tflash-account-kind"), "vercel");
});

test("cross-origin requests are rejected before identity headers are injected", async () => {
  globalThis.__cfSupabaseUser = { id: "supabase-user-a" };
  const response = await authorize(request("/agents/ChatAgent/session-a", "https://attacker.test"));
  assert.equal(response.status, 403);
  assert.equal(globalThis.__cfLookupOwner, null);
});
