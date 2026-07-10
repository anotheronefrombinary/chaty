"use client";

import * as React from "react";
import { useMutation } from "@tanstack/react-query";
import { FlaskConical, RotateCcw, Send, UserRound } from "lucide-react";
import { toast } from "sonner";

import { ProductCards } from "@/components/playground/product-cards";
import { WhyPanel } from "@/components/playground/why-panel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  productsFromToolResults,
  sendPlaygroundMessage,
  type PlaygroundResponse,
} from "@/components/playground/api";

interface ChatTurn {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** Present on assistant turns — the full debug payload for the "why" panel. */
  response?: PlaygroundResponse;
}

const STARTERS = [
  "What are your opening hours?",
  "Do you deliver to the city center, and how much?",
  "What's your return policy?",
];

export function PlaygroundClient() {
  const [turns, setTurns] = React.useState<ChatTurn[]>([]);
  const [conversationId, setConversationId] = React.useState<string | null>(null);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [input, setInput] = React.useState("");
  const [daily, setDaily] = React.useState<{ used: number; cap: number } | null>(null);
  const [capReached, setCapReached] = React.useState(false);
  const scrollRef = React.useRef<HTMLDivElement>(null);

  const mutation = useMutation({
    mutationFn: (vars: { text: string; history: { role: "user" | "assistant"; content: string }[] }) =>
      sendPlaygroundMessage({
        message: vars.text,
        conversationId: conversationId ?? undefined,
        history: vars.history,
      }),
    onSuccess: (res) => {
      setConversationId(res.conversationId);
      setDaily({ used: res.dailyUsed, cap: res.dailyCap });
      const assistant: ChatTurn = {
        id: crypto.randomUUID(),
        role: "assistant",
        text: res.reply.text,
        response: res,
      };
      setTurns((prev) => [...prev, assistant]);
      setSelectedId(assistant.id);
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 429) {
        setCapReached(true);
      }
      toast.error(error instanceof Error ? error.message : "Could not reach the agent");
    },
  });

  React.useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [turns, mutation.isPending]);

  function send(text: string) {
    const trimmed = text.trim();
    if (trimmed === "" || mutation.isPending || capReached) return;
    const history = turns
      .slice(-40)
      .map((t) => ({ role: t.role, content: t.text }));
    const userTurn: ChatTurn = { id: crypto.randomUUID(), role: "user", text: trimmed };
    setTurns((prev) => [...prev, userTurn]);
    setInput("");
    mutation.mutate({ text: trimmed, history });
  }

  function reset() {
    setTurns([]);
    setConversationId(null);
    setSelectedId(null);
    setCapReached(false);
    mutation.reset();
  }

  const selected = turns.find((t) => t.id === selectedId && t.role === "assistant");
  const selectedDebug = selected?.response?.debug ?? null;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Playground</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Chat with your agent exactly as customers will — and see why it answered.
            No credits are used.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {daily ? (
            <Badge variant="secondary" className="tabular-nums">
              {daily.used} / {daily.cap} test replies today
            </Badge>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            onClick={reset}
            disabled={turns.length === 0 && !capReached}
          >
            <RotateCcw aria-hidden />
            Reset
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:h-[calc(100dvh-11rem)] lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
        {/* Chat column */}
        <div className="flex h-[62vh] min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-card lg:h-auto">
          <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto p-4">
            {turns.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-4 text-center">
                <FlaskConical className="size-9 text-muted-foreground" aria-hidden />
                <div>
                  <p className="font-medium">Try your agent</p>
                  <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                    Ask about products, prices, delivery, or policies. The agent only
                    answers from your catalog, knowledge, and business facts.
                  </p>
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  {STARTERS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => send(s)}
                      className="rounded-full border border-border px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              turns.map((turn) => (
                <ChatBubble
                  key={turn.id}
                  turn={turn}
                  selected={turn.id === selectedId}
                  onSelect={() => turn.role === "assistant" && setSelectedId(turn.id)}
                />
              ))
            )}
            {mutation.isPending ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <span className="flex gap-1">
                  <span className="size-1.5 animate-bounce rounded-full bg-muted-foreground [animation-delay:-0.3s]" />
                  <span className="size-1.5 animate-bounce rounded-full bg-muted-foreground [animation-delay:-0.15s]" />
                  <span className="size-1.5 animate-bounce rounded-full bg-muted-foreground" />
                </span>
                Thinking…
              </div>
            ) : null}
          </div>

          {/* Composer */}
          <div className="border-t border-border p-3">
            {capReached ? (
              <p className="rounded-md bg-muted px-3 py-2 text-center text-sm text-muted-foreground">
                Daily playground limit reached — testing resets tomorrow.
              </p>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  send(input);
                }}
                className="flex items-end gap-2"
              >
                <textarea
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      send(input);
                    }
                  }}
                  rows={1}
                  placeholder="Ask your agent anything…"
                  className="max-h-32 min-h-10 flex-1 resize-none rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
                />
                <Button type="submit" size="icon" disabled={mutation.isPending || input.trim() === ""}>
                  <Send aria-hidden />
                  <span className="sr-only">Send</span>
                </Button>
              </form>
            )}
          </div>
        </div>

        {/* Why-this-answer column */}
        <div className="min-h-0 overflow-y-auto rounded-xl border border-border bg-card">
          <WhyPanel
            debug={selectedDebug}
            handoff={selected?.response?.reply.handoff}
            costUsd={selected?.response?.costUsd ?? null}
          />
        </div>
      </div>
    </div>
  );
}

function ChatBubble({
  turn,
  selected,
  onSelect,
}: {
  turn: ChatTurn;
  selected: boolean;
  onSelect: () => void;
}) {
  const isUser = turn.role === "user";
  const products = turn.response ? productsFromToolResults(turn.response.toolResults) : [];

  if (isUser) {
    return (
      <div className="flex justify-end gap-2">
        <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-primary px-3.5 py-2 text-sm text-primary-foreground">
          {turn.text}
        </div>
        <div className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-secondary text-secondary-foreground">
          <UserRound className="size-3.5" aria-hidden />
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        onClick={onSelect}
        aria-pressed={selected}
        className={cn(
          "max-w-[90%] self-start rounded-2xl rounded-bl-sm border px-3.5 py-2 text-left text-sm transition-colors",
          selected
            ? "border-ring bg-accent"
            : "border-border bg-muted/50 hover:bg-muted",
        )}
      >
        <span className="whitespace-pre-wrap">{turn.text}</span>
        {turn.response?.reply.handoff ? (
          <Badge variant="warning" className="mt-1.5">
            Handoff offered
          </Badge>
        ) : null}
      </button>
      {products.length > 0 ? (
        <div className="max-w-[90%] self-start">
          <ProductCards products={products} />
        </div>
      ) : null}
      {!selected ? (
        <button
          type="button"
          onClick={onSelect}
          className="self-start text-[11px] text-muted-foreground underline-offset-2 hover:underline"
        >
          Why this answer →
        </button>
      ) : null}
    </div>
  );
}
