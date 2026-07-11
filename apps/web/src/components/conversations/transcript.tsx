"use client";

import * as React from "react";
import { Bot, SearchCheck, ShieldAlert, ShieldCheck, User, Wrench } from "lucide-react";

import { cn } from "@/lib/utils";
import type { ReplyTrace, TranscriptMessage, TranscriptToolCall } from "./api";

/** Collapsible JSON block — the house style for tool payloads (§7.3 playground). */
function JsonBlock({ label, value }: { label: string; value: unknown }) {
  return (
    <details className="group rounded-md border border-border bg-muted/40">
      <summary className="cursor-pointer list-none px-2.5 py-1.5 text-xs font-medium text-foreground select-none">
        <span className="text-muted-foreground group-open:hidden">▸ </span>
        <span className="hidden text-muted-foreground group-open:inline">▾ </span>
        {label}
      </summary>
      <div className="overflow-x-auto border-t border-border px-2.5 py-2">
        <pre className="text-[11px] leading-relaxed text-foreground">
          {JSON.stringify(value, null, 2)}
        </pre>
      </div>
    </details>
  );
}

function ToolCalls({ calls }: { calls: TranscriptToolCall[] }) {
  if (calls.length === 0) return null;
  return (
    <div className="mt-2 flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Wrench className="size-3" aria-hidden />
        {calls.length} tool {calls.length === 1 ? "call" : "calls"}
      </div>
      {calls.map((call, i) => (
        <div key={i} className="flex flex-col gap-1">
          <JsonBlock label={`${call.toolName}(…)`} value={call.input} />
          {call.result !== undefined ? (
            <div className="pl-3">
              <JsonBlock label="result" value={call.result} />
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/**
 * §14.7 grounding trace — the operator's "why did the AI say that?" panel for one
 * assistant reply: what retrieval surfaced, what the tools returned, the §16.4
 * guard verdict, and the model. Collapsed by default (rarely needed, and can be
 * long); the guard-verdict chip is always visible so a fired guard stands out.
 */
function GroundingTrace({ trace }: { trace: ReplyTrace }) {
  const model = trace.model as {
    provider?: unknown;
    modelId?: unknown;
    rewrittenQuery?: unknown;
  };
  const modelId = typeof model.modelId === "string" ? model.modelId : null;
  const provider = typeof model.provider === "string" ? model.provider : null;
  const rewritten = typeof model.rewrittenQuery === "string" ? model.rewrittenQuery : null;
  const guard = trace.guard;
  const guardFired = guard?.violated === true || guard?.regenerated === true;

  return (
    <details className="group mt-2 w-full rounded-md border border-border bg-muted/30">
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 px-2.5 py-1.5 text-xs select-none">
        <span className="inline-flex items-center gap-1 font-medium text-muted-foreground">
          <SearchCheck className="size-3" aria-hidden />
          Why this answer
        </span>
        {guard ? (
          guardFired ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning-foreground">
              <ShieldAlert className="size-3" aria-hidden />
              guard {guard.regenerated ? "regenerated" : "flagged"}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-1.5 py-0.5 text-[10px] font-medium text-success">
              <ShieldCheck className="size-3" aria-hidden />
              guard passed
            </span>
          )
        ) : null}
        <span className="text-[10px] text-muted-foreground">
          {trace.retrievedChunks.length} chunk{trace.retrievedChunks.length === 1 ? "" : "s"} ·{" "}
          {trace.toolResults.length} tool result{trace.toolResults.length === 1 ? "" : "s"}
          {modelId ? ` · ${modelId}` : ""}
        </span>
      </summary>
      <div className="flex flex-col gap-2 border-t border-border px-2.5 py-2">
        {rewritten ? (
          <div className="text-[11px]">
            <span className="text-muted-foreground">Search query: </span>
            <span className="font-mono text-foreground">{rewritten}</span>
          </div>
        ) : null}
        {trace.retrievedChunks.length > 0 ? (
          <div className="flex flex-col gap-1">
            <div className="text-[11px] font-medium text-muted-foreground">
              Retrieved knowledge (score-ranked)
            </div>
            {trace.retrievedChunks.map((c, i) => (
              <div key={i} className="rounded border border-border bg-background/60 px-2 py-1">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="truncate font-medium text-foreground">
                    {c.title || c.url || "(untitled)"}
                  </span>
                  <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                    {c.score.toFixed(3)}
                  </span>
                </div>
                {c.content ? (
                  <p className="mt-0.5 line-clamp-3 text-[11px] text-muted-foreground">
                    {c.content}
                  </p>
                ) : null}
              </div>
            ))}
          </div>
        ) : (
          <div className="text-[11px] text-muted-foreground">No knowledge was retrieved this turn.</div>
        )}
        {trace.toolResults.length > 0 ? (
          <JsonBlock label="Tool results (what the tools returned)" value={trace.toolResults} />
        ) : null}
        {guardFired && guard && guard.violations.length > 0 ? (
          <JsonBlock label="Guard violations (§16.4)" value={guard.violations} />
        ) : null}
        {provider || modelId ? (
          <div className="text-[10px] text-muted-foreground">
            Model: {provider ? `${provider} · ` : ""}
            {modelId ?? "unknown"}
          </div>
        ) : null}
      </div>
    </details>
  );
}

function timeLabel(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function MessageRow({ message }: { message: TranscriptMessage }) {
  const isUser = message.role === "user";
  const isAssistant = message.role === "assistant";
  const hasText = message.content != null && message.content.trim() !== "";

  return (
    <div
      className={cn(
        "flex gap-2.5",
        isUser ? "flex-row-reverse" : "flex-row",
      )}
    >
      <div
        className={cn(
          "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full",
          isUser
            ? "bg-primary text-primary-foreground"
            : "bg-muted text-muted-foreground",
        )}
        aria-hidden
      >
        {isUser ? <User className="size-3.5" /> : <Bot className="size-3.5" />}
      </div>
      <div
        className={cn(
          "flex min-w-0 max-w-[85%] flex-col gap-1",
          isUser ? "items-end" : "items-start",
        )}
      >
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="font-medium">
            {isUser ? "Customer" : isAssistant ? "Agent" : message.role}
          </span>
          <span>{timeLabel(message.createdAt)}</span>
        </div>
        {hasText ? (
          <div
            className={cn(
              "w-fit rounded-2xl px-3.5 py-2 text-sm whitespace-pre-wrap break-words",
              isUser
                ? "rounded-tr-sm bg-primary text-primary-foreground"
                : "rounded-tl-sm bg-muted text-foreground",
            )}
          >
            {message.content}
          </div>
        ) : message.toolCalls.length === 0 ? (
          <div className="text-xs text-muted-foreground italic">
            (no text)
          </div>
        ) : null}
        {isAssistant ? (
          <div className="w-full">
            <ToolCalls calls={message.toolCalls} />
            {message.trace ? <GroundingTrace trace={message.trace} /> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function Transcript({ messages }: { messages: TranscriptMessage[] }) {
  if (messages.length === 0) {
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        No messages in this conversation yet.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {messages.map((m) => (
        <MessageRow key={m.id} message={m} />
      ))}
    </div>
  );
}
