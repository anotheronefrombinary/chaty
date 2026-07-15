"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { Route } from "next";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { useForm, type UseFormReturn } from "react-hook-form";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  createProduct,
  getProductById,
  updateProduct,
  type AdminProduct,
} from "@/lib/products";
import { CardAttributes } from "./card-attributes";
import { CardEssentials } from "./card-essentials";
import { CardInventory } from "./card-inventory";
import { CardMedia } from "./card-media";
import { CardOrganization } from "./card-organization";
import { CardPricing } from "./card-pricing";
import { CardRelated } from "./card-related";
import { CardSeo } from "./card-seo";
import { CardShipping } from "./card-shipping";
import { CardTranslations } from "./card-translations";
import { CardVariants } from "./card-variants";
import { SyncedBanner } from "./synced-banner";
import {
  buildCreatePayload,
  buildPatchPayload,
  newProductValues,
  productEditorSchema,
  valuesFromProduct,
  type ProductEditorValues,
} from "./form-model";

/** Every editor card receives exactly this. */
export interface EditorCardProps {
  form: UseFormReturn<ProductEditorValues>;
  /** null in create mode (Media stages URLs; Related/Translations show a save-first note). */
  product: AdminProduct | null;
}

function EditorSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[2fr_1fr]">
      <div className="flex flex-col gap-5">
        <Skeleton className="h-56 w-full" />
        <Skeleton className="h-72 w-full" />
        <Skeleton className="h-56 w-full" />
      </div>
      <div className="flex flex-col gap-5">
        <Skeleton className="h-64 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    </div>
  );
}

export function ProductEditor({ productId }: { productId: string | null }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const isEdit = productId !== null;

  const productQuery = useQuery({
    queryKey: ["product", productId],
    queryFn: () => getProductById(productId!),
    enabled: isEdit,
  });
  const product = productQuery.data ?? null;

  const form = useForm<ProductEditorValues>({
    resolver: zodResolver(productEditorSchema),
    defaultValues: newProductValues(),
  });
  const { formState, reset, handleSubmit } = form;

  // Hydrate once the product arrives (and after each save's refetch).
  React.useEffect(() => {
    if (product) reset(valuesFromProduct(product));
  }, [product, reset]);

  const saveMutation = useMutation({
    mutationFn: async (values: ProductEditorValues) => {
      const opts = {
        applyShippingToAllVariants:
          values.productType !== "variable" ||
          !!(
            formState.dirtyFields.weightG ||
            formState.dirtyFields.lengthMm ||
            formState.dirtyFields.widthMm ||
            formState.dirtyFields.heightMm
          ),
        applyBackorderToAllVariants:
          values.productType !== "variable" || !!formState.dirtyFields.backorder,
      };
      if (isEdit) {
        return updateProduct(productId, buildPatchPayload(values, opts));
      }
      // Create-then-patch composite (§6 extends PATCH, not POST): POST the
      // basics, then PATCH the v1.3 surface onto the new id.
      const created = await createProduct(buildCreatePayload(values));
      try {
        return await updateProduct(created.id, buildPatchPayload(values, opts));
      } catch (error) {
        // The product EXISTS — land the merchant on it instead of losing work.
        toast.error(
          error instanceof Error
            ? `Saved the basics, but some details failed: ${error.message}`
            : "Saved the basics, but some details failed — review and save again.",
        );
        return created;
      }
    },
    onSuccess: async (saved) => {
      toast.success(isEdit ? "Product saved" : "Product created");
      await queryClient.invalidateQueries({ queryKey: ["products"] });
      queryClient.setQueryData(["product", saved.id], saved);
      if (!isEdit) {
        router.replace(`/products/${saved.id}` as Route);
      } else {
        reset(valuesFromProduct(saved));
      }
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : "Could not save the product",
      );
    },
  });

  if (isEdit && productQuery.isPending) {
    return (
      <div className="flex flex-col gap-5">
        <Skeleton className="h-9 w-64" />
        <EditorSkeleton />
      </div>
    );
  }
  if (isEdit && productQuery.isError) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
          <p className="text-sm text-destructive">
            {productQuery.error instanceof Error
              ? productQuery.error.message
              : "Product not found"}
          </p>
          <Button variant="outline" onClick={() => router.push("/products" as Route)}>
            Back to products
          </Button>
        </CardContent>
      </Card>
    );
  }

  const status = form.watch("status");

  return (
    <form
      onSubmit={handleSubmit(
        (values) => saveMutation.mutate(values),
        () => toast.error("Fix the highlighted fields first"),
      )}
      noValidate
      className="flex flex-col gap-5"
    >
      {/* Sticky action header — the save button is the view's ONE filled accent. */}
      <div className="sticky top-14 z-30 -mx-4 flex flex-wrap items-center gap-3 border-b border-border bg-background/85 px-4 py-3 backdrop-blur sm:-mx-6 sm:px-6">
        <Link
          href={"/products" as Route}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-sm font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="size-4" aria-hidden />
          Products
        </Link>
        <h1 className="min-w-0 flex-1 truncate text-lg font-semibold tracking-tight">
          {isEdit ? product?.name || "Edit product" : "New product"}
        </h1>
        {status === "active" ? (
          <Badge variant="success">Active</Badge>
        ) : status === "draft" ? (
          <Badge variant="warning">Draft</Badge>
        ) : (
          <Badge variant="secondary">Archived</Badge>
        )}
        <Button
          type="submit"
          variant="brand"
          disabled={saveMutation.isPending || (isEdit && !formState.isDirty)}
        >
          {saveMutation.isPending
            ? "Saving…"
            : isEdit
              ? "Save changes"
              : "Create product"}
        </Button>
      </div>

      {product && <SyncedBanner source={product.source} />}

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <CardEssentials form={form} product={product} />
          <CardMedia form={form} product={product} />
          <CardPricing form={form} product={product} />
          <CardInventory form={form} product={product} />
          <CardShipping form={form} product={product} />
          <CardVariants form={form} product={product} />
          <CardRelated form={form} product={product} />
          <CardTranslations form={form} product={product} />
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <CardOrganization form={form} product={product} />
          <CardSeo form={form} product={product} />
          <CardAttributes form={form} product={product} />
        </div>
      </div>
    </form>
  );
}
