"use client";

import * as React from "react";
import { X } from "lucide-react";

import { cn } from "@/lib/utils";
import { DEFAULT_TAG_COLOR, readableTextColor, type Tag } from "./api";

interface TagChipProps {
  tag: Tag;
  /** When set, renders a remove (×) button that calls this. */
  onRemove?: () => void;
  removing?: boolean;
  className?: string;
}

/** A colored CRM tag chip; the color comes from the tag itself (§11.4). */
export function TagChip({ tag, onRemove, removing, className }: TagChipProps) {
  const bg = tag.color ?? DEFAULT_TAG_COLOR;
  const fg = readableTextColor(bg);
  return (
    <span
      className={cn(
        "inline-flex w-fit items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap",
        className,
      )}
      style={{ backgroundColor: bg, color: fg }}
    >
      {tag.name}
      {onRemove ? (
        <button
          type="button"
          onClick={onRemove}
          disabled={removing}
          aria-label={`Remove ${tag.name}`}
          className="-mr-0.5 rounded-full opacity-80 transition-opacity outline-none hover:opacity-100 focus-visible:opacity-100 disabled:opacity-40"
          style={{ color: fg }}
        >
          <X className="size-3" aria-hidden />
        </button>
      ) : null}
    </span>
  );
}
