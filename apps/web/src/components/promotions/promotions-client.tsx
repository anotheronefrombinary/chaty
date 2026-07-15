"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BadgePercent, Pencil, Plus, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";

import { CatalogNav } from "@/components/products/catalog-nav";
import { PromotionDialog } from "@/components/promotions/promotion-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  appliesToNothing,
  deletePromotion,
  listPromotions,
  patchPromotion,
  promoSummary,
  promoWindowStatus,
  type Promotion,
} from "@/lib/promotions";

function WindowBadge({ promotion }: { promotion: Promotion }) {
  const status = promoWindowStatus(promotion.startsAt, promotion.endsAt, new Date());
  if (status === "always") return <Badge variant="outline">Always on</Badge>;
  if (status === "live") return <Badge variant="success">Live</Badge>;
  if (status === "scheduled") return <Badge variant="warning">Scheduled</Badge>;
  return <Badge variant="secondary">Expired</Badge>;
}

export function PromotionsClient() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["promotions"], queryFn: listPromotions });
  const items = query.data?.items ?? [];

  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<Promotion | null>(null);
  const [deleting, setDeleting] = React.useState<Promotion | null>(null);

  const toggleMutation = useMutation({
    mutationFn: (promotion: Promotion) =>
      patchPromotion(promotion.id, {
        name: promotion.name,
        code: promotion.code,
        type: promotion.type,
        config: promotion.config,
        appliesTo: promotion.appliesTo,
        startsAt: promotion.startsAt,
        endsAt: promotion.endsAt,
        active: !promotion.active,
      }),
    // Optimistic — a toggle should feel instant; rolled back on error.
    onMutate: async (promotion) => {
      await queryClient.cancelQueries({ queryKey: ["promotions"] });
      const previous = queryClient.getQueryData<{ items: Promotion[] }>(["promotions"]);
      queryClient.setQueryData<{ items: Promotion[] }>(["promotions"], (old) =>
        old
          ? {
              items: old.items.map((p) =>
                p.id === promotion.id ? { ...p, active: !p.active } : p,
              ),
            }
          : old,
      );
      return { previous };
    },
    onError: (error, _promotion, context) => {
      if (context?.previous) queryClient.setQueryData(["promotions"], context.previous);
      toast.error(error instanceof Error ? error.message : "Could not update promotion");
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["promotions"] }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deletePromotion(id),
    onSuccess: async () => {
      toast.success("Promotion deleted");
      setDeleting(null);
      await queryClient.invalidateQueries({ queryKey: ["promotions"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not delete promotion");
    },
  });

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Promotions</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Discounts your agent can cite and apply to order previews — never
            invented, always from here.
          </p>
        </div>
        <Button
          variant="brand"
          onClick={() => {
            setEditing(null);
            setDialogOpen(true);
          }}
        >
          <Plus aria-hidden />
          New promotion
        </Button>
      </div>

      <CatalogNav />

      {query.isPending ? (
        <Card>
          <CardContent className="flex flex-col gap-2 py-4">
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </CardContent>
        </Card>
      ) : items.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
            <BadgePercent className="size-10 text-muted-foreground" aria-hidden />
            <div>
              <p className="font-medium">No promotions yet</p>
              <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                Create a discount and your agent starts quoting it in the same
                minute — percent off, buy-X-get-Y, cart discounts, free
                shipping.
              </p>
            </div>
            <Button
              variant="brand"
              className="mt-2"
              onClick={() => {
                setEditing(null);
                setDialogOpen(true);
              }}
            >
              <Plus aria-hidden />
              New promotion
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-16">Active</TableHead>
                <TableHead>Name</TableHead>
                <TableHead>Deal</TableHead>
                <TableHead>Code</TableHead>
                <TableHead>Window</TableHead>
                <TableHead className="w-24" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((promotion) => (
                <TableRow key={promotion.id}>
                  <TableCell>
                    <Checkbox
                      aria-label={`${promotion.name} active`}
                      checked={promotion.active}
                      onChange={() => toggleMutation.mutate(promotion)}
                    />
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{promotion.name}</span>
                      {appliesToNothing(promotion) && (
                        <Badge variant="warning" className="gap-1">
                          <TriangleAlert className="size-3" aria-hidden />
                          Applies to nothing
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="tabular-nums">
                    {promoSummary(promotion.type, promotion.config)}
                  </TableCell>
                  <TableCell>
                    {promotion.code ? (
                      <code className="rounded-sm bg-accent px-1.5 py-0.5 text-xs">
                        {promotion.code}
                      </code>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <WindowBadge promotion={promotion} />
                  </TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-0.5">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`Edit ${promotion.name}`}
                        onClick={() => {
                          setEditing(promotion);
                          setDialogOpen(true);
                        }}
                      >
                        <Pencil aria-hidden />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-destructive"
                        aria-label={`Delete ${promotion.name}`}
                        onClick={() => setDeleting(promotion)}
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

      <PromotionDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) setEditing(null);
        }}
        promotion={editing}
      />

      <Dialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Delete “{deleting?.name}”?</DialogTitle>
            <DialogDescription>
              The agent stops citing it immediately. Orders that already
              recorded this promotion keep their adjustments.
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
              {deleteMutation.isPending ? "Deleting…" : "Delete promotion"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
