"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Plus } from "lucide-react";
import { toast } from "sonner";

import { AddDocumentDialog } from "@/components/knowledge/add-document-dialog";
import { DeleteDocumentDialog } from "@/components/knowledge/delete-document-dialog";
import { DocumentsTable } from "@/components/knowledge/documents-table";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  isDocumentBusy,
  listDocuments,
  refreshDocument,
  type AdminDocument,
} from "@/lib/documents";

/** Poll while any document is pending/syncing so statuses go live (§15.2). */
const POLL_INTERVAL_MS = 3_000;

export function KnowledgeClient() {
  const queryClient = useQueryClient();
  const [addOpen, setAddOpen] = React.useState(false);
  const [deleting, setDeleting] = React.useState<AdminDocument | null>(null);

  const query = useQuery({
    queryKey: ["documents"],
    queryFn: listDocuments,
    // Live status updates: keep polling only while the worker owns a document.
    refetchInterval: (q) =>
      q.state.data?.some(isDocumentBusy) ? POLL_INTERVAL_MS : false,
  });

  const refreshMutation = useMutation({
    mutationFn: (doc: AdminDocument) => refreshDocument(doc.id),
    onSuccess: async () => {
      toast.success("Refresh queued");
      await queryClient.invalidateQueries({ queryKey: ["documents"] });
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : "Could not refresh",
      );
    },
  });

  const documents = query.data ?? [];
  const isEmpty = query.isSuccess && documents.length === 0;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Knowledge</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Everything your agent knows about your business.
          </p>
        </div>
        <Button onClick={() => setAddOpen(true)}>
          <Plus aria-hidden />
          Add knowledge
        </Button>
      </div>

      {isEmpty ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
            <BookOpen className="size-10 text-muted-foreground" aria-hidden />
            <div>
              <p className="font-medium">Nothing here yet</p>
              <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                Add your website, upload a PDF, or paste your policies — your
                agent can only answer from what you give it.
              </p>
            </div>
            <Button className="mt-2" onClick={() => setAddOpen(true)}>
              <Plus aria-hidden />
              Add knowledge
            </Button>
          </CardContent>
        </Card>
      ) : query.isError ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
            <p className="text-sm text-destructive">
              {query.error instanceof Error
                ? query.error.message
                : "Failed to load documents"}
            </p>
            <Button variant="outline" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </CardContent>
        </Card>
      ) : (
        <DocumentsTable
          data={documents}
          isLoading={query.isPending}
          isFetching={query.isFetching}
          refreshingId={
            refreshMutation.isPending
              ? (refreshMutation.variables?.id ?? null)
              : null
          }
          onRefresh={(doc) => refreshMutation.mutate(doc)}
          onDelete={setDeleting}
        />
      )}

      <AddDocumentDialog open={addOpen} onOpenChange={setAddOpen} />
      <DeleteDocumentDialog
        document={deleting}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
      />
    </div>
  );
}
