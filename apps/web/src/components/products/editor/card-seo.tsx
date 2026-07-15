"use client";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FormField } from "@/components/form-field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { EditorCardProps } from "./product-editor";

export function CardSeo({ form }: EditorCardProps) {
  const {
    register,
    watch,
    formState: { errors },
  } = form;
  const name = watch("name");
  const slug = watch("slug");
  const metaTitle = watch("metaTitle");
  const metaDescription = watch("metaDescription");

  return (
    <Card>
      <CardHeader>
        <CardTitle>SEO</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FormField
          label="Slug"
          htmlFor="p-slug"
          error={errors.slug?.message}
          hint="Lowercase letters, digits, hyphens. Left empty, it derives from the name."
        >
          <Input id="p-slug" placeholder="leather-ankle-boots" aria-invalid={!!errors.slug} {...register("slug")} />
        </FormField>
        <FormField label="Meta title" htmlFor="p-mtitle" error={errors.metaTitle?.message}>
          <Input id="p-mtitle" aria-invalid={!!errors.metaTitle} {...register("metaTitle")} />
        </FormField>
        <FormField label="Meta description" htmlFor="p-mdesc" error={errors.metaDescription?.message}>
          <Textarea id="p-mdesc" rows={3} aria-invalid={!!errors.metaDescription} {...register("metaDescription")} />
        </FormField>

        {/* Flat search-result preview */}
        <div className="rounded-lg border border-border p-3">
          <p className="truncate text-sm font-medium text-brand">
            {metaTitle || name || "Meta title preview"}
          </p>
          <p className="truncate text-xs text-muted-foreground">
            /{slug || "product-slug"}
          </p>
          <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
            {metaDescription || "The meta description shows here."}
          </p>
        </div>
      </CardContent>
    </Card>
  );
}
