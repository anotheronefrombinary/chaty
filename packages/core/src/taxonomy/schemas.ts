import { z } from "zod";

export const categoryCreateSchema = z.strictObject({
  name: z.string().trim().min(1).max(255),
  parentId: z.uuid().nullable().optional(),
  position: z.number().int().min(0).max(1_000_000).optional(),
  description: z.string().trim().max(10_000).nullable().optional(),
  imageUrl: z.url().max(2000).nullable().optional(),
});

export const categoryPatchSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(255).optional(),
    /** null = move to root */
    parentId: z.uuid().nullable().optional(),
    position: z.number().int().min(0).max(1_000_000).optional(),
    description: z.string().trim().max(10_000).nullable().optional(),
    imageUrl: z.url().max(2000).nullable().optional(),
  })
  .refine((p) => Object.keys(p).length > 0, { error: "empty patch" });

export type CategoryCreateInput = z.input<typeof categoryCreateSchema>;
export type CategoryPatchInput = z.input<typeof categoryPatchSchema>;
