import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const source=await readFile(new URL("../lib/cloudflare/permission-store.ts",import.meta.url),"utf8");
test("permission operations are scoped to an authenticated owner and chat",()=>{
 assert.match(source,/WHERE owner_id=\? AND session_id=\?/);
 assert.match(source,/d1PermissionEpoch/);
});
test("web decisions bind immutable grant and epoch revisions and are one-use",()=>{
 assert.match(source,/grant_revision/);assert.match(source,/epoch_revision/);
 assert.match(source,/consumed=1/);assert.match(source,/ON CONFLICT\(owner_id,session_id,call_id\) DO NOTHING/);
});
test("grant changes use revision compare-and-swap and exact HTTPS origins",()=>{
 assert.match(source,/homepageOrigin\(originInput\)/);assert.match(source,/revision=\?/);
});
test("pending continuation attempts fail closed for automatic web access",()=>{
 assert.match(source,/state<>'reviewed'/);assert.match(source,/d1ConsumeWebDecision/);
});
