const MAX_URL_LENGTH = 4_096;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1_000_000;

const ALLOWED_CONTENT_TYPES = new Set([
  "text/html",
  "text/plain",
  "application/json",
  "application/xml",
  "text/xml",
  "application/xhtml+xml",
  "application/rss+xml",
  "application/atom+xml",
]);

const RESERVED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".intranet",
  ".lan",
  ".home",
  ".corp",
  ".test",
  ".invalid",
  ".example",
  ".onion",
  ".arpa",
] as const;

export type PublicTextFetchResult = {
  url: string;
  contentType: string;
  text: string;
};

export type PublicTextFetchOptions = {
  /** Exact HTTPS origins belonging to this application that must not be fetched. */
  blockedOrigins?: readonly string[];
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Test seam. Production callers should omit this and use the Worker global fetch. */
  fetchImpl?: typeof fetch;
};

function isIpLiteral(hostname: string): boolean {
  // URL.hostname keeps IPv6 literals bracketed and canonicalizes non-standard
  // IPv4 spellings (integer, octal and hexadecimal) into dotted decimal.
  return hostname.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
}

function normalizeBlockedOrigins(origins: readonly string[]): Set<string> {
  const normalized = new Set<string>();
  for (const origin of origins) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new TypeError("Web fetch origin policy is invalid.");
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.origin !== origin ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      throw new TypeError("Web fetch origin policy must contain exact HTTPS origins.");
    }
    normalized.add(parsed.origin);
  }
  return normalized;
}

/** Validate the destination before any network request is attempted. */
export function validatePublicTextUrl(
  rawUrl: string,
  blockedOrigins: readonly string[] = [],
): URL {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) {
    throw new TypeError("Web fetch URL is invalid.");
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new TypeError("Web fetch requires an absolute HTTPS URL.");
  }

  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.port
  ) {
    throw new TypeError("Web fetch only supports HTTPS on the default port.");
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    !hostname ||
    !hostname.includes(".") ||
    isIpLiteral(hostname) ||
    hostname === "localhost" ||
    RESERVED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    throw new TypeError("Web fetch does not support local, reserved, or IP-literal hosts.");
  }

  url.hostname = hostname;
  url.hash = "";

  const blocked = normalizeBlockedOrigins(blockedOrigins);
  if (blocked.has(url.origin)) {
    throw new TypeError("Web fetch cannot access this application's own origin.");
  }

  return url;
}

/**
 * Fetch a bounded text response from a public HTTPS destination.
 *
 * Cloudflare's hosted Worker egress proxy enforces public-Internet destinations;
 * this helper additionally rejects local/reserved names and app-owned origins.
 * redirect:error is paired with the fetch_redirect_error compatibility flag so
 * redirect targets are rejected before the Worker contacts them.
 */
export async function fetchPublicText(
  rawUrl: string,
  options: PublicTextFetchOptions = {},
): Promise<PublicTextFetchResult> {
  const url = validatePublicTextUrl(rawUrl, options.blockedOrigins);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new TypeError("Web fetch timeout is outside the allowed range.");
  }
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1 ||
      maxResponseBytes > DEFAULT_MAX_RESPONSE_BYTES) {
    throw new TypeError("Web fetch response limit is outside the allowed range.");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const fetchImpl = options.fetchImpl ?? fetch;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  try {
    const response = await fetchImpl(url.href, {
      method: "GET",
      redirect: "error",
      signal: controller.signal,
      headers: {
        Accept: "text/html, text/plain, application/json, application/xml, text/xml, application/xhtml+xml, application/rss+xml, application/atom+xml",
      },
    });

    if (!response.ok) {
      throw new Error("Web fetch returned an unsuccessful HTTP status.");
    }

    const contentType = (response.headers.get("content-type") ?? "")
      .split(";", 1)[0]
      .trim()
      .toLowerCase();
    if (!ALLOWED_CONTENT_TYPES.has(contentType)) {
      throw new Error("Web fetch response content type is not supported.");
    }

    const declaredLength = response.headers.get("content-length");
    if (declaredLength && /^\d+$/.test(declaredLength) &&
        Number(declaredLength) > maxResponseBytes) {
      throw new Error("Web fetch response exceeds the size limit.");
    }
    if (!response.body) {
      return { url: url.href, contentType, text: "" };
    }

    reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let receivedBytes = 0;
    let text = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      receivedBytes += value.byteLength;
      if (receivedBytes > maxResponseBytes) {
        await reader.cancel("Response size limit exceeded.");
        throw new Error("Web fetch response exceeds the size limit.");
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();

    return { url: url.href, contentType, text };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("Web fetch timed out.");
    }
    if (error instanceof TypeError && error.message.startsWith("Web fetch")) {
      throw error;
    }
    if (error instanceof Error && error.message.startsWith("Web fetch")) {
      throw error;
    }
    throw new Error("Web fetch failed or the destination rejected the request.");
  } finally {
    clearTimeout(timeout);
    if (reader) reader.releaseLock();
  }
}
