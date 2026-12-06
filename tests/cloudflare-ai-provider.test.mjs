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
  assert.match(catalog, /id: "cloudflare-ai"[\s\S]*?requiresKey: false/);
  assert.match(catalog, /defaultModel: "@cf\/zai-org\/glm-4\.7-flash"/);
  assert.match(catalog, /m\("@cf\/zai-org\/glm-4\.7-flash", "GLM 4\.7 Flash", 131_072, \{ inputPrice: 0\.0605, outputPrice: 0\.4 \}\)/);
  assert.match(catalog, /10,000 free neurons per day/);
});

test("Workers AI resolves from the request-scoped Cloudflare binding", () => {
  assert.match(runtime, /import \{ createAI \} from "agents\/models\/ai-sdk"/);
  assert.match(runtime, /import \{ getCloudflareContext \} from "@opennextjs\/cloudflare"/);
  assert.match(runtime, /getCloudflareContext\(\)/);
  assert.match(runtime, /createAI\(\{ binding \}\)/);
  assert.match(runtime, /ai\.languageModel\(selection\.modelId\)/);
});

test("the supported Cloudflare AI SDK dependencies are pinned", () => {
  const pkg = JSON.parse(packageJson);
  assert.equal(pkg.dependencies.agents, "0.35.0");
  assert.equal(pkg.dependencies["@ai-sdk/provider"], "4.0.40");
  assert.equal(pkg.dependencies.ai, "7.0.165");
});
