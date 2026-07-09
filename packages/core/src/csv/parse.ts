/**
 * Minimal, correct RFC 4180 CSV parser — no dependency, usable in the browser
 * (the admin UI parses the uploaded file client-side and POSTs the rows as
 * JSON, keeping multipart out of week 1).
 *
 * Supported per RFC 4180: quoted fields, "" escapes inside quotes, commas and
 * line breaks inside quoted fields, CRLF/LF (and lone CR) record separators,
 * optional trailing newline. Beyond the RFC, for real-world files: a UTF-8
 * BOM is stripped and blank lines are skipped (a record that is a single
 * empty field must be written as `""`).
 *
 * Strictness: a quote inside an unquoted field, or content after a closing
 * quote, raises CsvParseError with the 1-based record number — silent
 * misparses corrupt catalogs.
 */

export class CsvParseError extends Error {
  /** 1-based record (row) number where parsing failed. */
  readonly record: number;

  constructor(message: string, record: number) {
    super(`CSV record ${record}: ${message}`);
    this.name = "CsvParseError";
    this.record = record;
  }
}

export function parseCsv(text: string): string[][] {
  let input = text;
  if (input.charCodeAt(0) === 0xfeff) input = input.slice(1);

  const rows: string[][] = [];
  let fields: string[] = [];
  let field = "";
  let inQuotes = false;
  /** Just closed a quoted field: only a comma, line break, or EOF may follow. */
  let afterQuoted = false;
  /** Distinguishes a blank line from a record containing one quoted empty field. */
  let sawQuotes = false;
  let record = 1;

  const endField = (): void => {
    fields.push(field);
    field = "";
    afterQuoted = false;
  };
  const endRecord = (): void => {
    const isBlankLine = fields.length === 0 && field === "" && !sawQuotes;
    if (!isBlankLine) {
      endField();
      rows.push(fields);
      fields = [];
    }
    sawQuotes = false;
    record += 1;
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i] as string;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
          afterQuoted = true;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (afterQuoted || field !== "") {
        throw new CsvParseError(
          "unexpected quote inside an unquoted field — quote the whole field and escape inner quotes as \"\"",
          record,
        );
      }
      inQuotes = true;
      sawQuotes = true;
      continue;
    }
    if (ch === ",") {
      endField();
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      endRecord();
      continue;
    }
    if (afterQuoted) {
      throw new CsvParseError(
        "unexpected character after a closing quote — expected a comma or a line break",
        record,
      );
    }
    field += ch;
  }

  if (inQuotes) {
    throw new CsvParseError("unterminated quoted field", record);
  }
  endRecord();
  return rows;
}
