"use client";

import { Controller } from "react-hook-form";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { FormField } from "@/components/form-field";
import { Input } from "@/components/ui/input";
import type { EditorCardProps } from "./product-editor";

/**
 * §7 Shipping. Units are FIXED and labeled: integer grams / millimeters —
 * no unit conversion anywhere in chaty (same contract as the CSV columns).
 * For variable products these values apply to every variant when edited
 * (per-variant divergence stays sync/CSV territory in v1.3).
 */
export function CardShipping({ form }: EditorCardProps) {
  const {
    register,
    control,
    watch,
    formState: { errors },
  } = form;
  const isVariable = watch("productType") === "variable";
  const virtual = watch("virtual");

  return (
    <Card>
      <CardHeader>
        <CardTitle>Shipping</CardTitle>
        {isVariable && (
          <CardDescription>
            Weight and dimensions entered here apply to every variant when you
            change them.
          </CardDescription>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <label className="flex items-center gap-2 text-sm">
          <Controller
            control={control}
            name="requiresShipping"
            render={({ field }) => (
              <Checkbox checked={field.value} onChange={(e) => field.onChange(e.target.checked)} />
            )}
          />
          Requires shipping
        </label>
        <label className="flex items-center gap-2 text-sm">
          <Controller
            control={control}
            name="virtual"
            render={({ field }) => (
              <Checkbox checked={field.value} onChange={(e) => field.onChange(e.target.checked)} />
            )}
          />
          Virtual product (service / download)
        </label>

        {!virtual && (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <FormField label="Weight (g)" htmlFor="p-weight" error={errors.weightG?.message}>
              <Input
                id="p-weight"
                inputMode="numeric"
                className="tabular-nums"
                aria-invalid={!!errors.weightG}
                {...register("weightG")}
              />
            </FormField>
            <FormField label="Length (mm)" htmlFor="p-length" error={errors.lengthMm?.message}>
              <Input
                id="p-length"
                inputMode="numeric"
                className="tabular-nums"
                aria-invalid={!!errors.lengthMm}
                {...register("lengthMm")}
              />
            </FormField>
            <FormField label="Width (mm)" htmlFor="p-width" error={errors.widthMm?.message}>
              <Input
                id="p-width"
                inputMode="numeric"
                className="tabular-nums"
                aria-invalid={!!errors.widthMm}
                {...register("widthMm")}
              />
            </FormField>
            <FormField label="Height (mm)" htmlFor="p-height" error={errors.heightMm?.message}>
              <Input
                id="p-height"
                inputMode="numeric"
                className="tabular-nums"
                aria-invalid={!!errors.heightMm}
                {...register("heightMm")}
              />
            </FormField>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
