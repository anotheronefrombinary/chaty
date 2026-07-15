"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronUp, CornerDownRight, FolderTree, Pencil, Plus, Trash2 } from "lucide-react";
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
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  createCategory,
  deleteCategory,
  listCategories,
  patchCategory,
  type CategoryNode,
} from "@/lib/catalog";
import {
  descendantIds,
  flattenTree,
  MAX_CATEGORY_DEPTH,
  type FlatCategory,
} from "@/lib/catalog-tree";
import { SOURCE_LABELS } from "@/lib/products";
import { cn } from "@/lib/utils";

interface EditState {
  mode: "create" | "edit";
  category: FlatCategory | null; // null for create
  name: string;
  parentId: string;
}

export function CategoriesClient() {
  const queryClient = useQueryClient();
  const treeQuery = useQuery({ queryKey: ["categories"], queryFn: listCategories });
  const tree = React.useMemo(() => treeQuery.data?.tree ?? [], [treeQuery.data]);
  const flat = React.useMemo(() => flattenTree(tree), [tree]);

  const [edit, setEdit] = React.useState<EditState | null>(null);
  const [deleting, setDeleting] = React.useState<FlatCategory | null>(null);
  const [dragCatId, setDragCatId] = React.useState<string | null>(null);

  async function invalidate() {
    await queryClient.invalidateQueries({ queryKey: ["categories"] });
  }
  const saveMutation = useMutation({
    mutationFn: (state: EditState) =>
      state.mode === "create"
        ? createCategory({
            name: state.name.trim(),
            parentId: state.parentId === "" ? null : state.parentId,
          })
        : patchCategory(state.category!.id, {
            name: state.name.trim(),
            parentId: state.parentId === "" ? null : state.parentId,
          }),
    onSuccess: async (_saved, state) => {
      toast.success(state.mode === "create" ? "Category created" : "Category saved");
      setEdit(null);
      await invalidate();
    },
    onError: (error) => {
      // 422 = cycle/depth rejection from the tree service (§1) — show verbatim.
      toast.error(error instanceof Error ? error.message : "Could not save category");
    },
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteCategory(id),
    onSuccess: async () => {
      toast.success("Category deleted — its subcategories moved up");
      setDeleting(null);
      await invalidate();
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not delete category");
    },
  });
  const reorderMutation = useMutation({
    mutationFn: ({ id, position }: { id: string; position: number }) =>
      patchCategory(id, { position }),
    onSuccess: invalidate,
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not reorder");
    },
  });

  /** Order within parent (§7): position swap shared by drag-drop and the keyboard buttons. */
  function swapPositions(a: FlatCategory, b: FlatCategory) {
    reorderMutation.mutate({ id: a.id, position: b.position });
    reorderMutation.mutate({ id: b.id, position: a.position });
  }
  function move(category: FlatCategory, delta: -1 | 1) {
    const siblings = flat.filter((c) => c.parentId === category.parentId);
    const index = siblings.findIndex((c) => c.id === category.id);
    const neighbor = siblings[index + delta];
    if (neighbor) swapPositions(category, neighbor);
  }

  const deletingChildren = deleting
    ? flat.filter((c) => c.parentId === deleting.id).length
    : 0;

  /** Valid new parents: not self, not own descendants, not deeper than the cap allows. */
  const parentOptions = React.useMemo(() => {
    if (!edit) return flat;
    if (edit.mode === "create") return flat.filter((c) => c.depth < MAX_CATEGORY_DEPTH - 1);
    const forbidden = descendantIds(tree, edit.category!.id);
    return flat.filter(
      (c) =>
        c.id !== edit.category!.id &&
        !forbidden.has(c.id) &&
        c.depth < MAX_CATEGORY_DEPTH - 1,
    );
  }, [edit, flat, tree]);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Categories</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            The tree your customers and agent browse — up to {MAX_CATEGORY_DEPTH} levels deep.
          </p>
        </div>
        <Button
          variant="brand"
          onClick={() => setEdit({ mode: "create", category: null, name: "", parentId: "" })}
        >
          <Plus aria-hidden />
          New category
        </Button>
      </div>

      <CatalogNav />

      {treeQuery.isPending ? (
        <Card>
          <CardContent className="flex flex-col gap-2 py-4">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </CardContent>
        </Card>
      ) : flat.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
            <FolderTree className="size-10 text-muted-foreground" aria-hidden />
            <div>
              <p className="font-medium">No categories yet</p>
              <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                Categories arrive automatically from your store sync, or start
                the tree yourself.
              </p>
            </div>
            <Button
              variant="brand"
              className="mt-2"
              onClick={() => setEdit({ mode: "create", category: null, name: "", parentId: "" })}
            >
              <Plus aria-hidden />
              New category
            </Button>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="flex flex-col py-3">
            <ul className="flex flex-col">
              {flat.map((category) => {
                const siblings = flat.filter((c) => c.parentId === category.parentId);
                const siblingIndex = siblings.findIndex((c) => c.id === category.id);
                return (
                  <li
                    key={category.id}
                    draggable
                    onDragStart={() => setDragCatId(category.id)}
                    onDragOver={(e) => {
                      // Drops allowed only between SIBLINGS — reparenting goes
                      // through the edit dialog's parent select (tree service 422s guard it).
                      const dragged = flat.find((c) => c.id === dragCatId);
                      if (dragged && dragged.parentId === category.parentId) e.preventDefault();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const dragged = flat.find((c) => c.id === dragCatId);
                      if (dragged && dragged.id !== category.id && dragged.parentId === category.parentId) {
                        swapPositions(dragged, category);
                      }
                      setDragCatId(null);
                    }}
                    onDragEnd={() => setDragCatId(null)}
                    className={cn(
                      "group flex cursor-grab items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent/50 active:cursor-grabbing",
                      dragCatId === category.id && "opacity-50",
                    )}
                    style={{ paddingLeft: `${8 + category.depth * 24}px` }}
                  >
                    {category.depth > 0 && (
                      <CornerDownRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    )}
                    <span className="min-w-0 truncate text-sm font-medium">{category.name}</span>
                    <Badge variant="outline" className="tabular-nums">
                      {category.productCount}
                    </Badge>
                    {category.source !== "manual" && (
                      <Badge variant="outline">{SOURCE_LABELS[category.source] ?? category.source}</Badge>
                    )}
                    <span className="ml-auto flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`Move ${category.name} up`}
                        disabled={siblingIndex <= 0 || reorderMutation.isPending}
                        onClick={() => move(category, -1)}
                      >
                        <ChevronUp aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`Move ${category.name} down`}
                        disabled={siblingIndex >= siblings.length - 1 || reorderMutation.isPending}
                        onClick={() => move(category, 1)}
                      >
                        <ChevronDown aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`Edit ${category.name}`}
                        onClick={() =>
                          setEdit({
                            mode: "edit",
                            category,
                            name: category.name,
                            parentId: category.parentId ?? "",
                          })
                        }
                      >
                        <Pencil aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-destructive"
                        aria-label={`Delete ${category.name}`}
                        onClick={() => setDeleting(category)}
                      >
                        <Trash2 aria-hidden />
                      </Button>
                    </span>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}

      {/* Create / edit dialog (rename + reparent via parent select) */}
      <Dialog open={edit !== null} onOpenChange={(open) => !open && setEdit(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{edit?.mode === "create" ? "New category" : "Edit category"}</DialogTitle>
            {edit?.mode === "edit" && (
              <DialogDescription>
                Renames update product data everywhere; moving a subtree keeps
                all product links.
              </DialogDescription>
            )}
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
                <Label htmlFor="cat-name">Name</Label>
                <Input
                  id="cat-name"
                  value={edit.name}
                  maxLength={120}
                  onChange={(e) => setEdit({ ...edit, name: e.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="cat-parent">Parent</Label>
                <Select
                  id="cat-parent"
                  value={edit.parentId}
                  onChange={(e) => setEdit({ ...edit, parentId: e.target.value })}
                >
                  <option value="">Top level</option>
                  {parentOptions.map((c) => (
                    <option key={c.id} value={c.id}>
                      {"  ".repeat(c.depth)}
                      {c.name}
                    </option>
                  ))}
                </Select>
                <p className="text-xs text-muted-foreground">
                  A category can't move into its own subtree, and the tree is
                  capped at {MAX_CATEGORY_DEPTH} levels.
                </p>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setEdit(null)} disabled={saveMutation.isPending}>
                  Cancel
                </Button>
                <Button type="submit" disabled={saveMutation.isPending}>
                  {saveMutation.isPending ? "Saving…" : edit.mode === "create" ? "Create" : "Save"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Delete dialog — §1 semantics spelled out */}
      <Dialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete “{deleting?.name}”?</DialogTitle>
            <DialogDescription>
              <span className="tabular-nums">{deleting?.productCount ?? 0}</span>{" "}
              {deleting?.productCount === 1 ? "product is" : "products are"} in this
              category — they keep their other categories.
              {deletingChildren > 0 && (
                <>
                  {" "}
                  Its <span className="tabular-nums">{deletingChildren}</span>{" "}
                  {deletingChildren === 1 ? "subcategory moves" : "subcategories move"}{" "}
                  up one level.
                </>
              )}{" "}
              Promotions targeting only this category are switched off.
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
              {deleteMutation.isPending ? "Deleting…" : "Delete category"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
