import { describe, expect, it } from "vitest";
import { CsvParseError, parseCsv } from "./parse";

describe("parseCsv — RFC 4180", () => {
  it("parses plain rows", () => {
    expect(parseCsv("a,b,c\n1,2,3")).toEqual([
      ["a", "b", "c"],
      ["1", "2", "3"],
    ]);
  });

  it("parses quoted fields containing commas", () => {
    expect(parseCsv('"a,b",c')).toEqual([["a,b", "c"]]);
  });

  it('unescapes "" inside quoted fields', () => {
    expect(parseCsv('"say ""hi""",x')).toEqual([['say "hi"', "x"]]);
  });

  it("handles CRLF record separators", () => {
    expect(parseCsv("a,b\r\nc,d\r\n")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  it("handles lone CR record separators (legacy exports)", () => {
    expect(parseCsv("a,b\rc,d")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  it("keeps line breaks inside quoted fields", () => {
    expect(parseCsv('"line1\nline2",b')).toEqual([["line1\nline2", "b"]]);
    expect(parseCsv('"line1\r\nline2",b')).toEqual([["line1\r\nline2", "b"]]);
  });

  it("does not emit a phantom record for the trailing newline", () => {
    expect(parseCsv("a,b\n")).toEqual([["a", "b"]]);
  });

  it("skips blank lines but keeps quoted empty single-field records", () => {
    expect(parseCsv("a\n\nb\n")).toEqual([["a"], ["b"]]);
    expect(parseCsv('a\n""\nb')).toEqual([["a"], [""], ["b"]]);
  });

  it("keeps empty fields", () => {
    expect(parseCsv("a,,b")).toEqual([["a", "", "b"]]);
    expect(parseCsv(",a")).toEqual([["", "a"]]);
    expect(parseCsv("a,")).toEqual([["a", ""]]);
  });

  it("strips a UTF-8 BOM", () => {
    expect(parseCsv("﻿name,price\nshoe,10")).toEqual([
      ["name", "price"],
      ["shoe", "10"],
    ]);
  });

  it("returns [] for empty input", () => {
    expect(parseCsv("")).toEqual([]);
    expect(parseCsv("\n")).toEqual([]);
  });

  it("preserves whitespace-only fields (not blank lines)", () => {
    expect(parseCsv("  \na")).toEqual([["  "], ["a"]]);
  });

  it("rejects an unterminated quoted field with the record number", () => {
    expect(() => parseCsv('a,b\n"broken')).toThrowError(CsvParseError);
    try {
      parseCsv('a,b\n"broken');
      expect.unreachable();
    } catch (error) {
      expect((error as CsvParseError).record).toBe(2);
    }
  });

  it("rejects content after a closing quote", () => {
    expect(() => parseCsv('"a"b,c')).toThrowError(CsvParseError);
  });

  it("rejects a quote opening mid-field", () => {
    expect(() => parseCsv('ab"c,d')).toThrowError(CsvParseError);
  });

  it("round-trips a realistic catalog snippet", () => {
    const text =
      'Product Name,SKU,Price,Description\r\n' +
      '"Runner ""Pro"", red",RUN-1,"1,299.00","Fast.\r\nComfortable."\r\n' +
      "Plain Tee,,25.50,\r\n";
    expect(parseCsv(text)).toEqual([
      ["Product Name", "SKU", "Price", "Description"],
      ['Runner "Pro", red', "RUN-1", "1,299.00", "Fast.\r\nComfortable."],
      ["Plain Tee", "", "25.50", ""],
    ]);
  });
});
