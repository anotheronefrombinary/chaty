"use client";

import * as React from "react";
import { Bot, User, Wrench } from "lucide-react";

import { cn } from "@/lib/utils";
import type { TranscriptMessage, TranscriptToolCall } from "./api";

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
