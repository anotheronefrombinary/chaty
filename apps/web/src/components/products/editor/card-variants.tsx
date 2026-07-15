"use client";

import * as React from "react";
import { Controller, useFieldArray, useWatch } from "react-hook-form";
import { ChevronDown, ChevronUp, Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import type { EditorCardProps } from "./product-editor";
import type { EditorVariantRow } from "./form-model";
import { TierRowsEditor } from "./tier-rows-editor";
import { VariantImagePicker } from "./variant-image-picker";
import {
  buildCombos,
  MAX_OPTIONS,
  MAX_VARIANTS,
  parseOptions,
  syncVariantRows,
} from "./variants-model";

export function CardVariants({ form, product }: EditorCardProps) {
  const {
    register,
    control,
    getValues,
    setValue,
    formState: { errors },
  } = form;
  const productType = useWatch({ control, name: "productType" });
  const optionsArray = useFieldArray({ control, name: "options" });
  const watchedOptions = useWatch({ control, name: "options" });
  const watchedVariants = useWatch({ control, name: "variants" });
  const watchedImages = useWatch({ control, name: "images" });
  const [expanded, setExpanded] = React.useState<string | null>(null);

  const parsedOptions = React.useMemo(
    () => parseOptions(watchedOptions ?? []),
    [watchedOptions],
  );
  const comboSignature = React.useMemo(
    () => JSON.stringify(parsedOptions),
    [parsedOptions],
  );

  // Regenerate the matrix when options change, preserving typed data + ids.
  React.useEffect(() => {
    if (productType !== "variable") return;
    const next = syncVariantRows(getValues("variants"), buildCombos(parsedOptions));
    const currentSignature = getValues("variants").map((v) => v.comboKey).join("\n");
    const nextSignature = next.map((v) => v.comboKey).join("\n");
    if (currentSignature !== nextSignature) {
      setValue("variants", next, { shouldDirty: true });
    }
    // getValues/setValue are stable; parsedOptions captured via its signature
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productType, comboSignature]);

  if (productType !== "variable") return null;

  const optionNames = parsedOptions.map((option) => option.name);
  const variantRows: EditorVariantRow[] = watchedVariants ?? [];
  const galleryUrls = (watchedImages ?? [])
    .filter((img) => img.variantKey === null)
    .map((img) => img.url);
  const optionsError =
    (errors.options as { message?: string } | undefined)?.message ??
    (errors.options as { root?: { message?: string } } | undefined)?.root?.message;
  const variantsError =
    (errors.variants as { message?: string } | undefined)?.message ??
    (errors.variants as { root?: { message?: string } } | undefined)?.root?.message;
  const hasCellErrors =
    Array.isArray(errors.variants) && errors.variants.some((r) => r?.price || r?.salePrice);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Variants</CardTitle>
        <CardDescription>
          Options like Size or Color — every combination becomes a variant.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {/* Options editor */}
        <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium">Options</p>
            <Button
              variant="outline"
              size="sm"
              disabled={optionsArray.fields.length >= MAX_OPTIONS}
              onClick={() => optionsArray.append({ name: "", values: "" })}
            >
              <Plus aria-hidden />
              Add option
            </Button>
          </div>
          {optionsArray.fields.length === 0 && (
            <p className="text-sm text-muted-foreground">
              Add options like <em>Size</em> or <em>Color</em> — every
              combination becomes a row below.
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
                  <p className="mt-1 text-xs text-muted-foreground">Comma-separated values</p>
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

        {/* Matrix */}
        <div className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between">
            <p className="text-sm font-medium">
              Variants{" "}
              <span className="font-normal text-muted-foreground tabular-nums">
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
            <div className="overflow-x-auto rounded-lg border border-border">
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="w-10">Img</TableHead>
                    {optionNames.map((name) => (
                      <TableHead key={name}>{name}</TableHead>
                    ))}
                    <TableHead>Price</TableHead>
                    <TableHead>Sale</TableHead>
                    <TableHead>SKU</TableHead>
                    <TableHead>Barcode</TableHead>
                    <TableHead>Stock</TableHead>
                    <TableHead className="w-10" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {variantRows.map((row, index) => (
                    <React.Fragment key={row.comboKey}>
                      <TableRow className={cn(expanded === row.comboKey && "border-b-0")}>
                        <TableCell>
                          {row.id ? (
                            <Controller
                              control={control}
                              name={`variants.${index}.imageUrl`}
                              render={({ field }) => (
                                <VariantImagePicker
                                  galleryUrls={galleryUrls}
                                  value={field.value}
                                  onChange={field.onChange}
                                  label={`Image for ${row.comboKey}`}
                                />
                              )}
                            />
                          ) : (
                            <span
                              className="inline-flex size-9 items-center justify-center rounded-md border border-dashed border-border text-[10px] text-muted-foreground"
                              title="Save first, then pick an image for this new variant"
                            >
                              —
                            </span>
                          )}
                        </TableCell>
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
                            className="h-8 tabular-nums"
                            aria-invalid={!!errors.variants?.[index]?.price}
                            {...register(`variants.${index}.price`)}
                          />
                        </TableCell>
                        <TableCell className="min-w-24">
                          <Input
                            aria-label={`Sale price for ${row.comboKey}`}
                            inputMode="decimal"
                            className="h-8 tabular-nums"
                            aria-invalid={!!errors.variants?.[index]?.salePrice}
                            {...register(`variants.${index}.salePrice`)}
                          />
                        </TableCell>
                        <TableCell className="min-w-24">
                          <Input
                            aria-label={`SKU for ${row.comboKey}`}
                            className="h-8"
                            {...register(`variants.${index}.sku`)}
                          />
                        </TableCell>
                        <TableCell className="min-w-24">
                          <Input
                            aria-label={`Barcode for ${row.comboKey}`}
                            className="h-8"
                            {...register(`variants.${index}.barcode`)}
                          />
                        </TableCell>
                        <TableCell className="min-w-20">
                          <Input
                            aria-label={`Stock for ${row.comboKey}`}
                            inputMode="numeric"
                            className="h-8 tabular-nums"
                            aria-invalid={!!errors.variants?.[index]?.stockQty}
                            {...register(`variants.${index}.stockQty`)}
                          />
                        </TableCell>
                        <TableCell>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            aria-expanded={expanded === row.comboKey}
                            aria-label={`Sale window and tiers for ${row.comboKey}`}
                            onClick={() =>
                              setExpanded(expanded === row.comboKey ? null : row.comboKey)
                            }
                          >
                            {expanded === row.comboKey ? (
                              <ChevronUp aria-hidden />
                            ) : (
                              <ChevronDown aria-hidden />
                            )}
                          </Button>
                        </TableCell>
                      </TableRow>
                      {expanded === row.comboKey && (
                        <TableRow className="hover:bg-transparent">
                          <TableCell colSpan={optionNames.length + 7} className="bg-accent/30">
                            <div className="flex flex-col gap-3 py-1">
                              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                <label className="flex flex-col gap-1 text-xs font-medium">
                                  Sale starts
                                  <Input
                                    type="datetime-local"
                                    className="h-8"
                                    {...register(`variants.${index}.saleStartsAt`)}
                                  />
                                </label>
                                <label className="flex flex-col gap-1 text-xs font-medium">
                                  Sale ends
                                  <Input
                                    type="datetime-local"
                                    className="h-8"
                                    {...register(`variants.${index}.saleEndsAt`)}
                                  />
                                </label>
                              </div>
                              <Controller
                                control={control}
                                name={`variants.${index}.tiers`}
                                render={({ field }) => (
                                  <TierRowsEditor
                                    rows={field.value}
                                    onChange={field.onChange}
                                    currency={product?.currency}
                                    idPrefix={`v-${index}-tier`}
                                  />
                                )}
                              />
                            </div>
                          </TableCell>
                        </TableRow>
                      )}
                    </React.Fragment>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          {(variantsError || hasCellErrors) && (
            <p role="alert" className="text-xs text-destructive">
              {variantsError ?? "Every variant needs a price like 49.90"}
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
