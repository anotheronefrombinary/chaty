"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Languages, Plus, RotateCcw, X } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { getTenant } from "@/lib/tenant";
import {
  deleteTranslation,
  groupTranslations,
  listTranslations,
  LOCALE_RE,
  putTranslation,
  readTenantLocales,
  saveTenantLocales,
  type TranslationField,
} from "@/lib/translations";
import type { EditorCardProps } from "./product-editor";

function LocalesEditor({ locales }: { locales: string[] }) {
  const queryClient = useQueryClient();
  const [input, setInput] = React.useState("");
  const mutation = useMutation({
    mutationFn: saveTenantLocales,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["tenant"] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not save languages");
    },
  });
  function add() {
    const locale = input.trim().toLowerCase();
    if (!LOCALE_RE.test(locale)) {
      toast.error("Use a short language tag like ka, ru, or pt-br");
      return;
    }
    if (locales.includes(locale)) return;
    if (locales.length >= 10) {
      toast.error("Up to 10 languages");
      return;
    }
    mutation.mutate([...locales, locale]);
    setInput("");
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {locales.map((locale) => (
        <Badge key={locale} variant="outline" className="gap-1 uppercase">
          {locale}
          <button
            type="button"
            aria-label={`Remove ${locale}`}
            disabled={mutation.isPending}
            onClick={() => mutation.mutate(locales.filter((l) => l !== locale))}
            className="cursor-pointer rounded-sm outline-none hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-3" aria-hidden />
          </button>
        </Badge>
      ))}
      <Input
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            add();
          }
        }}
        placeholder="ka"
        aria-label="Add a language tag"
        className="h-7 w-20"
      />
      <Button variant="outline" size="sm" onClick={add} disabled={mutation.isPending}>
        <Plus aria-hidden />
        Add
      </Button>
    </div>
  );
}

function FieldRow({
  productId,
  locale,
  field,
  sourceText,
  row,
}: {
  productId: string;
  locale: string;
  field: TranslationField;
  sourceText: string;
  row?: { text: string; source: "machine" | "manual" };
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState("");
  const key = { entityType: "product" as const, entityId: productId, locale, field };

  const putMutation = useMutation({
    mutationFn: () => putTranslation({ ...key, text: draft.trim() }),
    onSuccess: async () => {
      toast.success("Override saved");
      setEditing(false);
      await queryClient.invalidateQueries({ queryKey: ["translations", productId] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not save override");
    },
  });
  const revertMutation = useMutation({
    mutationFn: () => deleteTranslation(key),
    onSuccess: async () => {
      toast.success("Reverted — machine translation regenerates on the next run");
      await queryClient.invalidateQueries({ queryKey: ["translations", productId] });
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Could not revert");
    },
  });

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium capitalize text-muted-foreground">{field}</span>
        {row && (
          <Badge variant={row.source === "manual" ? "brand" : "outline"}>
            {row.source === "manual" ? "Manual" : "Machine"}
          </Badge>
        )}
        <span className="ml-auto flex gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setDraft(row?.text ?? "");
              setEditing(true);
            }}
          >
            Override
          </Button>
          {row?.source === "manual" && (
            <Button
              variant="ghost"
              size="sm"
              disabled={revertMutation.isPending}
              onClick={() => revertMutation.mutate()}
            >
              <RotateCcw aria-hidden />
              Revert
            </Button>
          )}
        </span>
      </div>
      {editing ? (
        <div className="flex flex-col gap-2">
          <Textarea
            rows={field === "description" ? 4 : 2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            aria-label={`${locale} ${field} override`}
            placeholder={sourceText}
          />
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={draft.trim() === "" || putMutation.isPending}
              onClick={() => putMutation.mutate()}
            >
              {putMutation.isPending ? "Saving…" : "Save override"}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : row ? (
        <p className="text-sm">{row.text}</p>
      ) : (
        <p className="text-sm text-muted-foreground">
          Not translated yet — machine translation runs after the next save or
          nightly reconcile.
        </p>
      )}
    </div>
  );
}

export function CardTranslations({ product }: EditorCardProps) {
  const tenantQuery = useQuery({ queryKey: ["tenant"], queryFn: getTenant, staleTime: 60_000 });
  const locales = readTenantLocales(tenantQuery.data?.tenant.settings);

  const translationsQuery = useQuery({
    queryKey: ["translations", product?.id],
    queryFn: () => listTranslations("product", product!.id),
    enabled: product !== null && locales.length > 0,
  });

  if (!product) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Translations</CardTitle>
          <CardDescription>Available after the first save.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const grouped = groupTranslations(translationsQuery.data?.translations ?? [], locales);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Languages className="size-4" aria-hidden />
          Translations
        </CardTitle>
        <CardDescription>
          Machine translations are generated per enabled language; your manual
          overrides are never overwritten.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <p className="text-xs font-medium text-muted-foreground">Enabled languages</p>
          <LocalesEditor locales={locales} />
        </div>

        {locales.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Add a language above to start translating your catalog — the agent
            answers customers in the language they write in.
          </p>
        ) : translationsQuery.isPending ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : (
          [...grouped.entries()].map(([locale, fields]) => (
            <div key={locale} className="flex flex-col gap-3 rounded-lg border border-border p-3">
              <p className="text-sm font-semibold uppercase">{locale}</p>
              <FieldRow
                productId={product.id}
                locale={locale}
                field="name"
                sourceText={product.name}
                row={fields.name}
              />
              <FieldRow
                productId={product.id}
                locale={locale}
                field="description"
                sourceText={product.description ?? ""}
                row={fields.description}
              />
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}
