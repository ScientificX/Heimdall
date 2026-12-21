"use client";

import { useCallback, useRef, useState } from "react";
import type { CompletionTicket, CompletionTone } from "@/components/ui/HeimdallLoader";

/**
 * @module hooks/useCompletionTickets
 * OWNS: Ephemeral bottom-right `CompletionTicket` dispatch stack (`pushTicket`, `dismissTicket`).
 * COLLABORATORS: `@/components/ui/HeimdallLoader`, `useWorkspaceOrchestrator`, `src/app/admin/page.tsx`
 * INVARIANTS & TRAPS: Caps visible ticket queue cleanly and assigns monotonic IDs via ref prefix.
 * DEBUG TRIAGE: Toast/ticket missing or stuck visible -> `pushTicket()` / `dismissTicket()`.
 */

export interface CompletionTicketInput {
  tone?: CompletionTone;
  category?: string;
  message: string;
  detail?: string;
  durationMs?: number;
  ttlMs?: number;
  actionLabel?: string;
  onAction?: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}

export function useCompletionTickets(opts: { idPrefix: string; defaultCategory: string }) {
  const { idPrefix, defaultCategory } = opts;
  const [tickets, setTickets] = useState<CompletionTicket[]>([]);
  const ticketSeqRef = useRef(0);

  const dismissTicket = useCallback((id: string) => {
    setTickets((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushTicket = useCallback(
    (input: CompletionTicketInput) => {
      ticketSeqRef.current += 1;
      const id = `${idPrefix}_${ticketSeqRef.current}_${Date.now().toString(36)}`;
      const nextTicket: CompletionTicket = {
        id,
        tone: input.tone ?? "done",
        category: input.category ?? defaultCategory,
        message: input.message,
        detail: input.detail,
        durationMs: input.durationMs,
        ttlMs: input.ttlMs,
        actionLabel: input.actionLabel,
        onAction: input.onAction,
        secondaryLabel: input.secondaryLabel,
        onSecondary: input.onSecondary,
      };
      setTickets((prev) => [...prev.slice(-2), nextTicket]);
    },
    [defaultCategory, idPrefix]
  );

  return { tickets, dismissTicket, pushTicket };
}
