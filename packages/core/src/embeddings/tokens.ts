/**
 * Token estimation for embedding-request batching (SPEC §7.1 step 3).
 *
 * Uses js-tiktoken's lite entrypoint with the bundled cl100k_base ranks —
 * the encoding of the text-embedding-3-* family our default model belongs
 * to. This is an ESTIMATE for slicing batches under the per-request token
 * budget, not a billing-grade count: other models' tokenizers differ, which
 * is why the batch budget stays comfortably below provider limits.
 */
import { Tiktoken } from "js-tiktoken/lite";
import cl100k_base from "js-tiktoken/ranks/cl100k_base";

let encoder: Tiktoken | undefined;

export function estimateTokens(text: string): number {
  // Lazy singleton: constructing Tiktoken parses the ~2 MB rank table once.
  encoder ??= new Tiktoken(cl100k_base);
  // allowedSpecial=[] + disallowedSpecial=[]: crawled pages may legitimately
  // contain special-token strings like "<|endoftext|>"; treat them as plain
  // text instead of throwing (the encode() default disallows them).
  return encoder.encode(text, [], []).length;
}
