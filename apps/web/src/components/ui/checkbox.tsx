import * as React from "react";
import { Check, Minus } from "lucide-react";

import { cn } from "@/lib/utils";

export interface CheckboxProps
  extends Omit<React.ComponentProps<"input">, "type"> {
  indeterminate?: boolean;
}

/**
 * Styled native checkbox (same philosophy as ui/select.tsx: the native
 * control's keyboard/AT behavior for free). Flat per DESIGN.md — border +
 * brand fill when checked, no shadows.
 */
export function Checkbox({ className, indeterminate, ...props }: CheckboxProps) {
  const ref = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => {
    if (ref.current) ref.current.indeterminate = !!indeterminate;
  }, [indeterminate]);
  return (
    <span className={cn("relative inline-flex size-4 shrink-0", className)}>
      <input
        ref={ref}
        type="checkbox"
        className="peer size-4 cursor-pointer appearance-none rounded-[4px] border border-input bg-transparent transition-colors outline-none checked:border-brand checked:bg-brand indeterminate:border-brand indeterminate:bg-brand focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50"
        {...props}
      />
      <Check
        aria-hidden
        className="pointer-events-none absolute inset-0 m-auto hidden size-3 text-brand-foreground peer-checked:block peer-indeterminate:hidden"
      />
      <Minus
        aria-hidden
        className="pointer-events-none absolute inset-0 m-auto hidden size-3 text-brand-foreground peer-indeterminate:block"
      />
    </span>
  );
}
