"use client";

import { Archive, CircleCheck, X } from "lucide-react";

import { Button } from "@/components/ui/button";

interface BulkBarProps {
  count: number;
  busy: boolean;
  onActivate: () => void;
  onArchive: () => void;
  onClear: () => void;
}

/** Selection action bar — appears between toolbar and table when rows are selected. */
export function BulkBar({ count, busy, onActivate, onArchive, onClear }: BulkBarProps) {
  if (count === 0) return null;
  return (
    <div
      role="toolbar"
      aria-label="Bulk actions"
      className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-brand-soft px-3 py-2"
    >
      <p className="text-sm font-medium">
        <span className="tabular-nums">{count}</span> selected
      </p>
      <div className="ml-auto flex items-center gap-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={onActivate}>
          <CircleCheck aria-hidden />
          Set active
        </Button>
        <Button variant="outline" size="sm" disabled={busy} onClick={onArchive}>
          <Archive aria-hidden />
          Archive
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={onClear} aria-label="Clear selection">
          <X aria-hidden />
        </Button>
      </div>
    </div>
  );
}
