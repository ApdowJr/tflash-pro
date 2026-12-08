import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@/lib/identity") return { url: "data:text/javascript,export async function currentPrincipal(){return globalThis.__cfPrincipal;}", shortCircuit: true };
    if (specifier === "@/lib/cloudflare/auth") return { url: "data:text/javascript,export function getRequestD1Database(){return globalThis.__cfD1;}", shortCircuit: true };
    if (specifier === "@/lib/security/rate-limits") return { url: "data:text/javascript,export function guardRateLimit(){return null;}", shortCircuit: true };
    if (specifier === "@/lib/http/api-route") return { url: "data:text/javascript,export function apiRoute(_name,handler){return handler;}", shortCircuit: true };
    if (specifier.startsWith("@/")) return { url: new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { GET, POST } = await import("../app/api/cloudflare/chats/route.ts");
const rows = new Map();

const db = {
  prepare(sql) {
    let values = [];
    return {
      bind(...args) { values = args; return this; },
      async run() {
        if (sql.includes("INSERT INTO tflash_cf_chats")) {
          const [session_id, owner_id, owner_kind, title, created_at, updated_at] = values;
          if (rows.has(session_id)) return { success: true, meta: { changes: 0 } };
          rows.set(session_id, { session_id, owner_id, owner_kind, title, created_at, updated_at, deleted_at: null });
          return { success: true, meta: { changes: 1 } };
        }
        throw new Error("Unexpected D1 write");
      },
      async all() {
        if (sql.includes("FROM tflash_cf_chats") && sql.includes("WHERE owner_kind=? AND owner_id=?")) {
          const [ownerKind, ownerId, limit] = values;
          return {
            success: true,
            results: [...rows.values()]
              .filter((row) => row.owner_id === ownerId && row.owner_kind === ownerKind && row.deleted_at === null)
              .sort((a, b) => b.updated_at - a.updated_at || b.session_id.localeCompare(a.session_id))
              .slice(0, limit)
              .map(({ session_id, title, created_at, updated_at }) => ({ session_id, title, created_at, updated_at })),
          };
        }
        throw new Error("Unexpected D1 query");
      },
    };
  },
};

globalThis.__cfD1 = db;
globalThis.__cfPrincipal = null;

function request(method, headers = {}, body = "{}") {
  const hasBody = method !== "GET" && method !== "HEAD" && body !== null;
  return new Request("https://app.test/api/cloudflare/chats", {
    method,
    headers: { ...(body !== null ? { "content-type": "application/json" } : {}), ...headers },
    ...(hasBody ? { body } : {}),
  });
}

afterEach(() => {
  globalThis.__cfPrincipal = null;
  rows.clear();
});

test("Cloudflare chat API rejects unauthenticated and malformed requests", async () => {
  assert.equal((await GET(request("GET"))).status, 401);
  assert.equal((await POST(request("POST"))).status, 401);
  globalThis.__cfPrincipal = { id: "user-1", kind: "supabase" };
  assert.equal((await POST(request("POST", {}, null))).status, 415);
});

test("Supabase sessions can be created without a Better Auth user row", async () => {
  globalThis.__cfPrincipal = { id: "supabase-user-a", kind: "supabase" };
  const created = await POST(request("POST", {
    "x-tflash-expected-user-id": "supabase-user-a",
    "x-tflash-expected-account-kind": "supabase",
  }));
  assert.equal(created.status, 201);
  const { sessionId } = await created.json();
  assert.match(sessionId, /^[a-zA-Z0-9_-]{1,200}$/);
  assert.equal(rows.get(sessionId).owner_id, "supabase-user-a");
  assert.equal(rows.get(sessionId).owner_kind, "supabase");

  const own = await GET(request("GET", {
    "x-tflash-expected-user-id": "supabase-user-a",
    "x-tflash-expected-account-kind": "supabase",
  }));
  assert.equal((await own.json()).chats.length, 1);

  globalThis.__cfPrincipal = { id: "supabase-user-b", kind: "supabase" };
  assert.equal((await (await GET(request("GET"))).json()).chats.length, 0);
});

test("Vercel sessions use the authenticated Better Auth user and remain kind-scoped", async () => {
  globalThis.__cfPrincipal = { id: "vercel:alice", authUserId: "shared-id", kind: "vercel" };
  const response = await POST(request("POST", {
    "x-tflash-expected-user-id": "vercel:alice",
    "x-tflash-expected-account-kind": "vercel",
  }));
  assert.equal(response.status, 201);
  const { sessionId } = await response.json();
  assert.equal(rows.get(sessionId).owner_id, "shared-id");
  assert.equal(rows.get(sessionId).owner_kind, "vercel");

  globalThis.__cfPrincipal = { id: "supabase:alice", authUserId: undefined, kind: "supabase" };
  assert.equal((await (await GET(request("GET"))).json()).chats.length, 0);
});

test("identity mismatch is rejected before a D1 session is created", async () => {
  globalThis.__cfPrincipal = { id: "user-a", kind: "supabase" };
  const response = await POST(request("POST", { "x-tflash-expected-user-id": "user-b" }));
  assert.equal(response.status, 409);
  assert.equal(rows.size, 0);
});
