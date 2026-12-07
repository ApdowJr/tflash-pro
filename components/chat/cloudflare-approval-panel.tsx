"use client";

import { useRef, useState } from "react";
import { CheckIcon, ShieldAlertIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

export type CloudflarePendingApproval = {
  readonly id: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input?: unknown;
};

type CloudflareApprovalPanelProps = {
  readonly approvals: readonly CloudflarePendingApproval[];
  readonly onRespond: (approvalId: string, approved: boolean) => void | Promise<void>;
};

const SENSITIVE_KEY = /(?:authorization|cookie|password|passwd|secret|token|api[-_]?key|private[-_]?key|credential)/i;
const MAX_PREVIEW_LENGTH = 4_000;

function safePreview(value: unknown): string {
  const seen = new WeakSet<object>();
  const sanitize = (item: unknown, depth: number, key = ""): unknown => {
    if (SENSITIVE_KEY.test(key)) return "[redacted]";
    if (item === null || typeof item === "boolean" || typeof item === "number") return item;
    if (typeof item === "string") return item.slice(0, 1_000);
    if (depth >= 4) return "[truncated]";
    if (Array.isArray(item)) return item.slice(0, 20).map((entry) => sanitize(entry, depth + 1));
    if (typeof item !== "object") return String(item);
    if (seen.has(item)) return "[circular]";
    seen.add(item);
    const result: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(item).slice(0, 30)) {
      result[childKey] = sanitize(childValue, depth + 1, childKey);
    }
    return result;
  };

  try {
    const serialized = JSON.stringify(sanitize(value, 0), null, 2);
    return (serialized ?? "No action details supplied.").slice(0, MAX_PREVIEW_LENGTH);
  } catch {
    return "Action details could not be displayed safely.";
  }
}

/**
 * Isolated approval UI for server-issued Cloudflare AI SDK approvals.
 * It is intentionally not mounted in AgentChat until the Cloudflare runtime
 * has parity with Eve's permission policies and interaction lifecycle.
 */
export function CloudflareApprovalPanel({
  approvals,
  onRespond,
}: CloudflareApprovalPanelProps) {
  const pendingRef = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());

  if (approvals.length === 0) return null;

  const respond = async (approvalId: string, approved: boolean) => {
    if (pendingRef.current.has(approvalId)) return;
    pendingRef.current.add(approvalId);
    setPending((current) => new Set(current).add(approvalId));
    setFailed((current) => { const next = new Set(current); next.delete(approvalId); return next; });
    try {
      await onRespond(approvalId, approved);
    } catch {
      setFailed((current) => new Set(current).add(approvalId));
    } finally {
      pendingRef.current.delete(approvalId);
      setPending((current) => {
        const next = new Set(current);
        next.delete(approvalId);
        return next;
      });
    }
  };

  return (
    <section aria-label="Tool approval requests" className="space-y-3 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <ShieldAlertIcon aria-hidden="true" className="size-4 text-amber-600" />
        <h2>Approval required</h2>
      </div>
      {approvals.map((approval) => {
        const isPending = pending.has(approval.id);
        return (
          <article key={approval.id} className="space-y-3 rounded-md border bg-background p-3">
            <div className="min-w-0">
              <p className="text-sm font-medium">Requested tool: <span className="font-mono">{approval.toolName}</span></p>
              <p className="text-xs text-muted-foreground">Review the request before allowing it to continue.</p>
            </div>
            {approval.input !== undefined && (
              <details className="min-w-0">
                <summary className="cursor-pointer text-xs font-medium">View sanitized action details</summary>
                <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-xs">{safePreview(approval.input)}</pre>
              </details>
            )}
            {failed.has(approval.id) && <p className="text-xs text-destructive" role="alert">The response could not be sent. Please try again.</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" size="sm" variant="outline" disabled={isPending} onClick={() => void respond(approval.id, false)}>
                <XIcon aria-hidden="true" /> Reject
              </Button>
              <Button type="button" size="sm" disabled={isPending} onClick={() => void respond(approval.id, true)}>
                <CheckIcon aria-hidden="true" /> Approve
              </Button>
            </div>
          </article>
        );
      })}
    </section>
  );
}
