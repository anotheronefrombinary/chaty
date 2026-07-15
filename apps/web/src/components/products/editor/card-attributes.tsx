"use client";

import { useFieldArray } from "react-hook-form";
import { Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { EditorCardProps } from "./product-editor";

export function CardAttributes({ form }: EditorCardProps) {
  const {
    register,
    control,
    formState: { errors },
  } = form;
  const rows = useFieldArray({ control, name: "attributes" });

  return (
    <Card>
      <CardHeader>
        <CardTitle>Attributes</CardTitle>
        <CardDescription>
          Facts your agent can cite — material, warranty, country of origin…
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {rows.fields.length === 0 && (
          <p className="text-sm text-muted-foreground">No attributes yet.</p>
        )}
        {rows.fields.map((field, index) => (
          <div key={field.id} className="flex items-start gap-2">
            <div className="w-36 shrink-0">
              <Input
                aria-label={`Attribute ${index + 1} name`}
                placeholder="Material"
                aria-invalid={!!errors.attributes?.[index]?.key}
                {...register(`attributes.${index}.key`)}
              />
              {errors.attributes?.[index]?.key && (
                <p className="mt-1 text-xs text-destructive">
                  {errors.attributes[index]?.key?.message}
                </p>
              )}
            </div>
            <div className="flex-1">
              <Input
                aria-label={`Attribute ${index + 1} value`}
                placeholder="Full-grain leather"
                aria-invalid={!!errors.attributes?.[index]?.value}
                {...register(`attributes.${index}.value`)}
              />
              {errors.attributes?.[index]?.value && (
                <p className="mt-1 text-xs text-destructive">
                  {errors.attributes[index]?.value?.message}
                </p>
              )}
            </div>
            <Button
              variant="ghost"
              size="icon"
              aria-label={`Remove attribute ${index + 1}`}
              onClick={() => rows.remove(index)}
            >
              <Trash2 aria-hidden />
            </Button>
          </div>
        ))}
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          disabled={rows.fields.length >= 40}
          onClick={() => rows.append({ key: "", value: "" })}
        >
          <Plus aria-hidden />
          Add attribute
        </Button>
      </CardContent>
    </Card>
  );
}
