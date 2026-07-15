"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Plus } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select } from "@/components/ui/select";
import { createCategory, listCategories } from "@/lib/catalog";
import { flattenTree, MAX_CATEGORY_DEPTH } from "@/lib/catalog-tree";
import { cn } from "@/lib/utils";

interface CategoryMultiselectProps {
  selectedIds: string[];
  primaryId: string;
  onChange: (ids: string[], primaryId: string) => void;
}

/**
 * §7 Organization: category tree multiselect with inline create. Any number
 * of links; exactly one primary (radio dot) when any are selected — the
 * primary drives the denormalized products.category (§1).
 */
export function CategoryMultiselect({
  selectedIds,
  primaryId,
  onChange,
}: CategoryMultiselectProps) {
  const queryClient = useQueryClient();
  const treeQuery = useQuery({ queryKey: ["categories"], queryFn: listCategories, staleTime: 60_000 });
  const flat = React.useMemo(
    () => flattenTree(treeQuery.data?.tree ?? []),
    [treeQuery.data],
  );
  const byId = React.useMemo(() => new Map(flat.map((c) => [c.id, c])), [flat]);

  const [newName, setNewName] = React.useState("");
  const [newParent, setNewParent] = React.useState("");

  const createMutation = useMutation({
    mutationFn: () =>
      createCategory({ name: newName.trim(), parentId: newParent === "" ? null : newParent }),
    onSuccess: async (created) => {
      toast.success(`Category “${created.name}” created`);
      setNewName("");
      await queryClient.invalidateQueries({ queryKey: ["categories"] });
      toggle(created.id, true);
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not create category");
    },
  });

  function toggle(id: string, forceOn = false) {
    const on = forceOn || !selectedIds.includes(id);
    const next = on ? [...new Set([...selectedIds, id])] : selectedIds.filter((x) => x !== id);
    let nextPrimary = primaryId;
    if (on && next.length === 1) nextPrimary = id;
    if (!on && primaryId === id) nextPrimary = next[0] ?? "";
    if (!next.includes(nextPrimary)) nextPrimary = next[0] ?? "";
    onChange(next, nextPrimary);
  }

  return (
    <div className="flex flex-col gap-2">
      <DropdownMenu className="w-full">
        <DropdownMenuTrigger className="flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40">
          <span className={cn("truncate", selectedIds.length === 0 && "text-muted-foreground")}>
            {selectedIds.length === 0
              ? "Choose categories…"
              : `${selectedIds.length} selected`}
          </span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-80 p-0">
          <div className="max-h-64 overflow-y-auto p-1">
            {treeQuery.isPending ? (
              <p className="px-2 py-2 text-xs text-muted-foreground">Loading…</p>
            ) : flat.length === 0 ? (
              <p className="px-2 py-2 text-xs text-muted-foreground">
                No categories yet — create the first one below.
              </p>
            ) : (
              flat.map((c) => {
                const checked = selectedIds.includes(c.id);
                return (
                  <div key={c.id} className="flex items-center gap-1">
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={checked}
                      onClick={() => toggle(c.id)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
                      style={{ paddingLeft: `${8 + c.depth * 16}px` }}
                    >
                      <span className="min-w-0 flex-1 truncate">{c.name}</span>
                      {checked && <Check className="size-3.5 shrink-0 text-brand" aria-hidden />}
                    </button>
                    {checked && (
                      <button
                        type="button"
                        aria-label={`Make ${c.name} the primary category`}
                        aria-pressed={primaryId === c.id}
                        onClick={() => onChange(selectedIds, c.id)}
                        className={cn(
                          "mr-1 shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          primaryId === c.id
                            ? "border-transparent bg-brand text-brand-foreground"
                            : "border-border text-muted-foreground hover:text-foreground",
                        )}
                      >
                        primary
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
          <DropdownMenuSeparator />
          <div className="flex flex-col gap-2 p-2">
            <div className="text-xs font-medium text-muted-foreground">New category</div>
            <input
              type="text"
              value={newName}
              maxLength={120}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Category name…"
              className="h-8 w-full rounded-md border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
            />
            <Select
              aria-label="Parent category"
              value={newParent}
              onChange={(e) => setNewParent(e.target.value)}
            >
              <option value="">Top level</option>
              {flat
                .filter((c) => c.depth < MAX_CATEGORY_DEPTH - 1)
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {"\u00A0\u00A0".repeat(c.depth)}
                    {c.name}
                  </option>
                ))}
            </Select>
            <button
              type="button"
              disabled={newName.trim() === "" || createMutation.isPending}
              onClick={() => createMutation.mutate()}
              className="inline-flex h-8 items-center justify-center gap-1 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
            >
              <Plus className="size-3.5" aria-hidden />
              Create &amp; select
            </button>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
      {selectedIds.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {selectedIds.map((id) => (
            <Badge key={id} variant={id === primaryId ? "brand" : "outline"}>
              {byId.get(id)?.name ?? "…"}
            </Badge>
          ))}
        </div>
      )}
    </div>
  );
}
