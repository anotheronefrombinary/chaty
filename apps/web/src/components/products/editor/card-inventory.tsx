"use client";

import { Controller } from "react-hook-form";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { FormField } from "@/components/form-field";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import type { EditorCardProps } from "./product-editor";

export function CardInventory({ form }: EditorCardProps) {
  const {
    register,
    control,
    watch,
    formState: { errors },
  } = form;
  const productType = watch("productType");
  const isVariable = productType === "variable";

  return (
    <Card>
      <CardHeader>
        <CardTitle>Inventory &amp; ordering</CardTitle>
        {isVariable && (
          <CardDescription>
            SKU, barcode, and stock are per variant (Variants card). The
            backorder policy set here applies to every variant when you change
            it.
          </CardDescription>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {!isVariable && (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <FormField
              label="SKU"
              htmlFor="p-sku"
              error={errors.sku?.message}
              hint="Used to match rows on CSV re-imports."
            >
              <Input id="p-sku" aria-invalid={!!errors.sku} {...register("sku")} />
            </FormField>
            <FormField label="Barcode" htmlFor="p-barcode" error={errors.barcode?.message}>
              <Input id="p-barcode" aria-invalid={!!errors.barcode} {...register("barcode")} />
            </FormField>
            <FormField
              label="Stock quantity"
              htmlFor="p-stock"
              error={errors.stockQty?.message}
              hint="Leave empty if untracked."
            >
              <Input
                id="p-stock"
                inputMode="numeric"
                className="tabular-nums"
                aria-invalid={!!errors.stockQty}
                {...register("stockQty")}
              />
            </FormField>
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="p-backorder">When out of stock</Label>
          <Select id="p-backorder" {...register("backorder")}>
            <option value="">Inherit tenant default</option>
            <option value="allow">Allow backorders</option>
            <option value="deny">Deny orders</option>
          </Select>
          <p className="text-xs text-muted-foreground">
            “Inherit” follows your workspace's allow-backorders setting —
            change it there once instead of per product.
          </p>
        </div>

        <label className="flex items-center gap-2 text-sm">
          <Controller
            control={control}
            name="soldIndividually"
            render={({ field }) => (
              <Checkbox checked={field.value} onChange={(e) => field.onChange(e.target.checked)} />
            )}
          />
          Sold individually (max 1 per order)
        </label>

        <div className="grid grid-cols-3 gap-4">
          <FormField label="Min qty" htmlFor="p-minq" error={errors.minOrderQty?.message}>
            <Input
              id="p-minq"
              inputMode="numeric"
              className="tabular-nums"
              aria-invalid={!!errors.minOrderQty}
              {...register("minOrderQty")}
            />
          </FormField>
          <FormField label="Max qty" htmlFor="p-maxq" error={errors.maxOrderQty?.message}>
            <Input
              id="p-maxq"
              inputMode="numeric"
              className="tabular-nums"
              aria-invalid={!!errors.maxOrderQty}
              {...register("maxOrderQty")}
            />
          </FormField>
          <FormField
            label="Qty step"
            htmlFor="p-step"
            error={errors.qtyStep?.message}
            hint="Order in multiples of…"
          >
            <Input
              id="p-step"
              inputMode="numeric"
              className="tabular-nums"
              aria-invalid={!!errors.qtyStep}
              {...register("qtyStep")}
            />
          </FormField>
        </div>
      </CardContent>
    </Card>
  );
}
