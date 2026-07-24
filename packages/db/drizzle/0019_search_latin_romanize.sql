-- v1.4 §0 Georgian→latin transliteration search (hand-written: generated
-- columns depend on chaty_romanize, which must exist first; drizzle-kit cannot
-- emit the function). chaty_romanize/chaty_search_tsquery are IMMUTABLE so they
-- are legal in a STORED generation expression and in an expression index.
CREATE OR REPLACE FUNCTION chaty_romanize(input text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT translate(
    replace(replace(replace(replace(replace(replace(replace(replace(replace(
      lower(coalesce(input, '')),
      'ღ', 'gh'),
      'შ', 'sh'),
      'ჩ', 'ch'),
      'ჭ', 'ch'),
      'ც', 'ts'),
      'წ', 'ts'),
      'ძ', 'dz'),
      'ხ', 'kh'),
      'ჟ', 'zh'),
    'აბგდევზთიკლმნოპრსტუფქყჯჰ',
    'abgdevztiklmnoprstupkqjh'
  );
$$;--> statement-breakpoint

-- Build a prefix-matching tsquery from arbitrary input: romanize, split on
-- non-alphanumerics, OR the tokens as prefixes. Empty input → string_agg NULL
-- → to_tsquery('simple', NULL) → NULL tsquery (matches nothing; safe).
CREATE OR REPLACE FUNCTION chaty_search_tsquery(input text)
RETURNS tsquery
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT to_tsquery('simple', (
    SELECT string_agg(tok || ':*', ' | ')
      FROM regexp_split_to_table(chaty_romanize(input), '[^[:alnum:]]+') AS tok
     WHERE tok <> ''
  ));
$$;--> statement-breakpoint

ALTER TABLE "products" ADD COLUMN "search_latin" tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', chaty_romanize(coalesce(name,'') || ' ' || coalesce(brand,'') || ' ' || coalesce(description,'') || ' ' || coalesce(category,'')))) STORED;--> statement-breakpoint

ALTER TABLE "chunks" ADD COLUMN "search_latin" tsvector
  GENERATED ALWAYS AS (to_tsvector('simple', chaty_romanize(content))) STORED;--> statement-breakpoint

CREATE INDEX "products_search_latin_idx" ON "products" USING gin ("search_latin");--> statement-breakpoint
CREATE INDEX "products_name_latin_trgm" ON "products" USING gin (chaty_romanize(name) gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "chunks_search_latin_idx" ON "chunks" USING gin ("search_latin");
