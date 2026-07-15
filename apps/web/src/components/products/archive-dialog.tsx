"use client";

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
import { setProductStatus, type AdminProduct } from "@/lib/products";

interface ArchiveDialogProps {
  product: AdminProduct | null;
  onOpenChange: (open: boolean) => void;
}

export function ArchiveDialog({ product, onOpenChange }: ArchiveDialogProps) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (id: string) => setProductStatus(id, "archived"),
    onSuccess: async () => {
      toast.success("Product archived");
      onOpenChange(false);
      await queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not archive");
    },
  });
  return (
    <Dialog open={product !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Archive product?</DialogTitle>
          <DialogDescription>
            “{product?.name}” disappears from your agent's answers, search, and
            the widget immediately. Order history is kept, and you can restore
            it any time by setting the status back to Active.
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
            {mutation.isPending ? "Archiving…" : "Archive"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
