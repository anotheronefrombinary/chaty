"use client";

import * as React from "react";
import { ExternalLink, ImageOff } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { PlaygroundProduct } from "@/components/playground/api";

/**
 * Product cards built from the structured `search_products` tool results — the
 * same rule the widget follows (§8/§15.3): for a variable product the price is
 * "from" the LOWEST active-variant price in the returned variants array, never a
 * parent field. Prices are numeric(12,2) strings; we compare numerically but
 * display the stored string verbatim (no float formatting on money).
 */
function lowestVariant(product: PlaygroundProduct) {
  const variants = product.variants;
  if (variants.length === 0) return undefined;
  let min = variants[0]!;
  for (const v of variants) {
    if (Number.parseFloat(v.price) < Number.parseFloat(min.price)) min = v;
  }
  return { variant: min, from: variants.length > 1 };
}

function stockTone(stock: string): "success" | "destructive" | "secondary" {
  if (stock === "in_stock") return "success";
  if (stock === "out_of_stock") return "destructive";
  return "secondary";
}

function stockLabel(stock: string): string {
  if (stock === "in_stock") return "In stock";
  if (stock === "out_of_stock") return "Out of stock";
  return "Stock unknown";
}

export function ProductCards({ products }: { products: PlaygroundProduct[] }) {
  if (products.length === 0) return null;
  return (
    <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
      {products.map((product) => {
        const price = lowestVariant(product);
        return (
          <div
            key={product.id || product.name}
            className="flex gap-3 rounded-lg border border-border bg-card p-2.5"
          >
            <div className="flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-muted">
              {product.image ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={product.image}
                  alt={product.name}
                  className="size-full object-cover"
                />
              ) : (
                <ImageOff className="size-5 text-muted-foreground" aria-hidden />
              )}
            </div>
            <div className="flex min-w-0 flex-1 flex-col">
              <p className="truncate text-sm font-medium" title={product.name}>
                {product.name}
              </p>
              {price ? (
                <p className="mt-0.5 text-sm text-foreground">
                  {price.from ? (
                    <span className="text-muted-foreground">from </span>
                  ) : null}
                  <span className="font-semibold tabular-nums">
                    {price.variant.price} {product.currency}
                  </span>
                </p>
              ) : (
                <p className="mt-0.5 text-xs text-muted-foreground">No priced variants</p>
              )}
              <div className="mt-auto flex items-center gap-2 pt-1.5">
                {price ? (
                  <Badge variant={stockTone(price.variant.stock)}>
                    {stockLabel(price.variant.stock)}
                  </Badge>
                ) : null}
                {product.url ? (
                  <a
                    href={product.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    className={cn(
                      "inline-flex items-center gap-1 text-xs font-medium text-foreground underline-offset-4 hover:underline",
                    )}
                  >
                    <ExternalLink className="size-3" aria-hidden />
                    Open
                  </a>
                ) : null}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
