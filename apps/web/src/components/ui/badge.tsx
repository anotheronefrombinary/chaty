import * as React from "react";

import { cn } from "@/lib/utils";

type BadgeVariant =
  | "default"
  | "brand"
  | "secondary"
  | "outline"
  | "success"
  | "destructive"
  | "warning";

const badgeVariants: Record<BadgeVariant, string> = {
  default: "border-transparent bg-primary text-primary-foreground",
  brand: "border-transparent bg-brand/12 text-brand dark:bg-brand/20",
  secondary: "border-transparent bg-secondary text-secondary-foreground",
  outline: "border-border text-foreground",
  success:
    "border-transparent bg-success/15 text-success dark:bg-success/20",
  destructive:
    "border-transparent bg-destructive/12 text-destructive dark:bg-destructive/20",
  warning:
    "border-transparent bg-warning/20 text-warning-foreground",
};

export interface BadgeProps extends React.ComponentProps<"span"> {
  variant?: BadgeVariant;
}

export function Badge({
  className,
  variant = "default",
  ...props
}: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex w-fit items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap",
        badgeVariants[variant],
        className,
      )}
      {...props}
    />
  );
}
