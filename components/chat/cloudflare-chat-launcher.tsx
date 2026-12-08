"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useAppSettings } from "@/components/settings/app-settings";
import { Button } from "@/components/ui/button";

export function CloudflareChatLauncher() {
  const router = useRouter();
  const { accountId, accountKind } = useAppSettings();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);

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
      </section>
    </main>
  );
}
