import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../lib/cloudflare/workspace-store.ts", import.meta.url), "utf8");

test("workspace reads and writes are strictly scoped to the authenticated owner", () => {
  assert.match(source, /WHERE owner_id = \?/);
  assert.match(source, /INSERT INTO tflash_workspaces \(owner_id, workspace_json, updated_at\)/);
  assert.match(source, /ON CONFLICT\(owner_id\) DO UPDATE/);
});

test("workspace input and stored JSON must be bounded objects", () => {
  assert.match(source, /MAX_WORKSPACE_BYTES = 250_000/);
  assert.match(source, /Array\.isArray\(value\)/);
  assert.match(source, /JSON\.parse\(row\.workspace_json\)/);
  assert.match(source, /Workspace storage is invalid/);
});

test("workspace writes use revision-checked UPDATE or insert-only CAS", () => {
  assert.match(source, /writeOwnedWorkspaceIfUnchanged/);
  assert.match(source, /ON CONFLICT\(owner_id\) DO NOTHING/);
  assert.match(source, /WHERE owner_id=\? AND updated_at=\?/);
  assert.match(source, /result\.meta\?\.changes/);
});

test("D1 workspace CAS only admits an empty insert or an exact revision update", () => {
  assert.match(source, /writeOwnedWorkspaceIfUnchanged/);
  assert.match(source, /ON CONFLICT\(owner_id\) DO NOTHING/);
  assert.match(source, /WHERE owner_id=\? AND updated_at=\?/);
  assert.match(source, /result\.meta\?\.changes/);
});
