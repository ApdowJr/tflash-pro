import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Exercise the actual Next route handlers with a small RLS-like index and a
// fake Eve transport. These tests never contact Supabase or an AI provider.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
    if (specifier === "@/lib/identity") return { url: "data:text/javascript,export async function currentPrincipal() { return globalThis.__tflashMockPrincipal(); }", shortCircuit: true };
    if (specifier === "@/lib/cloudflare/auth") return { url: "data:text/javascript,export function getRequestD1Database() { return globalThis.__tflashMockD1(); }", shortCircuit: true };
    if (specifier === "@/lib/supabase/server") {
      return { url: "data:text/javascript,export async function serverSupabase() { return globalThis.__tflashMockSupabase(); }", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      return { url: new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, shortCircuit: true };
    }
    if (context.parentURL?.includes("/lib/providers/") && /^\.\//.test(specifier) && !/\.[cm]?[jt]s$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});
const { GET, POST } = await import("../app/api/chats/route.ts");
const chatRoute = await import("../app/api/chats/[sessionId]/route.ts");
const { CREATE_PROOF_HEADER, OWNER_PROOF_HEADER, signChatOwnership, verifyChatCreation } = await import("../lib/security/chat-ownership.ts");

process.env.NODE_ENV = "production";
process.env.TFLASH_SESSION_SECRET = "test-session-secret-only-0123456789abcdef";
process.env.TFLASH_INTERNAL_ORIGIN = "https://eve.example.test";
process.env.VERCEL_AUTOMATION_BYPASS_SECRET = "server-only-test-bypass";

let currentUser = null;
let currentKind = "supabase";
let currentAuthUserId = null;
let selectError = null;
let insertError = null;
const originalGlobalFetch = globalThis.fetch;
globalThis.__tflashMockPrincipal = () => currentUser ? { id: currentUser, kind: currentKind, ...(currentAuthUserId ? { authUserId: currentAuthUserId } : {}), name: "Test", email: "test@example.test" } : null;
const rows = new Map();
const d1Rows = new Map();
let failD1 = false;
const d1 = {
  prepare(sql) {
    let values = [];
    return {
      bind(...args) { values = args; return this; },
      async all() {
        if (failD1) throw new Error("D1 unavailable");
        if (sql.includes("FROM tflash_chats") && sql.includes("WHERE owner_id=?")) {
          const [ownerId, limit] = values;
          return { success: true, results: [...d1Rows.values()].filter(row => row.owner_id === ownerId && row.deleted_at === null).sort((a,b)=>b.updated_at-a.updated_at).slice(0,limit).map(row=>({session_id:row.session_id,title:row.title,created_at:row.created_at,updated_at:row.updated_at})) };
        }
        throw new Error("Unexpected D1 all query");
      },
      async first() {
        if (failD1) throw new Error("D1 unavailable");
        const [sessionId, ownerId] = values;
        const row = d1Rows.get(sessionId);
        if (!row || row.owner_id !== ownerId || row.deleted_at !== null) return null;
        return { session_id: row.session_id, title: row.title, created_at: row.created_at, updated_at: row.updated_at };
      },
      async run() {
        if (failD1) throw new Error("D1 unavailable");
        if (sql.includes("INSERT INTO tflash_chats")) {
          const [session_id, owner_id, title, created_at, updated_at] = values;
          if (d1Rows.has(session_id)) return { success:true, meta:{changes:0} };
          d1Rows.set(session_id,{session_id,owner_id,title,created_at,updated_at,deleted_at:null});
          return { success:true, meta:{changes:1} };
        }
        if (sql.includes("SET title=")) {
          const [title,updated_at,session_id,owner_id]=values;const row=d1Rows.get(session_id);
          if(!row||row.owner_id!==owner_id||row.deleted_at!==null)return {success:true,meta:{changes:0}};
          Object.assign(row,{title,updated_at});return {success:true,meta:{changes:1}};
        }
        if (sql.includes("SET deleted_at=")) {
          const [deleted_at,updated_at,session_id,owner_id]=values;const row=d1Rows.get(session_id);
          if(!row||row.owner_id!==owner_id||row.deleted_at!==null)return {success:true,meta:{changes:0}};
          Object.assign(row,{deleted_at,updated_at});return {success:true,meta:{changes:1}};
        }
        throw new Error("Unexpected D1 run query");
      },
    };
  },
};
globalThis.__tflashMockD1 = () => d1;

class Query {
  constructor(user) { this.user = user; this.filters = []; this.action = "select"; }
  select() { return this; }
  eq(key, value) { this.filters.push((row) => row[key] === value); return this; }
  not(key, operator, value) { assert.equal(operator, "is"); this.filters.push((row) => row[key] !== value); return this; }
  is(key, value) { this.filters.push((row) => row[key] === value); return this; }
  order() { return this; }
  limit() { return this; }
  update(patch) { this.action = "update"; this.patch = patch; return this; }
  delete() { this.action = "delete"; return this; }
  async insert(row) {
    if (insertError) return { data: null, error: insertError };
    if (row.user_id !== this.user || rows.has(row.session_id)) return { error: { message: "RLS or duplicate" } };
    rows.set(row.session_id, { ...row, updated_at: new Date().toISOString() });
    return { error: null };
  }
  async execute(single = false) {
    if (this.action === "select" && selectError) return { data: null, error: selectError };
    const matches = [...rows.values()].filter((row) => row.user_id === this.user && this.filters.every((filter) => filter(row)));
    if (this.action === "update") matches.forEach((row) => Object.assign(row, this.patch));
    if (this.action === "delete") matches.forEach((row) => rows.delete(row.session_id));
    return { data: single ? matches[0] ?? null : matches, error: null };
  }
  maybeSingle() { return this.execute(true); }
  then(resolve, reject) { return this.execute().then(resolve, reject); }
}

globalThis.__tflashMockSupabase = async () => {
  if (globalThis.__realSupabase) return globalThis.__realSupabase;
  const user = currentUser;
  return { auth: { getUser: async () => ({ data: { user: user ? { id: user } : null }, error: null }) }, from: () => new Query(user) };
};

function jsonRequest(url, method, headers = {}, body = {}) {
  return new Request(url, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}
const detail = (id) => ({ params: Promise.resolve({ sessionId: id }) });

afterEach(() => {
  currentUser = null; currentKind = "supabase"; currentAuthUserId = null; selectError = null; insertError = null;
  rows.clear(); d1Rows.clear(); failD1 = false; delete globalThis.__realSupabase; globalThis.fetch = originalGlobalFetch;
});

test("chat routes reject unauthenticated callers and non-JSON mutations", async () => {
  currentUser = null;
  assert.equal((await GET(new Request("https://app.test/api/chats"))).status, 401);
  assert.equal((await POST(jsonRequest("https://app.test/api/chats", "POST"))).status, 401);
  assert.equal((await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/x", "PATCH", {}, { title: "x" }), detail("x"))).status, 404);
  assert.equal((await POST(new Request("https://app.test/api/chats", { method: "POST" }))).status, 415);
});

test("creation, history, isolation, forgery checks, and best-effort deletion", async () => {
  rows.clear();
  currentUser = "user-a";
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    const headers = new Headers(options.headers);
    assert.equal(headers.get("cookie"), "test-session-cookie");
    assert.equal(headers.get("x-vercel-protection-bypass"), "server-only-test-bypass");
    assert.equal(options.redirect, "error");
    if (String(url).endsWith("/eve/v1/session")) {
      assert.ok(verifyChatCreation("user-a", headers.get(CREATE_PROOF_HEADER)));
      assert.equal(headers.get("x-tflash-provider"), "openrouter");
      assert.equal(headers.has("x-untrusted-header"), false);
      return Response.json({ sessionId: "session-a" });
    }
    assert.equal(String(url), "https://eve.example.test/eve/v1/session/session-a/end");
    // Revocation must continue even if Eve cannot end an active workflow.
    throw new Error("simulated Eve outage");
  };
  try {
    const created = await POST(jsonRequest("https://app.test/api/chats", "POST", {
      cookie: "test-session-cookie", "x-tflash-provider": "openrouter", "x-untrusted-header": "do-not-forward",
      "x-vercel-protection-bypass": "client-bypass",
    }));
    assert.equal(created.status, 201);
    assert.equal((await created.json()).sessionId, "session-a");
    assert.equal(rows.get("session-a").owner_proof, signChatOwnership("user-a", "session-a"));
    assert.deepEqual((await (await GET(new Request("https://app.test/api/chats"))).json()).chats, []); // Drafts are hidden.

    const patch = await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/session-a", "PATCH", {}, { title: "  First chat  ", activity: true }), detail("session-a"));
    assert.equal(patch.status, 200);
    assert.equal((await patch.json()).title, "First chat");
    assert.equal((await (await GET(new Request("https://app.test/api/chats"))).json()).chats[0].title, "First chat");

    const renamed = await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/session-a", "PATCH", {}, { title: "  Project notes  " }), detail("session-a"));
    assert.equal(renamed.status, 200);
    assert.equal((await renamed.json()).title, "Project notes");
    // A later message, including one from a stale browser, must not undo a rename.
    const activity = await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/session-a", "PATCH", {}, { title: "First chat", activity: true }), detail("session-a"));
    assert.equal(activity.status, 200);
    assert.equal((await activity.json()).title, "Project notes");
    assert.equal((await (await GET(new Request("https://app.test/api/chats"))).json()).chats[0].title, "Project notes");
    assert.equal((await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/session-a", "PATCH", {}, { title: "  " }), detail("session-a"))).status, 400);
    assert.equal((await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/session-a", "PATCH", {}, null), detail("session-a"))).status, 400);
    assert.equal((await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/session-a", "PATCH", {}, { title: "x", activity: "true" }), detail("session-a"))).status, 400);

    currentUser = "user-b";
    rows.set("forged", { session_id: "forged", user_id: "user-b", title: "forged", owner_proof: "not-a-signature", updated_at: new Date().toISOString() });
    assert.deepEqual((await (await GET(new Request("https://app.test/api/chats"))).json()).chats, []);
    assert.equal((await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/session-a", "PATCH", {}, { title: "stolen" }), detail("session-a"))).status, 404);
    assert.equal((await chatRoute.DELETE(jsonRequest("https://app.test/api/chats/session-a", "DELETE"), detail("session-a"))).status, 404);
    assert.equal((await chatRoute.DELETE(jsonRequest("https://app.test/api/chats/forged", "DELETE"), detail("forged"))).status, 404);
    assert.equal(calls.length, 1);

    currentUser = "user-a";
    const deleted = await chatRoute.DELETE(jsonRequest("https://app.test/api/chats/session-a", "DELETE", { cookie: "test-session-cookie" }), detail("session-a"));
    assert.equal(deleted.status, 200);
    assert.equal(rows.has("session-a"), false);
    assert.equal((await chatRoute.DELETE(jsonRequest("https://app.test/api/chats/session-a", "DELETE"), detail("session-a"))).status, 404);
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("invalid Eve session responses do not create index entries", async () => {
  rows.clear();
  currentUser = "user-a";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ sessionId: "../not-a-session" });
  try {
    const result = await POST(jsonRequest("https://app.test/api/chats", "POST"));
    assert.equal(result.status, 502);
    assert.equal(rows.size, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("Vercel chat proofs are issued to the authenticated owner and cannot cross accounts", async () => {
  currentKind = "vercel";
  currentUser = "vercel:alice";
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const headers = new Headers(options.headers);
    calls.push({ url: String(url), headers });
    if (String(url).endsWith("/eve/v1/session")) {
      assert.equal(verifyChatCreation("vercel:alice", headers.get(CREATE_PROOF_HEADER)), true);
      return Response.json({ sessionId: "vercel-session" });
    }
    assert.equal(headers.get(OWNER_PROOF_HEADER), signChatOwnership("vercel:alice", "vercel-session"));
    return Response.json({ ok: true });
  };
  try {
    const response = await POST(jsonRequest("https://app.test/api/chats", "POST", { cookie: "better-auth-test" }));
    assert.equal(response.status, 201);
    const { sessionId, ownerProof } = await response.json();
    assert.equal(sessionId, "vercel-session");
    assert.equal(ownerProof, signChatOwnership("vercel:alice", sessionId));
    assert.equal((await (await GET(new Request("https://app.test/api/chats"))).json()).storage, "browser");
    assert.equal((await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/vercel-session", "PATCH", {}, { title: "x" }), detail(sessionId))).status, 404);
    currentUser = "vercel:bob";
    assert.equal((await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/vercel-session", "PATCH", { [OWNER_PROOF_HEADER]: ownerProof }, { title: "x" }), detail(sessionId))).status, 404);
    currentUser = "vercel:alice";
    assert.equal((await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/vercel-session", "PATCH", { [OWNER_PROOF_HEADER]: ownerProof }, { title: "x" }), detail(sessionId))).status, 200);
    assert.equal((await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/vercel-session", "PATCH", { [OWNER_PROOF_HEADER]: ownerProof }, { title: "x", activity: true }), detail(sessionId))).status, 200);
    assert.equal((await chatRoute.DELETE(jsonRequest("https://app.test/api/chats/vercel-session", "DELETE", { cookie: "better-auth-test", [OWNER_PROOF_HEADER]: ownerProof }), detail(sessionId))).status, 200);
    assert.equal(calls.length, 2);
  } finally {
    currentKind = "supabase";
    globalThis.fetch = originalFetch;
  }
});


test("missing chat storage is reported before creating an Eve workflow, without leaking database details", async () => {
  currentUser = "user-a";
  selectError = { code: "PGRST205", message: "private schema diagnostic" };
  let eveCalls = 0;
  globalThis.fetch = async () => { eveCalls++; return Response.json({ sessionId: "unused" }); };
  const response = await POST(jsonRequest("https://app.test/api/chats", "POST"));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    code: "CHAT_STORAGE_SETUP_REQUIRED", creationNotStarted: true, error: "Chat storage is not configured for this deployment.",
  });
  assert.equal(eveCalls, 0, "do not create an orphan when storage is already unavailable");
  assert.equal(rows.size, 0);
});

test("the real PostgREST client reports a missing table from a zero-row GET preflight", async () => {
  const { createClient } = await import("@supabase/supabase-js");
  currentUser = "user-a";
  let eveCalls = 0;
  globalThis.fetch = async () => { eveCalls++; return Response.json({ sessionId: "unused" }); };
  const preflights = [];
  globalThis.__realSupabase = createClient("https://supabase.example.test", "test-publishable-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (url, options) => {
      preflights.push({ url: String(url), method: options.method });
      return Response.json({ code: "PGRST205", message: "could not find the table" }, { status: 404 });
    } },
  });
  const response = await POST(jsonRequest("https://app.test/api/chats", "POST"));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "CHAT_STORAGE_SETUP_REQUIRED");
  assert.equal(preflights.length, 1);
  assert.equal(preflights[0].method, "GET");
  assert.equal(new URL(preflights[0].url).searchParams.get("limit"), "0");
  assert.equal(eveCalls, 0);
});

test("RLS/insert failures do not fall back to browser ownership or leak server diagnostics", async () => {
  currentUser = "user-a";
  insertError = { code: "42501", message: "private policy diagnostic" };
  let eveCalls = 0;
  globalThis.fetch = async () => { eveCalls++; return Response.json({ sessionId: "session-a" }); };
  const response = await POST(jsonRequest("https://app.test/api/chats", "POST"));
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    code: "CHAT_STORAGE_UNAVAILABLE", error: "Could not save the conversation. Please try again.",
  });
  assert.equal(eveCalls, 1, "an insert can still fail after a successful preflight");
  assert.equal(rows.size, 0);
});

test("Vercel identities do not query Supabase during session preparation", async () => {
  currentUser = "vercel-user"; currentKind = "vercel";
  selectError = { code: "PGRST205", message: "not applicable" };
  globalThis.fetch = async () => Response.json({ sessionId: "vercel-session" });
  const response = await POST(jsonRequest("https://app.test/api/chats", "POST"));
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.ok(body.sessionId);
  assert.ok(body.ownerProof);
  assert.equal(rows.size, 0);
});

test("optional Vercel account history requires valid proofs and stays isolated on service errors", async () => {
  const { POST: sync } = await import("../app/api/chats/vercel-sync/route.ts");
  process.env.TFLASH_VERCEL_HISTORY_SYNC="1";
  process.env.TFLASH_VERCEL_HISTORY_SUPABASE_URL="https://supabase.example.test";
  process.env.TFLASH_VERCEL_HISTORY_SERVICE_ROLE_KEY="dummy-service-key";
  currentUser="alice"; currentKind="vercel";
  const calls=[];
  globalThis.fetch=async (input, options) => {
    const url=String(input); calls.push({url,options});
    if (url.includes('/rpc/tflash_vercel_history_import')) return Response.json(1);
    if (url.includes('/tflash_vercel_chats')) return Response.json([{session_id:'s1',title:'Saved',updated_at:'2026-01-01T00:00:00Z'}]);
    throw new Error('Unexpected service request '+url);
  };
  const body={chats:[{id:'s1',title:'Old',updatedAt:1,proof:signChatOwnership('alice','s1')}]};
  const request=(data,origin='https://app.test')=>jsonRequest('https://app.test/api/chats/vercel-sync','POST',{origin, "x-tflash-expected-user-id":"alice", "x-tflash-expected-account-kind":"vercel"},data);
  try {
    assert.equal((await sync(request(body,'https://evil.test'))).status,403);
    assert.equal((await sync(request({chats:[{...body.chats[0],proof:signChatOwnership('bob','s1')}]}))).status,400);
    assert.equal(calls.length,0);
    const response=await sync(request(body));
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'no-store');
    const data=await response.json();
    assert.equal(data.chats[0].proof,signChatOwnership('alice','s1'));
    assert.match(calls[1].url,/owner_id=eq.alice/);
    assert.equal(JSON.parse(calls[0].options.body).p_owner,'alice');
    assert.equal(JSON.parse(calls[0].options.body).p_chats[0].proof,undefined);
    globalThis.fetch=async()=>{ throw new Error('private database diagnostic'); };
    const failed=await GET(new Request("https://app.test/api/chats"));
    assert.equal(failed.status,503);
    assert.doesNotMatch(await failed.text(),/private database diagnostic/);
  } finally {
    delete process.env.TFLASH_VERCEL_HISTORY_SYNC;
    delete process.env.TFLASH_VERCEL_HISTORY_SUPABASE_URL;
    delete process.env.TFLASH_VERCEL_HISTORY_SERVICE_ROLE_KEY;
  }
});

test("Vercel account mutations use owner proof and commit tombstone before reset", async () => {
  process.env.TFLASH_VERCEL_HISTORY_SYNC='1'; process.env.TFLASH_VERCEL_HISTORY_SUPABASE_URL='https://supabase.example.test'; process.env.TFLASH_VERCEL_HISTORY_SERVICE_ROLE_KEY='dummy-service-key';
  currentUser='alice'; currentKind='vercel';
  const calls=[];
  globalThis.fetch=async(input,options)=>{
    const url=String(input); calls.push({url,options});
    if(url.includes('/rpc/tflash_vercel_history_update')) return Response.json('Remote rename');
    if(url.includes('/rpc/tflash_vercel_history_remove')) return Response.json(true);
    if(url.includes('/eve/v1/session/')) return Response.json({ok:true});
    throw new Error('Unexpected '+url);
  };
  try {
    const proof=signChatOwnership('alice','s1');
    const invalid=await chatRoute.PATCH(jsonRequest('https://app.test/api/chats/s1','PATCH',{[OWNER_PROOF_HEADER]:signChatOwnership('bob','s1')},{title:'x'}),detail('s1'));
    assert.equal(invalid.status,404); assert.equal(calls.length,0);
    const updated=await chatRoute.PATCH(jsonRequest('https://app.test/api/chats/s1','PATCH',{[OWNER_PROOF_HEADER]:proof},{title:'stale',activity:true}),detail('s1'));
    assert.equal((await updated.json()).title,'Remote rename');
    assert.deepEqual(JSON.parse(calls[0].options.body),{p_owner:'alice',p_session:'s1',p_title:'stale',p_activity:true});
    const deleted=await chatRoute.DELETE(jsonRequest('https://app.test/api/chats/s1','DELETE',{[OWNER_PROOF_HEADER]:proof}),detail('s1'));
    assert.equal(deleted.status,200);
    assert.match(calls[1].url,/tflash_vercel_history_remove/); assert.match(calls[2].url,/\/end/);
  } finally { delete process.env.TFLASH_VERCEL_HISTORY_SYNC; delete process.env.TFLASH_VERCEL_HISTORY_SUPABASE_URL; delete process.env.TFLASH_VERCEL_HISTORY_SERVICE_ROLE_KEY; }
});

test("chat history reads and imports reject a changed verified account before service access", async () => {
  const {POST:sync}=await import('../app/api/chats/vercel-sync/route.ts');
  process.env.TFLASH_VERCEL_HISTORY_SYNC='1';
  currentUser='bob'; currentKind='vercel';
  let calls=0; const original=globalThis.fetch;
  globalThis.fetch=async()=>{calls++;throw new Error('unexpected database access');};
  const headers={'x-tflash-expected-user-id':'alice','x-tflash-expected-account-kind':'vercel'};
  try {
    const mismatched=await GET(new Request('https://app.test/api/chats',{headers}));
    assert.equal(mismatched.status,409); assert.equal(mismatched.headers.get('cache-control'),'no-store');
    assert.equal((await GET(new Request('https://app.test/api/chats',{headers:{'x-tflash-expected-user-id':'bob','x-tflash-expected-account-kind':'supabase'}}))).status,409);
    const response=await sync(jsonRequest('https://app.test/api/chats/vercel-sync','POST',{...headers,origin:'https://app.test'},{chats:[]}));
    assert.equal(response.status,409); assert.equal(calls,0);
    assert.equal((await sync(jsonRequest('https://app.test/api/chats/vercel-sync','POST',{origin:'https://app.test'},{chats:[]}))).status,409);
  } finally {globalThis.fetch=original;delete process.env.TFLASH_VERCEL_HISTORY_SYNC;}
});

test("chat mutations reject a changed expected identity before changing history or resetting Eve", async () => {
  currentUser='alice';currentKind='supabase';
  rows.set('chat-a',{session_id:'chat-a',user_id:'alice',owner_proof:signChatOwnership('alice','chat-a'),title:'Original',updated_at:new Date().toISOString()});
  let resets=0;globalThis.fetch=async()=>{resets++;return Response.json({ok:true});};
  for(const headers of [{'x-tflash-expected-user-id':'bob','x-tflash-expected-account-kind':'supabase'},{'x-tflash-expected-user-id':'alice','x-tflash-expected-account-kind':'vercel'}]){
    assert.equal((await chatRoute.PATCH(jsonRequest('https://app.test/api/chats/chat-a','PATCH',headers,{title:'New'}),detail('chat-a'))).status,409);
    assert.equal((await chatRoute.DELETE(jsonRequest('https://app.test/api/chats/chat-a','DELETE',headers),detail('chat-a'))).status,409);
  }
  assert.equal(rows.get('chat-a').title,'Original');assert.equal(resets,0);
});

test("chat rename rejects oversized and stalled request bodies without mutation", async () => {
  currentUser='alice';currentKind='supabase';rows.set('chat-a',{session_id:'chat-a',user_id:'alice',owner_proof:signChatOwnership('alice','chat-a'),title:'Original',updated_at:new Date().toISOString()});
  const oversized=jsonRequest('https://app.test/api/chats/chat-a','PATCH',{}, {title:'x'.repeat(5000)});
  assert.equal((await chatRoute.PATCH(oversized,detail('chat-a'))).status,413);
  const originalTimeout=AbortSignal.timeout;let deadline;
  AbortSignal.timeout=()=>{deadline=new AbortController();return deadline.signal;};
  try {
    const body=new ReadableStream({pull(){return new Promise(()=>{});}});
    const request=new Request('https://app.test/api/chats/chat-a',{method:'PATCH',headers:{'content-type':'application/json'},body,duplex:'half'});
    const pending=chatRoute.PATCH(request,detail('chat-a'));
    while(!deadline) await new Promise(resolve=>setImmediate(resolve));
    deadline.abort();assert.equal((await pending).status,400);assert.equal(rows.get('chat-a').title,'Original');
  } finally {AbortSignal.timeout=originalTimeout;}
});

test("best-effort Eve reset cannot hang chat deletion when transport ignores abort", async () => {
  currentUser='alice';currentKind='supabase';rows.set('chat-a',{session_id:'chat-a',user_id:'alice',owner_proof:signChatOwnership('alice','chat-a'),title:'Original',updated_at:new Date().toISOString()});
  const originalTimeout=AbortSignal.timeout;let deadline,attempts=0;
  AbortSignal.timeout=()=>{deadline=new AbortController();return deadline.signal;};
  globalThis.fetch=async()=>{attempts++;return new Promise(()=>{});};
  try {
    const pending=chatRoute.DELETE(jsonRequest('https://app.test/api/chats/chat-a','DELETE'),detail('chat-a'));
    while(!deadline) await new Promise(resolve=>setImmediate(resolve));
    deadline.abort();assert.equal((await pending).status,200);assert.equal(attempts,1);assert.equal(rows.has('chat-a'),false);
  } finally {AbortSignal.timeout=originalTimeout;}
});

test("chat creation refuses an unexpected verified account before starting Eve", async () => {
  currentUser='alice'; currentKind='vercel'; let calls=0;globalThis.fetch=async()=>{calls++;return Response.json({sessionId:'unexpected'});};
  for(const headers of [{'x-tflash-expected-user-id':'bob','x-tflash-expected-account-kind':'vercel'},{'x-tflash-expected-user-id':'alice','x-tflash-expected-account-kind':'supabase'}]){
    const response=await POST(jsonRequest('https://app.test/api/chats','POST',headers));assert.equal(response.status,409);
  }
  assert.equal(calls,0);
});

test("chat creation bounds uncooperative Eve transport and JSON without claiming it did not start", async () => {
  currentUser='alice';currentKind='vercel';const old=AbortSignal.timeout;
  try {
    for(const mode of ['fetch','json']){
      let deadline,called=0;AbortSignal.timeout=()=>{deadline=new AbortController();return deadline.signal;};
      globalThis.fetch=async()=>{called++;if(mode==='fetch')return new Promise(()=>{});const response=Response.json({sessionId:'x'});response.json=()=>new Promise(()=>{});return response;};
      const result=POST(jsonRequest('https://app.test/api/chats','POST'));
      while(!deadline) await new Promise(resolve=>setImmediate(resolve));
      deadline.abort();const response=await result;assert.equal(response.status,503);
      assert.equal((await response.json()).creationNotStarted,undefined);assert.equal(called,1);
    }
  } finally {AbortSignal.timeout=old;}
});

test("creation preflight and index insert are bounded and report uncertainty by dispatch stage", async () => {
  currentUser='alice';currentKind='supabase';const original=AbortSignal.timeout;
  try {
    for(const stage of ['preflight','insert']){
      let deadline,ready;const started=new Promise(resolve=>{ready=resolve;});let eveCalls=0,cleanupCalls=0;
      AbortSignal.timeout=()=>{deadline=new AbortController();return deadline.signal;};
      globalThis.__realSupabase={from(){return {
        select(){return {limit(){if(stage==='preflight'){ready();return new Promise(()=>{});}return Promise.resolve({error:null});}};},
        insert(){ready();return new Promise(()=>{});},
      };}};
      globalThis.fetch=async(url)=>{if(String(url).endsWith("/eve/v1/session")){eveCalls++;return Response.json({sessionId:"created"});}cleanupCalls++;return Response.json({ok:true});};
      const result=POST(jsonRequest('https://app.test/api/chats','POST'));await started;deadline.abort();
      const response=await result;assert.equal(response.status,503);const body=await response.json();
      assert.equal(body.creationNotStarted,stage==='preflight'?true:undefined);assert.equal(eveCalls,stage==='preflight'?0:1);assert.equal(cleanupCalls,stage==='preflight'?0:1);
    }
  } finally {AbortSignal.timeout=original;}
});

test("D1-backed Vercel chat history, rename and delete are scoped to the Better Auth user", async () => {
  currentUser = "vercel:alice";
  currentKind = "vercel";
  currentAuthUserId = "better-auth-user-a";
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push(String(url));
    if (String(url).endsWith("/eve/v1/session")) return Response.json({ sessionId: "d1-chat-a" });
    if (String(url).endsWith("/eve/v1/session/d1-chat-a/end")) return Response.json({ ok: true });
    throw new Error("Unexpected Eve call");
  };

  const created = await POST(jsonRequest("https://app.test/api/chats", "POST", { cookie: "better-auth-test" }));
  assert.equal(created.status, 201);
  const { sessionId, ownerProof } = await created.json();
  assert.equal(sessionId, "d1-chat-a");
  assert.equal(d1Rows.get(sessionId).owner_id, "better-auth-user-a");
  assert.equal((await (await GET(new Request("https://app.test/api/chats"))).json()).chats.length, 0);

  const proofHeaders = { [OWNER_PROOF_HEADER]: ownerProof };
  const renamed = await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/d1-chat-a", "PATCH", proofHeaders, { title: "D1 chat" }), detail("d1-chat-a"));
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).title, "D1 chat");
  const listed = await (await GET(new Request("https://app.test/api/chats"))).json();
  assert.equal(listed.storage, "account");
  assert.equal(listed.chats[0].title, "D1 chat");
  assert.equal(listed.chats[0].proof, ownerProof);

  currentUser = "vercel:bob";
  currentAuthUserId = "better-auth-user-b";
  assert.deepEqual((await (await GET(new Request("https://app.test/api/chats"))).json()).chats, []);
  assert.equal((await chatRoute.PATCH(jsonRequest("https://app.test/api/chats/d1-chat-a", "PATCH", proofHeaders, { title: "stolen" }), detail("d1-chat-a"))).status, 404);
  assert.equal((await chatRoute.DELETE(jsonRequest("https://app.test/api/chats/d1-chat-a", "DELETE", proofHeaders), detail("d1-chat-a"))).status, 404);

  currentUser = "vercel:alice";
  currentAuthUserId = "better-auth-user-a";
  const deleted = await chatRoute.DELETE(jsonRequest("https://app.test/api/chats/d1-chat-a", "DELETE", { ...proofHeaders, cookie: "better-auth-test" }), detail("d1-chat-a"));
  assert.equal(deleted.status, 200);
  assert.ok(d1Rows.get("d1-chat-a").deleted_at);
  assert.deepEqual((await (await GET(new Request("https://app.test/api/chats"))).json()).chats, []);
  assert.equal(calls.length, 2);
});
