"use client";

import { Controller } from "react-hook-form";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { STATUS_OPTIONS } from "@/lib/products";
import { BrandCombobox } from "./brand-combobox";
import { CategoryMultiselect } from "./category-multiselect";
import type { EditorCardProps } from "./product-editor";
import { TagsCombobox } from "./tags-combobox";

export function CardOrganization({ form }: EditorCardProps) {
  const {
    register,
    control,
    formState: { errors },
  } = form;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Organization</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="p-status">Status</Label>
          <Select id="p-status" {...register("status")}>
            {STATUS_OPTIONS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </Select>
          <p className="text-xs text-muted-foreground">
            Draft and Archived products are invisible to your agent, search,
            and the widget.
          </p>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label>Categories</Label>
          <Controller
            control={control}
            name="categoryIds"
            render={({ field }) => (
              <Controller
                control={control}
                name="primaryCategoryId"
                render={({ field: primaryField }) => (
                  <CategoryMultiselect
                    selectedIds={field.value}
                    primaryId={primaryField.value}
                    onChange={(ids, primary) => {
                      field.onChange(ids);
                      primaryField.onChange(primary);
                    }}
                  />
                )}
              />
            )}
          />
          {errors.primaryCategoryId && (
            <p role="alert" className="text-xs text-destructive">
              {errors.primaryCategoryId.message}
            </p>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <Label>Brand</Label>
          <Controller
            control={control}
            name="brandId"
            render={({ field }) => (
              <BrandCombobox value={field.value} onChange={field.onChange} />
            )}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <Label>Tags</Label>
          <Controller
            control={control}
            name="tagIds"
            render={({ field }) => (
              <TagsCombobox selectedIds={field.value} onChange={field.onChange} />
            )}
          />
        </div>
      </CardContent>
    </Card>
  );
}
