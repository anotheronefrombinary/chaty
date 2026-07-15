"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, Search, X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { listBrands, listCategories } from "@/lib/catalog";
import { flattenTree } from "@/lib/catalog-tree";
import { listProducts } from "@/lib/products";
import type { PromotionAppliesTo, PromoScope } from "@/lib/promotions";
import { useDebouncedValue } from "@/lib/use-debounced-value";

interface ScopePickerProps {
  label: string;
  value: PromotionAppliesTo;
  onChange: (value: PromotionAppliesTo) => void;
  /** Display names for already-selected products (id → name), kept by the parent. */
  productNames: ReadonlyMap<string, string>;
  onProductName: (id: string, name: string) => void;
  idPrefix: string;
}

export function ScopePicker({
  label,
  value,
  onChange,
  productNames,
  onProductName,
  idPrefix,
}: ScopePickerProps) {
  const categoriesQuery = useQuery({ queryKey: ["categories"], queryFn: listCategories, staleTime: 60_000 });
  const brandsQuery = useQuery({ queryKey: ["brands"], queryFn: listBrands, staleTime: 60_000 });
  const flat = React.useMemo(
    () => flattenTree(categoriesQuery.data?.tree ?? []),
    [categoriesQuery.data],
  );

  const [searchInput, setSearchInput] = React.useState("");
  const search = useDebouncedValue(searchInput.trim(), 300);
  const productSearch = useQuery({
    queryKey: ["product-search", search],
    queryFn: () => listProducts({ search, page: 1, pageSize: 8, status: "active" }),
    enabled: value.scope === "products" && search.length > 0,
  });

  const ids = value.scope === "all" ? [] : value.ids;
  function setScope(scope: PromoScope) {
    onChange(scope === "all" ? { scope: "all" } : { scope, ids: [] });
  }
  function toggle(id: string) {
    if (value.scope === "all") return;
    const next = ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
    onChange({ scope: value.scope, ids: next });
  }

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium">{label}</p>
        <Select
          aria-label={`${label} scope`}
          className="w-40"
          value={value.scope}
          onChange={(e) => setScope(e.target.value as PromoScope)}
        >
          <option value="all">All products</option>
          <option value="products">Specific products</option>
          <option value="categories">Categories (incl. subtree)</option>
          <option value="brands">Brands</option>
        </Select>
      </div>

      {value.scope === "categories" && (
        <div className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
          {flat.length === 0 ? (
            <p className="text-xs text-muted-foreground">No categories yet.</p>
          ) : (
            flat.map((c) => (
              <label
                key={c.id}
                className="flex cursor-pointer items-center gap-2 rounded-sm px-1 py-1 text-sm hover:bg-accent/50"
                style={{ paddingLeft: `${4 + c.depth * 16}px` }}
              >
                <Checkbox checked={ids.includes(c.id)} onChange={() => toggle(c.id)} />
                {c.name}
              </label>
            ))
          )}
        </div>
      )}

      {value.scope === "brands" && (
        <div className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
          {(brandsQuery.data?.items ?? []).length === 0 ? (
            <p className="text-xs text-muted-foreground">No brands yet.</p>
          ) : (
            brandsQuery.data!.items.map((b) => (
              <label
                key={b.id}
                className="flex cursor-pointer items-center gap-2 rounded-sm px-1 py-1 text-sm hover:bg-accent/50"
              >
                <Checkbox checked={ids.includes(b.id)} onChange={() => toggle(b.id)} />
                {b.name}
              </label>
            ))
          )}
        </div>
      )}

      {value.scope === "products" && (
        <div className="flex flex-col gap-2">
          {ids.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {ids.map((id) => (
                <Badge key={id} variant="outline" className="gap-1">
                  {productNames.get(id) ?? id.slice(0, 8)}
                  <button
                    type="button"
                    aria-label="Remove"
                    onClick={() => toggle(id)}
                    className="cursor-pointer rounded-sm outline-none hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </Badge>
              ))}
            </div>
          )}
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              id={`${idPrefix}-product-search`}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search products…"
              aria-label={`${label}: search products`}
              className="h-8 pl-8"
            />
          </div>
          {search.length > 0 && (
            <ul className="flex flex-col gap-0.5 rounded-md border border-border p-1">
              {productSearch.isPending ? (
                <li className="px-2 py-1 text-xs text-muted-foreground">Searching…</li>
              ) : (productSearch.data?.items ?? []).length === 0 ? (
                <li className="px-2 py-1 text-xs text-muted-foreground">No matches.</li>
              ) : (
                productSearch.data!.items.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      disabled={ids.includes(p.id)}
                      onClick={() => {
                        onProductName(p.id, p.name);
                        toggle(p.id);
                        setSearchInput("");
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-sm transition-colors outline-none hover:bg-accent focus-visible:bg-accent disabled:opacity-50"
                    >
                      <Plus className="size-3.5 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    </button>
                  </li>
                ))
              )}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
