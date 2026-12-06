import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [auth, route, identity, principal] = await Promise.all([
  readFile(new URL("../lib/auth.ts", import.meta.url), "utf8"),
  readFile(new URL("../app/api/auth/[...all]/route.ts", import.meta.url), "utf8"),
  readFile(new URL("../lib/identity.ts", import.meta.url), "utf8"),
  readFile(new URL("../lib/cloudflare/auth.ts", import.meta.url), "utf8"),
]);

test("Cloudflare auth is created from the request-scoped D1 binding", () => {
  assert.match(auth, /export function createAuth\(database\?: AuthD1Binding\)/);
  assert.match(auth, /database: database as unknown as/);
  assert.match(principal, /getCloudflareContext\(\)/);
  assert.match(principal, /env as unknown as \{ DB\?: AuthD1Binding \}/);
  assert.match(principal, /return createAuth\(database\)/);
  assert.match(route, /toNextJsHandler\(createRequestAuth\(\)\)/);
});

test("production identity resolution uses the D1-backed auth instance", () => {
  assert.match(identity, /vercelPrincipal\(requestHeaders, createRequestAuth\(\)\)/);
  assert.match(identity, /Missing Cloudflare bindings must never fall back/);
});
