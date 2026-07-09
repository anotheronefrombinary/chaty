/**
 * pgvector serialization helper shared by ingestion (INSERT chunks.embedding)
 * and retrieval (the §7.2 `$qvec` SQL param).
 */

/**
 * number[] → pgvector input literal, e.g. `[1,2.5,-3]`.
 *
 * pgvector's text format is comma-separated floats inside square brackets
 * (`'[1,2,3]'::vector`); elements are parsed with strtof, so plain JS
 * `Number#toString` output — including scientific notation like `1e-7` — is
 * accepted. Pass the result as an ordinary text SQL parameter and cast:
 * `${toVec(v)}::vector`.
 *
 * Length is NOT enforced here (Postgres enforces the column/cast dims);
 * every vector produced by an EmbeddingClient is already dims-asserted.
 * Non-finite elements (NaN/Infinity) are rejected loudly — pgvector rejects
 * them too, but with a far less debuggable error.
 */
export function toVec(vec: readonly number[]): string {
  if (vec.length === 0) {
    throw new TypeError("toVec: empty vector — pgvector requires at least one element");
  }
  for (let i = 0; i < vec.length; i++) {
    const value = vec[i];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError(
        `toVec: element ${i} is ${String(value)} — pgvector accepts finite numbers only`,
      );
    }
  }
  return `[${vec.join(",")}]`;
}
