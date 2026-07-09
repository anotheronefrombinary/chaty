"use client";

import * as React from "react";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { FileUp, PackageOpen, Plus, Search } from "lucide-react";
import { toast } from "sonner";

import { CsvImportDialog } from "@/components/products/csv-import-dialog";
import { DeactivateDialog } from "@/components/products/deactivate-dialog";
import { ProductFormDialog } from "@/components/products/product-form-dialog";
import { ProductsTable } from "@/components/products/products-table";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import {
  listProducts,
  updateProduct,
  type AdminProduct,
} from "@/lib/products";
import { useDebouncedValue } from "@/lib/use-debounced-value";

const PAGE_SIZES = [10, 20, 50] as const;

export function ProductsClient() {
  const queryClient = useQueryClient();
  const [searchInput, setSearchInput] = React.useState("");
  const [page, setPage] = React.useState(1);
  const [pageSize, setPageSize] = React.useState<number>(20);
  const search = useDebouncedValue(searchInput.trim(), 300);

  // New search resets pagination.
  React.useEffect(() => setPage(1), [search, pageSize]);

  const query = useQuery({
    queryKey: ["products", { search, page, pageSize }],
    queryFn: () =>
      listProducts({
        ...(search === "" ? {} : { search }),
        page,
        pageSize,
      }),
    placeholderData: keepPreviousData,
  });

  const activateMutation = useMutation({
    mutationFn: (product: AdminProduct) =>
      updateProduct(product.id, { active: true }),
    onSuccess: async () => {
      toast.success("Product activated");
      await queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : "Could not activate",
      );
    },
  });

  const [formOpen, setFormOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<AdminProduct | null>(null);
  const [deactivating, setDeactivating] = React.useState<AdminProduct | null>(
    null,
  );
  const [importOpen, setImportOpen] = React.useState(false);

  const items = query.data?.items ?? [];
  const total = query.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const rangeStart = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const rangeEnd = Math.min(page * pageSize, total);

  const isEmptyCatalog =
    query.isSuccess && total === 0 && search === "" && page === 1;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Products</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            The catalog your agent quotes prices and stock from.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={() => setImportOpen(true)}>
            <FileUp aria-hidden />
            Import CSV
          </Button>
          <Button
            onClick={() => {
              setEditing(null);
              setFormOpen(true);
            }}
          >
            <Plus aria-hidden />
            New product
          </Button>
        </div>
      </div>

      {isEmptyCatalog ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
            <PackageOpen
              className="size-10 text-muted-foreground"
              aria-hidden
            />
            <div>
              <p className="font-medium">No products yet</p>
              <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                Add your first product or import your whole catalog from a CSV
                — your agent can only sell what it can see.
              </p>
            </div>
            <div className="mt-2 flex gap-2">
              <Button
                onClick={() => {
                  setEditing(null);
                  setFormOpen(true);
                }}
              >
                <Plus aria-hidden />
                Add product
              </Button>
              <Button variant="outline" onClick={() => setImportOpen(true)}>
                <FileUp aria-hidden />
                Import CSV
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="relative max-w-sm">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search products by name…"
              aria-label="Search products"
              className="pl-8"
            />
          </div>

          {query.isError ? (
            <Card>
              <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
                <p className="text-sm text-destructive">
                  {query.error instanceof Error
                    ? query.error.message
                    : "Failed to load products"}
                </p>
                <Button variant="outline" onClick={() => void query.refetch()}>
                  Try again
                </Button>
              </CardContent>
            </Card>
          ) : (
            <>
              <ProductsTable
                data={items}
                isLoading={query.isPending}
                isFetching={query.isFetching}
                searchActive={search !== ""}
                onEdit={(product) => {
                  setEditing(product);
                  setFormOpen(true);
                }}
                onDeactivate={setDeactivating}
                onActivate={(product) => activateMutation.mutate(product)}
              />

              <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
                <p aria-live="polite">
                  {total === 0
                    ? "No results"
                    : `Showing ${rangeStart}–${rangeEnd} of ${total}`}
                </p>
                <div className="flex items-center gap-2">
                  <Select
                    aria-label="Rows per page"
                    value={String(pageSize)}
                    onChange={(e) => setPageSize(Number(e.target.value))}
                    className="w-28"
                  >
                    {PAGE_SIZES.map((size) => (
                      <option key={size} value={size}>
                        {size} / page
                      </option>
                    ))}
                  </Select>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page <= 1 || query.isFetching}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    Previous
                  </Button>
                  <span className="tabular-nums">
                    {page} / {pageCount}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={page >= pageCount || query.isFetching}
                    onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
                  >
                    Next
                  </Button>
                </div>
              </div>
            </>
          )}
        </>
      )}

      <ProductFormDialog
        open={formOpen}
        onOpenChange={(open) => {
          setFormOpen(open);
          if (!open) setEditing(null);
        }}
        product={editing}
      />
      <DeactivateDialog
        product={deactivating}
        onOpenChange={(open) => {
          if (!open) setDeactivating(null);
        }}
      />
      <CsvImportDialog open={importOpen} onOpenChange={setImportOpen} />
    </div>
  );
}
