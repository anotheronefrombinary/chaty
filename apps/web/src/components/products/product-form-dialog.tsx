"use client";

import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { useFieldArray, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { FormField } from "@/components/form-field";
import { Badge } from "@/components/ui/badge";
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import {
  createProduct,
  updateProduct,
  type AdminProduct,
  type CreateProductInput,
  type ProductOption,
  type UpdateProductInput,
} from "@/lib/products";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// Form model — field-level UX validation lives here; the shared
// @chaty/core input schemas are enforced on the built payload before POSTing
// (and again server-side). Currency is deliberately absent: the service
// stamps the workspace default (SPEC §11.2 — nothing silently becomes USD).
// ---------------------------------------------------------------------------

const PRICE_RE = /^\d{1,10}(\.\d{1,2})?$/;
const QTY_RE = /^\d*$/;
const MAX_VARIANTS = 100;

const productFormSchema = z
  .object({
    productType: z.enum(["simple", "variable"]),
    name: z
      .string()
      .trim()
      .min(1, { error: "Name is required" })
      .max(500, { error: "Keep names under 500 characters" }),
    description: z.string().max(10_000, { error: "Too long (10000 max)" }),
    brand: z.string().max(255, { error: "Too long" }),
    category: z.string().max(255, { error: "Too long" }),
    imageUrl: z.union([z.literal(""), z.url({ error: "Enter a full URL" })]),
    url: z.union([z.literal(""), z.url({ error: "Enter a full URL" })]),
    // simple products
    price: z.string(),
    sku: z.string().max(120, { error: "Keep SKUs under 120 characters" }),
    stockQty: z.string().regex(QTY_RE, { error: "Whole number" }),
    // variable products
    options: z
      .array(
        z.object({
          name: z
            .string()
            .trim()
            .min(1, { error: "Option name required" })
            .max(80, { error: "Too long" }),
          values: z.string().trim().min(1, { error: "Add at least one value" }),
        }),
      )
      .max(3, { error: "Up to 3 options" }),
    variants: z.array(
      z.object({
        /** existing variant row id (edit) — lets the service match precisely */
        id: z.string().optional(),
        comboKey: z.string(),
        optionValues: z.record(z.string(), z.string()),
        price: z.string(),
        sku: z.string().max(120, { error: "Keep SKUs under 120 characters" }),
        stockQty: z.string().regex(QTY_RE, { error: "Whole number" }),
      }),
    ),
  })
  .superRefine((value, ctx) => {
    if (value.productType === "simple") {
      if (!PRICE_RE.test(value.price)) {
        ctx.addIssue({
          code: "custom",
          path: ["price"],
          message: "Enter a price like 49.90",
        });
      }
      return;
    }
    if (value.options.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["options"],
        message: "Variable products need at least one option (e.g. Size)",
      });
    }
    if (value.variants.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["variants"],
        message: "Add option values to generate variants",
      });
    }
    value.variants.forEach((variant, index) => {
      if (!PRICE_RE.test(variant.price)) {
        ctx.addIssue({
          code: "custom",
          path: ["variants", index, "price"],
          message: "Enter a price like 49.90",
        });
      }
    });
  });

type ProductFormValues = z.infer<typeof productFormSchema>;
type VariantRow = ProductFormValues["variants"][number];

const EMPTY_VALUES: ProductFormValues = {
  productType: "simple",
  name: "",
  description: "",
  brand: "",
  category: "",
  imageUrl: "",
  url: "",
  price: "",
  sku: "",
  stockQty: "",
  options: [],
  variants: [],
};

// ---------------------------------------------------------------------------
// Option/variant helpers
// ---------------------------------------------------------------------------

function splitValues(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of raw.split(",")) {
    const value = piece.trim();
    if (value && !seen.has(value.toLowerCase())) {
      seen.add(value.toLowerCase());
      out.push(value);
    }
  }
  return out;
}

function parseOptions(options: ProductFormValues["options"]): ProductOption[] {
  return options
    .map((option) => ({
      name: option.name.trim(),
      values: splitValues(option.values),
    }))
    .filter((option) => option.name !== "" && option.values.length > 0);
}

/** Case-insensitive combo signature — the service normalizes to lowercase. */
function comboKey(optionValues: Record<string, string>): string {
  return Object.entries(optionValues)
    .map(([name, value]) => [name.trim().toLowerCase(), value.trim().toLowerCase()])
    .sort(([a], [b]) => (a as string).localeCompare(b as string))
    .map(([name, value]) => `${name}=${value}`)
    .join("|");
}

/** Cartesian product of option values, capped at MAX_VARIANTS combinations. */
function buildCombos(options: ProductOption[]): Record<string, string>[] {
  if (options.length === 0) return [];
  let combos: Record<string, string>[] = [{}];
  for (const option of options) {
    const next: Record<string, string>[] = [];
    for (const combo of combos) {
      for (const value of option.values) {
        if (next.length >= MAX_VARIANTS) break;
        next.push({ ...combo, [option.name]: value });
      }
    }
    combos = next;
  }
  return combos.slice(0, MAX_VARIANTS);
}

function valuesFromProduct(product: AdminProduct): ProductFormValues {
  const base = {
    name: product.name,
    description: product.description ?? "",
    brand: product.brand ?? "",
    category: product.category ?? "",
    imageUrl: product.imageUrl ?? "",
    url: product.url ?? "",
  };

  if (product.productType === "simple") {
    const defaultVariant = product.variants[0];
    return {
      ...EMPTY_VALUES,
      ...base,
      productType: "simple",
      price: defaultVariant?.price ?? "",
      sku: defaultVariant?.sku ?? "",
      stockQty:
        defaultVariant?.stockQty == null
          ? ""
          : String(defaultVariant.stockQty),
    };
  }

  return {
    ...EMPTY_VALUES,
    ...base,
    productType: "variable",
    options: (product.options ?? []).map((option) => ({
      name: option.name,
      values: option.values.join(", "),
    })),
    variants: product.variants
      .filter((variant) => variant.active)
      .map((variant) => ({
        id: variant.id,
        comboKey: comboKey(variant.optionValues),
        optionValues: variant.optionValues,
        price: variant.price,
        sku: variant.sku ?? "",
        stockQty: variant.stockQty == null ? "" : String(variant.stockQty),
      })),
  };
}

const emptyToNull = (value: string): string | null => {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
};

function buildVariants(
  values: ProductFormValues,
  simpleVariantId: string | undefined,
): CreateProductInput["variants"] {
  if (values.productType === "simple") {
    return [
      {
        ...(simpleVariantId ? { id: simpleVariantId } : {}),
        price: values.price.trim(),
        sku: emptyToNull(values.sku),
        stockQty:
          values.stockQty.trim() === ""
            ? null
            : Number.parseInt(values.stockQty, 10),
      },
    ];
  }
  return values.variants.map((variant) => ({
    ...(variant.id ? { id: variant.id } : {}),
    optionValues: variant.optionValues,
    price: variant.price.trim(),
    sku: emptyToNull(variant.sku),
    stockQty:
      variant.stockQty.trim() === ""
        ? null
        : Number.parseInt(variant.stockQty, 10),
  }));
}

function toCreatePayload(values: ProductFormValues): CreateProductInput {
  return {
    name: values.name.trim(),
    productType: values.productType,
    // emptyableText in the core schema turns "" into null (clears the field)
    description: values.description,
    brand: values.brand,
    category: values.category,
    imageUrl: emptyToNull(values.imageUrl),
    url: emptyToNull(values.url),
    ...(values.productType === "variable"
      ? { options: parseOptions(values.options) }
      : {}),
    variants: buildVariants(values, undefined),
  };
}

function toUpdatePayload(
  values: ProductFormValues,
  product: AdminProduct,
): UpdateProductInput {
  const simpleVariantId =
    product.productType === "simple" ? product.variants[0]?.id : undefined;
  return {
    name: values.name.trim(),
    description: values.description,
    brand: values.brand,
    category: values.category,
    imageUrl: emptyToNull(values.imageUrl),
    url: emptyToNull(values.url),
    ...(values.productType === "variable"
      ? { options: parseOptions(values.options) }
      : {}),
    variants: buildVariants(values, simpleVariantId),
  };
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface ProductFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** null → create; a list row (incl. variants) → edit. */
  product: AdminProduct | null;
}

export function ProductFormDialog({
  open,
  onOpenChange,
  product,
}: ProductFormDialogProps) {
  const queryClient = useQueryClient();
  const isEdit = product !== null;

  const {
    register,
    control,
    handleSubmit,
    reset,
    getValues,
    setValue,
    formState: { errors, isSubmitting },
  } = useForm<ProductFormValues>({
    resolver: zodResolver(productFormSchema),
    defaultValues: EMPTY_VALUES,
  });

  const optionsArray = useFieldArray({ control, name: "options" });
  const productType = useWatch({ control, name: "productType" });
  const watchedOptions = useWatch({ control, name: "options" });
  const watchedVariants = useWatch({ control, name: "variants" });

  // Hydrate on open: empty for create, the row's current state for edit.
  React.useEffect(() => {
    if (!open) return;
    reset(product ? valuesFromProduct(product) : EMPTY_VALUES);
  }, [open, product, reset]);

  // Keep the variant grid in sync with the options editor, preserving
  // anything already typed (and existing row ids) for combos that survive.
  const parsedOptions = React.useMemo(
    () => parseOptions(watchedOptions ?? []),
    [watchedOptions],
  );
  const comboSignature = React.useMemo(
    () => JSON.stringify(parsedOptions),
    [parsedOptions],
  );

  React.useEffect(() => {
    if (!open || productType !== "variable") return;
    const combos = buildCombos(parsedOptions);
    const existing = new Map(
      getValues("variants").map((variant) => [variant.comboKey, variant]),
    );
    const next: VariantRow[] = combos.map((combo) => {
      const key = comboKey(combo);
      const kept = existing.get(key);
      return kept
        ? { ...kept, optionValues: combo, comboKey: key }
        : {
            comboKey: key,
            optionValues: combo,
            price: "",
            sku: "",
            stockQty: "",
          };
    });
    const currentSignature = getValues("variants")
      .map((variant) => variant.comboKey)
      .join("\n");
    const nextSignature = next.map((variant) => variant.comboKey).join("\n");
    if (currentSignature !== nextSignature) {
      setValue("variants", next, { shouldDirty: true });
    }
    // getValues/setValue are stable; parsedOptions is captured via its signature
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, productType, comboSignature]);

  const mutation = useMutation({
    mutationFn: async (values: ProductFormValues) =>
      isEdit
        ? updateProduct(product.id, toUpdatePayload(values, product))
        : createProduct(toCreatePayload(values)),
    onSuccess: async () => {
      toast.success(isEdit ? "Product updated" : "Product created");
      onOpenChange(false);
      await queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : "Could not save the product",
      );
    },
  });

  const optionsError =
    (errors.options as { message?: string } | undefined)?.message ??
    (errors.options as { root?: { message?: string } } | undefined)?.root
      ?.message;
  const variantsError =
    (errors.variants as { message?: string } | undefined)?.message ??
    (errors.variants as { root?: { message?: string } } | undefined)?.root
      ?.message;
  const hasVariantCellErrors =
    Array.isArray(errors.variants) &&
    errors.variants.some((rowError) => rowError?.price);

  const optionNames = parsedOptions.map((option) => option.name);
  const variantRows = watchedVariants ?? [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit product" : "New product"}</DialogTitle>
          <DialogDescription>
            {isEdit
              ? "Changes go live in your agent's answers immediately."
              : "Your agent quotes prices and stock straight from this catalog. Prices use your workspace currency."}
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={handleSubmit((values) => mutation.mutate(values))}
          className="flex max-h-[70vh] flex-col gap-4 overflow-y-auto pr-1 pb-1"
          noValidate
        >
          {/* Type — fixed after creation (not patchable in v1) */}
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Product type</span>
            {isEdit ? (
              <Badge variant="outline" className="capitalize">
                {productType}
              </Badge>
            ) : (
              <div
                role="radiogroup"
                aria-label="Product type"
                className="grid grid-cols-2 gap-2"
              >
                {(
                  [
                    ["simple", "Simple", "One price, one stock level"],
                    [
                      "variable",
                      "Variable",
                      "Sizes, colors — per-variant prices",
                    ],
                  ] as const
                ).map(([value, label, hint]) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={productType === value}
                    onClick={() => setValue("productType", value)}
                    className={cn(
                      "cursor-pointer rounded-lg border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      productType === value
                        ? "border-ring bg-accent"
                        : "border-border hover:bg-accent/50",
                    )}
                  >
                    <p className="text-sm font-medium">{label}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {hint}
                    </p>
                  </button>
                ))}
              </div>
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
              rows={3}
              placeholder="What should your agent know about this product?"
              aria-invalid={!!errors.description}
              {...register("description")}
            />
          </FormField>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <FormField
              label="Brand"
              htmlFor="p-brand"
              error={errors.brand?.message}
            >
              <Input id="p-brand" {...register("brand")} />
            </FormField>
            <FormField
              label="Category"
              htmlFor="p-category"
              error={errors.category?.message}
            >
              <Input
                id="p-category"
                placeholder="Shoes"
                {...register("category")}
              />
            </FormField>
          </div>

          {productType === "simple" && (
            <>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <FormField
                  label="Price"
                  htmlFor="p-price"
                  error={errors.price?.message}
                  hint="In your workspace currency."
                >
                  <Input
                    id="p-price"
                    inputMode="decimal"
                    placeholder="49.90"
                    aria-invalid={!!errors.price}
                    {...register("price")}
                  />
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
                    aria-invalid={!!errors.stockQty}
                    {...register("stockQty")}
                  />
                </FormField>
              </div>
              <FormField
                label="SKU"
                htmlFor="p-sku"
                error={errors.sku?.message}
                hint="Optional — used to match rows on CSV re-imports."
              >
                <Input id="p-sku" {...register("sku")} />
              </FormField>
            </>
          )}

          {productType === "variable" && (
            <>
              {/* Options editor */}
              <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
                <div className="flex items-center justify-between">
                  <p className="text-sm font-medium">Options</p>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={optionsArray.fields.length >= 3}
                    onClick={() => optionsArray.append({ name: "", values: "" })}
                  >
                    <Plus aria-hidden />
                    Add option
                  </Button>
                </div>
                {optionsArray.fields.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    Add options like <em>Size</em> or <em>Color</em> — every
                    combination becomes a variant below.
                  </p>
                )}
                {optionsArray.fields.map((field, index) => (
                  <div key={field.id} className="flex items-start gap-2">
                    <div className="w-36 shrink-0">
                      <Input
                        aria-label={`Option ${index + 1} name`}
                        placeholder="Size"
                        aria-invalid={!!errors.options?.[index]?.name}
                        {...register(`options.${index}.name`)}
                      />
                      {errors.options?.[index]?.name && (
                        <p className="mt-1 text-xs text-destructive">
                          {errors.options[index]?.name?.message}
                        </p>
                      )}
                    </div>
                    <div className="flex-1">
                      <Input
                        aria-label={`Option ${index + 1} values`}
                        placeholder="S, M, L"
                        aria-invalid={!!errors.options?.[index]?.values}
                        {...register(`options.${index}.values`)}
                      />
                      {errors.options?.[index]?.values ? (
                        <p className="mt-1 text-xs text-destructive">
                          {errors.options[index]?.values?.message}
                        </p>
                      ) : (
                        <p className="mt-1 text-xs text-muted-foreground">
                          Comma-separated values
                        </p>
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove option ${index + 1}`}
                      onClick={() => optionsArray.remove(index)}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  </div>
                ))}
                {optionsError && (
                  <p role="alert" className="text-xs text-destructive">
                    {optionsError}
                  </p>
                )}
              </div>

              {/* Variant grid */}
              <div className="flex flex-col gap-2">
                <div className="flex items-baseline justify-between">
                  <p className="text-sm font-medium">
                    Variants{" "}
                    <span className="font-normal text-muted-foreground">
                      ({variantRows.length})
                    </span>
                  </p>
                  {variantRows.length >= MAX_VARIANTS && (
                    <p className="text-xs text-muted-foreground">
                      Capped at {MAX_VARIANTS} variants
                    </p>
                  )}
                </div>
                {variantRows.length > 0 && (
                  <div className="max-h-64 overflow-y-auto rounded-lg border border-border">
                    <Table>
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          {optionNames.map((name) => (
                            <TableHead key={name}>{name}</TableHead>
                          ))}
                          <TableHead>Price</TableHead>
                          <TableHead>SKU</TableHead>
                          <TableHead>Stock</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {variantRows.map((row, index) => (
                          <TableRow key={row.comboKey}>
                            {optionNames.map((name) => (
                              <TableCell key={name} className="whitespace-nowrap">
                                {row.optionValues[name] ?? "—"}
                              </TableCell>
                            ))}
                            <TableCell className="min-w-24">
                              <Input
                                aria-label={`Price for ${row.comboKey}`}
                                inputMode="decimal"
                                placeholder="49.90"
                                className="h-8"
                                aria-invalid={!!errors.variants?.[index]?.price}
                                {...register(`variants.${index}.price`)}
                              />
                            </TableCell>
                            <TableCell className="min-w-24">
                              <Input
                                aria-label={`SKU for ${row.comboKey}`}
                                className="h-8"
                                {...register(`variants.${index}.sku`)}
                              />
                            </TableCell>
                            <TableCell className="min-w-20">
                              <Input
                                aria-label={`Stock for ${row.comboKey}`}
                                inputMode="numeric"
                                className="h-8"
                                aria-invalid={
                                  !!errors.variants?.[index]?.stockQty
                                }
                                {...register(`variants.${index}.stockQty`)}
                              />
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
                {(variantsError || hasVariantCellErrors) && (
                  <p role="alert" className="text-xs text-destructive">
                    {variantsError ?? "Every variant needs a price like 49.90"}
                  </p>
                )}
              </div>
            </>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <FormField
              label="Image URL"
              htmlFor="p-image"
              error={errors.imageUrl?.message}
            >
              <Input
                id="p-image"
                type="url"
                placeholder="https://…"
                aria-invalid={!!errors.imageUrl}
                {...register("imageUrl")}
              />
            </FormField>
            <FormField
              label="Product URL"
              htmlFor="p-url"
              error={errors.url?.message}
            >
              <Input
                id="p-url"
                type="url"
                placeholder="https://…"
                aria-invalid={!!errors.url}
                {...register("url")}
              />
            </FormField>
          </div>

          <DialogFooter className="mt-2">
            <Button
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={isSubmitting || mutation.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={isSubmitting || mutation.isPending}>
              {mutation.isPending
                ? "Saving…"
                : isEdit
                  ? "Save changes"
                  : "Create product"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
