"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { Route } from "next";

import { cn } from "@/lib/utils";

const TABS = [
  { href: "/products" as Route, label: "Products" },
  { href: "/products/categories" as Route, label: "Categories" },
  { href: "/products/brands" as Route, label: "Brands" },
  { href: "/products/promotions" as Route, label: "Promotions" },
];

/** Secondary nav for the catalog surfaces (SPEC v1.3 §7). */
export function CatalogNav() {
  const pathname = usePathname();
  return (
    <nav aria-label="Catalog sections" className="flex flex-wrap gap-1">
      {TABS.map(({ href, label }) => {
        // /products is a prefix of the others — exact match for it,
        // prefix match for the rest (editor pages keep "Products" active).
        const active =
          href === "/products"
            ? pathname === "/products" ||
              (pathname.startsWith("/products/") &&
                !TABS.slice(1).some((t) => pathname.startsWith(t.href)))
            : pathname.startsWith(href);
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "rounded-full border px-3 py-1 text-sm font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "border-transparent bg-brand-soft text-brand"
                : "border-border text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
