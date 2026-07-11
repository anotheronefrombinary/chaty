"use client";

import * as React from "react";
import { MessageCircle, Send } from "lucide-react";

import type { LauncherPosition } from "@/components/settings/api";
import { cn } from "@/lib/utils";

export interface WidgetPreviewProps {
  name: string;
  brandColor: string;
  welcomeMessage: string;
  disclosureText: string;
  aiDisclosure: boolean;
  suggestedQuestions: string[];
  launcherPosition: LauncherPosition;
}

/** #rgb / #rrggbb → readable foreground (black/white) via relative luminance. */
function readableOn(hex: string): string {
  const normalized = hex.replace("#", "");
  const full =
    normalized.length === 3
      ? normalized
          .split("")
          .map((c) => c + c)
          .join("")
      : normalized;
  if (full.length !== 6) return "#ffffff";
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const luminance = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return luminance > 0.5 ? "#111111" : "#ffffff";
}

/**
 * A non-interactive mock of the live widget — the §15.2 "live preview". It reads
 * the SAME projected fields the real widget renders from GET /v1/widget/config,
 * so what the owner sees here is what a customer sees. Brand color drives the
 * header, launcher, chips and send button; launcher position mirrors the setting.
 */
export function WidgetPreview({
  name,
  brandColor,
  welcomeMessage,
  disclosureText,
  aiDisclosure,
  suggestedQuestions,
  launcherPosition,
}: WidgetPreviewProps) {
  const fg = readableOn(brandColor);
  const left = launcherPosition === "bottom-left";

  return (
    <div
      className="relative h-[400px] w-full overflow-hidden rounded-xl border border-border bg-[linear-gradient(135deg,var(--muted)_0%,var(--background)_100%)]"
      aria-label="Widget preview"
      role="img"
    >
      {/* Fake page chrome */}
      <div className="flex items-center gap-1.5 border-b border-border/60 bg-muted/40 px-3 py-2">
        <span className="size-2 rounded-full bg-border" />
        <span className="size-2 rounded-full bg-border" />
        <span className="size-2 rounded-full bg-border" />
        <span className="ml-2 truncate text-[11px] text-muted-foreground">your-store.com</span>
      </div>

      {/* Chat panel */}
      <div
        className={cn(
          "absolute bottom-20 flex w-[280px] max-w-[80%] flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-xl",
          left ? "left-4" : "right-4",
        )}
      >
        <div
          className="flex items-center gap-2 px-4 py-3"
          style={{ backgroundColor: brandColor, color: fg }}
        >
          <MessageCircle className="size-4" aria-hidden />
          <span className="truncate text-sm font-semibold">{name || "Your store"}</span>
        </div>

        <div className="flex flex-col gap-2 p-3">
          <div className="max-w-[85%] rounded-2xl rounded-tl-sm bg-muted px-3 py-2 text-xs text-foreground">
            {welcomeMessage || "Hi! How can I help you today?"}
          </div>

          {aiDisclosure ? (
            <p className="px-1 text-[10px] text-muted-foreground">
              {disclosureText || "You're chatting with an AI assistant."}
            </p>
          ) : null}

          {suggestedQuestions.length > 0 ? (
            <div className="mt-1 flex flex-wrap gap-1.5">
              {suggestedQuestions.map((q) => (
                <span
                  key={q}
                  className="rounded-full border px-2.5 py-1 text-[11px]"
                  style={{ borderColor: brandColor, color: brandColor }}
                >
                  {q}
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <div className="flex items-center gap-2 border-t border-border p-2">
          <div className="h-7 flex-1 rounded-full bg-muted px-3 text-[11px] leading-7 text-muted-foreground">
            Type a message…
          </div>
          <span
            className="flex size-7 items-center justify-center rounded-full"
            style={{ backgroundColor: brandColor, color: fg }}
          >
            <Send className="size-3.5" aria-hidden />
          </span>
        </div>
      </div>

      {/* Launcher */}
      <div
        className={cn(
          "absolute bottom-4 flex size-14 items-center justify-center rounded-full shadow-lg",
          left ? "left-4" : "right-4",
        )}
        style={{ backgroundColor: brandColor, color: fg }}
      >
        <MessageCircle className="size-6" aria-hidden />
      </div>
    </div>
  );
}
