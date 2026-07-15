/**
 * MockCatalogAdapter — an in-memory CatalogAdapter for tests (§11.2). NOT a
 * concrete platform adapter: it returns a preset product list (or throws to
 * simulate a store outage) instead of making HTTP calls, so syncCatalog's
 * upsert + mark-and-sweep can be exercised without any live credential.
 */
import type {
  CatalogAdapter,
  CatalogFetchContext,
  CatalogPlatform,
  NormalizedCategoryNode,
  NormalizedProduct,
} from "./types";

export interface MockCatalogAdapterOptions {
  platform?: CatalogPlatform;
  /** Fixed feed, or a function computing it per call (e.g. to shrink between syncs). */
  products?: NormalizedProduct[] | (() => NormalizedProduct[]);
  /** §3 category tree, fixed or computed per call (mirrors products). */
  categories?: NormalizedCategoryNode[] | (() => NormalizedCategoryNode[]);
  /** When set, fetchProducts throws this message (simulated store outage). */
  throwWith?: string;
}

export class MockCatalogAdapter implements CatalogAdapter {
  readonly platform: CatalogPlatform;
  private feed: NormalizedProduct[] | (() => NormalizedProduct[]);
  private categoryFeed: NormalizedCategoryNode[] | (() => NormalizedCategoryNode[]) | undefined;
  private throwWith: string | undefined;
  /** Records each fetchProducts call's context, for assertions. */
  readonly calls: CatalogFetchContext[] = [];

  constructor(opts: MockCatalogAdapterOptions = {}) {
    this.platform = opts.platform ?? "woocommerce";
    this.feed = opts.products ?? [];
    this.categoryFeed = opts.categories;
    this.throwWith = opts.throwWith;
  }

  /** Swap the feed between syncs (e.g. to test deletion → sweep). */
  setProducts(products: NormalizedProduct[] | (() => NormalizedProduct[])): void {
    this.feed = products;
  }

  /** Swap the category tree between syncs (e.g. to test the no-sweep contract). */
  setCategories(categories: NormalizedCategoryNode[] | (() => NormalizedCategoryNode[]) | undefined): void {
    this.categoryFeed = categories;
  }

  setThrow(message: string | undefined): void {
    this.throwWith = message;
  }

  async fetchProducts(
    _creds: Record<string, unknown>,
    ctx: CatalogFetchContext,
  ): Promise<NormalizedProduct[]> {
    this.calls.push(ctx);
    if (this.throwWith !== undefined) throw new Error(this.throwWith);
    return typeof this.feed === "function" ? this.feed() : this.feed;
  }

  /**
   * §3 category-tree source. Always present on the mock (returns the configured
   * feed, or [] when none) — an empty tree is indistinguishable from a real
   * adapter with no categories, so the per-product flat-category path (phase 3)
   * is still exercised whenever `categories` is left unset.
   */
  async fetchCategories(
    _creds: Record<string, unknown>,
    _ctx: CatalogFetchContext,
  ): Promise<NormalizedCategoryNode[]> {
    return typeof this.categoryFeed === "function"
      ? this.categoryFeed()
      : (this.categoryFeed ?? []);
  }
}
