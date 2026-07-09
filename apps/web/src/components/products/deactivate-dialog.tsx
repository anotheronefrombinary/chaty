"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { deactivateProduct, type AdminProduct } from "@/lib/products";

interface DeactivateDialogProps {
  product: AdminProduct | null;
  onOpenChange: (open: boolean) => void;
}

export function DeactivateDialog({
  product,
  onOpenChange,
}: DeactivateDialogProps) {
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: (id: string) => deactivateProduct(id),
    onSuccess: async () => {
      toast.success("Product deactivated");
      onOpenChange(false);
      await queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : "Could not deactivate",
      );
    },
  });

  return (
    <Dialog open={product !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Deactivate product?</DialogTitle>
          <DialogDescription>
            “{product?.name}” will disappear from your agent&apos;s answers and
            search immediately. Its data and history are kept, and you can
            reactivate it later by editing the product.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={mutation.isPending}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={mutation.isPending}
            onClick={() => {
              if (product) mutation.mutate(product.id);
            }}
          >
            {mutation.isPending ? "Deactivating…" : "Deactivate"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
