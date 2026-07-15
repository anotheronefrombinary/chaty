"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Plus, X } from "lucide-react";
import { toast } from "sonner";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { createBrand, listBrands } from "@/lib/catalog";
import { cn } from "@/lib/utils";

interface BrandComboboxProps {
  value: string; // brand id or ""
  onChange: (brandId: string) => void;
}

/** §7 Organization: single-select brand combobox with search + inline create. */
export function BrandCombobox({ value, onChange }: BrandComboboxProps) {
  const queryClient = useQueryClient();
  const brandsQuery = useQuery({ queryKey: ["brands"], queryFn: listBrands, staleTime: 60_000 });
  const brands = brandsQuery.data?.items ?? [];
  const selected = brands.find((b) => b.id === value) ?? null;
  const [filter, setFilter] = React.useState("");
  const shown = brands.filter((b) =>
    b.name.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const exactExists = brands.some(
    (b) => b.name.toLowerCase() === filter.trim().toLowerCase(),
  );

  const createMutation = useMutation({
    mutationFn: () => createBrand({ name: filter.trim() }),
    onSuccess: async (created) => {
      toast.success(`Brand “${created.name}” created`);
      setFilter("");
      await queryClient.invalidateQueries({ queryKey: ["brands"] });
      onChange(created.id);
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not create brand");
    },
  });

  return (
    <DropdownMenu className="w-full">
      <DropdownMenuTrigger className="flex h-9 w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40">
        <span className={cn("truncate", !selected && "text-muted-foreground")}>
          {selected ? selected.name : "No brand"}
        </span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72 p-0">
        <div className="p-2">
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Search or type a new brand…"
            aria-label="Search brands"
            className="h-8 w-full rounded-md border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
          />
        </div>
        <div className="max-h-56 overflow-y-auto p-1">
          {value !== "" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => onChange("")}
              className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm text-muted-foreground transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
            >
              <X className="size-3.5" aria-hidden />
              Clear brand
            </button>
          )}
          {shown.map((b) => (
            <button
              key={b.id}
              type="button"
              role="menuitemradio"
              aria-checked={b.id === value}
              onClick={() => onChange(b.id)}
              className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent"
            >
              <span className="min-w-0 flex-1 truncate">{b.name}</span>
              {b.id === value && <Check className="size-3.5 shrink-0 text-brand" aria-hidden />}
            </button>
          ))}
          {shown.length === 0 && filter.trim() === "" && (
            <p className="px-2 py-2 text-xs text-muted-foreground">No brands yet.</p>
          )}
        </div>
        {filter.trim() !== "" && !exactExists && (
          <>
            <DropdownMenuSeparator />
            <div className="p-1">
              <button
                type="button"
                disabled={createMutation.isPending}
                onClick={() => createMutation.mutate()}
                className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent disabled:opacity-50"
              >
                <Plus className="size-3.5" aria-hidden />
                Create “{filter.trim()}”
              </button>
            </div>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
