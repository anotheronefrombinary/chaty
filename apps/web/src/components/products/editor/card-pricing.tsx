"use client";

import { Controller } from "react-hook-form";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { FormField } from "@/components/form-field";
import { Input } from "@/components/ui/input";
import type { EditorCardProps } from "./product-editor";
import { TierRowsEditor } from "./tier-rows-editor";

export function CardPricing({ form, product }: EditorCardProps) {
  const {
    register,
    control,
    watch,
    formState: { errors },
  } = form;
  const productType = watch("productType");
  const currency = product?.currency;

  if (productType === "variable") {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Pricing</CardTitle>
          <CardDescription>
            This is a variable product — prices, sales, and quantity tiers are
            set per variant in the Variants card below.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Pricing</CardTitle>
        <CardDescription>
          {currency
            ? `All prices in ${currency} (your workspace currency).`
            : "Prices use your workspace currency."}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField label="Price" htmlFor="p-price" error={errors.price?.message}>
            <Input
              id="p-price"
              inputMode="decimal"
              placeholder="49.90"
              className="tabular-nums"
              aria-invalid={!!errors.price}
              {...register("price")}
            />
          </FormField>
          <FormField
            label="Compare-at price"
            htmlFor="p-compare"
            error={errors.compareAtPrice?.message}
            hint="Shown struck-through — the “was” price."
          >
            <Input
              id="p-compare"
              inputMode="decimal"
              className="tabular-nums"
              aria-invalid={!!errors.compareAtPrice}
              {...register("compareAtPrice")}
            />
          </FormField>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <FormField
            label="Sale price"
            htmlFor="p-sale"
            error={errors.salePrice?.message}
            hint="Active inside the window below (or always, if no window)."
          >
            <Input
              id="p-sale"
              inputMode="decimal"
              className="tabular-nums"
              aria-invalid={!!errors.salePrice}
              {...register("salePrice")}
            />
          </FormField>
          <FormField label="Sale starts" htmlFor="p-sale-start">
            <Input id="p-sale-start" type="datetime-local" {...register("saleStartsAt")} />
          </FormField>
          <FormField
            label="Sale ends"
            htmlFor="p-sale-end"
            error={errors.saleEndsAt?.message}
          >
            <Input
              id="p-sale-end"
              type="datetime-local"
              aria-invalid={!!errors.saleEndsAt}
              {...register("saleEndsAt")}
            />
          </FormField>
        </div>

        <Controller
          control={control}
          name="tiers"
          render={({ field }) => (
            <TierRowsEditor
              rows={field.value}
              onChange={field.onChange}
              currency={currency}
              idPrefix="p-tier"
            />
          )}
        />
        {Array.isArray(errors.tiers) && errors.tiers.some(Boolean) && (
          <p role="alert" className="text-xs text-destructive">
            Every tier needs a whole-number quantity (≥ 1) and a price like 45.00
          </p>
        )}
      </CardContent>
    </Card>
  );
}
