"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  FileText,
  FileUp,
  Globe,
  MessageCircleQuestionMark,
  Type,
} from "lucide-react";
import { toast } from "sonner";

import { FormField } from "@/components/form-field";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  createDocument,
  MAX_PDF_BYTES,
  uploadPdfDocument,
  type CreateDocumentPayload,
} from "@/lib/documents";
import { cn } from "@/lib/utils";

type SourceTab = "url" | "pdf" | "text" | "faq";

const TABS: {
  key: SourceTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { key: "url", label: "Website URL", icon: Globe },
  { key: "pdf", label: "Upload PDF", icon: FileText },
  { key: "text", label: "Paste text", icon: Type },
  { key: "faq", label: "FAQ", icon: MessageCircleQuestionMark },
];

const FAQ_PLACEHOLDER = `Q: How long does delivery take?
A: 2–4 working days anywhere in Georgia.

Q: Can I return an item?
A: Yes — within 14 days, unworn, with the receipt.`;

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

interface AddDocumentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function AddDocumentDialog({
  open,
  onOpenChange,
}: AddDocumentDialogProps) {
  const queryClient = useQueryClient();

  const [tab, setTab] = React.useState<SourceTab>("url");
  const [url, setUrl] = React.useState("");
  const [file, setFile] = React.useState<File | null>(null);
  const [fileError, setFileError] = React.useState<string | null>(null);
  const [dragOver, setDragOver] = React.useState(false);
  const [textTitle, setTextTitle] = React.useState("");
  const [textContent, setTextContent] = React.useState("");
  const [faqTitle, setFaqTitle] = React.useState("");
  const [faqContent, setFaqContent] = React.useState("");

  const reset = React.useCallback(() => {
    setTab("url");
    setUrl("");
    setFile(null);
    setFileError(null);
    setDragOver(false);
    setTextTitle("");
    setTextContent("");
    setFaqTitle("");
    setFaqContent("");
  }, []);

  const onCreated = React.useCallback(async () => {
    toast.success("Added — processing has started");
    onOpenChange(false);
    reset();
    await queryClient.invalidateQueries({ queryKey: ["documents"] });
  }, [onOpenChange, queryClient, reset]);

  const createMutation = useMutation({
    mutationFn: (payload: CreateDocumentPayload) => createDocument(payload),
    onSuccess: onCreated,
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not add");
    },
  });

  const uploadMutation = useMutation({
    mutationFn: (pdf: File) => uploadPdfDocument(pdf),
    onSuccess: onCreated,
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Upload failed");
    },
  });

  const pending = createMutation.isPending || uploadMutation.isPending;

  function acceptFile(candidate: File) {
    setFileError(null);
    const looksPdf =
      candidate.type === "application/pdf" ||
      candidate.name.toLowerCase().endsWith(".pdf");
    if (!looksPdf) {
      setFileError("Only PDF files are supported.");
      return;
    }
    if (candidate.size > MAX_PDF_BYTES) {
      setFileError(
        `That file is ${(candidate.size / (1024 * 1024)).toFixed(1)} MB — the limit is 15 MB.`,
      );
      return;
    }
    setFile(candidate);
  }

  const canSubmit = (() => {
    switch (tab) {
      case "url":
        return isValidHttpUrl(url.trim());
      case "pdf":
        return file !== null;
      case "text":
        return textTitle.trim() !== "" && textContent.trim() !== "";
      case "faq":
        return faqTitle.trim() !== "" && faqContent.trim() !== "";
    }
  })();

  function submit() {
    if (!canSubmit || pending) return;
    switch (tab) {
      case "url":
        createMutation.mutate({ type: "url", sourceUrl: url.trim() });
        break;
      case "pdf":
        if (file) uploadMutation.mutate(file);
        break;
      case "text":
        createMutation.mutate({
          type: "text",
          title: textTitle.trim(),
          content: textContent,
        });
        break;
      case "faq":
        createMutation.mutate({
          type: "faq",
          title: faqTitle.trim(),
          content: faqContent,
        });
        break;
    }
  }

  function handleOpenChange(next: boolean) {
    onOpenChange(next);
    if (!next) reset();
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-xl" disableOutsideClose={pending}>
        <DialogHeader>
          <DialogTitle>Add knowledge</DialogTitle>
          <DialogDescription>
            Give your agent something to answer from — a website, a PDF,
            pasted text, or an FAQ.
          </DialogDescription>
        </DialogHeader>

        <div
          role="tablist"
          aria-label="Knowledge source"
          className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1 sm:grid-cols-4"
        >
          {TABS.map(({ key, label, icon: Icon }) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
              className={cn(
                "flex cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                tab === key
                  ? "bg-card text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon className="size-3.5 shrink-0" aria-hidden />
              {label}
            </button>
          ))}
        </div>

        {tab === "url" && (
          <FormField
            label="Website URL"
            htmlFor="doc-url"
            hint="We crawl up to 50 pages under this address (sitemap first), then re-crawl weekly."
            {...(url.trim() !== "" && !isValidHttpUrl(url.trim())
              ? { error: "Enter a full http(s) address, e.g. https://myshop.ge" }
              : {})}
          >
            <Input
              id="doc-url"
              type="url"
              inputMode="url"
              placeholder="https://myshop.ge"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              autoFocus
            />
          </FormField>
        )}

        {tab === "pdf" && (
          <div className="flex flex-col gap-2">
            <label
              htmlFor="doc-pdf"
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                const dropped = e.dataTransfer.files?.[0];
                if (dropped) acceptFile(dropped);
              }}
              className={cn(
                "flex cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed p-8 text-center transition-colors",
                dragOver
                  ? "border-ring bg-accent/50"
                  : "border-border hover:bg-accent/40",
              )}
            >
              <FileUp className="size-8 text-muted-foreground" aria-hidden />
              {file ? (
                <>
                  <span className="max-w-full truncate text-sm font-medium">
                    {file.name}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {(file.size / (1024 * 1024)).toFixed(1)} MB — click or drop
                    to replace
                  </span>
                </>
              ) : (
                <>
                  <span className="text-sm font-medium">
                    Drop a PDF here, or click to choose
                  </span>
                  <span className="text-xs text-muted-foreground">
                    Up to 15 MB. Text-based PDFs only — scanned images can’t be
                    read yet.
                  </span>
                </>
              )}
              <input
                id="doc-pdf"
                type="file"
                accept="application/pdf,.pdf"
                className="sr-only"
                onChange={(event) => {
                  const chosen = event.target.files?.[0];
                  if (chosen) acceptFile(chosen);
                  event.target.value = "";
                }}
              />
            </label>
            {fileError && (
              <p role="alert" className="text-sm text-destructive">
                {fileError}
              </p>
            )}
          </div>
        )}

        {tab === "text" && (
          <div className="flex flex-col gap-3">
            <FormField label="Title" htmlFor="doc-text-title">
              <Input
                id="doc-text-title"
                placeholder="Delivery & returns policy"
                maxLength={300}
                value={textTitle}
                onChange={(e) => setTextTitle(e.target.value)}
                autoFocus
              />
            </FormField>
            <FormField
              label="Text"
              htmlFor="doc-text-content"
              hint="Paste anything your agent should know — policies, about text, size guides."
            >
              <Textarea
                id="doc-text-content"
                rows={8}
                value={textContent}
                onChange={(e) => setTextContent(e.target.value)}
              />
            </FormField>
          </div>
        )}

        {tab === "faq" && (
          <div className="flex flex-col gap-3">
            <FormField label="Title" htmlFor="doc-faq-title">
              <Input
                id="doc-faq-title"
                placeholder="Shipping FAQ"
                maxLength={300}
                value={faqTitle}
                onChange={(e) => setFaqTitle(e.target.value)}
                autoFocus
              />
            </FormField>
            <FormField
              label="Questions & answers"
              htmlFor="doc-faq-content"
              hint="One pair per block: a line starting with “Q:”, then its “A:”. Each pair becomes one searchable chunk."
            >
              <Textarea
                id="doc-faq-content"
                rows={8}
                placeholder={FAQ_PLACEHOLDER}
                value={faqContent}
                onChange={(e) => setFaqContent(e.target.value)}
              />
            </FormField>
          </div>
        )}

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => handleOpenChange(false)}
            disabled={pending}
          >
            Cancel
          </Button>
          <Button onClick={submit} disabled={!canSubmit || pending}>
            {pending ? "Adding…" : "Add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
