"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Plus, Tag as TagIcon } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { createProductTag, listProductTags } from "@/lib/catalog";

interface TagsComboboxProps {
  selectedIds: string[];
  onChange: (ids: string[]) => void;
}

/** §7 Organization: product-tag multiselect with inline create (product_tag_defs — separate from CRM tags). */
export function TagsCombobox({ selectedIds, onChange }: TagsComboboxProps) {
  const queryClient = useQueryClient();
  const tagsQuery = useQuery({
    queryKey: ["product-tags"],
    queryFn: listProductTags,
    staleTime: 60_000,
  });
  const tags = tagsQuery.data?.items ?? [];
  const [name, setName] = React.useState("");
  const exactExists = tags.some(
    (t) => t.name.toLowerCase() === name.trim().toLowerCase(),
  );

  const createMutation = useMutation({
    mutationFn: () => createProductTag(name.trim()),
    onSuccess: async (created) => {
      setName("");
      await queryClient.invalidateQueries({ queryKey: ["product-tags"] });
      onChange([...new Set([...selectedIds, created.id])]);
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not create tag");
    },
  });

  function toggle(id: string) {
    onChange(
      selectedIds.includes(id)
        ? selectedIds.filter((x) => x !== id)
        : [...selectedIds, id],
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <DropdownMenu>
        <DropdownMenuTrigger className="inline-flex items-center gap-1 self-start rounded-full border border-dashed border-border px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors outline-none hover:border-solid hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          <TagIcon className="size-3" aria-hidden />
          {selectedIds.length === 0 ? "Add tags" : `${selectedIds.length} tags`}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-64 p-0">
          <div className="max-h-56 overflow-y-auto p-1">
            {tags.length === 0 ? (
              <p className="px-2 py-2 text-xs text-muted-foreground">
                No tags yet — create one below.
              </p>
            ) : (
              tags.map((tag) => {
                const assigned = selectedIds.includes(tag.id);
                return (
                  <button
                    key={tag.id}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={assigned}
                    onClick={() => toggle(tag.id)}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
                  >
                    <span className="min-w-0 flex-1 truncate">{tag.name}</span>
                    {assigned && <Check className="size-3.5 shrink-0 text-brand" aria-hidden />}
                  </button>
                );
              })
            )}
          </div>
          <DropdownMenuSeparator />
          <div className="flex gap-1.5 p-2">
            <input
              type="text"
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
              placeholder="New tag…"
              aria-label="New tag name"
              className="h-8 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
            />
            <button
              type="button"
              disabled={name.trim() === "" || exactExists || createMutation.isPending}
              onClick={() => createMutation.mutate()}
              aria-label="Create tag"
              className="inline-flex h-8 items-center justify-center rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
            >
              <Plus className="size-3.5" aria-hidden />
            </button>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
      {selectedIds.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {selectedIds.map((id) => {
            const tag = tags.find((t) => t.id === id);
            return (
              <Badge key={id} variant="outline">
                {tag?.name ?? "…"}
              </Badge>
            );
          })}
        </div>
      )}
    </div>
  );
}
