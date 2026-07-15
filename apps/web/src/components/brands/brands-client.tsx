"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BadgeCheck, ImageOff, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { CatalogNav } from "@/components/products/catalog-nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { createBrand, deleteBrand, listBrands, patchBrand, type Brand } from "@/lib/catalog";
import { SOURCE_LABELS } from "@/lib/products";

interface EditState {
  brand: Brand | null; // null = create
  name: string;
  logoUrl: string;
  description: string;
}

export function BrandsClient() {
  const queryClient = useQueryClient();
  const brandsQuery = useQuery({ queryKey: ["brands"], queryFn: listBrands });
  const brands = brandsQuery.data?.items ?? [];

  const [edit, setEdit] = React.useState<EditState | null>(null);
  const [deleting, setDeleting] = React.useState<Brand | null>(null);

  const saveMutation = useMutation({
    mutationFn: (state: EditState) => {
      const input = {
        name: state.name.trim(),
        logoUrl: state.logoUrl.trim() === "" ? null : state.logoUrl.trim(),
        description: state.description.trim() === "" ? null : state.description.trim(),
      };
      return state.brand ? patchBrand(state.brand.id, input) : createBrand(input);
    },
    onSuccess: async (_saved, state) => {
      toast.success(state.brand ? "Brand saved" : "Brand created");
      setEdit(null);
      await queryClient.invalidateQueries({ queryKey: ["brands"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not save brand");
    },
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteBrand(id),
    onSuccess: async () => {
      toast.success("Brand deleted — products keep everything else");
      setDeleting(null);
      await queryClient.invalidateQueries({ queryKey: ["brands"] });
      await queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not delete brand");
    },
  });

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Brands</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Brands your agent can filter and cite.
          </p>
        </div>
        <Button
          variant="brand"
          onClick={() => setEdit({ brand: null, name: "", logoUrl: "", description: "" })}
        >
          <Plus aria-hidden />
          New brand
        </Button>
      </div>

      <CatalogNav />

      {brandsQuery.isPending ? (
        <Card>
          <CardContent className="flex flex-col gap-2 py-4">
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </CardContent>
        </Card>
      ) : brands.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
            <BadgeCheck className="size-10 text-muted-foreground" aria-hidden />
            <div>
              <p className="font-medium">No brands yet</p>
              <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                Brands arrive automatically from your store sync, or add them here.
              </p>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-14">Logo</TableHead>
                <TableHead>Name</TableHead>
                <TableHead>Description</TableHead>
                <TableHead>Source</TableHead>
                <TableHead className="w-24" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {brands.map((brand) => (
                <TableRow key={brand.id}>
                  <TableCell>
                    {brand.logoUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element -- arbitrary merchant hosts
                      <img
                        src={brand.logoUrl}
                        alt=""
                        className="size-9 rounded-md border border-border object-contain"
                        loading="lazy"
                      />
                    ) : (
                      <span className="flex size-9 items-center justify-center rounded-md border border-border text-muted-foreground">
                        <ImageOff className="size-4" aria-hidden />
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="font-medium">{brand.name}</TableCell>
                  <TableCell className="max-w-72 truncate text-muted-foreground">
                    {brand.description ?? "—"}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline">
                      {SOURCE_LABELS[brand.source] ?? brand.source}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-0.5">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`Edit ${brand.name}`}
                        onClick={() =>
                          setEdit({
                            brand,
                            name: brand.name,
                            logoUrl: brand.logoUrl ?? "",
                            description: brand.description ?? "",
                          })
                        }
                      >
                        <Pencil aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-destructive"
                        aria-label={`Delete ${brand.name}`}
                        onClick={() => setDeleting(brand)}
                      >
                        <Trash2 aria-hidden />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <Dialog open={edit !== null} onOpenChange={(open) => !open && setEdit(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{edit?.brand ? "Edit brand" : "New brand"}</DialogTitle>
          </DialogHeader>
          {edit && (
            <form
              className="flex flex-col gap-4"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                if (edit.name.trim() === "") {
                  toast.error("Enter a name");
                  return;
                }
                saveMutation.mutate(edit);
              }}
            >
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="brand-name">Name</Label>
                <Input
                  id="brand-name"
                  value={edit.name}
                  maxLength={255}
                  onChange={(e) => setEdit({ ...edit, name: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="brand-logo">Logo URL</Label>
                <Input
                  id="brand-logo"
                  type="url"
                  placeholder="https://…/logo.png"
                  value={edit.logoUrl}
                  onChange={(e) => setEdit({ ...edit, logoUrl: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="brand-desc">Description</Label>
                <Textarea
                  id="brand-desc"
                  rows={3}
                  value={edit.description}
                  onChange={(e) => setEdit({ ...edit, description: e.target.value })}
                />
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setEdit(null)} disabled={saveMutation.isPending}>
                  Cancel
                </Button>
                <Button type="submit" disabled={saveMutation.isPending}>
                  {saveMutation.isPending ? "Saving…" : edit.brand ? "Save" : "Create"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete “{deleting?.name}”?</DialogTitle>
            <DialogDescription>
              Products keep everything else — their brand field is simply
              cleared, and promotions targeting only this brand are switched
              off.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(null)} disabled={deleteMutation.isPending}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={deleteMutation.isPending}
              onClick={() => deleting && deleteMutation.mutate(deleting.id)}
            >
              {deleteMutation.isPending ? "Deleting…" : "Delete brand"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
