import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [catalog, runtime, packageJson] = await Promise.all([
  readFile(new URL("../lib/providers/catalog.ts", import.meta.url), "utf8"),
  readFile(new URL("../lib/providers/runtime.ts", import.meta.url), "utf8"),
  readFile(new URL("../package.json", import.meta.url), "utf8"),
]);

test("Cloudflare Workers AI is the default, keyless model provider", () => {
  assert.ok(catalog.includes('DEFAULT_PROVIDER_ID = "cloudflare-ai"'));
  assert.ok(catalog.includes('id: "cloudflare-ai"'));
  assert.ok(catalog.includes("requiresKey: false"));
  assert.ok(catalog.includes('defaultModel: "@cf/zai-org/glm-4.7-flash"'));
  assert.ok(catalog.includes('m("@cf/zai-org/glm-4.7-flash", "GLM 4.7 Flash", 131_072, { inputPrice: 0.0605, outputPrice: 0.4 })'));
  assert.ok(catalog.includes("10,000 free neurons per day"));
});

test("legacy Eve runtime keeps its hardened Workers AI API transport during dual-run migration", () => {
  assert.ok(runtime.includes("CLOUDFLARE_ACCOUNT_ID"));
  assert.ok(runtime.includes("CLOUDFLARE_API_TOKEN"));
  assert.ok(runtime.includes("https://api.cloudflare.com/client/v4/accounts/"));
  assert.ok(runtime.includes("createOpenAICompatible"));
  assert.ok(runtime.includes('redirect: "error"'));
  assert.ok(runtime.includes("Cloudflare Workers AI credentials are not configured."));
  assert.ok(!runtime.includes("getCloudflareContext"));
  assert.ok(!runtime.includes("agents/models/ai-sdk"));
});

test("Cloudflare Agents and AI Chat dependencies are pinned to compatible releases", () => {
  const pkg = JSON.parse(packageJson);
  assert.equal(pkg.dependencies.agents, "0.35.0");
  assert.equal(pkg.dependencies["@cloudflare/ai-chat"], "0.12.4");
  assert.equal(pkg.dependencies["@ai-sdk/react"], "4.0.196");
  assert.equal(pkg.dependencies.ai, "7.0.165");
  assert.equal(pkg.dependencies["@ai-sdk/provider"], undefined);
});
