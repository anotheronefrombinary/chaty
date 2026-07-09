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
import { deleteDocument, type AdminDocument } from "@/lib/documents";

interface DeleteDocumentDialogProps {
  document: AdminDocument | null;
  onOpenChange: (open: boolean) => void;
}

export function DeleteDocumentDialog({
  document,
  onOpenChange,
}: DeleteDocumentDialogProps) {
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: (id: string) => deleteDocument(id),
    onSuccess: async () => {
      toast.success("Document deleted");
      onOpenChange(false);
      await queryClient.invalidateQueries({ queryKey: ["documents"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not delete");
    },
  });

  const name = document?.title || document?.sourceUrl || "this document";

  return (
    <Dialog open={document !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Delete document?</DialogTitle>
          <DialogDescription>
            “{name}” and its {document?.chunkCount ?? 0} knowledge chunks will
            be removed immediately — your agent stops answering from it. This
            cannot be undone.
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
              if (document) mutation.mutate(document.id);
            }}
          >
            {mutation.isPending ? "Deleting…" : "Delete"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
