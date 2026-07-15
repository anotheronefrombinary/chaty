"use client";

import { Check, ImageOff } from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

interface VariantImagePickerProps {
  galleryUrls: string[];
  value: string; // "" = none
  onChange: (url: string) => void;
  label: string;
}

/** Pick one gallery image as this variant's image (thumbnail grid popover). */
export function VariantImagePicker({ galleryUrls, value, onChange, label }: VariantImagePickerProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={label}
        className="inline-flex size-9 items-center justify-center overflow-hidden rounded-md border border-border hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        {value ? (
          // eslint-disable-next-line @next/next/no-img-element -- arbitrary merchant hosts
          <img src={value} alt="" className="size-full object-cover" loading="lazy" />
        ) : (
          <ImageOff className="size-4 text-muted-foreground" aria-hidden />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56 p-2">
        {galleryUrls.length === 0 ? (
          <p className="px-1 py-1 text-xs text-muted-foreground">
            Add images in the Media card first.
          </p>
        ) : (
          <div className="grid grid-cols-4 gap-1.5">
            <button
              type="button"
              aria-label="No image"
              onClick={() => onChange("")}
              className={cn(
                "flex size-11 items-center justify-center rounded-md border outline-none focus-visible:ring-2 focus-visible:ring-ring",
                value === "" ? "border-brand" : "border-border hover:bg-accent",
              )}
            >
              <ImageOff className="size-4 text-muted-foreground" aria-hidden />
            </button>
            {galleryUrls.map((url) => (
              <button
                key={url}
                type="button"
                aria-label={`Use ${url}`}
                aria-pressed={value === url}
                onClick={() => onChange(url)}
                className={cn(
                  "relative size-11 overflow-hidden rounded-md border outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  value === url ? "border-brand" : "border-border",
                )}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- arbitrary merchant hosts */}
                <img src={url} alt="" className="size-full object-cover" loading="lazy" />
                {value === url && (
                  <span className="absolute inset-0 flex items-center justify-center bg-black/40">
                    <Check className="size-4 text-white" aria-hidden />
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
