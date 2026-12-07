import test from "node:test";
import assert from "node:assert/strict";
import { register } from "tsx/esm/api";

register();

const { fetchPublicText, validatePublicTextUrl } = await import(
  "../cloudflare/public-text-fetch.ts"
);

function response(body, contentType = "text/plain", status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { "content-type": contentType, ...headers },
  });
}

test("validates HTTPS public hostnames and strips fragments", () => {
  const url = validatePublicTextUrl("https://Example.com:443/a?q=1#private-fragment");
  assert.equal(url.href, "https://example.com/a?q=1");
});

test("rejects non-HTTPS, credentials, non-default ports and oversized URLs", () => {
  for (const value of [
    "http://example.com",
    "ftp://example.com",
    "https://user:pass@example.com/",
    "https://example.com:8443/",
    "not a URL",
    "https://example.com/" + "x".repeat(5_000),
  ]) {
    assert.throws(() => validatePublicTextUrl(value));
  }
});

test("rejects IP literals, local and reserved hostnames", () => {
  for (const host of [
    "localhost",
    "api.localhost",
    "printer.local",
    "db.internal",
    "service.lan",
    "intranet.corp",
    "example.test",
    "example.invalid",
    "example.example",
    "hidden.onion",
    "host.arpa",
    "127.0.0.1",
    "2130706433",
    "[::1]",
    "[2606:4700:4700::1111]",
  ]) {
    assert.throws(
      () => validatePublicTextUrl(`https://${host}/`),
      /local, reserved, or IP-literal/,
      host,
    );
  }
});

test("blocks exact application origins and rejects malformed origin policy", () => {
  assert.throws(
    () => validatePublicTextUrl("https://app.example.com/path", ["https://app.example.com"]),
    /own origin/,
  );
  assert.throws(
    () => validatePublicTextUrl("https://public.example.com", ["http://app.example.com"]),
    /origin policy/,
  );
});

test("fetches only GET text with redirect:error and no caller credentials", async () => {
  let captured;
  const result = await fetchPublicText("https://docs.example.com/guide", {
    fetchImpl: async (input, init) => {
      captured = { input, init };
      return response("hello world", "text/plain; charset=utf-8");
    },
  });

  assert.equal(result.text, "hello world");
  assert.equal(result.contentType, "text/plain");
  assert.equal(captured.input, "https://docs.example.com/guide");
  assert.equal(captured.init.method, "GET");
  assert.equal(captured.init.redirect, "error");
  assert.equal(captured.init.headers.Accept.includes("application/json"), true);
  assert.equal("authorization" in captured.init.headers, false);
  assert.equal("cookie" in captured.init.headers, false);
});

test("rejects redirect responses, non-success statuses and unsupported content types", async () => {
  await assert.rejects(
    fetchPublicText("https://docs.example.com", {
      fetchImpl: async () => response("redirect", "text/plain", 302, { location: "https://other.example" }),
    }),
    /unsuccessful HTTP status/,
  );
  await assert.rejects(
    fetchPublicText("https://docs.example.com", {
      fetchImpl: async () => response("not found", "text/plain", 404),
    }),
    /unsuccessful HTTP status/,
  );
  await assert.rejects(
    fetchPublicText("https://docs.example.com/file.pdf", {
      fetchImpl: async () => response("%PDF", "application/pdf"),
    }),
    /content type is not supported/,
  );
});

test("enforces declared and streamed response byte limits", async () => {
  await assert.rejects(
    fetchPublicText("https://docs.example.com", {
      maxResponseBytes: 4,
      fetchImpl: async () => response("12345", "text/plain", 200, { "content-length": "5" }),
    }),
    /size limit/,
  );

  await assert.rejects(
    fetchPublicText("https://docs.example.com", {
      maxResponseBytes: 4,
      fetchImpl: async () => response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("123"));
            controller.enqueue(new TextEncoder().encode("45"));
            controller.close();
          },
        }),
        "text/plain",
      ),
    }),
    /size limit/,
  );
});

test("enforces the request timeout and rejects invalid limits", async () => {
  await assert.rejects(
    fetchPublicText("https://docs.example.com", {
      timeoutMs: 5,
      fetchImpl: (_input, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
    }),
    /timed out/,
  );

  await assert.rejects(
    fetchPublicText("https://docs.example.com", {
      timeoutMs: 31_000,
      fetchImpl: async () => response("should not run"),
    }),
    /timeout is outside/,
  );
});

test("rejects malformed UTF-8 rather than silently corrupting extracted text", async () => {
  await assert.rejects(
    fetchPublicText("https://docs.example.com", {
      fetchImpl: async () => response(new Uint8Array([0xc3, 0x28]), "text/plain"),
    }),
    /failed or the destination rejected/,
  );
});
