export type ClassValue = string | number | null | false | undefined;

/**
 * Minimal class combiner (no tailwind-merge in the dependency set).
 * Later classes are appended, not deduped — primitives are written so their
 * base classes don't conflict with the overrides callers pass in.
 */
export function cn(...classes: ClassValue[]): string {
  return classes.filter(Boolean).join(" ");
}
