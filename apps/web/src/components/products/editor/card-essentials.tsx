"use client";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FormField } from "@/components/form-field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import type { EditorCardProps } from "./product-editor";

export function CardEssentials({ form, product }: EditorCardProps) {
  const {
    register,
    setValue,
    watch,
    formState: { errors },
  } = form;
  const productType = watch("productType");
  const isEdit = product !== null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Essentials</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium">Product type</span>
          {isEdit ? (
            <Badge variant="outline" className="capitalize">
              {productType}
            </Badge>
          ) : (
            <div role="radiogroup" aria-label="Product type" className="grid grid-cols-2 gap-2">
              {(
                [
                  ["simple", "Simple", "One price, one stock level"],
                  ["variable", "Variable", "Sizes, colors — per-variant prices"],
                ] as const
              ).map(([value, label, hint]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={productType === value}
                  onClick={() => setValue("productType", value, { shouldDirty: true })}
                  className={cn(
                    "cursor-pointer rounded-lg border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    productType === value
                      ? "border-ring bg-accent"
                      : "border-border hover:bg-accent/50",
                  )}
                >
                  <p className="text-sm font-medium">{label}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>
                </button>
              ))}
            </div>
          )}
          {productType === "external" && (
            <p className="text-xs text-muted-foreground">
              External (affiliate) product — synced from your store; not
              orderable through chaty.
            </p>
          )}
        </div>

        <FormField label="Name" htmlFor="p-name" error={errors.name?.message}>
          <Input
            id="p-name"
            placeholder="Leather ankle boots"
            aria-invalid={!!errors.name}
            {...register("name")}
          />
        </FormField>

        <FormField
          label="Description"
          htmlFor="p-description"
          error={errors.description?.message}
        >
          <Textarea
            id="p-description"
            rows={5}
            placeholder="What should your agent know about this product?"
            aria-invalid={!!errors.description}
            {...register("description")}
          />
        </FormField>

        <FormField
          label="Product URL"
          htmlFor="p-url"
          error={errors.url?.message}
          hint="The product page in your own store, if any."
        >
          <Input id="p-url" type="url" placeholder="https://…" aria-invalid={!!errors.url} {...register("url")} />
        </FormField>
      </CardContent>
    </Card>
  );
}
