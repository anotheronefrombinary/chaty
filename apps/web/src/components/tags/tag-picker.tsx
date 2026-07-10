"use client";

import * as React from "react";
import { Check, Plus, Tag as TagIcon } from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import {
  DEFAULT_TAG_COLOR,
  TAG_SWATCHES,
  type CreateTagBody,
  type Tag,
} from "./api";

interface TagPickerProps {
  palette: Tag[];
  assignedIds: ReadonlySet<string>;
  onAssign: (tagId: string) => void;
  onUnassign: (tagId: string) => void;
  onCreate: (body: CreateTagBody) => void;
  disabled?: boolean;
  /** Trigger label; defaults to "Tag". */
  label?: string;
}

/**
 * Quick-tag menu (§11.4): toggles palette tags on/off (multi-select — the menu
 * stays open), plus an inline "create custom tag" form with a color swatch row.
 */
export function TagPicker({
  palette,
  assignedIds,
  onAssign,
  onUnassign,
  onCreate,
  disabled,
  label = "Tag",
}: TagPickerProps) {
  const [name, setName] = React.useState("");
  const [color, setColor] = React.useState<string>(TAG_SWATCHES[0]);

  function submitCreate(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "") return;
    onCreate({ name: trimmed, color });
    setName("");
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        className={cn(
          "inline-flex items-center gap-1 rounded-full border border-dashed border-border px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:border-solid hover:text-foreground disabled:pointer-events-none disabled:opacity-50",
        )}
      >
        <Plus className="size-3" aria-hidden />
        {label}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64 p-0">
        <div className="max-h-56 overflow-y-auto p-1">
          {palette.length === 0 ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">No tags yet.</p>
          ) : (
            palette.map((tag) => {
              const assigned = assignedIds.has(tag.id);
              return (
                <button
                  key={tag.id}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={assigned}
                  onClick={() => (assigned ? onUnassign(tag.id) : onAssign(tag.id))}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
                >
                  <span
                    className="size-3 shrink-0 rounded-full"
                    style={{ backgroundColor: tag.color ?? DEFAULT_TAG_COLOR }}
                    aria-hidden
                  />
                  <span className="min-w-0 flex-1 truncate">{tag.name}</span>
                  {assigned ? (
                    <Check className="size-3.5 shrink-0 text-primary" aria-hidden />
                  ) : null}
                </button>
              );
            })
          )}
        </div>

        <DropdownMenuSeparator />

        <form onSubmit={submitCreate} className="flex flex-col gap-2 p-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <TagIcon className="size-3.5" aria-hidden />
            New tag
          </div>
          <input
            type="text"
            value={name}
            maxLength={40}
            onChange={(e) => setName(e.target.value)}
            placeholder="Tag name…"
            className="h-8 w-full rounded-md border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
          />
          <div className="flex flex-wrap items-center gap-1.5">
            {TAG_SWATCHES.map((swatch) => (
              <button
                key={swatch}
                type="button"
                aria-label={`Color ${swatch}`}
                aria-pressed={color === swatch}
                onClick={() => setColor(swatch)}
                className={cn(
                  "size-5 rounded-full outline-none transition-transform",
                  color === swatch
                    ? "ring-2 ring-ring ring-offset-1 ring-offset-popover"
                    : "hover:scale-110",
                )}
                style={{ backgroundColor: swatch }}
              />
            ))}
          </div>
          <button
            type="submit"
            disabled={name.trim() === ""}
            className="inline-flex h-8 items-center justify-center gap-1 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
          >
            <Plus className="size-3.5" aria-hidden />
            Create &amp; apply
          </button>
        </form>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
