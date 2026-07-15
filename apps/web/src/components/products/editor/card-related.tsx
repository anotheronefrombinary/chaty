"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Plus, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  listProducts,
  updateProduct,
  SOURCE_LABELS,
  type AdminProduct,
  type ProductRelation,
  type RelationType,
} from "@/lib/products";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import { cn } from "@/lib/utils";
import { moveItem } from "./media-model";
import type { EditorCardProps } from "./product-editor";

const MANUAL_TABS: ReadonlyArray<{ value: RelationType; label: string }> = [
  { value: "upsell", label: "Upsells" },
  { value: "cross_sell", label: "Cross-sells" },
  { value: "related", label: "Related" },
];

export function CardRelated({ product }: EditorCardProps) {
  const queryClient = useQueryClient();
  const [tab, setTab] = React.useState<RelationType>("upsell");
  const [searchInput, setSearchInput] = React.useState("");
  const search = useDebouncedValue(searchInput.trim(), 300);

  const searchQuery = useQuery({
    queryKey: ["product-search", search],
    queryFn: () => listProducts({ search, page: 1, pageSize: 8, status: "active" }),
    enabled: search.length > 0,
  });

  const saveMutation = useMutation({
    mutationFn: (relations: ProductRelation[]) =>
      updateProduct(product!.id, {
        // RECONCILE: manual relations replacement — synced rows are untouched
        // server-side (§3 mark-and-sweep owns them).
        relations: relations.map((r, i) => ({
          relatedProductId: r.relatedProductId,
          relation: r.relation,
          position: i,
          ...(r.qty != null ? { qty: r.qty } : {}),
        })),
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(["product", saved.id], saved);
      void queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not save relations");
    },
  });

  if (!product) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Related products</CardTitle>
          <CardDescription>Available after the first save.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const relations = product.relations ?? []; // defense-in-depth: missing key → empty render, never a TypeError
  const manual = relations.filter((r) => r.source === "manual");
  const synced = relations.filter((r) => r.source !== "manual");
  const current = manual.filter((r) => r.relation === tab);
  const currentIds = new Set(current.map((r) => r.relatedProductId));

  function commit(nextForTab: ProductRelation[]) {
    saveMutation.mutate([
      ...manual.filter((r) => r.relation !== tab),
      ...nextForTab,
    ]);
  }
  function add(target: AdminProduct) {
    if (target.id === product!.id || currentIds.has(target.id)) return;
    commit([
      ...current,
      {
        relatedProductId: target.id,
        relatedProductName: target.name,
        relation: tab,
        position: current.length,
        qty: null,
        source: "manual",
      },
    ]);
    setSearchInput("");
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Related products</CardTitle>
        <CardDescription>
          Upsells and cross-sells your agent may offer alongside this product.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div role="tablist" aria-label="Relation type" className="flex gap-1">
          {MANUAL_TABS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={tab === value}
              onClick={() => setTab(value)}
              className={cn(
                "rounded-full border px-3 py-1 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                tab === value
                  ? "border-transparent bg-brand-soft text-brand"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>

        {current.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nothing here yet — search below to add products.
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {current.map((rel, index) => (
              <li
                key={rel.relatedProductId}
                className="flex items-center gap-2 rounded-md border border-border px-2 py-1.5"
              >
                <span className="min-w-0 flex-1 truncate text-sm">
                  {rel.relatedProductName ?? rel.relatedProductId}
                </span>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  aria-label="Move up"
                  disabled={index === 0 || saveMutation.isPending}
                  onClick={() => commit(moveItem(current, index, index - 1))}
                >
                  <ArrowUp aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  aria-label="Move down"
                  disabled={index === current.length - 1 || saveMutation.isPending}
                  onClick={() => commit(moveItem(current, index, index + 1))}
                >
                  <ArrowDown aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 text-destructive"
                  aria-label={`Remove ${rel.relatedProductName ?? "relation"}`}
                  disabled={saveMutation.isPending}
                  onClick={() => commit(current.filter((_, i) => i !== index))}
                >
                  <Trash2 aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
        )}

        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search products to add…"
            aria-label="Search products to relate"
            className="pl-8"
          />
        </div>
        {search.length > 0 && (
          <ul className="flex flex-col gap-1 rounded-md border border-border p-1">
            {searchQuery.isPending ? (
              <li className="px-2 py-1.5 text-sm text-muted-foreground">Searching…</li>
            ) : (searchQuery.data?.items ?? []).length === 0 ? (
              <li className="px-2 py-1.5 text-sm text-muted-foreground">No matches.</li>
            ) : (
              searchQuery.data!.items
                .filter((p) => p.id !== product.id)
                .map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      disabled={currentIds.has(p.id) || saveMutation.isPending}
                      onClick={() => add(p)}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent disabled:opacity-50"
                    >
                      <Plus className="size-3.5 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    </button>
                  </li>
                ))
            )}
          </ul>
        )}

        {synced.length > 0 && (
          <div className="flex flex-col gap-1.5 border-t border-border pt-3">
            <p className="text-xs font-medium text-muted-foreground">
              From your store sync (managed by the next sync)
            </p>
            <ul className="flex flex-col gap-1">
              {synced.map((rel) => (
                <li
                  key={`${rel.relation}-${rel.relatedProductId}`}
                  className="flex items-center gap-2 px-2 py-1 text-sm text-muted-foreground"
                >
                  <Badge variant="outline" className="capitalize">
                    {rel.relation.replace("_", " ")}
                  </Badge>
                  <span className="min-w-0 flex-1 truncate">
                    {rel.relatedProductName ?? rel.relatedProductId}
                  </span>
                  <Badge variant="outline">{SOURCE_LABELS[rel.source] ?? rel.source}</Badge>
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
