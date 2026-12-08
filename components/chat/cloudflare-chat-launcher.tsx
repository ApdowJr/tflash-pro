"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useAppSettings } from "@/components/settings/app-settings";
import { Button } from "@/components/ui/button";

export function CloudflareChatLauncher() {
  const router = useRouter();
  const { accountId, accountKind } = useAppSettings();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const [chats, setChats] = useState<Array<{ id: string; title: string | null; updatedAt: number }>>([]);
  const [loadingChats, setLoadingChats] = useState(true);
  const [historyError, setHistoryError] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    async function loadChats() {
      setLoadingChats(true);
      setHistoryError(undefined);
      try {
        const response = await fetch("/api/cloudflare/chats", {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
          headers: {
            "x-tflash-expected-user-id": accountId,
            "x-tflash-expected-account-kind": accountKind,
          },
        });
        const payload: unknown = await response.json();
        const body = payload && typeof payload === "object" && !Array.isArray(payload)
          ? payload as Record<string, unknown>
          : {};
        if (!response.ok || !Array.isArray(body.chats)) {
          throw new Error("Could not load conversations.");
        }
        const valid = body.chats.filter((chat): chat is { id: string; title: string | null; updatedAt: number } =>
          Boolean(chat) && typeof chat === "object" &&
          typeof (chat as Record<string, unknown>).id === "string" &&
          /^[a-zA-Z0-9_-]{1,200}$/.test((chat as Record<string, unknown>).id as string) &&
          ((chat as Record<string, unknown>).title === null || typeof (chat as Record<string, unknown>).title === "string") &&
          typeof (chat as Record<string, unknown>).updatedAt === "number" &&
          Number.isFinite((chat as Record<string, unknown>).updatedAt),
        );
        if (!controller.signal.aborted) setChats(valid);
      } catch {
        if (!controller.signal.aborted) setHistoryError("Could not load your Cloudflare conversations.");
      } finally {
        if (!controller.signal.aborted) setLoadingChats(false);
      }
    }
    void loadChats();
    return () => controller.abort();
  }, [accountId, accountKind]);

  async function createChat() {
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      const response = await fetch("/api/cloudflare/chats", {
        method: "POST",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-tflash-expected-user-id": accountId,
          "x-tflash-expected-account-kind": accountKind,
        },
        body: "{}",
      });
      const payload: unknown = await response.json();
      const body = payload && typeof payload === "object" && !Array.isArray(payload)
        ? payload as Record<string, unknown>
        : {};
      const sessionId = body.sessionId;
      if (!response.ok || typeof sessionId !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(sessionId)) {
        throw new Error("Could not start a Cloudflare conversation.");
      }
      router.replace(`/cf/${encodeURIComponent(sessionId)}`);
    } catch {
      setError("Could not start a Cloudflare conversation. Please retry.");
      setPending(false);
    }
  }

  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-4 text-foreground">
      <section className="w-full max-w-md rounded-2xl border bg-card p-6 shadow-sm">
        <p className="text-xs font-medium uppercase tracking-[0.16em] text-muted-foreground">Experimental runtime</p>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight">Cloudflare AI Chat</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          Start an isolated Cloudflare Durable Object conversation. Your existing Eve conversations and default chat are unchanged.
        </p>
        {error ? <p className="mt-4 text-sm text-destructive" role="alert">{error}</p> : null}
        <div className="mt-6 flex flex-wrap gap-3">
          <Button className="min-h-11" disabled={pending} onClick={() => void createChat()}>
            {pending ? "Starting…" : "Start Cloudflare chat"}
          </Button>
          <Button asChild className="min-h-11" variant="outline">
            <a href="/">Back to Tflash</a>
          </Button>
        </div>
        <section className="mt-7 border-t pt-5" aria-labelledby="cloudflare-history-heading">
          <h2 id="cloudflare-history-heading" className="text-sm font-semibold">Recent Cloudflare conversations</h2>
          {loadingChats ? (
            <p className="mt-3 text-sm text-muted-foreground" role="status">Loading conversations…</p>
          ) : historyError ? (
            <p className="mt-3 text-sm text-destructive" role="alert">{historyError}</p>
          ) : chats.length === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground">No Cloudflare conversations yet.</p>
          ) : (
            <ul className="mt-3 divide-y">
              {chats.map((chat) => (
                <li key={chat.id}>
                  <a
                    className="flex min-h-12 items-center justify-between gap-3 py-2 text-sm transition hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    href={`/cf/${encodeURIComponent(chat.id)}`}
                  >
                    <span className="min-w-0 truncate">{chat.title?.trim() || "New conversation"}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {new Date(chat.updatedAt).toLocaleDateString()}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
      </section>
    </main>
  );
}
