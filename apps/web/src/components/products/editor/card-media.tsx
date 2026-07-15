"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useFieldArray } from "react-hook-form";
import {
  ChevronLeft,
  ChevronRight,
  ImagePlus,
  Trash2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { probeUploadsGate, uploadProductImage } from "@/lib/catalog";
import { cn } from "@/lib/utils";
import { moveItem } from "./media-model";
import type { EditorCardProps } from "./product-editor";

const URL_RE = /^https?:\/\/\S+$/i;

export function CardMedia({ form }: EditorCardProps) {
  const { control, register, getValues, setValue, formState } = form;
  const imagesArray = useFieldArray({ control, name: "images" });
  const [urlInput, setUrlInput] = React.useState("");
  const [uploading, setUploading] = React.useState(false);
  const [dragIndex, setDragIndex] = React.useState<number | null>(null);
  const fileRef = React.useRef<HTMLInputElement>(null);

  const gateQuery = useQuery({
    queryKey: ["uploads-gate"],
    queryFn: probeUploadsGate,
    staleTime: Infinity,
  });
  const uploadsEnabled = gateQuery.data === true;

  function addUrl() {
    const url = urlInput.trim();
    if (!URL_RE.test(url)) {
      toast.error("Enter a full image URL (https://…)");
      return;
    }
    imagesArray.append({ url, alt: "", variantKey: null });
    setUrlInput("");
  }

  async function handleFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    setUploading(true);
    for (const file of Array.from(files)) {
      try {
        const { url } = await uploadProductImage(file);
        imagesArray.append({ url, alt: "", variantKey: null });
      } catch (error) {
        toast.error(
          error instanceof Error ? `${file.name}: ${error.message}` : `Could not upload ${file.name}`,
        );
      }
    }
    setUploading(false);
    if (fileRef.current) fileRef.current.value = "";
  }

  function move(from: number, to: number) {
    setValue("images", moveItem(getValues("images"), from, to), {
      shouldDirty: true,
    });
  }

  const rows = imagesArray.fields;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Media</CardTitle>
        <CardDescription>
          The first image is the featured image your agent and widget show.
          Drag to reorder.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {rows.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border p-8 text-center">
            <ImagePlus className="size-8 text-muted-foreground" aria-hidden />
            <p className="text-sm text-muted-foreground">
              No images yet — paste an image URL below
              {uploadsEnabled ? " or upload files" : ""}.
            </p>
          </div>
        ) : (
          <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {rows.map((row, index) => (
              <li
                key={row.id}
                draggable
                onDragStart={() => setDragIndex(index)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragIndex !== null && dragIndex !== index) move(dragIndex, index);
                  setDragIndex(null);
                }}
                onDragEnd={() => setDragIndex(null)}
                className={cn(
                  "flex gap-3 rounded-lg border border-border p-2",
                  dragIndex === index && "opacity-50",
                )}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- arbitrary merchant hosts */}
                <img
                  src={getValues(`images.${index}.url`)}
                  alt={getValues(`images.${index}.alt`) || ""}
                  className="size-20 shrink-0 cursor-grab rounded-md border border-border object-cover active:cursor-grabbing"
                  loading="lazy"
                />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div className="flex items-center gap-1">
                    {index === 0 && <Badge variant="brand">Featured</Badge>}
                    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                      {getValues(`images.${index}.url`)}
                    </span>
                  </div>
                  <Input
                    aria-label={`Alt text for image ${index + 1}`}
                    placeholder="Alt text (what's in the picture?)"
                    className="h-8"
                    {...register(`images.${index}.alt`)}
                  />
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      aria-label={`Move image ${index + 1} earlier`}
                      disabled={index === 0}
                      onClick={() => move(index, index - 1)}
                    >
                      <ChevronLeft aria-hidden />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      aria-label={`Move image ${index + 1} later`}
                      disabled={index === rows.length - 1}
                      onClick={() => move(index, index + 1)}
                    >
                      <ChevronRight aria-hidden />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="ml-auto h-7 w-7 text-destructive"
                      aria-label={`Remove image ${index + 1}`}
                      onClick={() => imagesArray.remove(index)}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
        {formState.errors.images && (
          <p role="alert" className="text-xs text-destructive">
            {formState.errors.images.message ??
              "One of the image URLs is invalid"}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addUrl();
              }
            }}
            placeholder="https://…/image.jpg"
            aria-label="Image URL"
            className="max-w-xs"
          />
          <Button variant="outline" onClick={addUrl}>
            <ImagePlus aria-hidden />
            Add by URL
          </Button>
          {uploadsEnabled ? (
            <>
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                multiple
                className="sr-only"
                id="media-upload"
                onChange={(e) => void handleFiles(e.target.files)}
              />
              <Button
                variant="outline"
                disabled={uploading}
                onClick={() => fileRef.current?.click()}
              >
                <Upload aria-hidden />
                {uploading ? "Uploading…" : "Upload"}
              </Button>
            </>
          ) : gateQuery.isSuccess ? (
            <p className="text-xs text-muted-foreground">
              File upload isn't configured on this server — add images by URL.
            </p>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
