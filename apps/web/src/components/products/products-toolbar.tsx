"use client";

import * as React from "react";
import { Search, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import type { Brand, ProductTag } from "@/lib/catalog";
import type { FlatCategory } from "@/lib/catalog-tree";
import {
  SOURCE_LABELS,
  STATUS_OPTIONS,
  type ProductStatus,
  type StockFilter,
} from "@/lib/products";

export interface ProductFilters {
  status: ProductStatus | "";
  categoryId: string;
  brandId: string;
  tagId: string;
  stock: StockFilter | "";
  source: string;
}

export const EMPTY_FILTERS: ProductFilters = {
  status: "",
  categoryId: "",
  brandId: "",
  tagId: "",
  stock: "",
  source: "",
};

interface ProductsToolbarProps {
  searchInput: string;
  onSearchInput: (value: string) => void;
  filters: ProductFilters;
  onFilters: (filters: ProductFilters) => void;
  categories: FlatCategory[];
  brands: Brand[];
  tags: ProductTag[];
}

/**
 * Search + the six §7 filters. Category options are the flattened tree with
 * depth indentation — selecting a parent filters the WHOLE subtree
 * (server-side resolveCategoryFilter).
 */
export function ProductsToolbar({
  searchInput,
  onSearchInput,
  filters,
  onFilters,
  categories,
  brands,
  tags,
}: ProductsToolbarProps) {
  const active = Object.values(filters).some((v) => v !== "");
  function set<K extends keyof ProductFilters>(key: K, value: ProductFilters[K]) {
    onFilters({ ...filters, [key]: value });
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative w-full max-w-xs">
        <Search
          className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          value={searchInput}
          onChange={(e) => onSearchInput(e.target.value)}
          placeholder="Search products…"
          aria-label="Search products"
          className="pl-8"
        />
      </div>
      <Select
        aria-label="Filter by status"
        className="w-32"
        value={filters.status}
        onChange={(e) => set("status", e.target.value as ProductFilters["status"])}
      >
        <option value="">All statuses</option>
        {STATUS_OPTIONS.map((s) => (
          <option key={s.value} value={s.value}>
            {s.label}
          </option>
        ))}
      </Select>
      <Select
        aria-label="Filter by category (includes subcategories)"
        className="w-44"
        value={filters.categoryId}
        onChange={(e) => set("categoryId", e.target.value)}
      >
        <option value="">All categories</option>
        {categories.map((c) => (
          <option key={c.id} value={c.id}>
            {"  ".repeat(c.depth)}
            {c.name}
          </option>
        ))}
      </Select>
      <Select
        aria-label="Filter by brand"
        className="w-36"
        value={filters.brandId}
        onChange={(e) => set("brandId", e.target.value)}
      >
        <option value="">All brands</option>
        {brands.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </Select>
      <Select
        aria-label="Filter by tag"
        className="w-36"
        value={filters.tagId}
        onChange={(e) => set("tagId", e.target.value)}
      >
        <option value="">All tags</option>
        {tags.map((t) => (
          <option key={t.id} value={t.id}>
            {t.name}
          </option>
        ))}
      </Select>
      <Select
        aria-label="Filter by stock"
        className="w-36"
        value={filters.stock}
        onChange={(e) => set("stock", e.target.value as ProductFilters["stock"])}
      >
        <option value="">Any stock</option>
        <option value="in_stock">In stock</option>
        <option value="out_of_stock">Out of stock</option>
      </Select>
      <Select
        aria-label="Filter by source"
        className="w-36"
        value={filters.source}
        onChange={(e) => set("source", e.target.value)}
      >
        <option value="">All sources</option>
        {Object.entries(SOURCE_LABELS).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </Select>
      {active && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onFilters(EMPTY_FILTERS)}
        >
          <X aria-hidden />
          Clear filters
        </Button>
      )}
    </div>
  );
}
