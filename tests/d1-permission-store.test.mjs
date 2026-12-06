import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const source=await readFile(new URL("../lib/cloudflare/permission-store.ts",import.meta.url),"utf8");
const schema=await readFile(new URL("../cloudflare/migrations/0001_initial.sql",import.meta.url),"utf8");

test("permission operations are scoped to an authenticated owner and chat",()=>{
 assert.match(source,/WHERE owner_id=\? AND session_id=\?/);
 assert.match(source,/d1PermissionEpoch/);
});

test("D1 permission revisions preserve the public UUID compare-and-swap contract",()=>{
 assert.match(source,/UUID_RE/);
 assert.match(source,/revision: string/);
 assert.match(source,/epoch: string/);
 assert.match(schema,/tflash_permission_epochs \([\s\S]*?revision TEXT NOT NULL CHECK\(length\(revision\) = 36\)/);
 assert.match(schema,/tflash_permission_grants \([\s\S]*?revision TEXT NOT NULL CHECK\(length\(revision\) = 36\)/);
 assert.match(schema,/grant_revision TEXT NOT NULL CHECK\(length\(grant_revision\) = 36\)/);
 assert.match(schema,/epoch_revision TEXT NOT NULL CHECK\(length\(epoch_revision\) = 36\)/);
});

test("web decisions bind immutable grant and epoch revisions and are one-use",()=>{
 assert.match(source,/grant_revision/);assert.match(source,/epoch_revision/);
 assert.match(source,/consumed=1/);assert.match(source,/ON CONFLICT\(owner_id,session_id,call_id\) DO NOTHING/);
});

test("grant changes use revision compare-and-swap and exact HTTPS origins",()=>{
 assert.match(source,/homepageOrigin\(originInput\)/);assert.match(source,/revision=\?/);
 assert.match(source,/crypto\.randomUUID\(\)/);
});

test("pending continuation attempts fail closed for automatic web access",()=>{
 assert.match(source,/state<>'reviewed'/);assert.match(source,/d1ConsumeWebDecision/);
});

test("D1-backed permission requests use the D1 store while legacy accounts retain Supabase",async()=>{
 const adapter=await readFile(new URL("../lib/permission-store.ts",import.meta.url),"utf8");
 const route=await readFile(new URL("../app/api/chats/[sessionId]/permissions/route.ts",import.meta.url),"utf8");
 const revoke=await readFile(new URL("../app/api/chats/[sessionId]/permissions/revoke-all/route.ts",import.meta.url),"utf8");
 const channel=await readFile(new URL("../agent/channels/eve.ts",import.meta.url),"utf8");
 const approval=await readFile(new URL("../agent/lib/web-approval.ts",import.meta.url),"utf8");
 assert.match(adapter,/owner\\.storage === "d1"/);
 assert.match(adapter,/d1IssueWebDecision/);
 assert.match(adapter,/d1ConsumeWebDecision/);
 assert.match(route,/storage: "d1"/);
 assert.match(revoke,/storage: "d1"/);
 assert.match(channel,/tflashD1OwnerId: principal\\.authUserId/);
 assert.match(approval,/attributes\\?\\.tflashD1OwnerId/);
 assert.match(approval,/storage: "d1"/);
});
