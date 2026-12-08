"use client";

import { useCallback, useState, type FormEvent } from "react";
import { AgentMessage } from "@/components/chat/agent-message";
import { CloudflareApprovalPanel } from "@/components/chat/cloudflare-approval-panel";
import { useCloudflareChatAdapter } from "@/components/chat/cloudflare-chat-adapter";
import { Conversation, ConversationContent, ConversationScrollButton } from "@/components/ai-elements/conversation";
import { Button } from "@/components/ui/button";
import { ModelPicker } from "@/components/settings/model-picker";
import { SettingsDialog } from "@/components/settings/settings-dialog";

export function CloudflareChatScreen({ sessionId }: { readonly sessionId: string }) {
  const chat = useCloudflareChatAdapter({ sessionId });
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsProvider, setSettingsProvider] = useState<string>();

  const send = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || chat.isBusy || sending) return;
    setSending(true);
    try {
      await chat.sendText(text);
      setDraft("");
    } catch {
      // The adapter exposes the transport error without leaking provider details.
    } finally {
      setSending(false);
    }
  }, [chat.isBusy, chat.sendText, draft, sending]);

  return (
    <main className="flex h-dvh min-h-0 flex-col bg-background text-foreground">
      <header className="flex min-h-14 items-center justify-between border-b px-4 sm:px-6">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold">Tflash · Cloudflare Chat</p>
          <p className="text-xs text-muted-foreground">Experimental runtime · Session {sessionId.slice(0, 8)}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setModelPickerOpen(true)}>Model</Button>
          {chat.isRecovering ? (
            <Button size="sm" variant="outline" onClick={() => void chat.resumeStream()}>Resume</Button>
          ) : null}
          {chat.isBusy ? (
            <Button size="sm" variant="outline" onClick={() => void chat.stop()}>Stop</Button>
          ) : null}
          <a className="text-xs text-muted-foreground underline underline-offset-4" href="/">Return to Eve chat</a>
        </div>
      </header>

      <Conversation className="min-h-0 flex-1">
        <ConversationContent className="mx-auto w-full max-w-4xl gap-5 px-4 py-6 sm:px-6">
          {chat.messages.length === 0 ? (
            <section className="m-auto max-w-lg py-16 text-center">
              <h1 className="text-xl font-semibold tracking-tight">Your Cloudflare AI workspace</h1>
              <p className="mt-2 text-sm leading-6 text-muted-foreground">
                This isolated chat validates authentication, durable streaming, history recovery and safe workspace tools.
              </p>
            </section>
          ) : chat.messages.map((message) => (
            <AgentMessage
              canRespond={() => false}
              isStreaming={chat.isBusy && message.role === "assistant"}
              key={message.id}
              message={message}
              onInputResponses={() => {}}
              questionsFor={() => []}
            />
          ))}
          <CloudflareApprovalPanel approvals={chat.pendingApprovals} onRespond={(id, approved) => Promise.resolve(chat.respondToToolApproval(id, approved)).then(() => undefined)} />
          {chat.error || chat.connectionError ? (
            <p className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive" role="alert">
              Chat connection failed. Check your connection and try again.
            </p>
          ) : null}
        </ConversationContent>
        <ConversationScrollButton />
      </Conversation>

      <ModelPicker
        open={modelPickerOpen}
        onOpenChange={setModelPickerOpen}
        onOpenSettings={(providerId) => {
          setSettingsProvider(providerId);
          setSettingsOpen(true);
        }}
      />
      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        initialProvider={settingsProvider}
      />

      <div className="border-t bg-background/95 px-3 py-3 sm:px-6">
        <form className="mx-auto flex w-full max-w-4xl items-end gap-2" onSubmit={send}>
          <label className="sr-only" htmlFor="cloudflare-chat-input">Message Tflash</label>
          <textarea
            id="cloudflare-chat-input"
            className="min-h-12 max-h-40 min-w-0 flex-1 resize-y rounded-xl border bg-card px-3 py-3 text-sm outline-none transition focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
            disabled={chat.isBusy || sending}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder="Ask Tflash anything…"
            value={draft}
          />
          <Button className="min-h-12" disabled={!draft.trim() || chat.isBusy || sending} type="submit">
            {sending ? "Sending…" : "Send"}
          </Button>
        </form>
        <p className="mx-auto mt-2 max-w-4xl text-[11px] text-muted-foreground">
          Experimental Cloudflare runtime. Eve remains the default until feature parity and end-to-end checks pass.
        </p>
      </div>
    </main>
  );
}
