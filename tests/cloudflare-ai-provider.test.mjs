import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [catalog, runtime, packageJson] = await Promise.all([
  readFile(new URL("../lib/providers/catalog.ts", import.meta.url), "utf8"),
  readFile(new URL("../lib/providers/runtime.ts", import.meta.url), "utf8"),
  readFile(new URL("../package.json", import.meta.url), "utf8"),
]);

test("Cloudflare Workers AI is the default, keyless model provider", () => {
  assert.match(catalog, /DEFAULT_PROVIDER_ID = "cloudflare-ai"/);
  assert.match(catalog, /id: "cloudflare-ai"[\\s\\S]*?requiresKey: false/);
  assert.match(catalog, /defaultModel: "@cf\\/zai-org\\/glm-4\\.7-flash"/);
  assert.match(catalog, /m\\("@cf\\/zai-org\\/glm-4\\.7-flash", "GLM 4\\.7 Flash", 131_072, \\{ inputPrice: 0\\.0605, outputPrice: 0\\.4 \\}\\)/);
  assert.match(catalog, /10,000 free neurons per day/);
});

test("Workers AI uses Cloudflare OpenAI-compatible API from Eve runtime", () => {
  assert.match(runtime, /CLOUDFLARE_ACCOUNT_ID/);
  assert.match(runtime, /CLOUDFLARE_API_TOKEN/);
  assert.match(runtime, /api\\.cloudflare\\.com\\/client\\/v4\\/accounts/);
  assert.match(runtime, /createOpenAICompatible/);
  assert.match(runtime, /redirect: "error"/);
  assert.match(runtime, /Cloudflare Workers AI credentials are not configured/);
  assert.doesNotMatch(runtime, /getCloudflareContext|agents\\/models\\/ai-sdk/);
});

test("the supported Cloudflare AI SDK dependencies are pinned", () => {
  const pkg = JSON.parse(packageJson);
  assert.equal(pkg.dependencies.agents, undefined);
  assert.equal(pkg.dependencies["@ai-sdk/provider"], undefined);
  assert.equal(pkg.dependencies.ai, "7.0.165");
});
